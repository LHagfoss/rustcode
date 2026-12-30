import Foundation
import Observation
import Synchronization
import Testing
@testable import RustCodeRemote

@MainActor
struct RemoteFleetTests {
    private let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    @Test(arguments: ["promote", "identity", "disconnect", "suspend", "remove", "supersede"])
    func directRouteHandoff(_ scenario: String) async throws {
        defer { try? FileManager.default.removeItem(at: url) }
        let vault = Vault()
        let account = UUID()
        var grant = makeCredential()
        let alternate = HostAddress(host: "100.90.1.2", port: 7878)
        grant.alternates = [alternate]
        try vault.slot(account).save(grant)
        try JSONEncoder().encode(["gateway": account]).write(to: url)
        let (events, signal) = AsyncStream.makeStream(of: String.self)
        var iterator = events.makeAsyncIterator()
        let original = ScriptedTransport { frame in
            if frame.hasSuffix("|submit") || frame.hasSuffix("|approve") { signal.yield(frame) }
            return scriptedResponder(["authenticate": ["authenticated"], "subscribe": ["sessions|1"],
                                      "attach": ["attached"]])(frame)
        }
        let alternateSocket = ScriptedTransport { frame in
            if frame.contains("|attach") { signal.yield(frame) }
            return scriptedResponder(["authenticate": [scenario == "identity" ? "authenticated|foreign" : "authenticated"],
                                      "subscribe": ["sessions|1"], "status": ["receipt|applied"]])(frame)
        }
        let sockets = Mutex([original, alternateSocket])
        let client = LiveRemoteClient(codec: LineCodec()) { sockets.withLock { $0.removeFirst() } }
        let fleet = try RemoteFleet(indexURL: url, credentials: vault.slot) { client }
        let store = try #require(fleet.store(for: "gateway"))
        await until { fleet.threads.count == 1 }
        store.select("s1")
        await until { store.attached?.sequence == 10 }
        fleet.networkPathChanged(prefersLAN: false)
        let probe = try #require(store.probe)
        if scenario != "identity" {
            let frame = await iterator.next()
            let request = try #require(frame)
            #expect(request.hasSuffix("|attach:gw-1/inst-1@10"))
            #expect(await original.isClosed == false)
            switch scenario {
            case "disconnect":
                await client.disconnect()
                await alternateSocket.push("reply|\(request.prefix { $0 != "|" })|resumed")
            case "suspend": fleet.suspend()
            case "remove": try fleet.remove("gateway")
            case "supersede": fleet.networkPathChanged(prefersLAN: true)
            default:
                let prompt = Task { await store.send("hello") }
                _ = await iterator.next()
                let approval = Task { await store.resolve(.init(batchID: "batch", items: []), decision: .approve) }
                _ = await iterator.next()
                let id = request.prefix { $0 != "|" }
                await alternateSocket.push("reply|\(id)|resumed")
                _ = await prompt.value
                _ = await approval.value
            }
        }
        await probe.value
        if scenario == "promote" {
            await until { store.receipts.requests.isEmpty }
            #expect(await original.isClosed)
            #expect(store.host?.address == alternate)
            fleet.networkPathChanged(prefersLAN: true)
            #expect(store.probe == nil)
            await alternateSocket.push("update|s1|11|hello")
            await until { store.attached?.sequence == 11 }
            let sent = await alternateSocket.sent
            #expect(sent.filter { $0.contains("|status:") }.count == 2)
            #expect(!sent.contains { $0.hasSuffix("|submit") || $0.hasSuffix("|approve") })
        } else {
            #expect(await alternateSocket.isClosed)
            #expect(store.host?.address == grant.host.address)
            if scenario == "identity" || scenario == "supersede" {
                await original.push("update|s1|11|live")
                await until { store.attached?.sequence == 11 }
            }
        }
        await store.suspend()
    }

    @Test func firstGrantCanRefreshWithoutPairingAgain() async throws {
        defer { try? FileManager.default.removeItem(at: url) }
        let vault = Vault()
        let client = FleetClient(enableSharingOnReconnect: true)
        let fleet = try RemoteFleet(indexURL: url, credentials: vault.slot) { client }
        try await fleet.add(.scanned("hub"), deviceName: "phone")
        await until { fleet.threads.count == 1 }
        #expect(fleet.needsRosterReconnect("hub"))
        await fleet.reconnectForRoster("hub")
        await until { fleet.connectedStore("hub") != nil }
        #expect(!fleet.needsRosterReconnect("hub"))
        await fleet.reconnectForRoster("hub")
        let connections = await client.connections
        #expect(connections.count == 2)
        #expect(connections.first == connections.last)
        #expect(vault.slots.count == 1)
        fleet.suspend()
        #expect(!fleet.needsRosterReconnect("hub"))
    }

