import Foundation
import RustCodeRemote

@MainActor
final class DemoCredentials {
    private var stores: [UUID: InMemoryCredentialStore] = [:]

    func store(for account: UUID) -> any CredentialStore {
        if let existing = stores[account] { return existing }
        let store = InMemoryCredentialStore()
        stores[account] = store
        return store
    }
}

struct DemoMachine: RemoteClient {
    static let names = ["Studio", "MacBook", "Lab"]
    private let client = DemoRemoteClient(pace: .zero)

    func pair(_ request: PairingRequest, deviceName: String) async throws -> StoredCredential {
        guard case .scanned(let name) = request, Self.names.contains(name) else {
            throw RemoteError.unauthorized
        }
        var grant = try await client.pair(request, deviceName: deviceName)
        grant.host.name = name
        grant.host.gatewayID = name
        return grant
    }

    func connect(using credential: StoredCredential) async throws -> ConnectionIdentity {
        var identity = try await client.connect(using: credential)
        identity.gatewayID = credential.host.gatewayID
        identity.hostName = credential.host.name
        return identity
    }

    func disconnect() async {
        await client.disconnect()
    }

    func subscribeSessions() async throws -> AsyncThrowingStream<[SessionSummary], any Error> {
        try await client.subscribeSessions()
    }

    func refreshSessions() async throws {
        try await client.refreshSessions()
    }

    func attach(_ session: SessionRef, resumeAfter: UInt64?) async throws -> SessionAttachment {
        try await client.attach(session, resumeAfter: resumeAfter)
    }

    func detach(_ session: SessionRef) async {
        await client.detach(session)
    }

    func getHistory(_ session: SessionRef, before cursor: HistoryCursor, limit: Int) async throws -> HistoryPage {
        try await client.getHistory(session, before: cursor, limit: limit)
    }

    func getContent(
        _ contentID: String,
        in session: SessionRef,
        offset: UInt64,
        maxBytes: Int
    ) async throws -> ContentChunk {
        try await client.getContent(contentID, in: session, offset: offset, maxBytes: maxBytes)
    }

    func cancelQuestion(_ questionID: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt {
        try await client.cancelQuestion(questionID, in: session, requestID: requestID)
    }

    func submit(_ text: String, to session: SessionRef, requestID: RequestID) async throws -> RequestReceipt {
        try await client.submit(text, to: session, requestID: requestID)
    }

    func steer(_ text: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt {
        try await client.steer(text, in: session, requestID: requestID)
    }

    func queue(_ text: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt {
        try await client.queue(text, in: session, requestID: requestID)
    }

    func cancel(turnID: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt {
        try await client.cancel(turnID: turnID, in: session, requestID: requestID)
    }

    func answerQuestion(
        _ questionID: String,
        with answer: QuestionAnswer,
        in session: SessionRef,
        requestID: RequestID
    ) async throws -> RequestReceipt {
        try await client.answerQuestion(questionID, with: answer, in: session, requestID: requestID)
    }

    func resolveApproval(
        batchID: String,
        decision: ApprovalDecision,
        in session: SessionRef,
        requestID: RequestID
    ) async throws -> RequestReceipt {
        try await client.resolveApproval(batchID: batchID, decision: decision, in: session, requestID: requestID)
    }

    func getRequestStatus(_ requestID: RequestID, in session: SessionRef) async throws -> RequestReceipt {
        try await client.getRequestStatus(requestID, in: session)
    }
}
