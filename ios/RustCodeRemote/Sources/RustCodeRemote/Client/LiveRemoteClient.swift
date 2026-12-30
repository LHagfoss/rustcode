import CryptoKit
import Foundation

/// `RemoteClient` over a `RemoteTransport`. Owns the connection plumbing that does not depend
/// on wire shapes: one receive loop, correlation of replies to requests, timeouts, routing of
/// pushed updates to their subscribers, and failing everything at once when the socket goes.
/// The translation between frames and domain values is delegated to a `RemoteCodec`.
public actor LiveRemoteClient: RemoteClient {
    public typealias TransportFactory = @Sendable () -> any RemoteTransport

    private typealias Waiter = AsyncStream<Result<RemoteReply, RemoteError>>.Continuation
    private typealias SessionsContinuation = AsyncThrowingStream<[SessionSummary], any Error>.Continuation
    private typealias UpdatesContinuation = AsyncThrowingStream<SessionUpdate, any Error>.Continuation

    private let codec: any RemoteCodec
    private let makeTransport: TransportFactory
    /// This install's identifier, sent when pairing; `nil` when there is none to send.
    private let installID: @Sendable () -> String?
    private let requestTimeout: Duration
    /// For starting a session owner on the host, which the gateway allows 60 s.
    private let sessionStartTimeout: Duration

    private var transport: (any RemoteTransport)?
    private var receiveTask: Task<Void, Never>?
    /// Bumped whenever the connection changes, so a finished receive loop cannot tear down its successor.
    private var generation = 0

    private var waiters: [RequestID: Waiter] = [:]
    /// Where each attached session's sequence numbers came from; a resume cursor names it.
    private var replayOrigins: [SessionRef: ReplayOrigin] = [:]
    private var replaySnapshotIDs: [SessionRef: String] = [:]
    /// Mutations in flight; a `received` receipt for these is not the final answer.
    private var mutations: Set<RequestID> = []
    private var receiptContinuation: AsyncStream<RequestReceipt>.Continuation?
    private var outstandingMutations: Set<RequestID> = []
    private var receivedOnly: Set<RequestID> = []
    private var sessionsContinuation: SessionsContinuation?
    private var capabilities: Set<String> = []
    private var updateContinuations: [SessionRef: UpdatesContinuation] = [:]
    /// Sessions whose events cannot be trusted until the snapshot the host announced arrives.
    private var awaitingSnapshot: Set<SessionRef> = []
    /// The gateway confirmed thread names for this connection (`WireNames`): frames are
    /// translated at the socket, and the codec keeps working in v1 names.
    private var threadNames = false

    private let protected: Bool
    private var sealed: GatewaySession?
    private var rosterDeadline: Task<Void, Never>?
    private var roster = AsyncStream<[HubMember]>.makeStream(bufferingPolicy: .bufferingNewest(1))

    private var savedChanges = AsyncStream<WireSavedSessionsChanged>.makeStream()

    func savedUpdates() async throws -> AsyncStream<WireSavedSessionsChanged> {
        let stream = savedChanges.stream
        let reply = try await request(.subscribeSavedSessions)
        guard case .savedSessionsSubscribed = reply else { throw Self.unexpected(reply) }
        return stream
    }

    func memberUpdates() -> AsyncStream<[HubMember]> { roster.stream }
    private var pending: (any RemoteTransport)?
    private var attempt = 0
    enum Route: Equatable, Sendable {
        case direct(HostAddress)
        case relay
    }

    private(set) var activeRoute: Route?
    private var lastDirect: (gatewayID: String, address: HostAddress)?

    private let makeConnectTransport: @Sendable (ConnectDial) -> any RemoteTransport
    private let fetchChallenge: RelayDial.Fetch
    private let ephemeral: @Sendable () -> Curve25519.KeyAgreement.PrivateKey

    func alternateClient() -> LiveRemoteClient {
        LiveRemoteClient(protected: protected, codec: codec, requestTimeout: requestTimeout,
                         sessionStartTimeout: sessionStartTimeout, transport: makeTransport,
                         connectTransport: makeConnectTransport, fetchChallenge: fetchChallenge, ephemeral: ephemeral, installID: installID)
    }

    func cursor(for ref: SessionRef, sequence: UInt64) -> ResumeCursor? {
        replayOrigins[ref].map { ResumeCursor(origin: $0, lastSequence: sequence, snapshotID: replaySnapshotIDs[ref]) }
    }

    func resume(_ ref: SessionRef, cursor: ResumeCursor) async throws -> SessionAttachment {
        replayOrigins[ref] = cursor.origin
        replaySnapshotIDs[ref] = cursor.snapshotID
        return try await attach(ref, resumeAfter: cursor.lastSequence)
    }

    public init(
        codec: any RemoteCodec = WireCodec(),
        requestTimeout: Duration = .seconds(20),
        sessionStartTimeout: Duration = .seconds(75),
        installID: @escaping @Sendable () -> String? = { nil }
    ) {
        self.init(protected: true, codec: codec, requestTimeout: requestTimeout,
                  sessionStartTimeout: sessionStartTimeout, transport: { URLSessionWebSocketTransport() },
                  installID: installID)
    }

    init(
        protected: Bool = false,
        codec: any RemoteCodec,
        requestTimeout: Duration = .seconds(20),
        sessionStartTimeout: Duration = .seconds(75),
        transport: @escaping TransportFactory,
        connectTransport: @escaping @Sendable (ConnectDial) -> any RemoteTransport = { ConnectTransport($0) },
        fetchChallenge: @escaping RelayDial.Fetch = RelayDial.fetch,
        ephemeral: @escaping @Sendable () -> Curve25519.KeyAgreement.PrivateKey = { .init() },
        installID: @escaping @Sendable () -> String? = { nil }
    ) {
        self.protected = protected
        self.makeConnectTransport = connectTransport
        self.fetchChallenge = fetchChallenge
        self.ephemeral = ephemeral
        self.installID = installID
        self.codec = codec
        self.requestTimeout = requestTimeout
        self.sessionStartTimeout = sessionStartTimeout
        self.makeTransport = transport
    }

    // MARK: Pairing and connection

    public func pair(_ request: PairingRequest, deviceName: String) async throws -> StoredCredential {
        let target = try codec.pairingTarget(for: request)
        if protected {
            guard case .scanned(let text) = request,
                  let qr = try? JSONDecoder().decode(WirePairingPayload.self, from: Data(text.utf8)),
                  qr.protocolVersion == remoteProtocolVersion, let pin = qr.sealedKey, !qr.credential.isEmpty else {
                throw RemoteError.pairingFailed("Scan a gateway QR code with a sealed key.")
            }
            let installation = installID()
            return try await withGateway([target.address] + (qr.alternates ?? []).prefix(4).compactMap { try? HostAddress.parse($0) },
                                         gatewayID: qr.gatewayID, pin: pin, relay: try ConnectDial.invite(qr)) { session, route in
                let address: HostAddress
                switch route {
                case .direct(let value): address = value
                case .relay: address = target.address
                }
                var session = session
                let stored = try await session.register(qr: qr, address: address, name: deviceName, installID: installation)
                return (stored, nil)
            }
        }
        try await open(target.address)
        do {
            let reply = try await self.request(
                .pair(credential: target.credential, deviceName: deviceName, installID: installID()),
                id: Self.handshakeID
            )
            // Pairing leaves the connection authenticated, but the app connects afresh with
            // the stored token, which also proves the token works.
            await teardown(with: .connectionClosed)
            guard case .handshake(.paired(let grant)) = reply else { throw Self.unexpected(reply) }
            if let expected = target.expectedGatewayID, expected != grant.identity.gatewayID {
                throw RemoteError.pairingFailed("the host that answered is not the one the code was made for")
            }
            return StoredCredential(
                host: PairedHost(
                    gatewayID: grant.identity.gatewayID,
                    name: grant.identity.hostName ?? target.hostName ?? target.address.host,
                    address: target.address,
                    device: grant.device,
                    pairedAt: Date(),
                    expiresAt: grant.identity.linkExpiresAt
                ),
                deviceToken: grant.deviceToken
            )
        } catch {
            await teardown(with: .connectionClosed)
            throw error
        }
    }

    @discardableResult
    public func connect(using credential: StoredCredential) async throws -> ConnectionIdentity {
        if protected {
            guard credential.hasCompleteAuthentication, let pin = credential.sealedKey,
                  let key = credential.signingKey else { throw RemoteError.unauthorized }
            let host = credential.host
            guard (credential.routingHub == nil) == (credential.routingMember == nil) else {
                throw RemoteError.hostIdentityChanged
            }
            var addresses = [host.address] + (credential.alternates ?? []).prefix(4)
            if let lastDirect, lastDirect.gatewayID == host.gatewayID,
               let index = addresses.firstIndex(of: lastDirect.address) {
                addresses.insert(addresses.remove(at: index), at: 0)
            }
            return try await withGateway(addresses,
                                         gatewayID: credential.routingHub ?? host.gatewayID, pin: pin,
                                         relay: credential.relay.map { RelayDial(address: $0, key: key) }) { session, _ in
                var session = session
                let reply = try await session.authenticate(deviceID: host.device.id, key: key)
                let instance = try await session.startMobile(member: credential.routingMember)
                var identity = ConnectionIdentity(gatewayID: host.gatewayID, instanceID: instance ?? reply.instanceID,
                                                  hostName: instance == nil ? reply.hostName : host.name,
                                                  linkExpiresAt: WireCodec.linkExpiry(reply.expiresAt))
                identity.offersConnect = reply.routes?.contains { $0.kind == "relay" && $0.address == ConnectDial.route } == true
                return (identity, (session, reply.wireNames == WireNames.thread))
            }
        }
        try await open(credential.host.address)
        do {
            let reply = try await request(
                .authenticate(device: credential.host.device, deviceToken: credential.deviceToken),
                id: Self.handshakeID
            )
            guard case .handshake(.authenticated(let identity)) = reply else { throw Self.unexpected(reply) }
            guard identity.gatewayID == credential.host.gatewayID else {
                throw RemoteError.hostIdentityChanged
            }
            return identity
        } catch {
            await teardown(with: .connectionClosed)
            throw error
        }
    }

    public func receiptUpdates() async -> AsyncStream<RequestReceipt> {
        let (stream, continuation) = AsyncStream.makeStream(of: RequestReceipt.self)
        receiptContinuation?.finish()
        receiptContinuation = continuation
        return stream
    }

    public func disconnect() async {
        attempt += 1
        let opening = pending
        pending = nil
        await opening?.close()
        await teardown(with: .connectionClosed)
    }

    // MARK: Sessions

    public func subscribeSessions() async throws -> AsyncThrowingStream<[SessionSummary], any Error> {
        // Register before sending so that nothing pushed right after the reply is missed;
        // the receive loop yields the initial list and later changes in arrival order.
        let (stream, continuation) = AsyncThrowingStream.makeStream(of: [SessionSummary].self)
        sessionsContinuation?.finish()
        sessionsContinuation = continuation
        do {
            let reply = try await request(.subscribeSessions)
            guard case .sessions = reply else { throw Self.unexpected(reply) }
            return stream
        } catch {
            continuation.finish()
            sessionsContinuation = nil
            throw error
        }
    }

    public func uploadImage(_ chunk: ImageUploadChunk, in session: SessionRef, requestID: RequestID) async throws -> ImageUploadProgress {
        mutations.insert(requestID)
        defer { mutations.remove(requestID) }
        let reply = try await request(.uploadImage(session, chunk), id: requestID)
        guard case .imageUploaded(let progress) = reply else { throw Self.unexpected(reply) }
        return progress
    }

    public func browseDirectories(path: String?) async throws -> DirectoryListing {
        let reply = try await request(.listDirectories(path: path))
        guard case .directories(let listing) = reply else { throw Self.unexpected(reply) }
        return listing
    }

    public func projects() async throws -> WireProjects {
        guard case .projects(let list) = try await request(.projects) else { throw RemoteError.invalidFrame("projects") }
        return list
    }

    public func organize(_ id: String, action: ThreadAction) async throws {
        let reply = try await request(.organize(id, action))
        guard action.confirms(reply, id: id) else { throw RemoteError.outcomeUnknown() }
    }

    public func createSession(directory: String?, requestID: RequestID) async throws -> SessionSummary {
        try await createSession(directory: directory, harness: nil, model: nil, effort: nil, requestID: requestID)
    }

    public func createSession(directory: String?, harness: String?, model: String?, effort: String?, requestID: RequestID) async throws -> SessionSummary {
        mutations.insert(requestID)
        defer { mutations.remove(requestID) }
        let reply = try await request(.createSession(path: directory, harness: harness, model: model, effort: effort), id: requestID, timeout: sessionStartTimeout)
        guard case .sessionCreated(let session) = reply else { throw Self.unexpected(reply) }
        return session
    }

    public func hostCapabilities() async -> Set<String> {
        sealed?.watchingFleet == true ? capabilities.union(["mobile_fleet"]) : capabilities
    }

    public func listSavedSessions(cursor: String?, limit: Int, query: String?) async throws -> SavedSessionPage {
        let reply = try await request(.listSavedSessions(cursor: cursor, limit: limit, query: query))
        guard case .savedSessions(let page) = reply else { throw Self.unexpected(reply) }
        return page
    }

    public func resumeSession(_ sessionID: String, requestID: RequestID) async throws -> SessionSummary {
        mutations.insert(requestID)
        defer { mutations.remove(requestID) }
        let reply = try await request(.resumeSession(sessionID: sessionID), id: requestID, timeout: sessionStartTimeout)
        guard case .sessionResumed(let session) = reply else { throw Self.unexpected(reply) }
        return session
    }

    public func refreshSessions() async throws {
        guard sessionsContinuation != nil else { throw RemoteError.notConnected }
        // The reply's list is delivered through the stream already handed out.
        let reply = try await request(.subscribeSessions)
        guard case .sessions = reply else { throw Self.unexpected(reply) }
    }

    public func attach(_ session: SessionRef, resumeAfter: UInt64?) async throws -> SessionAttachment {
        let (stream, continuation) = AsyncThrowingStream.makeStream(of: SessionUpdate.self)
        updateContinuations[session]?.finish()
        updateContinuations[session] = continuation
        awaitingSnapshot.remove(session)
        // A replay needs to name where the cursor came from; without that, ask for a snapshot.
        // The gateway decides whether it can replay and says so in its reply.
        let resume = resumeAfter.flatMap { sequence in
            replayOrigins[session].map { ResumeCursor(origin: $0, lastSequence: sequence, snapshotID: replaySnapshotIDs[session]) }
        }
        do {
            let reply = try await request(.attachSession(session, resume: resume))
            guard case .attached(let start, let origin) = reply else { throw Self.unexpected(reply) }
            replayOrigins[session] = origin
            return SessionAttachment(start: start, updates: stream)
        } catch {
            continuation.finish()
            updateContinuations[session] = nil
            throw error
        }
    }

    public func detach(_ session: SessionRef) async {
        updateContinuations.removeValue(forKey: session)?.finish()
        _ = try? await request(.detachSession(session))
    }

    public func getHistory(_ session: SessionRef, before cursor: HistoryCursor, limit: Int) async throws -> HistoryPage {
        let reply: RemoteReply
        do {
            reply = try await request(.getHistory(session, before: cursor, limit: limit))
        } catch RemoteError.rejected(.other(let code, let message)) where limit > 1 &&
            (code == "frame_too_large" || (code == "internal" && message == "the answer does not fit in one frame")) {
            return try await getHistory(session, before: cursor, limit: limit / 2)
        }
        guard case .history(let page) = reply else { throw Self.unexpected(reply) }
        return page
    }

    public func getChanges(_ session: SessionRef) async throws -> SessionChanges {
        let reply = try await request(.getChanges(session))
        guard case .changes(let changes) = reply else { throw Self.unexpected(reply) }
        return changes
    }

    public func getContent(
        _ contentID: String,
        in session: SessionRef,
        offset: UInt64,
        maxBytes: Int
    ) async throws -> ContentChunk {
        let reply = try await request(
            .getContent(session, contentID: contentID, offset: offset, maxBytes: maxBytes)
        )
        guard case .content(let chunk) = reply else { throw Self.unexpected(reply) }
        return chunk
    }

    // MARK: Mutations

    public func executeCommand(_ command: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt {
        try await mutate(.executeCommand(session, command: command), id: requestID)
    }
    public func cancelQuestion(_ questionID: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt {
        try await mutate(.cancelQuestion(session, questionID: questionID), id: requestID)
    }
    public func setSessionSettings(model: String, reasoningEffort: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt {
        try await mutate(.setSessionSettings(session, model: model, reasoningEffort: reasoningEffort), id: requestID)
    }


    public func submit(_ text: String, to session: SessionRef, requestID: RequestID) async throws -> RequestReceipt {
        try await mutate(.submitPrompt(session, text: text), id: requestID)
    }

    public func steer(_ text: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt {
        try await mutate(.steer(session, text: text), id: requestID)
    }

    public func queue(_ text: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt {
        try await mutate(.queue(session, text: text), id: requestID)
    }

    public func cancel(turnID: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt {
        try await mutate(.cancelTurn(session, turnID: turnID), id: requestID)
    }

    public func answerQuestion(
        _ questionID: String,
        with answer: QuestionAnswer,
        in session: SessionRef,
        requestID: RequestID
    ) async throws -> RequestReceipt {
        try await mutate(.answerQuestion(session, questionID: questionID, answer: answer), id: requestID)
    }

    public func resolveApproval(
        batchID: String,
        decision: ApprovalDecision,
        in session: SessionRef,
        requestID: RequestID
    ) async throws -> RequestReceipt {
        try await mutate(.resolveApproval(session, batchID: batchID, decision: decision), id: requestID)
    }

    public func getRequestStatus(_ requestID: RequestID, in session: SessionRef) async throws -> RequestReceipt {
        let reply = try await request(.getRequestStatus(session, target: requestID))
        if case .commandExecuted(let result) = reply { return RequestReceipt(requestID: requestID, state: .applied, commandResult: result) }
        guard case .receipt(let state) = reply else { throw Self.unexpected(reply) }
        return RequestReceipt(requestID: requestID, state: state)
    }

    // MARK: Plumbing

    static func openBudget(hasFallback: Bool, timeout: Duration) -> Duration {
        hasFallback ? min(.seconds(3), timeout) : timeout
    }

    private func withGateway<Value: Sendable>(
        _ addresses: [HostAddress], gatewayID: String, pin: String, relay: RelayDial? = nil,
        operation: @Sendable (GatewaySession, Route) async throws -> (Value, (GatewaySession, Bool)?)
    ) async throws -> Value {
        guard pending == nil else { throw RemoteError.connectionClosed }
        attempt += 1
        let ticket = attempt
        await teardown(with: .connectionClosed)
        var seen = Set<HostAddress>()
        var routes = addresses.prefix(5).filter { seen.insert($0).inserted }.map(Route.direct)
        if relay?.address == ConnectDial.route {
            routes.removeAll { route in
                if case .direct(let address) = route { return address.network == .loopback }
                return false
            }
        }
        if relay != nil { routes.append(.relay) }
        for (index, route) in routes.enumerated() {
            try Task.checkCancellation()
            guard ticket == attempt else { throw RemoteError.connectionClosed }
            let connect: ConnectDial?
            if route == .relay, let relay, relay.address == ConnectDial.route {
                connect = try ConnectDial(machine: gatewayID, key: relay.key)
            } else {
                connect = nil
            }
            let socket = connect.map(makeConnectTransport) ?? makeTransport()
            pending = socket
            defer { if ticket == attempt { pending = nil } }
            let endpoint: ConnectionEndpoint
            switch route {
            case .direct(let target):
                endpoint = try WireCodec().endpoint(for: target)
            case .relay:
                guard let relay else { throw RemoteError.notConnected }
                do {
                    if let connect { endpoint = connect.endpoint }
                    else { endpoint = try await relay.endpoint(machine: gatewayID, fetch: fetchChallenge) }
                } catch {
                    await socket.close()
                    try Task.checkCancellation()
                    throw RemoteError.transport("Could not obtain a relay challenge.")
                }
            }
            try Task.checkCancellation()
            guard ticket == attempt else { throw RemoteError.connectionClosed }
            let deadline = ContinuousClock.now + requestTimeout
            do {
                let budget = Self.openBudget(hasFallback: index + 1 < routes.count, timeout: requestTimeout)
                let opening = Task {
                    try await Task.sleep(for: budget)
                    try Task.checkCancellation()
                    await socket.close()
                }
                defer { opening.cancel() }
                try await socket.connect(to: endpoint.url, headers: endpoint.headers)
            } catch {
                await socket.close()
                try Task.checkCancellation()
                if let failure = error as? RemoteError, failure == .hostIdentityChanged || failure == .unauthorized {
                    throw failure
                }
                continue
            }
            let timer = Task {
                try await Task.sleep(until: deadline, clock: .continuous)
                try Task.checkCancellation()
                await socket.close()
            }
            defer { timer.cancel() }
            do {
                let session = try await GatewaySession.establish(socket: socket, gatewayID: gatewayID, pin: pin,
                                                                 ephemeral: ephemeral())
                try Task.checkCancellation()
                guard ticket == attempt else { throw RemoteError.connectionClosed }
                let (value, active) = try await operation(session, route)
                try Task.checkCancellation()
                guard ticket == attempt else { throw RemoteError.connectionClosed }
                if let (session, names) = active {
                    if case .direct(let address) = route { lastDirect = (gatewayID, address) }
                    activeRoute = route
                    sealed = session
                    startReceiving(socket, names: names)
                } else {
                    await socket.close()
                }
                return value
            } catch {
                await socket.close()
                throw (error as? RemoteError) ?? RemoteError.connectionClosed
            }
        }
        throw RemoteError.transport("Could not reach the gateway.")
    }

    private func open(_ address: HostAddress) async throws {
        await teardown(with: .connectionClosed)
        let endpoint = try codec.endpoint(for: address)
        let transport = makeTransport()
        do {
            try await transport.connect(to: endpoint.url, headers: endpoint.headers)
        } catch {
            throw Self.remoteError(from: error)
        }
        activeRoute = .direct(address)
        startReceiving(transport, names: false)
    }

    private func expectRoster() {
        rosterDeadline?.cancel()
        rosterDeadline = Task { [weak self, generation] in
            do { try await Task.sleep(for: .seconds(45)) } catch { return }
            await self?.rosterExpired(generation)
        }
    }

    private func rosterExpired(_ ticket: Int) async {
        guard generation == ticket, !Task.isCancelled else { return }
        await teardown(with: .transport("Fleet status is stale. Reconnecting to the hub."))
    }

    private func startReceiving(_ transport: any RemoteTransport, names: Bool) {
        generation += 1
        let generation = generation
        threadNames = names
        self.transport = transport
        if sealed?.watchingFleet == true { expectRoster() }
        receiveTask = Task { [weak self] in
            var failure: RemoteError?
            do {
                for try await frame in transport.incoming {
                    await self?.receive(frame, generation: generation)
                }
            } catch {
                failure = Self.remoteError(from: error)
            }
            await self?.connectionEnded(generation: generation, error: failure)
        }
    }

    /// Sends one command and waits for its reply. A `.failure` reply is thrown.
    private func request(_ command: RemoteCommand, id: RequestID = RequestID(), timeout: Duration? = nil) async throws -> RemoteReply {
        guard let transport else { throw RemoteError.notConnected }
        var frame = try codec.encode(command, requestID: id)
        if threadNames, !command.isHandshake {
            frame = WireNames.toThreadNames(frame)
        }

        // The waiter is registered before the frame leaves, so a fast reply cannot be missed.
        let (replies, waiter) = AsyncStream.makeStream(of: Result<RemoteReply, RemoteError>.self)
        waiters[id] = waiter
        let timer = Task { [weak self, timeout = timeout ?? requestTimeout] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            await self?.timeOut(id)
        }
        defer {
            timer.cancel()
            waiters[id] = nil
            receivedOnly.remove(id)
        }

        do {
            if protected {
                guard let ciphertext = try sealed?.outbound.seal(Data(frame.utf8)) else { throw RemoteError.notConnected }
                frame = ciphertext.gatewayText
            }
            try await transport.send(frame)
        } catch {
            if protected, waiters[id] != nil { await teardown(with: .connectionClosed) }
            throw Self.remoteError(from: error)
        }
        for await result in replies {
            let reply = try result.get()
            if case .failure(let error) = reply { throw error }
            return reply
        }
        throw RemoteError.connectionClosed
    }

    private func mutate(_ command: RemoteCommand, id: RequestID) async throws -> RequestReceipt {
        mutations.insert(id)
        outstandingMutations.insert(id)
        defer { mutations.remove(id) }
        do {
            let reply = try await request(command, id: id)
            if case .commandExecuted(let result) = reply { return RequestReceipt(requestID: id, state: .applied, commandResult: result) }
            guard case .receipt(let state) = reply else { throw Self.unexpected(reply) }
            return RequestReceipt(requestID: id, state: state)
        } catch RemoteError.rejected(let rejection) {
            return RequestReceipt(requestID: id, state: .rejected(rejection))
        } catch RemoteError.outcomeUnknown {
            return RequestReceipt(requestID: id, state: .unknown)
        }
    }

    private func receive(_ frame: String, generation: Int) async {
        guard generation == self.generation else { return }
        var frame = frame
        if protected {
            guard let bytes = try? sealed?.inbound.open(Data(gatewayText: frame)),
                  let text = String(data: bytes, encoding: .utf8) else {
                await teardown(with: .invalidFrame("sealed message"))
                return
            }
            frame = text
            if let sealed, sealed.watchingFleet, text.contains("mobile_fleet"),
               let update = try? JSONDecoder().decode(HubRoster.self, from: bytes), update.type == "mobile_fleet" {
                guard let members = try? update.validated(hub: sealed.gatewayID) else {
                    await teardown(with: .invalidFrame("fleet identity"))
                    return
                }
                expectRoster()
                roster.continuation.yield(members)
                return
            }
        }
        if threadNames {
            frame = WireNames.toSessionNames(frame)
        } else if !protected, WireNames.confirmed(in: frame) {
            threadNames = true
        }
        let message: RemoteMessage
        do {
            message = try codec.decode(frame)
        } catch {
            // A frame outside the schema is rejected, not guessed at: drop the connection
            // and let reconnect resynchronise from a snapshot.
            let reason = (error as? RemoteError) ?? .invalidFrame(String(describing: error))
            await teardown(with: reason)
            return
        }

        switch message {
        case .reply(let id, let reply):
            if outstandingMutations.contains(id) {
                let state: ReceiptState? = switch reply {
                case .commandExecuted: .applied
                case .receipt(let state): state
                case .failure(.rejected(let rejection)): .rejected(rejection)
                default: nil
                }
                if let state {
                    let result: SessionCommandResult? = if case .commandExecuted(let result) = reply { result } else { nil }
                    receiptContinuation?.yield(RequestReceipt(requestID: id, state: state, commandResult: result))
                    if state.isFinal { outstandingMutations.remove(id) }
                }
            }
            if case .attached(.snapshot(let snapshot), _) = reply {
                replaySnapshotIDs[snapshot.session] = snapshot.snapshotID
            }
            if case .sessions(let sessions, let capabilities) = reply {
                self.capabilities = capabilities
                sessionsContinuation?.yield(sessions)
            }
            if case .receipt(.received) = reply, mutations.contains(id) {
                receivedOnly.insert(id)
                return
            }
            resolve(id, with: .success(reply))
        case .handshake(let reply):
            resolve(Self.handshakeID, with: .success(.handshake(reply)))
        case .gatewayFailure(let failure):
            if waiters[Self.handshakeID] != nil {
                // The handshake failed; the gateway closes the connection behind this frame.
                resolve(Self.handshakeID, with: .failure(failure.error))
            } else {
                // After the handshake every reply is a correlated response. An error that
                // names no request says why the gateway is closing the connection.
                await teardown(with: failure.error)
            }
        case .sessionsChanged(let sessions):
            sessionsContinuation?.yield(sessions)
        case .sessionUpdate(let update):
            if update.isSnapshot, case .replaced(let snapshot) = update.changes[0] {
                replaySnapshotIDs[update.session] = snapshot.snapshotID
            }
            if awaitingSnapshot.contains(update.session) {
                // Nothing between a resync notice and its snapshot can be trusted.
                guard update.isSnapshot else { return }
                awaitingSnapshot.remove(update.session)
            }
            updateContinuations[update.session]?.yield(update)
        case .resyncRequired(let session):
            // The host follows this with a snapshot event on the same subscription.
            awaitingSnapshot.insert(session)
        case .sessionClosed(let session, let reason):
            replayOrigins[session] = nil
            replaySnapshotIDs[session] = nil
            updateContinuations.removeValue(forKey: session)?
                .finish(throwing: RemoteError.sessionClosed(reason))
        case .savedSessionsChanged(let change):
            savedChanges.continuation.yield(change)
        case .gatewayUpdate, .unknown:
            // A newer host may send frames this version does not know. They carry nothing
            // this client could act on.
            break
        }
    }

    private func resolve(_ id: RequestID, with result: Result<RemoteReply, RemoteError>) {
        guard let waiter = waiters.removeValue(forKey: id) else { return }
        waiter.yield(result)
        waiter.finish()
    }

    private func timeOut(_ id: RequestID) {
        if receivedOnly.contains(id) {
            // The gateway has the request but the owner has not answered: report exactly that.
            resolve(id, with: .success(.receipt(.received)))
        } else {
            resolve(id, with: .failure(.timeout))
        }
    }

    private func connectionEnded(generation: Int, error: RemoteError?) async {
        guard generation == self.generation else { return }
        await teardown(with: error ?? .connectionClosed)
    }

    private func teardown(with error: RemoteError) async {
        guard let transport else { return }
        activeRoute = nil
        self.transport = nil
        sealed = nil
        rosterDeadline?.cancel()
        rosterDeadline = nil
        savedChanges.continuation.finish()
        savedChanges = AsyncStream<WireSavedSessionsChanged>.makeStream()
        roster.continuation.finish()
        roster = AsyncStream<[HubMember]>.makeStream(bufferingPolicy: .bufferingNewest(1))
        generation += 1
        receiveTask?.cancel()
        receiveTask = nil

        for id in Array(waiters.keys) {
            resolve(id, with: .failure(error))
        }
        sessionsContinuation?.finish(throwing: error)
        sessionsContinuation = nil
        capabilities = []
        for continuation in updateContinuations.values {
            continuation.finish(throwing: error)
        }
        updateContinuations.removeAll()
        awaitingSnapshot.removeAll()

        await transport.close()
    }

    /// The handshake frames carry no request ID; their reply is correlated under this one.
    private static let handshakeID = RequestID("handshake")

    private static func unexpected(_ reply: RemoteReply) -> RemoteError {
        .invalidFrame("unexpected reply")
    }

    private static func remoteError(from error: any Error) -> RemoteError {
        (error as? RemoteError) ?? .transport(ConnectionFailure.describe(error))
    }
}