    @Test func hubLossAndRecoveryKeepSameNamedSessionsSeparate() async throws {
        defer { try? FileManager.default.removeItem(at: url) }
        let vault = Vault()
        let fleet = try RemoteFleet(indexURL: url, credentials: vault.slot) { FleetClient() }
        try await fleet.add(.scanned("hub"), deviceName: "phone")
        await until { fleet.threads.count == 1 }
        let member = String(repeating: "a", count: 32)
        let id = "hub/" + member
        let live = HubMember(id: member, name: "Mac", online: true, seen: 1)
        fleet.reconcile([], hub: "hub")
        #expect(fleet.gatewayIDs == ["hub"])
        fleet.reconcile([live], hub: "hub")
        await until { fleet.threads.count == 2 }
        #expect(fleet.gatewayIDs == ["hub", id])
        #expect(fleet.entries == ["hub"])
        #expect(!fleet.needsRosterReconnect(id))
        #expect(fleet.hub(id) == "hub")
        let thread = try #require(fleet.threads.first { $0.id.gatewayID == id })
        #expect(Set(fleet.threads.map(\.id)).count == 2)
        #expect(vault.slots.count == 1)
        fleet.reconcile([HubMember(id: member, name: "Mac", online: false, seen: 1)], hub: "hub")
        #expect(fleet.owner(of: thread.id) == nil)
        #expect(fleet.threads.map { $0.id.gatewayID } == ["hub"])
        await until { fleet.store(for: id)?.connection == .suspended }
        fleet.reconcile([live], hub: "hub")
        await until { fleet.owner(of: thread.id) != nil }
        fleet.store(for: "hub")?.fleetUpdate?(nil)
        #expect(fleet.owner(of: thread.id) == nil)
        fleet.reconcile([], hub: "hub")
        #expect(fleet.store(for: id) == nil)
        try fleet.remove("hub")
        #expect(fleet.gatewayIDs.isEmpty)
    }

    @Test func twoEntriesShareOneDestinationOnlyAfterApproval() async throws {
        defer {
            try? FileManager.default.removeItem(at: url)
            try? FileManager.default.removeItem(at: url.appendingPathExtension("entry"))
        }
        let vault = Vault()
        let fleet = try RemoteFleet(indexURL: url, credentials: vault.slot) { FleetClient() }
        for entry in ["a", "b"] { try await fleet.add(.scanned(entry), deviceName: "phone") }
        await until { fleet.threads.count == 2 }
        let target = String(repeating: "c", count: 32)
        let id = "a/" + target
        let live = HubMember(id: target, name: "Mac", online: true, seen: 1)
        fleet.reconcile([live], hub: "a")
        await until { fleet.threads.count == 3 }
        let thread = try #require(fleet.threads.first(where: { $0.id.gatewayID == id }))
        let original = try #require(fleet.owner(of: thread.id))
        fleet.reconcile([live], hub: "b")
        try fleet.prefer("b")
        #expect(fleet.owner(of: thread.id) === original)
        #expect(fleet.gatewayIDs == ["a", "b", id])
        try fleet.trust("b", for: id, enabled: true)
        await until { fleet.hub(id) == "b" && fleet.owner(of: thread.id) != nil }
        #expect(fleet.threads.count == 3)
        fleet.store(for: "b")?.fleetUpdate?(nil)
        await until { fleet.hub(id) == "a" && fleet.owner(of: thread.id) != nil }
        fleet.reconcile([live], hub: "b")
        await until { fleet.hub(id) == "b" && fleet.owner(of: thread.id) != nil }
        fleet.reconcile([], hub: "a")
        #expect(fleet.owner(of: thread.id) != nil)
        fleet.suspend()
        for _ in 0..<2 {
            let restored = try RemoteFleet(indexURL: url, credentials: vault.slot) { FleetClient() }
            await until { restored.threads.count == 2 }
            #expect(restored.preferredEntry == "b")
            restored.reconcile([live], hub: "b")
            await until { restored.owner(of: thread.id) != nil }
            #expect(restored.hub(id) == "b")
            restored.suspend()
        }
        #expect(vault.slots.count == 2)
        fleet.resume()
        await until { fleet.threads.count == 2 }
        fleet.reconcile([live], hub: "b")
        await until { fleet.owner(of: thread.id) != nil }
        try fleet.trust("b", for: id, enabled: false)
        #expect(fleet.owner(of: thread.id) == nil)
        fleet.suspend()
    }

