import Foundation
import Observation

public enum ConnectionState: Sendable, Equatable {
    case unpaired
    case connecting
    case connected
    /// The last attempt failed; another one starts after `delay`.
    case waitingToRetry(attempt: Int, delay: Duration, reason: String)
    /// Automatic retries are used up, or retrying cannot help. Waits for a manual retry.
    case offline(reason: String)
    /// The app is in the background; the socket is closed on purpose.
    case suspended
    /// The host revoked this device. Cleared only by pairing again.
    case unauthorized
}

public enum PairingStatus: Sendable, Equatable {
    case idle
    case pairing
    case failed(String)
}

public enum SendMode: Sendable, Equatable {
    /// Submit when idle, queue while a turn is running.
    case automatic
    case steer
    case queue
}

/// The app's single source of truth for everything remote. Views read it and call its
/// methods; it never exposes the client, the transport or anything wire-shaped.
@MainActor
@Observable
public final class RemoteStore {
    @ObservationIgnored var routeChanged: (() -> Void)?
    public private(set) var connection: ConnectionState = .unpaired {
        didSet { if oldValue != connection { routeChanged?() } }
    }
    public private(set) var pairing: PairingStatus = .idle
    public private(set) var host: PairedHost?
    public private(set) var isDemo = false

    @ObservationIgnored var fleetUpdate: (([HubMember]?) -> Void)?
    public private(set) var sessions: [SessionSummary] = []
    public private(set) var selectedSessionID: String?
    /// Snapshot of the selected session, kept current by applying its updates.
    public private(set) var attached: SessionSnapshot?
    /// Why the selected session could not be opened. It keeps the selection (and so the
    /// draft); `retryAttachment` tries again.
    public private(set) var attachFailure: SessionLoadFailure?
    /// Attempts to open the selected session since it was selected, for diagnostics.
    @ObservationIgnored private var attachAttempt = 0
    public private(set) var chatFeedback: ChatFeedback?
    public private(set) var isLoadingHistory = false
    public private(set) var isCreatingSession = false
    public private(set) var isUploadingImages = false
    public var supportsImageUpload: Bool { attached?.capabilities.contains("upload_image") == true }
    private var hostGeneration: UInt64 = 0
    /// Optional host-wide operations the host offers, as it listed them with its sessions.
    public private(set) var hostCapabilities: Set<String> = []
    /// True when the host can list every saved session and reopen one.
    public var supportsSavedSessions: Bool { hostCapabilities.contains(HostCapability.savedSessions) }
    /// True when the host reads an attached session's changes for review.
    public var supportsSessionChanges: Bool { hostCapabilities.contains(HostCapability.sessionChanges) }
    /// The attached session's changes as last read, for review (#2650).
    public private(set) var changes: ChangesState = .idle

    public enum ChangesState: Equatable, Sendable {
        case idle
        case loading
        /// `session` is the session they were read for.
        case loaded(SessionChanges, session: String)
        case failed(String)
    }
    /// Saved sessions loaded so far for `savedSessionsQuery`, newest first.
    public private(set) var savedSessions: [SavedSession] = [] {
        didSet {
            if savedSessionsQuery.isEmpty { history = savedSessions }
            indexHistory()
        }
    }
    private var sidebarSessions: [SavedSession] = [] {
        didSet { indexHistory() }
    }

