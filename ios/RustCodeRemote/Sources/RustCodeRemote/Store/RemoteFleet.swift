import Foundation
import Observation
import Synchronization

public struct FleetThread: Identifiable, Hashable, Sendable {
    public struct ID: Hashable, Sendable {
        public let gatewayID: String
        public let session: SessionRef
    }

    public let id: ID
    public let host: PairedHost
    public let summary: SessionSummary
}

@MainActor
@Observable
public final class RemoteFleet {
    public enum Failure: Error {
        case duplicateGateway
        case invalidIndex
        case suspended
    }

    private let indexURL: URL
    private let makeClient: @MainActor () -> any RemoteClient
    private let credentials: @MainActor (UUID) -> any CredentialStore
    private var accounts: [String: UUID]
    private var stores: [String: RemoteStore] = [:]
    private var slots: [String: FleetCredentials] = [:]
    private var suspended = false
    private var generation = UUID()

    public init(
        indexURL: URL,
        credentials: @escaping @MainActor (UUID) -> any CredentialStore = {
            KeychainCredentialStore(account: "fleet-" + $0.uuidString)
        },
        makeClient: @escaping @MainActor () -> any RemoteClient
    ) throws {
        self.indexURL = indexURL
        self.credentials = credentials
        self.makeClient = makeClient
        if FileManager.default.fileExists(atPath: indexURL.path) {
            let saved = try JSONDecoder().decode([String: UUID].self, from: Data(contentsOf: indexURL))
            guard Set(saved.values).count == saved.count, !saved.keys.contains(where: { $0.isEmpty || $0.contains("/") }) else {
                throw Failure.invalidIndex
            }
            accounts = saved
        } else {
            accounts = [:]
        }
        for (id, account) in accounts {
            install(id, account: account, client: makeClient())
        }
    }

    private var routed: [String: HubMember] = [:]
    private var fresh = Set<String>()
    private var hubs: [String: String] = [:]
    public var gatewayIDs: [String] { accounts.keys.sorted() + routed.keys.sorted() }
    public func member(_ id: String) -> HubMember? { routed[id] }
    public func hub(_ id: String) -> String? { hubs[id] }

    func reconcile(_ members: [HubMember], hub: String) {
        guard !suspended, let slot = slots[hub] else { return }
        fresh.insert(hub)
        let retained = Set(members.map { hub + "/" + $0.id })
        discardMembers(of: hub, keeping: retained)
        for member in members {
            let id = hub + "/" + member.id
            let previous = routed[id]
            routed[id] = member
            hubs[id] = hub
            if !member.online {
                if let store = stores[id], previous?.online == true {
                    Task { if routed[id]?.online == false { await store.suspend() } }
                }
            } else if let store = stores[id] {
                if previous?.online != true || store.connection == .suspended {
                    store.resume()
                    if store.canRetry { store.retryNow() }
                }
            } else if var grant = try? slot.load() {
                grant.routingHub = hub
                grant.routingMember = member.id
                grant.host.gatewayID = id
                grant.host.name = member.name
                let store = RemoteStore(client: makeClient(), credentials: InMemoryCredentialStore(grant))
                stores[id] = store
                store.bootstrap()
            }
        }
    }

    private func available(_ id: String) -> Bool {
        guard let hub = hubs[id] else { return true }
        return fresh.contains(hub) && routed[id]?.online == true && stores[hub]?.connection == .connected
    }

    public func connectedStore(_ id: String) -> RemoteStore? {
        guard available(id), let store = stores[id], store.connection == .connected, store.host?.gatewayID == id else { return nil }
        return store
    }

    public func connectionState(_ id: String) -> ConnectionState {
        if let hub = hubs[id], !fresh.contains(hub) || stores[hub]?.connection != .connected {
            return .offline(reason: "Hub disconnected. Reconnect it to refresh this machine.")
        }
        if routed[id]?.online == false { return .offline(reason: "Wake the machine and reconnect its hub link.") }
        return stores[id]?.connection ?? .unpaired
    }

    public func store(for gatewayID: String) -> RemoteStore? { stores[gatewayID] }

    public var threads: [FleetThread] {
        var result: [FleetThread] = []
        for (id, store) in stores {
            guard available(id), store.connection == .connected, let host = store.host, host.gatewayID == id else { continue }
            for summary in store.sessions {
                result.append(FleetThread(id: .init(gatewayID: id, session: summary.ref), host: host, summary: summary))
            }
        }
        return result.sorted {
            let lhs = $0.summary.lastActiveAt ?? .distantPast
            let rhs = $1.summary.lastActiveAt ?? .distantPast
            if lhs != rhs { return lhs > rhs }
            return ($0.id.gatewayID, $0.summary.id, $0.id.session.registrationEpoch)
                < ($1.id.gatewayID, $1.summary.id, $1.id.session.registrationEpoch)
        }
    }

    public var needsYou: [FleetThread] {
        threads.filter { !$0.summary.attention.isEmpty || $0.summary.activity == .waitingForUser }
    }