    @Test func aBrokenMemberStreamFailsOverWhileItsRosterStillSaysOnline() async throws {
        defer { try? FileManager.default.removeItem(at: url) }
        let vault = Vault()
        var clients: [FleetClient] = []
        let fleet = try RemoteFleet(indexURL: url, credentials: vault.slot) {
            let client = FleetClient()
            clients.append(client)
            return client
        }
        for entry in ["a", "b"] { try await fleet.add(.scanned(entry), deviceName: "phone") }
        await until { fleet.threads.count == 2 }
        let target = String(repeating: "d", count: 32)
        let id = "a/" + target
        let live = HubMember(id: target, name: "Mac", online: true, seen: 1)
        fleet.reconcile([live], hub: "a")
        await until { fleet.threads.count == 3 }
        let original = try #require(clients.last)
        fleet.reconcile([live], hub: "b")
        try fleet.trust("b", for: id, enabled: true)
        await original.disconnect()
        await until { fleet.hub(id) == "b" && fleet.threads.count == 3 }
        fleet.reconcile([live], hub: "a")
        #expect(fleet.hub(id) == "b")
        let replacement = try #require(clients.last)
        let connections = await replacement.connections
        let grant = try #require(connections.last)
        #expect(grant.routingHub == "b")
        #expect(grant.routingMember == target)
        #expect(grant.host.gatewayID == id)
        fleet.suspend()
    }

    @Test func aRosterCannotReplaceAnIndependentlyPairedMachine() async throws {
        defer { try? FileManager.default.removeItem(at: url) }
        let vault = Vault()
        let fleet = try RemoteFleet(indexURL: url, credentials: vault.slot) { FleetClient() }
        let target = String(repeating: "d", count: 32)
        for id in ["a", target] { try await fleet.add(.scanned(id), deviceName: "phone") }
        await until { fleet.threads.count == 2 }
        let direct = try #require(fleet.connectedStore(target))
        fleet.reconcile([HubMember(id: target, name: "Spoof", online: true, seen: 1)], hub: "a")
        #expect(fleet.gatewayIDs.count == 2)
        #expect(!fleet.isTrusted("a", for: target))
        #expect(fleet.connectedStore(target) === direct)
        #expect(fleet.hub(target) == nil)
        fleet.suspend()
    }

