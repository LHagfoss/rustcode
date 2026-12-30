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
    private var prefersLAN: Bool?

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
        if let data = try? Data(contentsOf: indexURL.appendingPathExtension("entry")),
           let selected = try? JSONDecoder().decode(UUID.self, from: data) {
            preferredEntry = accounts.first(where: { $0.value == selected })?.key
        }
        for (id, account) in accounts {
            install(id, account: account, client: makeClient())
        }
    }

    private var rosters: [String: [HubMember]] = [:]
    private var fresh = Set<String>()
    private var destinations: [String: String] = [:]
    private var trusted: [String: [String: String]] = [:]
    private var routed: [String: RemoteStore] = [:]
    private var hubs: [String: String] = [:]
    private var failed: [String: Set<String>] = [:]
    public private(set) var preferredEntry: String?
    public var entries: [String] { accounts.keys.sorted() }
    public var gatewayIDs: [String] { entries + destinations.keys.filter { accounts[$0] == nil }.sorted() }
    public func hub(_ id: String) -> String? { hubs[id] }

    public func prefer(_ entry: String?) throws {
        if let entry, accounts[entry] == nil { throw Failure.invalidIndex }
        let account = entry.flatMap { accounts[$0] }
        try JSONEncoder().encode(account).write(to: indexURL.appendingPathExtension("entry"), options: .atomic)
        preferredEntry = entry
        failed.removeAll()
        refresh()
    }

    public func routes(to id: String) -> [String] {
        guard let member = destinations[id] else { return [] }
        return entries.filter { entry in rosters[entry]?.contains { $0.id == member } == true }
    }

    public func isPrimary(_ entry: String, for id: String) -> Bool {
        id == entry + "/" + (destinations[id] ?? "")
    }

    public func isTrusted(_ entry: String, for id: String) -> Bool {
        guard let member = destinations[id] else { return false }
        return isPrimary(entry, for: id) || trusted[entry]?[member] == id
    }

    public func trust(_ entry: String, for id: String, enabled: Bool) throws {
        guard let member = destinations[id], let slot = slots[entry], routes(to: id).contains(entry),
              !isPrimary(entry, for: id) else { throw Failure.invalidIndex }
        var approved = trusted[entry] ?? [:]
        approved[member] = enabled ? id : nil
        try slot.setRoutes(approved)
        trusted[entry] = approved
        failed[id] = nil
        refresh()
    }

    private func live(_ entry: String, _ member: String) -> Bool {
        fresh.contains(entry) && stores[entry]?.connection == .connected &&
            rosters[entry]?.contains { $0.id == member && $0.online } == true
    }

    public func member(_ id: String) -> HubMember? {
        guard let target = destinations[id], accounts[id] == nil || hubs[id] != nil,
              let source = hubs[id] ?? routes(to: id).first(where: { isTrusted($0, for: id) }),
              let row = rosters[source]?.first(where: { $0.id == target }) else { return nil }
        return HubMember(id: target, name: row.name, online: live(source, target), seen: row.seen)
    }

    func reconcile(_ members: [HubMember], hub: String) {
        guard !suspended, slots[hub] != nil else { return }
        let previous = fresh.contains(hub) ? rosters[hub] ?? [] : []
        fresh.insert(hub)
        rosters[hub] = members
        for row in members where row.online && !previous.contains(where: { $0.id == row.id && $0.online }) {
            for id in destinations.keys where destinations[id] == row.id { failed[id]?.remove(hub) }
        }
        refresh()
    }

    private func refresh() {
        guard !suspended else { return }
        let targets = Set(rosters.values.flatMap { $0.map(\.id) })
        for (id, target) in destinations where !targets.contains(target) || (accounts[target] != nil && id != target) {
            retireRoute(id)
            destinations[id] = nil
            failed[id] = nil
        }
        for target in targets.sorted() {
            let saved = entries.compactMap { trusted[$0]?[target] }.first { $0.hasSuffix("/" + target) }
            guard let source = entries.first(where: { entry in rosters[entry]?.contains { $0.id == target } == true }) else { continue }
            let id = accounts[target] != nil ? target :
                destinations.first(where: { $0.value == target })?.key ?? saved ?? (source + "/" + target)
            destinations[id] = target
            choose(id, target: target)
        }
    }

    private func choose(_ id: String, target: String) {
        let options = routes(to: id).filter { isTrusted($0, for: id) && live($0, target) }
        let candidates = options.filter { failed[id]?.contains($0) != true }
        let preferred = preferredEntry.flatMap { candidates.contains($0) ? $0 : nil }
        if accounts[id] != nil {
            switch stores[id]?.connection {
            case .connected, .connecting:
                if preferred == nil && (stores[id]?.connection == .connected || hubs[id] == nil) { retireRoute(id); return }
            case .unauthorized, .unpaired:
                retireRoute(id)
                return
            default: break
            }
        }
        if let source = hubs[id], !isTrusted(source, for: id) { retireRoute(id) }
        let current = hubs[id]
        let next = preferred ?? current.flatMap { candidates.contains($0) ? $0 : nil } ?? candidates.first
        guard let entry = next else {
            if let current, options.contains(current) { return }
            if let store = routed[id] {
                Task { [weak self] in
                    guard let self, self.routed[id] === store, !self.available(id) else { return }
                    await store.suspend()
                }
            }
            return
        }
        if entry == current, let store = routed[id], store.connection != .unauthorized {
            store.resume()
            return
        }
        guard var grant = try? slots[entry]?.load(),
              let row = rosters[entry]?.first(where: { $0.id == target }) else { return }
        retireRoute(id)
        grant.routingHub = entry
        grant.routingMember = target
        grant.host.gatewayID = id
        grant.host.name = row.name
        let store = RemoteStore(client: makeClient(), credentials: InMemoryCredentialStore(grant))
        if let prefersLAN { store.setNetworkPreference(prefersLAN: prefersLAN) }
        hubs[id] = entry
        routed[id] = store
        store.routeChanged = { [weak self, weak store] in
            Task { [weak self, weak store] in
                guard let self, let store, self.routed[id] === store else { return }
                if store.canRetry || store.connection == .unauthorized {
                    self.failed[id, default: []].insert(entry)
                    self.refresh()
                } else if store.connection == .connected {
                    self.failed[id]?.remove(entry)
                }
            }
        }
        store.bootstrap()
    }

    private func retireRoute(_ id: String) {
        hubs[id] = nil
        if let store = routed.removeValue(forKey: id) {
            store.routeChanged = nil
            store.cancelProbe()
            Task { await store.suspend() }
        }
    }

    private func available(_ id: String) -> Bool {
        guard !suspended else { return false }
        guard let target = destinations[id], let entry = hubs[id] else { return true }
        return isTrusted(entry, for: id) && live(entry, target)
    }

    public func connectedStore(_ id: String) -> RemoteStore? {
        guard available(id), let store = store(for: id), store.connection == .connected, store.host?.gatewayID == id else { return nil }
        return store
    }

    public func connectionState(_ id: String) -> ConnectionState {
        if suspended { return .suspended }
        if !available(id) || (stores[id] == nil && routed[id] == nil) {
            return .offline(reason: "No authorized route is online. Check the machine and its paired entries.")
        }
        return store(for: id)?.connection ?? .unpaired
    }

    public func store(for gatewayID: String) -> RemoteStore? { routed[gatewayID] ?? stores[gatewayID] }
    public func entryName(_ id: String) -> String { stores[id]?.host?.name ?? id }

    public var threads: [FleetThread] {
        var result: [FleetThread] = []
        for id in gatewayIDs {
            guard let store = store(for: id), available(id), store.connection == .connected, let host = store.host, host.gatewayID == id else { continue }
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
        guard available(id.gatewayID), let store = store(for: id.gatewayID), store.host?.gatewayID == id.gatewayID,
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
        rosters[gatewayID] = nil
        trusted[gatewayID] = nil
        if preferredEntry == gatewayID { preferredEntry = nil }
        retireRoute(gatewayID)
        fresh.remove(gatewayID)
        slots[gatewayID] = nil
        if let store = stores.removeValue(forKey: gatewayID) {
            store.cancelProbe()
            Task { await store.suspend() }
        }
        refresh()
    }

    public func needsRosterReconnect(_ entry: String) -> Bool {
        guard !suspended, let store = stores[entry], store.connection == .connected else { return false }
        return !store.hostCapabilities.contains("mobile_fleet")
    }

    public func reconnectForRoster(_ entry: String) async {
        guard needsRosterReconnect(entry), let store = stores[entry] else { return }
        await store.suspend()
        guard !suspended, stores[entry] === store else { return }
        store.resume()
    }

    public func retry(_ gatewayID: String) {
        failed[gatewayID] = nil
        refresh()
        guard !suspended, available(gatewayID), let store = store(for: gatewayID) else { return }
        if store.connection == .unpaired { store.bootstrap() }
        else { store.retryNow() }
    }

    public func networkPathChanged(prefersLAN: Bool) {
        self.prefersLAN = prefersLAN
        guard !suspended else { return }
        for store in Array(stores.values) + Array(routed.values) { store.networkPathChanged(prefersLAN: prefersLAN) }
    }

    public func verifyConnections() {
        guard !suspended else { return }
        for store in Array(stores.values) + Array(routed.values) { store.verifyConnection() }
    }

    public func suspend() {
        fresh.removeAll()
        suspended = true
        generation = UUID()
        for store in Array(stores.values) + Array(routed.values) {
            store.cancelProbe()
            Task {
                guard suspended else { return }
                await store.suspend()
            }
        }
    }

    public func resume() {
        suspended = false
        for store in stores.values { store.resume() }
        refresh()
    }

    private func persist(_ next: [String: UUID]) throws {
        try JSONEncoder().encode(next).write(to: indexURL, options: .atomic)
        accounts = next
    }

    private func install(_ id: String, account: UUID, client: any RemoteClient) {
        let storage = FleetCredentials(id: id, base: credentials(account))
        let store = RemoteStore(client: client, credentials: storage)
        if let prefersLAN { store.setNetworkPreference(prefersLAN: prefersLAN) }
        rosters[id] = nil
        trusted[id] = (try? storage.load())?.trustedRoutes
        store.routeChanged = { [weak self] in
            Task { [weak self] in self?.refresh() }
        }
        fresh.remove(id)
        store.fleetUpdate = { [weak self, weak store] members in
            guard let self, self.stores[id] === store else { return }
            if let members { self.reconcile(members, hub: id) }
            else { self.fresh.remove(id); self.refresh() }
        }
        slots[id] = storage
        stores[id] = store
        store.bootstrap()
        refresh()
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
            var updated = credential
            updated.trustedRoutes = try base.load()?.trustedRoutes
            try base.save(updated)
        }
    }

    func setRoutes(_ routes: [String: String]) throws {
        try retired.withLock {
            guard !$0, var grant = try load() else { throw CancellationError() }
            grant.trustedRoutes = routes
            try base.save(grant)
        }
    }

    func delete() throws { try base.delete() }
}