    private func indexHistory() {
        savedByID = Dictionary(sidebarSessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        for item in history { savedByID[item.id] = item }
        if !savedSessionsQuery.isEmpty {
            for item in savedSessions { savedByID[item.id] = item }
        }
    }

    public private(set) var listingEpoch = 0
    public private(set) var isReceivingSavedUpdates = false
    @ObservationIgnored private var projectsLoadedEpoch: Int?
    @ObservationIgnored private var cachedProjects: WireProjects?
    @ObservationIgnored private var savedSessionsLoadedEpoch: Int?
    public var needsProjectsRefresh: Bool { projectsLoadedEpoch != listingEpoch || cachedProjects == nil }
    public var needsSavedSessionsRefresh: Bool {
        historyError != nil || savedSessionsLoadedEpoch != listingEpoch
            || (!isReceivingSavedUpdates && savedSessions.count <= Self.savedSessionsPageSize)
    }
    public private(set) var fastModels: [String: [String]] = [:]
    public private(set) var modelEfforts: [String: [String: [String]]] = [:]
    public private(set) var modelDefaults: [String: [String: String]] = [:]
    public private(set) var modelLabels: [String: [String: String]] = [:]
    public private(set) var history: [SavedSession] = []
    public private(set) var savedByID: [String: SavedSession] = [:]
    public private(set) var sidebarFolders: [WireSidebarFolder] = []
    public private(set) var machineIcon: String?
    public private(set) var launchModels: [String: [String]]?
    public private(set) var projectIcons: [String: String] = [:]
    public private(set) var projectNames: [String: String] = [:]
    public private(set) var historyError: String?
    public private(set) var savedSessionsQuery = ""
    public private(set) var isLoadingSavedSessions = false
    /// The saved session being reopened, while the host starts it.
    public private(set) var reopeningSessionID: String?
    public var hasMoreSavedSessions: Bool { savedSessionsCursor != nil }
    @ObservationIgnored private var savedSessionsCursor: String?
    /// Bumped on every new listing, so a late page of an older query is dropped.
    @ObservationIgnored private var savedSessionsGeneration: UInt64 = 0
    /// Request IDs of reopen attempts whose outcome is not known, so asking again cannot
    /// start the session twice.
    @ObservationIgnored private var reopenRequests: [String: RequestID] = [:]
    public static let savedSessionsPageSize = 40
    /// The create request the host has not confirmed yet, in flight or left uncertain.
    public private(set) var pendingCreation: PendingSessionCreation?
    /// Advances whenever a creation is started, abandoned or cancelled, so a late answer to
    /// an earlier attempt cannot select a session or clear newer state.
    private var creationAttempt: UInt64 = 0
    /// True while the full detail of the pending approval is being fetched.
    public private(set) var isLoadingApprovalDetails = false

    public private(set) var badges = AttentionBadges()
    public private(set) var receipts = ReceiptLedger()

    /// A message for the user about the last thing that went wrong. Views clear it once shown.
    public private(set) var commandResult: SessionCommandResult?
    public func dismissCommandResult() { commandResult = nil }
    public func isApprovalPending(_ batchID: String) -> Bool {
        guard let session = attached?.session else { return false }
        return isPending("approval:\(batchID)", in: session)
    }
    public var notice: String?
    private struct PendingMutation {
        var session: SessionRef
        var key: String
        var blocksDuplicate = true
        var desiredModel: String?
        var desiredEffort: String?
    }
    private var pendingMutations: [RequestID: PendingMutation] = [:]
    @ObservationIgnored private var performing: Set<RequestID> = []
    @ObservationIgnored private var finalReceipts: [RequestID: RequestReceipt] = [:]
    @ObservationIgnored private var receiptTask: Task<Void, Never>?

    public var hasPendingSettings: Bool {
        guard let session = attached?.session else { return false }
        return isPending("settings", in: session)
    }

    public var hasPendingCancellation: Bool {
        guard let snapshot = attached, let turn = snapshot.activeTurnID else { return false }
        return isPending("cancel:\(turn)", in: snapshot.session)
    }

    public func isQuestionPending(_ questionID: String) -> Bool {
        guard let session = attached?.session else { return false }
        return isPending("question:\(questionID)", in: session) || isQuestionCancellationPending(questionID)
    }

    public func isQuestionCancellationPending(_ questionID: String) -> Bool {
        guard let session = attached?.session else { return false }
        return isPending("cancel-question:\(questionID)", in: session)
            || (attached?.pendingQuestion?.id == questionID && hasPendingCancellation)
    }

    private func isPending(_ key: String, in session: SessionRef) -> Bool {
        pendingMutations.values.contains { $0.session == session && $0.key == key && $0.blocksDuplicate }
    }

    @ObservationIgnored private let liveClient: any RemoteClient
    @ObservationIgnored private let makeDemoClient: @Sendable () -> any RemoteClient
    @ObservationIgnored private let credentials: any CredentialStore
    @ObservationIgnored private let locateHost: @Sendable (_ gatewayID: String) async -> HostAddress?
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private let backoff: BackoffPolicy
    @ObservationIgnored private let sleep: @Sendable (Duration) async throws -> Void
    @ObservationIgnored private let randomUnit: @Sendable () -> Double

    @ObservationIgnored private var client: any RemoteClient
    @ObservationIgnored private var credential: StoredCredential?
    @ObservationIgnored private var connectionTask: Task<Void, Never>?
    @ObservationIgnored private var attachTask: Task<Void, Never>?
    /// The gateway instance the attached snapshot came from. Cursors do not survive a restart.
    @ObservationIgnored private var snapshotInstanceID: String?
    @ObservationIgnored private var currentInstanceID: String?

    /// Above this size the detail of an approval is not pulled onto the phone; the action
    /// has to be reviewed in the terminal.
    public static let maximumApprovalDetailBytes: UInt64 = 2 * 1024 * 1024
    /// The host serves content in chunks of at most 64 KiB.
    private static let contentChunkBytes = 64 * 1024

    public init(
        client: any RemoteClient,
        demoClient: @escaping @Sendable () -> any RemoteClient = { DemoRemoteClient() },
        credentials: any CredentialStore,
        locateHost: @escaping @Sendable (_ gatewayID: String) async -> HostAddress? = { _ in nil },
        now: @escaping @Sendable () -> Date = { Date() },
        backoff: BackoffPolicy = .standard,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        randomUnit: @escaping @Sendable () -> Double = { Double.random(in: 0...1) }
    ) {
        self.liveClient = client
        self.client = client
        self.makeDemoClient = demoClient
        self.credentials = credentials
        self.locateHost = locateHost
        self.now = now
        self.backoff = backoff
        self.sleep = sleep
        self.randomUnit = randomUnit
    }

    // MARK: Derived state

    public var selectedSession: SessionSummary? {
        sessions.first { $0.id == selectedSessionID }
    }

    /// True while the assistant is actively working on the selected session. The app
    /// keeps the screen awake for this, and lets it sleep again once the turn ends.
    public var isWorking: Bool {
        attached?.isRunning == true || selectedSession?.activity == .running
    }

    /// Requests for the attached session that the user still has to know about.
    public var visibleRequests: [TrackedRequest] {
        guard let session = attached?.session else { return [] }
        return receipts.requests(for: session)
    }

    public var canRetry: Bool {
        switch connection {
        case .offline, .waitingToRetry: true
        default: false
        }
    }

    // MARK: Pairing

    /// Loads the stored pairing, if any, and connects.
    public func bootstrap() {
        guard host == nil else { return }
        do {
            guard let stored = try credentials.load() else { return }
            adopt(stored, client: liveClient, demo: false)
        } catch {
            notice = error.localizedDescription
        }
    }

    public func pair(_ request: PairingRequest, deviceName: String) async {
        guard pairing != .pairing else { return }
        pairing = .pairing
        do {
            let stored = try await liveClient.pair(request, deviceName: deviceName)
            try credentials.save(stored)
            pairing = .idle
            adopt(stored, client: liveClient, demo: false)
        } catch {
            pairing = .failed(error.localizedDescription)
        }
    }

    /// Connects to a simulated host. Nothing is written to the credential store.
    public func startDemo(deviceName: String) async {
        let demo = makeDemoClient()
        do {
            let stored = try await demo.pair(.scanned("demo"), deviceName: deviceName)
            pairing = .idle
            adopt(stored, client: demo, demo: true)
        } catch {
            pairing = .failed(error.localizedDescription)
        }
    }

    public func clearPairingError() {
        if case .failed = pairing { pairing = .idle }
    }

    /// Forgets the host: closes the connection and removes the token and all cached host data.
    public func unpair() async {
        cancelProbe()
        cancelLivenessCheck()
        connectionTask?.cancel()
        attachTask?.cancel()
        await client.disconnect()
        if !isDemo {
            do {
                try credentials.delete()
            } catch {
                notice = error.localizedDescription
            }
        }
        resetHostState()
        connection = .unpaired
        pairing = .idle
    }

    // MARK: Connection

    /// Tries again now, restarting the backoff. Does nothing while unauthorized.
    public func retryNow() {
        guard canRetry else { return }
        startConnection()
    }

    /// Call when the app goes to the background. No background execution is promised.
    public func suspend() async {
        switch connection {
        case .unpaired, .unauthorized, .suspended: return
        default: break
        }
        cancelProbe()
        cancelLivenessCheck()
        connectionTask?.cancel()
        attachTask?.cancel()
        receipts.connectionLost()
        connection = .suspended
        await client.disconnect()
    }

    /// Call when the app returns to the foreground: reconnects and resyncs the list and the
    /// selected session. Uncertain requests are queried, never replayed.
    public func resume() {
        guard connection == .suspended else { return }
        startConnection()
    }

    // MARK: Sessions

    public private(set) var changesInFlight = Set<String>()
    private var overrides: [String: ThreadFlags] = [:]

    public func flags(_ id: String) -> ThreadFlags {
        overrides[id] ?? savedByID[id]?.flags ?? ThreadFlags()
    }

    public func organize(_ id: String, action: ThreadAction) async throws {
        guard connection == .connected, hostCapabilities.contains(action.rawValue),
              sessions.contains(where: { $0.id == id }) || savedByID[id] != nil,
              changesInFlight.insert(id).inserted else { throw RemoteError.rejected(.unsupportedOperation) }
        let generation = hostGeneration
        defer { if generation == hostGeneration { changesInFlight.remove(id) } }
        try await client.organize(id, action: action)
        guard generation == hostGeneration else { throw RemoteError.notConnected }
        var confirmed = flags(id)
        confirmed.apply(action)
        overrides[id] = confirmed
    }

    @ObservationIgnored private var listingChanges: [UUID: [WireSavedSessionsChanged]] = [:]

    private func beginListing() -> UUID {
        let id = UUID()
        listingChanges[id] = []
        return id
    }

    func applySavedChange(_ change: WireSavedSessionsChanged) {
        for id in listingChanges.keys { listingChanges[id]?.append(change) }
        mergeSavedChange(change)
    }

    private func mergeSavedChange(_ change: WireSavedSessionsChanged) {
        for path in change.removedProjects ?? [] {
            projectNames[path] = nil
            projectIcons[path] = nil
            cachedProjects = nil
        }
        for project in change.projects ?? [] {
            projectNames[project.path] = project.name
            if let icon = project.icon { projectIcons[project.path] = icon }
            cachedProjects = nil
        }
        let rows = (change.sessions ?? []).map(WireCodec.savedSession)
        let removed = Set(change.removed ?? [])
        let touched = removed.union(rows.map(\.id))
        guard !touched.isEmpty else { return }
        for id in touched where !changesInFlight.contains(id) { overrides[id] = nil }
        sidebarSessions.removeAll { touched.contains($0.id) }
        let merged = (rows + history.filter { !touched.contains($0.id) }).sorted {
            ($0.updatedAt ?? .distantPast) > ($1.updatedAt ?? .distantPast)
        }
        if savedSessionsQuery.isEmpty {
            savedSessions = merged
        } else {
            history = merged
            let matches = Set(savedSessions.map(\.id))
            savedSessions = rows.filter { matches.contains($0.id) } + savedSessions.filter { !touched.contains($0.id) }
        }
    }

    public func projects(forceRefresh: Bool = false) async throws -> WireProjects {
        guard connection == .connected, hostCapabilities.contains("projects") else { throw RemoteError.rejected(.unsupportedOperation) }
        if !forceRefresh, projectsLoadedEpoch == listingEpoch, let cachedProjects {
            return cachedProjects
        }
        let generation = hostGeneration
        let epoch = listingEpoch
        let listing = beginListing()
        defer { listingChanges[listing] = nil }
        let result = try await client.projects()
        guard !Task.isCancelled, epoch == listingEpoch, hostGeneration == generation, connection == .connected else { throw RemoteError.notConnected }
        projectsLoadedEpoch = epoch
        cachedProjects = result
        sidebarSessions = result.sidebarSessions?.map(WireCodec.savedSession) ?? []
        fastModels = result.fastModels ?? [:]
        modelEfforts = result.modelEfforts ?? [:]
        modelDefaults = result.modelDefaults ?? [:]
        modelLabels = result.modelLabels ?? [:]
        sidebarFolders = result.sidebarFolders ?? []
        machineIcon = result.machineIcon
        launchModels = result.launchModels
        projectIcons = Dictionary(result.projects.compactMap { project in
            project.icon.map { (project.path, $0) }
        }, uniquingKeysWith: { first, _ in first })
        projectNames = Dictionary(result.projects.filter { !$0.name.isEmpty }.map { ($0.path, $0.name) },
                                  uniquingKeysWith: { first, _ in first })
        listingChanges[listing]?.forEach { mergeSavedChange($0) }
        return result
    }

    public func browseDirectories(path: String? = nil) async throws -> DirectoryListing {
        guard connection == .connected else { throw RemoteError.notConnected }
        let generation = hostGeneration
        let listing = try await client.browseDirectories(path: path)
        guard generation == hostGeneration else { throw RemoteError.notConnected }
        return listing
    }

    /// An uncertain creation keeps its request ID, so retrying the same folder cannot create
    /// twice. Starting in a different folder abandons the earlier request: it gets a new
    /// identity and a late answer to the old one is ignored.
    public func createSession(directory: String? = nil, harness: String? = nil, model: String? = nil, effort: String? = nil) async -> Bool {
        guard connection == .connected else { return false }
        guard (harness == nil && model == nil && effort == nil) || (harness != nil && hostCapabilities.contains(HostCapability.threadCreateOptions)) else {
            notice = "Update RustCode on the machine to start a thread with this model."
            return false
        }
        let retried = pendingCreation.flatMap { $0.directory == directory && $0.harness == harness && $0.model == model && $0.effort == effort ? $0 : nil }
        // Only a second submit of the folder already being started is debounced.
        if isCreatingSession, retried != nil { return false }
        var pending = retried ?? PendingSessionCreation(directory: directory, requestID: RequestID(), startedAt: Date())
        pending.harness = harness
        pending.model = model
        pending.effort = effort
        pending.hostMessage = nil
        pendingCreation = pending
        let creationGeneration = hostGeneration
        creationAttempt &+= 1
        let attempt = creationAttempt
        isCreatingSession = true
        var isCurrent: Bool { hostGeneration == creationGeneration && creationAttempt == attempt }
        defer { if isCurrent { isCreatingSession = false } }
        do {
            let session = try await client.createSession(directory: directory, harness: harness, model: model, effort: effort, requestID: pending.requestID)
            guard isCurrent else { return false }
            pendingCreation = nil
            if !sessions.contains(where: { $0.id == session.id }) { sessions.insert(session, at: 0) }
            select(session.id)
            return true
        } catch RemoteError.rejected(let rejection) {
            guard isCurrent else { return false }
            pendingCreation = nil
            notice = RemoteError.rejected(rejection).localizedDescription
        } catch {
            guard isCurrent else { return false }
            // The host's own words say more than a generic notice can; keep them verbatim.
            let message = (error as? RemoteError)?.errorDescription ?? error.localizedDescription
            pendingCreation?.hostMessage = message
            notice = "The machine has not confirmed the thread: \(message)"
        }
        return false
    }

    // MARK: Saved sessions

    /// Saved sessions that are not in the live list: the ones the phone can reopen, or that
    /// the Mac holds without sharing them.
    public var recentSessions: [SavedSession] {
        let live = Set(sessions.map(\.id))
        var seen = live
        let rows = savedSessionsQuery.isEmpty ? savedSessions + sidebarSessions : savedSessions
        return rows.filter { seen.insert($0.id).inserted }
    }

    /// Lists the host's saved sessions from the newest, for `query` (empty for all). Does
    /// nothing on a host without the capability.
    public func loadSavedSessions(query: String = "") async {
        guard connection == .connected, supportsSavedSessions else { return }
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        savedSessionsGeneration &+= 1
        await fetchSavedSessions(after: nil, query: query, generation: savedSessionsGeneration, replacing: true)
    }

    /// Appends the next page of the current listing, if there is one.
    public func loadMoreSavedSessions() async {
        guard connection == .connected, supportsSavedSessions, !isLoadingSavedSessions,
              let cursor = savedSessionsCursor else { return }
        await fetchSavedSessions(after: cursor, query: savedSessionsQuery, generation: savedSessionsGeneration, replacing: false)
    }

    private func fetchSavedSessions(after cursor: String?, query: String, generation: UInt64, replacing: Bool) async {
        let host = hostGeneration
        isLoadingSavedSessions = true
        defer { if generation == savedSessionsGeneration { isLoadingSavedSessions = false } }
        do {
            let listing = beginListing()
            defer { listingChanges[listing] = nil }
            let page = try await client.listSavedSessions(
                cursor: cursor,
                limit: Self.savedSessionsPageSize,
                query: query.isEmpty ? nil : query
            )
            guard !Task.isCancelled, connection == .connected, host == hostGeneration, generation == savedSessionsGeneration else { return }
            historyError = nil
            if replacing && query.isEmpty { savedSessionsLoadedEpoch = listingEpoch }
            if replacing {
                savedSessionsQuery = query
                savedSessions = page.sessions
            } else {
                let known = Set(savedSessions.map(\.id))
                savedSessions += page.sessions.filter { !known.contains($0.id) }
            }
            for session in page.sessions where !changesInFlight.contains(session.id) {
                overrides[session.id] = nil
            }
            savedSessionsCursor = page.nextCursor
            listingChanges[listing]?.forEach { mergeSavedChange($0) }
        } catch {
            guard !Task.isCancelled, connection == .connected, host == hostGeneration, generation == savedSessionsGeneration else { return }
            // The live list still works; say why the saved ones are missing.
            historyError = "Couldn’t load saved threads. \((error as? RemoteError)?.errorDescription ?? error.localizedDescription)"
        }
    }

    /// Reopens a saved session on the host and opens it here once it is shared. Asking again
    /// after an unconfirmed attempt reuses its request, so the host never starts it twice.
    @discardableResult
    public func openSavedSession(_ sessionID: String) async -> Bool {
        guard connection == .connected, supportsSavedSessions, reopeningSessionID == nil else { return false }
        if sessions.contains(where: { $0.id == sessionID }) {
            select(sessionID)
            return true
        }
        let requestID = reopenRequests[sessionID] ?? RequestID()
        reopenRequests[sessionID] = requestID
        let host = hostGeneration
        reopeningSessionID = sessionID
        defer { if host == hostGeneration { reopeningSessionID = nil } }
        do {
            let session = try await client.resumeSession(sessionID, requestID: requestID)
            guard host == hostGeneration else { return false }
            reopenRequests[sessionID] = nil
            if let index = savedSessions.firstIndex(where: { $0.id == sessionID }) {
                savedSessions[index].state = .shared
            }
            if !sessions.contains(where: { $0.id == session.id }) { sessions.insert(session, at: 0) }
            select(session.id)
            return true
        } catch RemoteError.rejected(let rejection) {
            guard host == hostGeneration else { return false }
            reopenRequests[sessionID] = nil
            if rejection == .busy {
                if let index = savedSessions.firstIndex(where: { $0.id == sessionID }) {
                    savedSessions[index].state = .open
                }
                notice = "That thread is open in a terminal on \(self.host?.name ?? "your Mac"). Continue it there, or share it with /remote."
            } else if case .openElsewhere = rejection {
                // Opening it here too would run it twice and lose one side's history.
                if let index = savedSessions.firstIndex(where: { $0.id == sessionID }) {
                    savedSessions[index].state = .open
                }
                notice = RemoteError.rejected(rejection).localizedDescription
            } else {
                notice = RemoteError.rejected(rejection).localizedDescription
            }
        } catch {
            guard host == hostGeneration else { return false }
            let message = (error as? RemoteError)?.errorDescription ?? error.localizedDescription
            notice = "The machine has not confirmed the thread: \(message)"
        }
        return false
    }

    /// Stops waiting for the unconfirmed creation. The host has no way to withdraw it, so a
    /// session it still finishes starting arrives through the session list.
    public func cancelPendingCreation() {
        guard pendingCreation != nil else { return }
        creationAttempt &+= 1
        pendingCreation = nil
        isCreatingSession = false
    }

    /// Asks the host for the session list again. The connection stays as it is.
    public func refreshSessions() async {
        guard connection == .connected else {
            retryNow()
            return
        }
        do {
            try await client.refreshSessions()
        } catch {
            // A dead connection is noticed and retried by the connection loop.
        }
    }

    /// Stops following the attached session. The session itself is not affected.
    public func detach() {
        select(nil)
    }

    public func select(_ sessionID: String?) {
        guard sessionID != selectedSessionID else { return }
        cancelProbe()
        attachTask?.cancel()
        if let previous = attached?.session {
            let client = client
            Task { await client.detach(previous) }
        }
        attached = nil
        attachFailure = nil
        attachAttempt = 0
        commandResult = nil
        selectedSessionID = sessionID
        changes = .idle
        if let sessionID {
            badges.markSeen(sessionID)
            startAttachment(sessionID)
        }
    }

    /// Opens the selected session again after it failed to load. Reconnects first when the
    /// connection is down; the session is attached once it is back.
    public func retryAttachment() {
        guard let selectedSessionID else { return }
        attachFailure = nil
        guard connection == .connected else {
            retryNow()
            return
        }
        startAttachment(selectedSessionID, freshSnapshot: true)
    }

    /// Read the attached session's changes. A read only: nothing on the host changes, and a
    /// failure is shown and can simply be retried.
    public func loadChanges() async {
        guard let snapshot = attached, changes != .loading else { return }
        changes = .loading
        do {
            let read = try await client.getChanges(snapshot.session)
            guard attached?.session == snapshot.session else { return }
            changes = .loaded(read, session: snapshot.session.sessionID)
        } catch RemoteError.rejected(.unsupportedOperation) {
            changes = .failed("This host can't show changes. Update RustCode on the computer.")
        } catch {
            changes = .failed("Couldn't read the changes. Check the connection and try again.")
        }
    }

    public func loadEarlierHistory() async {
        guard let snapshot = attached, let cursor = snapshot.historyCursor, !isLoadingHistory else { return }
        isLoadingHistory = true
        defer { isLoadingHistory = false }
        do {
            let page = try await client.getHistory(snapshot.session, before: cursor, limit: 50)
            if attached?.session == snapshot.session, attached?.historyCursor == cursor {
                attached?.prepend(page)
            }
        } catch RemoteError.rejected(.other("stale_cursor", _)) {
            if attached?.session == snapshot.session, attached?.historyCursor == cursor {
                retryAttachment()
            }
        } catch {
            guard attached?.session == snapshot.session, attached?.historyCursor == cursor else { return }
            notice = error.localizedDescription
        }
    }

    /// Opens a session and sends its most recent user prompt again. Older history is
    /// fetched when the attached tail holds no prompt. Returns false when nothing was sent.
    @discardableResult
    public func retryLatestPrompt(in sessionID: String) async -> Bool {
        select(sessionID)
        let deadline = ContinuousClock.now + .seconds(10)
        while attached?.session.sessionID != sessionID {
            guard selectedSessionID == sessionID, connection == .connected, ContinuousClock.now < deadline,
                  (try? await Task.sleep(for: .milliseconds(100))) != nil else {
                if selectedSessionID == sessionID { notice = "Couldn't open the thread to retry its prompt." }
                return false
            }
        }
        guard let snapshot = attached else { return false }
        var prompt = RetryPrompt.latest(in: snapshot.items)
        var cursor = snapshot.historyCursor
        var pages = 0
        while prompt == nil, let before = cursor, pages < 10 {
            do {
                let page = try await client.getHistory(snapshot.session, before: before, limit: 50)
                prompt = RetryPrompt.latest(in: page.items)
                cursor = page.nextCursor
                pages += 1
            } catch {
                notice = error.localizedDescription
                return false
            }
        }
        guard attached?.session == snapshot.session else { return false }
        guard let prompt else {
            notice = "This thread has no prompt to retry."
            return false
        }
        return await send(prompt)
    }

    /// Fetches the full detail of every action in the pending approval that arrived only as
    /// a preview. Approving stays locked until this has succeeded: a preview is not the action.
    public func loadApprovalDetails() async {
        guard !isLoadingApprovalDetails, let snapshot = attached, let approval = snapshot.pendingApproval,
              !approval.canBeResolved else { return }
        isLoadingApprovalDetails = true
        defer { isLoadingApprovalDetails = false }
        let session = snapshot.session

        for item in approval.items where !item.isDetailComplete {
            guard let contentID = item.detailContentID else { continue }
            if let total = item.detailTotalBytes, total > Self.maximumApprovalDetailBytes { continue }
            do {
                var text = ""
                var offset: UInt64 = 0
                while true {
                    let chunk = try await client.getContent(
                        contentID,
                        in: session,
                        offset: offset,
                        maxBytes: Self.contentChunkBytes
                    )
                    text += chunk.text
                    guard UInt64(text.utf8.count) <= Self.maximumApprovalDetailBytes else { return }
                    // A host that does not advance would loop forever; treat it as incomplete.
                    guard let next = chunk.nextOffset else { break }
                    guard next > offset else { return }
                    offset = next
                }
                // Only if the same batch is still the one waiting.
                guard attached?.session == session, attached?.pendingApproval?.batchID == approval.batchID,
                      let index = attached?.pendingApproval?.items.firstIndex(where: { $0.id == item.id })
                else { return }
                attached?.pendingApproval?.items[index].detail = text
                attached?.pendingApproval?.items[index].isDetailComplete = true
            } catch {
                notice = error.localizedDescription
                return
            }
        }
    }

    // MARK: Mutations

    /// Uploads prepared images to this session before submitting the prompt. Upload failures
    /// leave the caller's draft intact. A submitted but uncertain prompt uses the receipt ledger.
    @discardableResult
    public func send(_ text: String, images: [PromptImage], mode: SendMode = .automatic) async -> Bool {
        guard !images.isEmpty else { return await send(text, mode: mode) }
        guard !isUploadingImages, connection == .connected, let session = attached?.session else { return false }
        guard supportsImageUpload else {
            notice = "This host does not support image attachments. Update RustCode on your Mac and reconnect."
            return false
        }
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/") else {
            notice = "Send images with a message rather than a slash command."
            return false
        }
        guard images.count <= 4, Set(images.map(\.id)).count == images.count,
              images.allSatisfy({ !$0.id.isEmpty && $0.id.utf8.count <= 64
                && $0.id.utf8.allSatisfy { (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95 }
                && !$0.data.isEmpty && $0.data.count <= PromptImage.maximumBytes
                && ["image/jpeg", "image/png"].contains($0.mimeType) }) else {
            notice = "Choose up to four JPEG or PNG images, each no larger than 8 MB."
            return false
        }
        let generation = hostGeneration
        isUploadingImages = true
        defer { if generation == hostGeneration { isUploadingImages = false } }
        var references: [String] = []
        do {
            for image in images {
                var offset = 0
                while offset < image.data.count {
                    guard generation == hostGeneration, attached?.session == session else { return false }
                    let end = min(offset + PromptImage.chunkBytes, image.data.count)
                    let chunk = ImageUploadChunk(attachmentID: image.id, mimeType: image.mimeType,
                        offset: UInt64(offset), totalBytes: UInt64(image.data.count),
                        dataBase64: image.data.subdata(in: offset..<end).base64EncodedString())
                    // Retrying the same prepared image reuses exact chunk identities. Uploads do
                    // not start turns; a lost upload reply can be safely retried explicitly.
                    let id = RequestID("image-\(generation)-\(session.sessionID)-\(session.registrationEpoch)-\(image.id)-\(offset)")
                    let result = try await client.uploadImage(chunk, in: session, requestID: id)
                    guard generation == hostGeneration, attached?.session == session else { return false }
                    guard result.attachmentID == image.id, result.nextOffset == UInt64(end),
                          result.totalBytes == UInt64(image.data.count), result.complete == (end == image.data.count)
                    else { throw RemoteError.invalidFrame("Invalid image upload progress") }
                    if result.complete {
                        guard let reference = result.promptReference, reference.hasPrefix("![image](file://"),
                              reference.hasSuffix(")"), !reference.contains("\n") else {
                            throw RemoteError.invalidFrame("Missing image reference")
                        }
                        references.append(reference)
                    }
                    offset = end
                }
            }
            guard generation == hostGeneration, attached?.session == session else { return false }
            let prompt = ([text.trimmingCharacters(in: .whitespacesAndNewlines)] + references)
                .filter { !$0.isEmpty }.joined(separator: "\n\n")
            return await send(prompt, mode: mode)
        } catch {
            guard generation == hostGeneration else { return false }
            notice = "Image upload failed: \(error.localizedDescription) Your message has not been sent."
            return false
        }
    }

    /// Sends text to the attached session.
    /// - Returns: false when the text certainly did not reach the session, so the caller can
    ///   give it back to the user. True does not mean applied: the outcome may be uncertain.
    @discardableResult
    public func send(_ text: String, mode: SendMode = .automatic) async -> Bool {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, let snapshot = attached else { return false }
        if text.hasPrefix("/") { return await executeCommand(text) }
        let session = snapshot.session
        switch mode {
        case .automatic where !snapshot.isRunning:
            return await perform(.submit(text), in: session) { client, id in
                try await client.submit(text, to: session, requestID: id)
            }
        case .automatic, .queue:
            return await perform(.queue(text), in: session) { client, id in
                try await client.queue(text, in: session, requestID: id)
            }
        case .steer:
            return await perform(.steer(text), in: session) { client, id in
                try await client.steer(text, in: session, requestID: id)
            }
        }
    }

    @discardableResult
    public func executeCommand(_ command: String) async -> Bool {
        guard let snapshot = attached else { return false }
        if command.trimmingCharacters(in: .whitespacesAndNewlines) == "/cancel" {
            if let question = snapshot.pendingQuestion { return await cancelQuestion(question) }
            guard snapshot.activeTurnID != nil, !hasPendingCancellation else { return false }
            return await cancelTurn()
        }
        guard snapshot.capabilities.contains("execute_command") else {
            notice = "This connection does not support remote slash commands. Update RustCode and restart its remote gateway on your Mac, then reconnect."
            return false
        }
        return await perform(.command(command), in: snapshot.session, key: "command:\(command)") { client, id in
            try await client.executeCommand(command, in: snapshot.session, requestID: id)
        }
    }

    @discardableResult
    public func cancelQuestion(_ question: PendingQuestion) async -> Bool {
        guard let snapshot = attached, snapshot.pendingQuestion?.id == question.id else { return false }
        guard snapshot.capabilities.contains("cancel_question") else {
            // Older hosts expose only turn cancellation. The captured turn ID gives the
            // same Escape behavior without risking cancellation of a newer turn.
            guard let turnID = snapshot.activeTurnID else {
                notice = "The host did not provide a turn ID. Cancel this question in the host terminal."
                return false
            }
            return await perform(.cancelQuestion, in: snapshot.session, key: "cancel:\(turnID)") { client, id in
                try await client.cancel(turnID: turnID, in: snapshot.session, requestID: id)
            }
        }
        let key = snapshot.activeTurnID.map { "cancel:\($0)" } ?? "cancel-question:\(question.id)"
        return await perform(.cancelQuestion, in: snapshot.session, key: key) { client, id in
            try await client.cancelQuestion(question.id, in: snapshot.session, requestID: id)
        }
    }

    @discardableResult
    public func setFastMode(_ enabled: Bool) async -> Bool {
        guard let snapshot = attached, !snapshot.isRunning, let current = snapshot.fastMode else {
            notice = "Fast mode isn’t available for this thread."
            return false
        }
        if current == enabled { return true }
        let command = enabled ? "/fast on" : "/fast off"
        return await perform(.settings, in: snapshot.session, key: "settings") { client, id in
            try await client.executeCommand(command, in: snapshot.session, requestID: id)
        }
    }

    @discardableResult
    public func setSessionSettings(model: String, reasoningEffort: String) async -> Bool {
        guard let snapshot = attached, !snapshot.isRunning,
              let settings = pickerSettings,
              settings.models.contains(where: { $0.id == model }),
              !reasoningEffort.isEmpty else { return false }
        return await perform(.settings, in: snapshot.session, key: "settings", desiredModel: model, desiredEffort: reasoningEffort) { client, id in
            try await client.setSessionSettings(model: model, reasoningEffort: reasoningEffort, in: snapshot.session, requestID: id)
        }
    }

    /// Cancels the turn the user is looking at, by its ID.
    @discardableResult
    public func cancelTurn() async -> Bool {
        guard let snapshot = attached, let turnID = snapshot.activeTurnID else { return false }
        let session = snapshot.session
        return await perform(.cancel, in: session, key: "cancel:\(turnID)") { client, id in
            try await client.cancel(turnID: turnID, in: session, requestID: id)
        }
    }

    @discardableResult
    public func answer(_ question: PendingQuestion, with answer: QuestionAnswer) async -> Bool {
        guard let session = attached?.session, !answer.isEmpty, !isQuestionCancellationPending(question.id) else { return false }
        return await perform(.answer, in: session, key: "question:\(question.id)") { client, id in
            try await client.answerQuestion(question.id, with: answer, in: session, requestID: id)
        }
    }

    /// Approving requires the full detail of every item; a bounded preview is not enough.
    @discardableResult
    public func resolve(_ approval: PendingApproval, decision: ApprovalDecision) async -> Bool {
        guard let session = attached?.session else { return false }
        // What counts is the store's copy: it is the one whose details were fetched.
        let current = attached?.pendingApproval?.batchID == approval.batchID ? attached?.pendingApproval : nil
        guard decision == .deny || (current ?? approval).canBeResolved else {
            notice = "The full details of this action have not loaded yet."
            return false
        }
        return await perform(.approval, in: session, key: "approval:\(approval.batchID)") { client, id in
            try await client.resolveApproval(batchID: approval.batchID, decision: decision, in: session, requestID: id)
        }
    }

    /// Asks the host what became of an uncertain request. Never sends the request again.
    public func checkStatus(of requestID: RequestID) async {
        guard let request = pendingMutations[requestID] else { return }
        do {
            let receipt = try await client.getRequestStatus(requestID, in: request.session)
            settle(receipt)
        } catch {
            // Still unknown; the entry stays visible.
        }
    }

    public func dismissRequest(_ requestID: RequestID) {
        receipts.dismiss(requestID)
    }

    // MARK: Internals

    private func adopt(_ stored: StoredCredential, client: any RemoteClient, demo: Bool) {
        resetHostState()
        self.client = client
        credential = stored
        host = stored.host
        isDemo = demo
        startConnection()
    }

    private func resetHostState() {
        cancelProbe()
        cancelLivenessCheck()
        hostGeneration &+= 1
        isCreatingSession = false
        creationAttempt &+= 1
        isUploadingImages = false
        client = liveClient
        credential = nil
        host = nil
        pendingCreation = nil
        isDemo = false
        hostCapabilities = []
        changes = .idle
        changesInFlight = []
        overrides = [:]
        savedSessionsQuery = ""
        savedSessions = []
        projectNames = [:]
        sidebarSessions = []
        fastModels = [:]
        modelEfforts = [:]
        modelDefaults = [:]
        modelLabels = [:]
        sidebarFolders = []
        machineIcon = nil
        launchModels = nil
        projectIcons = [:]
        historyError = nil
        savedSessionsCursor = nil
        projectsLoadedEpoch = nil
        cachedProjects = nil
        savedSessionsLoadedEpoch = nil
        isReceivingSavedUpdates = false
        savedSessionsGeneration &+= 1
        isLoadingSavedSessions = false
        reopeningSessionID = nil
        reopenRequests.removeAll()
        sessions = []
        selectedSessionID = nil
        attached = nil
        attachFailure = nil
        commandResult = nil
        snapshotInstanceID = nil
        currentInstanceID = nil
        badges.removeAll()
        receipts.removeAll()
        pendingMutations.removeAll()
        finalReceipts.removeAll()
        receiptTask?.cancel()
    }

    @ObservationIgnored private(set) var probe: Task<Void, Never>?
    @ObservationIgnored private var preference: Bool?
    @ObservationIgnored private var nextProbe = ContinuousClock.now
    @ObservationIgnored private var livenessTask: Task<Void, Never>?
    @ObservationIgnored private var nextLivenessCheck = ContinuousClock.now

    func cancelProbe() {
        probe?.cancel()
        probe = nil
        preference = nil
    }

    private func cancelLivenessCheck() {
        livenessTask?.cancel()
        livenessTask = nil
    }

    func setNetworkPreference(prefersLAN: Bool?) {
        if let live = liveClient as? LiveRemoteClient {
            Task { await live.setNetworkPreference(prefersLAN: prefersLAN) }
        }
        if let active = client as? LiveRemoteClient, active !== (liveClient as? LiveRemoteClient) {
            Task { await active.setNetworkPreference(prefersLAN: prefersLAN) }
        }
    }

    func verifyConnection(timeout: Duration = .seconds(3), force: Bool = false) {
        guard connection == .connected, let live = client as? LiveRemoteClient else { return }
        guard livenessTask == nil else { return }
        guard force || ContinuousClock.now >= nextLivenessCheck else { return }
        nextLivenessCheck = .now + .seconds(2)
        livenessTask = Task { [weak self, live] in
            defer { self?.livenessTask = nil }
            _ = await live.probeConnection(timeout: timeout)
        }
    }

    func networkPathChanged(prefersLAN: Bool) {
        setNetworkPreference(prefersLAN: prefersLAN)
        guard connection == .connected, let source = client as? LiveRemoteClient,
              let stored = credential else { return }
        verifyConnection(timeout: .seconds(2.5), force: true)
        guard preference != prefersLAN else { return }
        cancelProbe()
        guard ContinuousClock.now >= nextProbe else { return }
        preference = prefersLAN
        probe = Task { [weak self] in
            defer {
                if !Task.isCancelled {
                    self?.probe = nil
                    self?.preference = nil
                }
            }
            guard let active = await source.activeRoute, !Task.isCancelled else { return }
            let routes = [stored.host.address] + (stored.alternates ?? [])
            if case .direct(let current) = active, RoutePlanner.isPreferred(current, prefersLAN: prefersLAN) { return }
            let preferredRoutes = routes.filter { RoutePlanner.isPreferred($0, prefersLAN: prefersLAN) }
            let candidates = preferredRoutes.isEmpty ? (active == .relay ? routes : []) : preferredRoutes
            guard let primary = candidates.first else { return }
            self?.nextProbe = .now + .seconds(10)
            let candidate = await source.alternateClient()
            await candidate.setNetworkPreference(prefersLAN: prefersLAN)
            var grant = stored
            grant.host.address = primary
            grant.alternates = Array(candidates.dropFirst().prefix(4))
            grant.relay = nil
            do {
                try await withTaskCancellationHandler {
                    try Task.checkCancellation()
                    let identity = try await candidate.connect(using: grant)
                    guard let self, identity.instanceID == self.currentInstanceID else { throw CancellationError() }
                    let lists = try await candidate.subscribeSessions()
                    let snapshot = self.attached
                    var attachment: SessionAttachment?
                    if let snapshot {
                        guard let cursor = await source.cursor(for: snapshot.session, sequence: snapshot.sequence)
                        else { throw CancellationError() }
                        attachment = try await candidate.resume(snapshot.session, cursor: cursor)
                    }
                    let capabilities = await candidate.hostCapabilities()
                    guard case .direct(let promoted)? = await candidate.activeRoute,
                          await source.activeRoute == active,
                          !Task.isCancelled, self.connection == .connected,
                          self.attached?.session == snapshot?.session,
                          self.selectedSessionID == snapshot?.session.sessionID else { throw CancellationError() }
                    if case .snapshot(let replacement) = attachment?.start {
                        guard replacement.session == snapshot?.session,
                              replacement.sequence >= (self.attached?.sequence ?? 0) else { throw CancellationError() }
                    }
                    grant.host.address = promoted
                    grant.relay = stored.relay
                    grant.alternates = routes.filter { $0 != promoted }
                    self.connectionTask?.cancel()
                    self.attachTask?.cancel()
                    self.cancelLivenessCheck()
                    self.client = candidate
                    self.credential = grant
                    self.host = grant.host
                    self.hostCapabilities = capabilities
                    try? self.credentials.save(grant)
                    self.nextProbe = .now + .seconds(30)
                    let ready = PreparedRoute(identity: identity, lists: lists, session: snapshot?.session, attachment: attachment)
                    self.connectionTask = Task { [grant] in
                        await self.runConnection(grant, client: candidate, prepared: ready)
                    }
                } onCancel: {
                    Task { await candidate.disconnect() }
                }
                await source.disconnect()
            } catch {
                await candidate.disconnect()
            }
        }
    }

    private struct PreparedRoute {
        let identity: ConnectionIdentity
        let lists: AsyncThrowingStream<[SessionSummary], any Error>
        let session: SessionRef?
        let attachment: SessionAttachment?
    }

    private func startConnection() {
        cancelProbe()
        cancelLivenessCheck()
        guard let credential else { return }
        connectionTask?.cancel()
        attachTask?.cancel()
        connection = .connecting
        let client = client
        connectionTask = Task { [weak self] in
            await self?.runConnection(credential, client: client)
        }
    }

    private func runConnection(_ credential: StoredCredential, client: any RemoteClient, prepared: PreparedRoute? = nil) async {
        var route = prepared
        var credential = credential
        var reconnect = ReconnectState(policy: backoff)
        while !Task.isCancelled {
            do {
                let ready = route
                route = nil
                let identity: ConnectionIdentity
                if let ready { identity = ready.identity }
                else { identity = try await client.connect(using: credential) }
                try Task.checkCancellation()
                if identity.offersConnect, credential.relay == nil,
                   self.credential?.host.gatewayID == credential.host.gatewayID {
                    credential.relay = ConnectDial.route
                    self.credential?.relay = ConnectDial.route
                    if let current = self.credential, !isDemo { try? credentials.save(current) }
                }
                currentInstanceID = identity.instanceID
                if let live = client as? LiveRemoteClient,
                   let learned = await live.consumeLearnedRoutes(),
                   !Task.isCancelled,
                   let updated = RoutePlanner.mergeLearned(
                       wireRoutes: learned.wireRoutes,
                       connectedAddress: learned.connectedAddress,
                       existing: credential
                   ) {
                    credential = updated
                    self.credential = updated
                    self.host = updated.host
                    if !isDemo {
                        try? credentials.save(updated)
                    }
                }
                try Task.checkCancellation()
                adoptIdentity(identity, for: credential)
                let receiptStream = await client.receiptUpdates()
                receiptTask?.cancel()
                receiptTask = Task { [weak self] in
                    for await receipt in receiptStream {
                        guard !Task.isCancelled else { return }
                        self?.settle(receipt)
                    }
                }
                let lists: AsyncThrowingStream<[SessionSummary], any Error>
                if let ready { lists = ready.lists }
                else { lists = try await client.subscribeSessions() }
                try Task.checkCancellation()
                hostCapabilities = await client.hostCapabilities()
                try Task.checkCancellation()
                savedSessionsGeneration &+= 1
                isLoadingSavedSessions = false
                isReceivingSavedUpdates = false
                projectsLoadedEpoch = nil
                cachedProjects = nil
                savedSessionsLoadedEpoch = nil
                listingEpoch &+= 1
                connection = .connected
                reconnect.registerSuccess()
                let epoch = listingEpoch
                let changes = Task { [weak self] in
                    guard self?.hostCapabilities.contains("saved_session_updates") == true,
                          let live = client as? LiveRemoteClient,
                          let stream = try? await live.savedUpdates() else { return }
                    guard !Task.isCancelled, self?.listingEpoch == epoch, self?.connection == .connected else { return }
                    self?.isReceivingSavedUpdates = true
                    defer { if self?.listingEpoch == epoch { self?.isReceivingSavedUpdates = false } }
                    for await change in stream {
                        guard !Task.isCancelled, self?.listingEpoch == epoch, self?.connection == .connected else { return }
                        self?.applySavedChange(change)
                    }
                }
                let watch = Task { [weak self] in
                    guard let live = client as? LiveRemoteClient, self?.fleetUpdate != nil else { return }
                    for await members in await live.memberUpdates() {
                        guard !Task.isCancelled, self?.connection == .connected else { return }
                        self?.fleetUpdate?(members)
                    }
                }
                defer { changes.cancel(); watch.cancel(); if !Task.isCancelled { fleetUpdate?(nil) } }

                var isFirst = true
                for try await list in lists {
                    try Task.checkCancellation()
                    applySessionList(list)
                    if isFirst {
                        isFirst = false
                        resyncAfterConnect(ready?.session == attached?.session ? ready?.attachment : nil)
                    }
                }
                try Task.checkCancellation()
                throw RemoteError.connectionClosed
            } catch {
                if Task.isCancelled || error is CancellationError { return }
                cancelProbe()
                cancelLivenessCheck()
                attachTask?.cancel()
                receipts.connectionLost()

                let failure = (error as? RemoteError) ?? .transport(error.localizedDescription)
                let reason = failure.localizedDescription
                guard failure.isWorthRetrying || failure.isUnauthorized else {
                    connection = .offline(reason: reason)
                    return
                }
                // The host may have moved to another address. Its token still holds there,
                // so no code is needed: find it and dial again at once.
                if failure.suggestsHostMoved, !isDemo,
                   let address = await locateHost(credential.host.gatewayID),
                   address != credential.host.address {
                    if Task.isCancelled { return }
                    credential.host.address = address
                    adoptAddress(address, for: credential)
                    connection = .connecting
                    continue
                }
                if Task.isCancelled { return }
                switch reconnect.registerFailure(unauthorized: failure.isUnauthorized, randomUnit: randomUnit()) {
                case .stop:
                    handleUnauthorized()
                    return
                case .giveUp:
                    connection = .offline(reason: reason)
                    return
                case .retry(let attempt, let delay):
                    // A locked-out host says when it will listen again; knocking earlier is useless.
                    var delay = delay
                    if case .rateLimited(let retryAfter?) = failure, retryAfter > delay {
                        delay = retryAfter
                    }
                    connection = .waitingToRetry(attempt: attempt, delay: delay, reason: reason)
                    do {
                        try await sleep(delay)
                    } catch {
                        return
                    }
                    if Task.isCancelled { return }
                    connection = .connecting
                }
            }
        }
    }

    /// The host can be renamed, and an older pairing only knows its address or not when it
    /// expires. Keep what the host reports now, in memory and in the credential store.
    private func adoptIdentity(_ identity: ConnectionIdentity, for stored: StoredCredential) {
        guard var updated = host, updated.gatewayID == stored.host.gatewayID else { return }
        if let name = identity.hostName, !name.isEmpty { updated.name = name }
        if let expiresAt = identity.linkExpiresAt { updated.expiresAt = expiresAt }
        persist(updated)
    }

    /// The paired host answered at another address; dial that one from now on.
    private func adoptAddress(_ address: HostAddress, for stored: StoredCredential) {
        guard var updated = host, updated.gatewayID == stored.host.gatewayID else { return }
        updated.address = address
        persist(updated)
    }

    private func persist(_ updated: PairedHost) {
        guard host != updated else { return }
        host = updated
        guard !isDemo, var stored = credential else { return }
        stored.host = updated
        credential = stored
        try? credentials.save(stored)
    }

    /// Revoked or unauthorized: stop reconnecting and drop the token, which is now useless.
    private func handleUnauthorized() {
        if !isDemo {
            try? credentials.delete()
        }
        // A pairing that ran out is routine, not a revocation; say which one it was.
        let expired = host?.expiresAt.map { $0 <= now() } ?? false
        fleetUpdate?([])
        resetHostState()
        connection = .unauthorized
        pairing = .failed((expired ? RemoteError.linkExpired : .unauthorized).localizedDescription)
    }

    private func applySessionList(_ list: [SessionSummary]) {
        // The host lists sessions oldest first. Show the newest at the top, where a session
        // created here is inserted too.
        let list = Array(list.reversed())
        badges.observe(previous: sessions, current: list, selected: selectedSessionID)
        sessions = list

        guard let selectedSessionID else { return }
        guard let current = list.first(where: { $0.id == selectedSessionID }) else {
            // Gone from the list: its terminal closed or moved to another session.
            attachTask?.cancel()
            attached = nil
        commandResult = nil
            self.selectedSessionID = nil
            notice = "That thread is no longer open on the Mac."
            return
        }
        if let attached, attached.session != current.ref {
            // Registered again under a new epoch: the old snapshot is another identity's.
            self.attached = nil
            startAttachment(selectedSessionID)
        }
    }

    private func resyncAfterConnect(_ prepared: SessionAttachment?) {
        // Data the app could not read would only fail the same way again: wait for Try Again.
        let waitsForRetry = attachFailure?.category == .invalidData && attachFailure?.sessionID == selectedSessionID
        if let selectedSessionID, !waitsForRetry {
            attachFailure = nil
            // The protocol marks the beginning of replay, but not its end. A fresh
            // bounded snapshot gives feedback a live baseline after reconnecting.
            startAttachment(selectedSessionID, freshSnapshot: true, prepared: prepared)
        }
        for (id, _) in pendingMutations {
            Task { await checkStatus(of: id) }
        }
    }

    private func startAttachment(_ sessionID: String, freshSnapshot: Bool = false, prepared: SessionAttachment? = nil) {
        attachTask?.cancel()
        attachTask = Task { [weak self] in
            await self?.runAttachment(sessionID, freshSnapshot: freshSnapshot, prepared: prepared)
        }
    }

    private func runAttachment(_ sessionID: String, freshSnapshot: Bool, prepared: SessionAttachment?) async {
        var first = prepared
        var wantsSnapshot = freshSnapshot
        var resyncs = 0
        attachAttempt += 1
        let attempt = attachAttempt
        let started = ContinuousClock.now
        func fail(_ failure: SessionLoadFailure) {
            attachFailure = failure
            SessionDiagnostics.record(operation: "attach", sessionID: sessionID, category: failure.category,
                                      attempt: attempt, elapsed: ContinuousClock.now - started)
        }
        defer {
            if resyncs >= 5, !Task.isCancelled, selectedSessionID == sessionID {
                fail(SessionLoadFailure(sessionID: sessionID, category: .stale,
                    message: "The thread kept changing while it loaded."))
            }
        }
        while !Task.isCancelled, connection == .connected, selectedSessionID == sessionID, resyncs < 5,
              let ref = sessions.first(where: { $0.id == sessionID })?.ref {
            // A replay is only worth asking for from the gateway instance that issued the
            // sequence numbers; after a restart they mean nothing.
            let canResume = !wantsSnapshot && attached?.session == ref && snapshotInstanceID == currentInstanceID
            let resumeAfter = canResume ? attached?.sequence : nil
            do {
                let attachment: SessionAttachment
                if let firstAttachment = first {
                    attachment = firstAttachment
                    first = nil
                } else {
                    attachment = try await client.attach(ref, resumeAfter: resumeAfter)
                }
                guard !Task.isCancelled, selectedSessionID == sessionID else { return }
                switch attachment.start {
                case .snapshot(let snapshot):
                    attached = snapshot.keepingToolDetail(from: attached)
                    attachFailure = nil
                    retireObservedMutations()
                    snapshotInstanceID = currentInstanceID
                    SessionDiagnostics.record(operation: "attach", sessionID: sessionID, category: nil,
                                              attempt: attempt, elapsed: ContinuousClock.now - started)
                case .resumed:
                    guard attached?.session == ref else {
                        wantsSnapshot = true
                        continue
                    }
                }

                var lostUpdates = false
                for try await update in attachment.updates {
                    guard !Task.isCancelled else { return }
                    let feedback = attached.flatMap { ChatFeedback.kind(for: update, previous: $0) }
                    let outcome = attached?.apply(update)
                    if case .gap = outcome {
                        lostUpdates = true
                        break
                    }
                    if outcome == .applied, let feedback {
                        chatFeedback = ChatFeedback(session: ref, revision: (chatFeedback?.revision ?? 0) &+ 1, kind: feedback)
                    }
                    retireObservedMutations()
                }
                // The stream ending without a gap means the connection went; the connection
                // loop attaches again once it is back.
                guard lostUpdates, !Task.isCancelled else { return }
                await client.detach(ref)
            } catch RemoteError.resyncRequired {
                // Fall through and attach again for a fresh snapshot.
            } catch RemoteError.sessionClosed(let reason) {
                guard !Task.isCancelled, selectedSessionID == sessionID else { return }
                attached = nil
                commandResult = nil
                selectedSessionID = nil
                notice = reason
                return
            } catch {
                // An unreadable frame also drops the connection, and the connection loop may
                // cancel this task first; record it all the same so reconnecting does not
                // load the same data into the same failure again.
                guard selectedSessionID == sessionID,
                      let failure = SessionLoadFailure(sessionID: sessionID, error: (error as? RemoteError) ?? .transport(error.localizedDescription))
                else { return }
                guard failure.category == .invalidData || !Task.isCancelled else { return }
                fail(failure)
                return
            }
            wantsSnapshot = true
            resyncs += 1
        }
    }

    @discardableResult
    private func perform(
        _ kind: TrackedRequest.Kind,
        in session: SessionRef,
        key: String? = nil,
        desiredModel: String? = nil,
        desiredEffort: String? = nil,
        _ operation: (any RemoteClient, RequestID) async throws -> RequestReceipt
    ) async -> Bool {
        guard connection == .connected else {
            notice = RemoteError.notConnected.localizedDescription
            return false
        }
        let key = key ?? "\(kind)"
        guard !isPending(key, in: session) else { return false }
        // One ID for the life of the request, so the host can deduplicate it and its
        // outcome can still be looked up after a disconnect.
        let id = RequestID()
        pendingMutations[id] = PendingMutation(session: session, key: key, desiredModel: desiredModel, desiredEffort: desiredEffort)
        performing.insert(id)
        defer { finalReceipts[id] = nil; performing.remove(id) }
        receipts.begin(TrackedRequest(id: id, session: session, kind: kind))
        do {
            let result = try await operation(client, id)
            let accepted = settle(finalReceipts[id] ?? result)
            if pendingMutations[id] != nil { reconcileLater(id) }
            return accepted
        } catch RemoteError.notConnected {
            pendingMutations[id] = nil
            receipts.dismiss(id)
            notice = RemoteError.notConnected.localizedDescription
            return false
        } catch {
            // Sent, but no answer: it may or may not have been applied. Never resend.
            if let final = finalReceipts[id] { return settle(final) }
            receipts.markUncertain(id)
            reconcileLater(id)
            return true
        }
    }

    /// An authoritative snapshot can show that a target no longer exists or that settings
    /// match. This releases the duplicate guard without claiming to know the request receipt.
    private func retireObservedMutations() {
        guard let snapshot = attached else { return }
        for (id, pending) in pendingMutations where pending.session == snapshot.session {
            let key = pending.key
            let retired = (key.hasPrefix("cancel:") && key != "cancel:\(snapshot.activeTurnID ?? "")")
                || (key.hasPrefix("question:") && key != "question:\(snapshot.pendingQuestion?.id ?? "")")
                || (key.hasPrefix("cancel-question:") && key != "cancel-question:\(snapshot.pendingQuestion?.id ?? "")")
                || (key.hasPrefix("approval:") && key != "approval:\(snapshot.pendingApproval?.batchID ?? "")")
                || (key == "settings" && snapshot.settings?.selectedModel == pending.desiredModel
                    && snapshot.settings?.reasoningEffort == pending.desiredEffort)
            if retired { pendingMutations[id]?.blocksDuplicate = false }
        }
    }

    /// Bounded read-only probes, never a replay of the operation. Late receipts also settle it.
    private func reconcileLater(_ id: RequestID) {
        Task { [weak self] in
            for delay in [1, 3, 10] {
                try? await Task.sleep(for: .seconds(delay))
                guard let self, self.pendingMutations[id] != nil, self.connection == .connected else { return }
                await self.checkStatus(of: id)
            }
        }
    }

    /// - Returns: false when the owner rejected the request.
    @discardableResult
    private func settle(_ receipt: RequestReceipt) -> Bool {
        if let result = receipt.commandResult, pendingMutations[receipt.requestID]?.key != "settings",
           pendingMutations[receipt.requestID]?.session == attached?.session { commandResult = result }
        let pendingSettings = pendingMutations[receipt.requestID]?.key == "settings"
        if receipt.state.isFinal {
            if performing.contains(receipt.requestID) { finalReceipts[receipt.requestID] = receipt }
            pendingMutations[receipt.requestID] = nil
        }
        if case .rejected(let rejection) = receipt.state {
            receipts.dismiss(receipt.requestID)
            if rejection == .unsupportedOperation, pendingSettings {
                notice = "This machine doesn’t support that model or effort for this thread."
            } else {
                notice = rejection.message
            }
            return false
        }
        receipts.record(receipt)
        return true
    }
}

extension RemoteError {
    /// Failures that another attempt cannot fix are not retried automatically.
    var isWorthRetrying: Bool {
        switch self {
        case .codecUnavailable, .incompatibleProtocol, .unauthorized, .linkExpired: false
        default: true
        }
    }

    /// Nothing answered at the stored address, or something else did.
    var suggestsHostMoved: Bool {
        switch self {
        case .transport, .timeout, .hostIdentityChanged: true
        default: false
        }
    }
}