    @Test func invalidFleetIdentitiesFailClosed() throws {
        let member = HubMember(id: String(repeating: "a", count: 32), name: "Mac", online: true, seen: 1)
        for entries in [[member, member], [member], [HubMember(id: "hub/other", name: "Bad", online: true, seen: 1)]] {
            let roster = HubRoster(type: "mobile_fleet", members: entries)
            #expect(throws: RemoteError.invalidFrame("fleet identity")) {
                try roster.validated(hub: entries.count == 1 ? member.id : "hub")
            }
        }
    }

    private func signedCredential() -> StoredCredential {
        var grant = makeCredential(token: "")
        grant.sealedKey = Data(repeating: 1, count: 32).gatewayText
        grant.signingKey = Data(repeating: 2, count: 32)
        return grant
    }

    @Test func signedPairingSurvivesRestoreAndReconnect() async throws {
        defer { try? FileManager.default.removeItem(at: url) }
        let vault = Vault()
        let grant = signedCredential()
        let fleet = try RemoteFleet(indexURL: url, credentials: vault.slot) { FleetClient(grant: grant) }
        let id = try await fleet.add(.scanned("gateway"), deviceName: "phone")
        await until { fleet.threads.count == 1 }
        fleet.suspend()
        await until { fleet.store(for: id)?.connection == .suspended }
        let slot = try #require(vault.slots.values.first)
        let saved = try #require(slot.load())
        slot.save(try JSONDecoder().decode(StoredCredential.self, from: JSONEncoder().encode(saved)))
        let client = FleetClient()
        let restored = try RemoteFleet(indexURL: url, credentials: vault.slot) { client }
        await until { restored.threads.count == 1 }
        restored.suspend()
        await until { restored.store(for: id)?.connection == .suspended }
        restored.resume()
        await until { restored.threads.count == 1 }
        let connections = await client.connections
        #expect(connections.count == 2)
        #expect(connections.allSatisfy { $0 == grant })
        restored.suspend()
    }

    @Test func incompleteSigningCredentialsCannotBeAddedOrRestored() async throws {
        defer { try? FileManager.default.removeItem(at: url) }
        let slot = InMemoryCredentialStore()
        let valid = signedCredential()
        var invalid = Array(repeating: valid, count: 6)
        invalid[0].sealedKey = nil
        invalid[1].signingKey = nil
        invalid[2].sealedKey = "invalid"
        invalid[3].signingKey = Data(count: 31)
        invalid[4].host.device.id = ""
        invalid[5].deviceToken = "legacy"
        for grant in invalid {
            let fleet = try RemoteFleet(indexURL: url, credentials: { _ in slot }) { FleetClient(grant: grant) }
            do {
                try await fleet.add(.scanned("gateway"), deviceName: "phone")
                Issue.record("Accepted incomplete credential")
            } catch RemoteError.unauthorized {}
            #expect(fleet.gatewayIDs.isEmpty)
            #expect(slot.load() == nil)
        }
        try JSONEncoder().encode(["gateway": UUID()]).write(to: url)
        for grant in invalid {
            slot.save(grant)
            let restored = try RemoteFleet(indexURL: url, credentials: { _ in slot }) { FleetClient() }
            #expect(restored.store(for: "gateway")?.connection == .unpaired)
            #expect(restored.store(for: "gateway")?.host == nil)
        }
    }

    @Test func routesByGatewayAndEpochWhileAnotherHostSleeps() async throws {
        defer { try? FileManager.default.removeItem(at: url) }
        let vault = Vault()
        let fleet = try RemoteFleet(indexURL: url, credentials: vault.slot) { FleetClient() }
        for id in ["sleep", "a", "b"] {
            try await fleet.add(.scanned(id), deviceName: "phone")
        }
        await until { fleet.threads.count == 2 }
        #expect(fleet.threads.map { $0.id.gatewayID } == ["b", "a"])
        #expect(fleet.needsYou.map { $0.id.gatewayID } == ["b"])
        let id = try #require(fleet.needsYou.first?.id)
        let owner = try #require(fleet.owner(of: id))
        owner.select(id.session.sessionID)
        #expect(owner === fleet.store(for: "b"))
        #expect(fleet.store(for: "a")?.selectedSessionID == nil)
        #expect(fleet.owner(of: .init(gatewayID: "b", session: .init(sessionID: "same", registrationEpoch: 2))) == nil)
        try fleet.remove("b")
        #expect(fleet.owner(of: id) == nil)
        fleet.suspend()
        await until { fleet.store(for: "a")?.connection == .suspended }
        fleet.resume()
        await until { fleet.threads.count == 1 }
        fleet.suspend()
        await until { fleet.store(for: "a")?.connection == .suspended }
        let restored = try RemoteFleet(indexURL: url, credentials: vault.slot) { FleetClient() }
        #expect(restored.gatewayIDs == ["a", "sleep"])
        await until { restored.threads.count == 1 }
        #expect(restored.threads.first?.id.gatewayID == "a")
        restored.suspend()
    }

    @Test func failedAndDuplicatePairingsPreserveTheOriginal() async throws {
        defer { try? FileManager.default.removeItem(at: url) }
        let vault = Vault()
        let fleet = try RemoteFleet(indexURL: url, credentials: vault.slot) { FleetClient() }
        try await fleet.add(.scanned("a"), deviceName: "phone")
        let original = fleet.store(for: "a")
        do {
            try await fleet.add(.scanned("a"), deviceName: "phone")
            Issue.record("Accepted duplicate")
        } catch RemoteFleet.Failure.duplicateGateway {}
        do {
            try await fleet.add(.scanned("expired"), deviceName: "phone")
            Issue.record("Accepted expired credential")
        } catch RemoteError.linkExpired {}
        do {
            try await fleet.add(.scanned("bad"), deviceName: "phone")
            Issue.record("Accepted bad code")
        } catch RemoteError.unauthorized {}
        #expect(fleet.store(for: "a") === original)
        #expect(fleet.gatewayIDs == ["a"])
        let data = try Data(contentsOf: url)
        #expect(!String(decoding: data, as: UTF8.self).contains("secret"))
        fleet.suspend()
        await until { original?.connection == .suspended }
        for slot in vault.slots.values { slot.delete() }
        let restored = try RemoteFleet(indexURL: url, credentials: vault.slot) { FleetClient() }
        #expect(restored.store(for: "a")?.connection == .unpaired)
        try await restored.add(.scanned("a"), deviceName: "phone")
        await until { restored.threads.count == 1 }
        restored.suspend()
    }

    @Test func latePairingCannotRestoreRemovedGateway() async throws {
        defer { try? FileManager.default.removeItem(at: url) }
        let vault = Vault()
        let started = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        var clients = [FleetClient(), FleetClient {
            started.continuation.finish()
            for await _ in release.stream {}
        }]
        let fleet = try RemoteFleet(indexURL: url, credentials: vault.slot) { clients.removeFirst() }
        try await fleet.add(.scanned("a"), deviceName: "phone")
        let pairing = Task { try await fleet.add(.scanned("a"), deviceName: "phone") }
        for await _ in started.stream {}
        try fleet.remove("a")
        release.continuation.finish()
        do {
            _ = try await pairing.value
            Issue.record("Restored removed gateway")
        } catch is CancellationError {}
        #expect(fleet.gatewayIDs.isEmpty)
    }

    private func until(_ ready: () -> Bool) async {
        while !ready() {
            await withCheckedContinuation { continuation in
                withObservationTracking {
                    _ = ready()
                } onChange: {
                    continuation.resume()
                }
            }
        }
    }
}

