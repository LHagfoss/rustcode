import CryptoKit
import Foundation
import Testing
@testable import RustCodeRemote

@Suite struct SealedDeflateTests {
    private let pin = "pOCSkrZRwni5dyxWn1-puxPZBrRqtoyd-dwrRAn4ogk"
    private let challenge = Data(repeating: 4, count: 32).gatewayText

    @Test func rawDeflateShrinksLargeFramesAndRejectsOversizedOrCorruptPayloads() throws {
        let large = Data(String(repeating: #"{"role":"assistant","text":"The quick brown fox jumps over the lazy dog."},"#, count: 80).utf8)
        let compressed = SealedFrameCompression.compressIfSmaller(large)
        #expect(compressed.first == SealedFrameCompression.deflateTag)
        #expect(compressed.count * 5 < large.count)
        #expect(try SealedFrameCompression.decompressIfTagged(compressed) == large)

        let small = Data(#"{"ok":true}"#.utf8)
        #expect(SealedFrameCompression.compressIfSmaller(small) == small)
        #expect(try SealedFrameCompression.decompressIfTagged(small) == small)

        #expect(throws: RemoteError.self) {
            _ = try SealedFrameCompression.decompressIfTagged(compressed, maxBytes: 128)
        }
        #expect(throws: RemoteError.self) {
            _ = try SealedFrameCompression.decompressIfTagged(Data([SealedFrameCompression.deflateTag]))
        }
        #expect(throws: RemoteError.self) {
            _ = try SealedFrameCompression.decompressIfTagged(Data([SealedFrameCompression.deflateTag, 0xFF, 0xFF, 0xFF]))
        }
    }

