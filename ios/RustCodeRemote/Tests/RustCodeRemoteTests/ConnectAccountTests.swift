import Foundation
import Testing
@testable import RustCodeRemote

private actor StubConnect: ConnectProvider {
    private var replies: [(Int, String)]
    private(set) var requests: [URLRequest] = []

    init(_ replies: [(Int, String)]) { self.replies = replies }

    func post(_ request: URLRequest) async throws -> (Data, Int) {
        requests.append(request)
        guard !replies.isEmpty else { throw ConnectFailure.unavailable }
        let (status, json) = replies.removeFirst()
        return (Data(json.utf8), status)
    }
}

@MainActor private final class MemoryVault: ConnectVault {
    var token: String?
    func load() throws -> String? { token }
    func save(_ token: String) throws { self.token = token }
    func delete() throws { token = nil }
}

@MainActor @Suite struct ConnectAccountTests {
    private let challenge = #"{"device_code":"private","user_code":"AB-CD","verification_uri":"https://github.com/login/device","expires_in":900,"interval":5}"#

    @Test func optionalSignInPollsAndRestoresOnlySession() async throws {
        let provider = StubConnect([
            (200, challenge),
            (200, #"{"pending":true,"interval":8}"#),
            (200, #"{"token":"session","login":"dev"}"#),
            (200, #"{"login":"dev","machines":[{"gateway_id":"abc","public_key":"key","name":"Mac","online":false}]}"#),
            (200, #"{"login":"dev","machines":[]}"#),
            (200, #"{"ok":true}"#),
        ])
        let vault = MemoryVault()
        var waits: [Int] = []
        let account = ConnectAccount(provider: provider, vault: vault) { waits.append($0) }
        await account.refresh()
        let initialRequests = await provider.requests
        #expect(initialRequests.isEmpty)
        await account.refresh(signIn: true)
        #expect(waits == [5, 8])
        #expect(account.userCode == nil)
        #expect(account.login == "dev")
        #expect(account.machines.map(\.id) == ["abc"])
        #expect(account.machines.first?.online == false)
        #expect(vault.token == "session")
        let restored = ConnectAccount(provider: provider, vault: vault) { _ in Issue.record("Unexpected poll") }
        await restored.refresh()
        #expect(restored.login == "dev")
        await restored.logout()
        #expect(vault.token == nil)
        #expect(!restored.signedIn)
        #expect(restored.message == nil)
        let requests = await provider.requests
        let paths = ["login", "token", "token", "machines", "machines", "logout"]
        #expect(requests.count == paths.count)
        for (request, path) in zip(requests, paths) {
            #expect(request.url?.absoluteString == "https://connect.rustcode.download/v2/" + path)
            #expect(request.httpMethod == "POST")
            let auth = request.value(forHTTPHeaderField: "Authorization")
            #expect(auth == (path == "machines" || path == "logout" ? "Bearer session" : nil))
            let data = try #require(request.httpBody)
            let body = try JSONDecoder().decode([String: String].self, from: data)
            #expect(body == (path == "token" ? ["device_code": "private"] : [:]))
        }
    }

    @Test func rejectsUnexpectedVerificationSiteAndRedactsErrors() async {
        let provider = StubConnect([
            (200, challenge.replacingOccurrences(of: "github.com", with: "example.org")),
            (503, #"{"error":"private"}"#),
        ])
        let vault = MemoryVault()
        let account = ConnectAccount(provider: provider, vault: vault) { _ in Issue.record("Unexpected poll") }
        for _ in 0..<2 {
            await account.refresh(signIn: true)
            #expect(account.userCode == nil)
            #expect(account.message?.contains("private") == false)
            #expect(!account.signedIn)
        }
    }

    @Test func clearsExpiredSessionAndReportsOfflineLogout() async {
        let vault = MemoryVault()
        let provider = StubConnect([(401, "{}"), (503, "{}")])
        let account = ConnectAccount(provider: provider, vault: vault) { _ in }
        vault.token = "expired"
        await account.refresh()
        #expect(vault.token == nil)
        #expect(!account.signedIn)
        vault.token = "session"
        await account.logout()
        #expect(vault.token == nil)
        #expect(account.message?.contains("locally") == true)
    }
}