@MainActor
private final class Vault {
    var slots: [UUID: InMemoryCredentialStore] = [:]

    func slot(_ id: UUID) -> any CredentialStore {
        if let slot = slots[id] { return slot }
        let slot = InMemoryCredentialStore()
        slots[id] = slot
        return slot
    }
}

private actor FleetClient: RemoteClient {
    private let beforePair: @Sendable () async -> Void

    private let grant: StoredCredential?
    private(set) var connections: [StoredCredential] = []

    private let enableSharingOnReconnect: Bool

    func hostCapabilities() async -> Set<String> {
        enableSharingOnReconnect && connections.count > 1 ? ["mobile_fleet"] : []
    }

    init(grant: StoredCredential? = nil, enableSharingOnReconnect: Bool = false, beforePair: @escaping @Sendable () async -> Void = {}) {
        self.grant = grant
        self.enableSharingOnReconnect = enableSharingOnReconnect
        self.beforePair = beforePair
    }

    private var gateway = ""
    private var events: AsyncThrowingStream<[SessionSummary], any Error>.Continuation?

    func pair(_ request: PairingRequest, deviceName: String) async throws -> StoredCredential {
        await beforePair()
        if let grant { return grant }
        guard case let .scanned(id) = request, id != "bad" else { throw RemoteError.unauthorized }
        var grant = makeCredential(token: "secret")
        grant.host.gatewayID = id
        if id == "expired" { grant.host.expiresAt = .distantPast }
        return grant
    }

    func connect(using credential: StoredCredential) async throws -> ConnectionIdentity {
        connections.append(credential)
        gateway = credential.host.gatewayID
        if gateway == "sleep" {
            let stream = AsyncStream<Void>.makeStream()
            for await _ in stream.stream {}
            throw CancellationError()
        }
        return ConnectionIdentity(gatewayID: gateway, instanceID: "instance")
    }

    func disconnect() async { events?.finish() }

    func subscribeSessions() async throws -> AsyncThrowingStream<[SessionSummary], any Error> {
        let pair = AsyncThrowingStream<[SessionSummary], any Error>.makeStream()
        events = pair.continuation
        var row = makeSession("same")
        if gateway == "b" {
            row.lastActiveAt = Date(timeIntervalSince1970: 1)
            row.attention.pendingApprovals = 1
        }
        pair.continuation.yield([row])
        return pair.stream
    }

    func detach(_ session: SessionRef) async {}
    func refreshSessions() async throws { throw RemoteError.notConnected }
    func attach(_ session: SessionRef, resumeAfter: UInt64?) async throws -> SessionAttachment { throw RemoteError.notConnected }
    func getHistory(_ session: SessionRef, before cursor: HistoryCursor, limit: Int) async throws -> HistoryPage { throw RemoteError.notConnected }
    func getContent(
        _ contentID: String,
        in session: SessionRef,
        offset: UInt64,
        maxBytes: Int
    ) async throws -> ContentChunk { throw RemoteError.notConnected }
    func submit(_ text: String, to session: SessionRef, requestID: RequestID) async throws -> RequestReceipt { throw RemoteError.notConnected }
    func steer(_ text: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt { throw RemoteError.notConnected }
    func queue(_ text: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt { throw RemoteError.notConnected }
    func cancel(turnID: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt { throw RemoteError.notConnected }
    func answerQuestion(
        _ questionID: String,
        with answer: QuestionAnswer,
        in session: SessionRef,
        requestID: RequestID
    ) async throws -> RequestReceipt { throw RemoteError.notConnected }
    func resolveApproval(
        batchID: String,
        decision: ApprovalDecision,
        in session: SessionRef,
        requestID: RequestID
    ) async throws -> RequestReceipt { throw RemoteError.notConnected }
    func getRequestStatus(_ requestID: RequestID, in session: SessionRef) async throws -> RequestReceipt { throw RemoteError.notConnected }
}
