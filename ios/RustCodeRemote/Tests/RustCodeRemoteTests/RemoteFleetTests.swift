import Foundation
import Observation
import Testing
@testable import RustCodeRemote

@MainActor
struct RemoteFleetTests {
    private let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)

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

    init(grant: StoredCredential? = nil, beforePair: @escaping @Sendable () async -> Void = {}) {
        self.grant = grant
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