    @Test func sealedCipherCompressesPostAuthPayloadOnlyWhenEnabled() throws {
        let key = SymmetricKey(data: Data(repeating: 7, count: 32))
        var sender = GatewayCipher(key)
        var receiver = GatewayCipher(key)
        let payload = Data(String(repeating: #"{"type":"snapshot","line":"compressible payload text"},"#, count: 60).utf8)

        let plainSealed = try sender.seal(payload)
        #expect(plainSealed.count == payload.count + 16)
        #expect(try receiver.open(plainSealed) == payload)

        sender.compress = true
        receiver.compress = true
        let deflatedSealed = try sender.seal(payload)
        #expect(deflatedSealed.count * 5 < plainSealed.count)
        #expect(try receiver.open(deflatedSealed) == payload)
    }

    @Test func gatewaySessionNegotiatesSealedDeflateAndOmitsWireNames() async throws {
        let socket = ScriptedTransport()
        try await socket.connect(to: WireCodec().endpoint(for: .init(host: "localhost", port: 1234)).url, headers: [:])
        await socket.push(#"{"type":"sealed","message":"Xf7dO2vUf2-ijuFdlp1bsOpTd01Ii9r53xxuASSz7yKYbvLAF7SOElxKLK7G2ozc"}"#)
        var serverSend = GatewayCipher(SymmetricKey(data: try Data(gatewayText: "78HMXGgA2_OtIkvZv36BNbnRqZRWSIgTQ12wnmbFT18")))
        let describe = #"{"type":"described","protocol_version":1,"gateway_id":"gw","instance_id":"i","sealed_key":"\#(pin)","challenge":"\#(challenge)","capabilities":["key_auth","sealed","sealed_deflate"]}"#
        let auth = #"{"type":"authenticated","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone"}"#
        await socket.push(try serverSend.seal(Data(describe.utf8)).gatewayText)
        await socket.push(try serverSend.seal(Data(auth.utf8)).gatewayText)

        var session = try await GatewaySession.establish(
            socket: socket,
            gatewayID: "gw",
            pin: pin,
            ephemeral: .init(rawRepresentation: Data(repeating: 2, count: 32))
        )
        #expect(session.supportsDeflate)
        #expect(!session.outbound.compress)
        #expect(!session.inbound.compress)

        _ = try await session.authenticate(deviceID: "d", key: Data(repeating: 3, count: 32))
        #expect(session.outbound.compress)
        #expect(session.inbound.compress)

        var serverReceive = GatewayCipher(SymmetricKey(data: try Data(gatewayText: "tEa2US4UabLw-vTmwvb2hjVJK2ggSjTMHF08s9-6kB0")))
        let sent = await socket.sent
        try #require(sent.count == 3)
        _ = try serverReceive.open(Data(gatewayText: sent[1]))
        let authRequest = try JSONDecoder().decode(WireHandshakeRequest.self, from: try serverReceive.open(Data(gatewayText: sent[2])))
        guard case .authenticate(let payload) = authRequest else {
            Issue.record("Expected authenticate request")
            return
        }
        #expect(payload.wireNames == nil)
        #expect(payload.capabilities == ["sealed_deflate"])
    }

    @Test @MainActor func projectsAreCachedPerListingEpochUntilForced() async throws {
        let client = ProjectsCountingClient()
        let store = RemoteStore(
            client: client,
            credentials: InMemoryCredentialStore(makeCredential()),
            backoff: BackoffPolicy(maximumAttempts: 1),
            sleep: { _ in }
        )
        store.bootstrap()
        try #require(await waitUntil { store.connection == .connected })
        #expect(store.needsProjectsRefresh)

        _ = try await store.projects()
        #expect(await client.projectsCalls == 1)
        #expect(!store.needsProjectsRefresh)

        _ = try await store.projects()
        #expect(await client.projectsCalls == 1)

        _ = try await store.projects(forceRefresh: true)
        #expect(await client.projectsCalls == 2)

        await store.suspend()
    }
}

private actor ProjectsCountingClient: RemoteClient {
    var projectsCalls = 0
    private var sessionsContinuation: AsyncThrowingStream<[SessionSummary], any Error>.Continuation?

    func pair(_ request: PairingRequest, deviceName: String) async throws -> StoredCredential { makeCredential() }
    func connect(using credential: StoredCredential) async throws -> ConnectionIdentity {
        ConnectionIdentity(gatewayID: credential.host.gatewayID, instanceID: "inst-1")
    }
    func disconnect() async {
        sessionsContinuation?.finish()
        sessionsContinuation = nil
    }
    func subscribeSessions() async throws -> AsyncThrowingStream<[SessionSummary], any Error> {
        let (stream, continuation) = AsyncThrowingStream.makeStream(of: [SessionSummary].self)
        sessionsContinuation = continuation
        continuation.yield([])
        return stream
    }
    func refreshSessions() async throws {}
    func hostCapabilities() async -> Set<String> { ["projects"] }
    func projects() async throws -> WireProjects {
        projectsCalls += 1
        let json = #"{"projects":[{"path":"/repo","name":"repo","thread_count":1,"running":false,"needs_input":false}]}"#
        return try JSONDecoder().decode(WireProjects.self, from: Data(json.utf8))
    }
    func attach(_ session: SessionRef, resumeAfter: UInt64?) async throws -> SessionAttachment { fatalError() }
    func detach(_ session: SessionRef) async {}
    func getHistory(_ session: SessionRef, before cursor: HistoryCursor, limit: Int) async throws -> HistoryPage { fatalError() }
    func getContent(_ contentID: String, in session: SessionRef, offset: UInt64, maxBytes: Int) async throws -> ContentChunk { fatalError() }
    func submit(_ text: String, to session: SessionRef, requestID: RequestID) async throws -> RequestReceipt { fatalError() }
    func steer(_ text: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt { fatalError() }
    func queue(_ text: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt { fatalError() }
    func cancel(turnID: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt { fatalError() }
    func answerQuestion(_ questionID: String, with answer: QuestionAnswer, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt { fatalError() }
    func resolveApproval(batchID: String, decision: ApprovalDecision, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt { fatalError() }
    func getRequestStatus(_ requestID: RequestID, in session: SessionRef) async throws -> RequestReceipt { fatalError() }
}
