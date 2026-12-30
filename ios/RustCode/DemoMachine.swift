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

actor DemoMachine: RemoteClient {
    static let names = ["Studio", "MacBook", "Lab"]
    private var prepared = false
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
        if ProcessInfo.processInfo.arguments.contains("-demo-offline") { throw RemoteError.timeout }
        var identity = try await client.connect(using: credential)
        if !prepared {
            try await prepareApproval()
            prepared = true
        }
        identity.gatewayID = credential.host.gatewayID
        identity.hostName = credential.host.name
        return identity
    }

    private func prepareApproval() async throws {
        for try await sessions in try await client.subscribeSessions() {
            guard let thread = sessions.first(where: { $0.id == DemoRemoteClient.approvalSessionID })
            else { throw RemoteError.notConnected }
            if thread.attention.pendingApprovals > 0 {
                await client.detach(thread.ref)
                return
            }
            _ = try await client.attach(thread.ref, resumeAfter: nil)
        }
        throw RemoteError.connectionClosed
    }

    func createSession(directory: String?, requestID: RequestID) async throws -> SessionSummary {
        try await client.createSession(directory: directory, requestID: requestID)
    }

    func hostCapabilities() async -> Set<String> { await client.hostCapabilities() }

    func browseDirectories(path: String?) async throws -> DirectoryListing { try await client.browseDirectories(path: path) }

    func listSavedSessions(cursor: String?, limit: Int, query: String?) async throws -> SavedSessionPage {
        var page = try await client.listSavedSessions(cursor: cursor, limit: min(limit, 6), query: query)
        for index in page.sessions.indices {
            switch page.sessions[index].id {
            case "demo-saved-parser":
                page.sessions[index].flags.settled = true
            case "demo-saved-terminal":
                page.sessions[index].snoozedUntil = .now.addingTimeInterval(3600)
            case "demo-saved-app":
                page.sessions[index].sidebarFolder = "Security review"
                page.sessions[index].sidebarKey = "security"
            default: break
            }
        }
        return page
    }

    func resumeSession(_ sessionID: String, requestID: RequestID) async throws -> SessionSummary {
        try await client.resumeSession(sessionID, requestID: requestID)
    }

    func uploadImage(_ chunk: ImageUploadChunk, in session: SessionRef, requestID: RequestID) async throws -> ImageUploadProgress {
        try await client.uploadImage(chunk, in: session, requestID: requestID)
    }

    func setSessionSettings(model: String, reasoningEffort: String, in session: SessionRef, requestID: RequestID) async throws -> RequestReceipt {
        try await client.setSessionSettings(model: model, reasoningEffort: reasoningEffort, in: session, requestID: requestID)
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

    func getChanges(_ session: SessionRef) async throws -> SessionChanges {
        try await client.getChanges(session)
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