    public func owner(of id: FleetThread.ID) -> RemoteStore? {
        guard available(id.gatewayID), let store = stores[id.gatewayID], store.host?.gatewayID == id.gatewayID,
              store.connection == .connected, store.sessions.contains(where: { $0.ref == id.session })
        else { return nil }
        return store
    }

    @discardableResult
    public func add(_ request: PairingRequest, deviceName: String) async throws -> String {
        guard !suspended else { throw Failure.suspended }
        let attempt = generation
        let previous = accounts
        let client = makeClient()
        do {
            let grant = try await client.pair(request, deviceName: deviceName)
            try Task.checkCancellation()
            guard generation == attempt else { throw CancellationError() }
            let id = grant.host.gatewayID
            guard !id.contains("/"), grant.routingHub == nil, grant.routingMember == nil, grant.hasCompleteAuthentication else { throw RemoteError.unauthorized }
            if let expiry = grant.host.expiresAt, expiry <= Date() { throw RemoteError.linkExpired }
            if let store = stores[id], store.connection != .unauthorized && store.connection != .unpaired {
                throw Failure.duplicateGateway
            }
            guard previous[id] == accounts[id] else { throw CancellationError() }
            let account = UUID()
            let storage = credentials(account)
            try storage.save(grant)
            var next = accounts
            next[id] = account
            do {
                try slots[id]?.retire()
                try persist(next)
            } catch {
                try storage.delete()
                throw error
            }
            install(id, account: account, client: client)
            return id
        } catch {
            await client.disconnect()
            throw error
        }
    }

    public func remove(_ gatewayID: String) throws {
        guard accounts[gatewayID] != nil else { return }
        let previous = accounts
        try persist(accounts.filter { $0.key != gatewayID })
        do {
            try slots[gatewayID]?.retire()
        } catch {
            try persist(previous)
            throw error
        }
        discardMembers(of: gatewayID)
        fresh.remove(gatewayID)
        slots[gatewayID] = nil
        if let store = stores.removeValue(forKey: gatewayID) {
            store.cancelProbe()
            Task { await store.suspend() }
        }
    }

    public func retry(_ gatewayID: String) {
        guard !suspended, available(gatewayID), let store = stores[gatewayID] else { return }
        if store.connection == .unpaired { store.bootstrap() }
        else { store.retryNow() }
    }

    public func networkPathChanged(prefersLAN: Bool) {
        guard !suspended else { return }
        for store in stores.values { store.networkPathChanged(prefersLAN: prefersLAN) }
    }

    public func suspend() {
        fresh.removeAll()
        suspended = true
        generation = UUID()
        for store in stores.values {
            store.cancelProbe()
            Task {
                guard suspended else { return }
                await store.suspend()
            }
        }
    }

    public func resume() {
        suspended = false
        for (id, store) in stores where available(id) { store.resume() }
    }

    private func persist(_ next: [String: UUID]) throws {
        try JSONEncoder().encode(next).write(to: indexURL, options: .atomic)
        accounts = next
    }

    private func discardMembers(of hub: String, keeping retained: Set<String> = []) {
        for id in hubs.keys.filter({ hubs[$0] == hub && !retained.contains($0) }) {
            hubs[id] = nil
            routed[id] = nil
            if let store = stores.removeValue(forKey: id) {
                store.cancelProbe()
                Task { await store.suspend() }
            }
        }
    }

    private func install(_ id: String, account: UUID, client: any RemoteClient) {
        let storage = FleetCredentials(id: id, base: credentials(account))
        let store = RemoteStore(client: client, credentials: storage)
        discardMembers(of: id)
        fresh.remove(id)
        store.fleetUpdate = { [weak self, weak store] members in
            guard let self, self.stores[id] === store else { return }
            if let members { self.reconcile(members, hub: id) }
            else { self.fresh.remove(id) }
        }
        slots[id] = storage
        stores[id] = store
        store.bootstrap()
    }
}

private final class FleetCredentials: CredentialStore {
    let id: String
    let base: any CredentialStore

    private let retired = Mutex(false)

    init(id: String, base: any CredentialStore) {
        self.id = id
        self.base = base
    }

    func retire() throws {
        try retired.withLock {
            try base.delete()
            $0 = true
        }
    }

    func load() throws -> StoredCredential? {
        guard let grant = try base.load() else { return nil }
        guard grant.host.gatewayID == id else { throw RemoteError.hostIdentityChanged }
        guard !id.contains("/"), grant.routingHub == nil, grant.routingMember == nil, grant.hasCompleteAuthentication else { throw RemoteError.unauthorized }
        if let expiry = grant.host.expiresAt, expiry <= Date() { throw RemoteError.linkExpired }
        return grant
    }

    func save(_ credential: StoredCredential) throws {
        guard credential.host.gatewayID == id else { throw RemoteError.hostIdentityChanged }
        guard credential.routingHub == nil, credential.routingMember == nil, credential.hasCompleteAuthentication else { throw RemoteError.unauthorized }
        try retired.withLock {
            guard !$0 else { throw CancellationError() }
            try base.save(credential)
        }
    }

    func delete() throws { try base.delete() }
}
