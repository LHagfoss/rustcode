import Foundation
import Observation

public struct ConnectMachine: Decodable, Identifiable, Sendable {
    public let gatewayId: String
    public let name: String
    public let online: Bool
    public var id: String { gatewayId }
}

struct ConnectRoster: Decodable {
    let login: String
    let machines: [ConnectMachine]
}

struct DeviceLogin: Decodable {
    let deviceCode: String
    let userCode: String
    let verificationUri: String
    let expiresIn: Int
    let interval: Int
}

struct DeviceToken: Decodable {
    let pending: Bool?
    let interval: Int?
    let token: String?
}

enum ConnectFailure: Error {
    case unauthorized, unavailable, expired
}

protocol ConnectProvider: Sendable {
    func post(_ request: URLRequest) async throws -> (Data, Int)
}

private struct ConnectHTTP: ConnectProvider {
    func post(_ request: URLRequest) async throws -> (Data, Int) {
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.data(for: request, delegate: RejectRedirects())
        return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
    }
}

@MainActor
protocol ConnectVault {
    func load() throws -> String?
    func save(_ token: String) throws
    func delete() throws
}

private struct SessionVault: ConnectVault {
    let item = KeychainCredentialStore(service: "com.lhagfoss.rustcode.connect", account: "session")

    func load() throws -> String? {
        try item.loadData().flatMap { String(data: $0, encoding: .utf8) }
    }

    func save(_ token: String) throws { try item.saveData(Data(token.utf8)) }
    func delete() throws { try item.delete() }
}

@MainActor @Observable
public final class ConnectAccount {
    public private(set) var login: String?
    public private(set) var machines: [ConnectMachine] = []
    public private(set) var userCode: String?
    public private(set) var message: String?
    public private(set) var busy = false
    public private(set) var signedIn = false
    public let verificationURL = URL(string: "https://github.com/login/device")!

    private let provider: any ConnectProvider
    private let vault: any ConnectVault
    private let wait: @MainActor (Int) async throws -> Void

    public convenience init() {
        self.init(provider: ConnectHTTP(), vault: SessionVault()) { seconds in
            try await Task.sleep(for: .seconds(seconds))
        }
    }

    init(provider: any ConnectProvider, vault: any ConnectVault, wait: @escaping @MainActor (Int) async throws -> Void) {
        self.provider = provider
        self.vault = vault
        self.wait = wait
    }

    private func post<T: Decodable>(_ path: String, token: String? = nil, body: [String: String] = [:]) async throws -> T {
        var request = URLRequest(url: URL(string: "https://connect.rustcode.download/v2/" + path)!)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
        request.httpBody = try JSONEncoder().encode(body)
        let (data, status) = try await provider.post(request)
        if status == 401, token != nil { throw ConnectFailure.unauthorized }
        guard (200..<300).contains(status) else { throw ConnectFailure.unavailable }
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(T.self, from: data)
    }

    private func authorize() async throws -> String {
        let device: DeviceLogin = try await post("login")
        guard device.verificationUri == verificationURL.absoluteString,
              !device.userCode.isEmpty, !device.deviceCode.isEmpty,
              (1...3600).contains(device.expiresIn) else { throw ConnectFailure.unavailable }
        let deadline = ContinuousClock.now + .seconds(device.expiresIn)
        userCode = device.userCode
        defer { userCode = nil }
        var interval = device.interval
        while (1...device.expiresIn).contains(interval) {
            try await wait(interval)
            try Task.checkCancellation()
            guard ContinuousClock.now < deadline else { break }
            let result: DeviceToken = try await post("token", body: ["device_code": device.deviceCode])
            try Task.checkCancellation()
            if result.pending == true {
                interval = result.interval ?? interval
            } else if let token = result.token, !token.isEmpty {
                return token
            } else {
                throw ConnectFailure.unavailable
            }
        }
        throw ConnectFailure.expired
    }

    public func refresh(signIn: Bool = false) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        message = nil
        machines = []
        login = nil
        do {
            var stored = try vault.load()
            signedIn = stored != nil
            if signIn && stored == nil {
                let token = try await authorize()
                try vault.save(token)
                stored = token
                signedIn = true
            }
            guard let stored else { return }
            let roster: ConnectRoster = try await post("machines", token: stored)
            guard Set(roster.machines.map(\.id)).count == roster.machines.count else {
                throw ConnectFailure.unavailable
            }
            login = roster.login
            machines = roster.machines
        } catch ConnectFailure.unauthorized {
            clearSession(message: "Session expired. Sign in again.")
        } catch ConnectFailure.expired {
            message = "Code expired. Sign in again."
        } catch {
            if !Task.isCancelled { message = "Couldn’t load Connect. Unlock your device and try again." }
        }
    }

    public func logout() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        struct Reply: Decodable { let ok: Bool }
        do {
            if let token = try vault.load() {
                let reply: Reply = try await post("logout", token: token)
                guard reply.ok else { throw ConnectFailure.unavailable }
            }
            clearSession(message: nil)
        } catch ConnectFailure.unauthorized {
            clearSession(message: nil)
        } catch {
            clearSession(message: "Signed out locally. Couldn’t confirm server revocation.")
        }
    }

    private func clearSession(message: String?) {
        machines = []
        login = nil
        do {
            try vault.delete()
            signedIn = false
            self.message = message
        } catch {
            self.message = "Unlock your device and try signing out again."
        }
    }
}
