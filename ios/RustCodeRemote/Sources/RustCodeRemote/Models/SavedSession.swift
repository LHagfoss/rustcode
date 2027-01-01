import Foundation

/// Optional host-wide operations a gateway advertises with its session list.
public enum HostCapability {
    /// The host lists every saved session and can reopen one that nothing holds.
    public static let savedSessions = "saved_sessions"
    /// The host reads an attached session's uncommitted changes (`get_changes`).
    public static let sessionChanges = "session_changes"
    public static let threadCreateOptions = "thread_create_options"
}

/// Whether a saved session can be opened from the phone.
public enum SavedSessionState: Sendable, Equatable {
    /// Nothing holds it; the host can reopen it.
    case saved
    /// Already shared; it is in the live list.
    case shared
    /// A terminal, the app or a session owner on the host holds it without sharing it.
    case open
    /// A state from a newer host. Treated as not openable.
    case unknown
}

/// What has a saved session open on the host.
public enum SavedSessionHolder: Sendable, Equatable, Hashable {
    /// The RustCode app on the Mac.
    case app
    /// A RustCode terminal.
    case terminal
    /// A session owner the host started for a device.
    case remote
}

/// One session saved on the host, shared or not.
public struct SavedSession: Identifiable, Hashable, Sendable {
    public var id: String
    public var title: String
    /// Absent for a session that predates workspace recording.
    public var workspace: String?
    /// When its transcript was last written.
    public var updatedAt: Date?
    public var messageCount: Int
    public var state: SavedSessionState
    /// What has an `.open` session open, when the host says; `nil` from older hosts.
    public var openIn: SavedSessionHolder?
    public var project: String?
    public var sidebarFolder: String?
    public var manualFolder: String?
    public var sidebarKey: String?
    public var manualKey: String?
    public var sidebarOrder: Int64?
    public var manualOrder: Int64?
    public var sidebarPosition: Int64?
    public var manualPosition: Int64?
    public var status: String?
    public var scheduledJob: String?
    public var parentID: String?
    public var snoozedUntil: Date?
    public var flags: ThreadFlags
    public var harness: String?
    public var model: String?

    public init(
        id: String,
        title: String,
        workspace: String? = nil,
        updatedAt: Date? = nil,
        messageCount: Int = 0,
        state: SavedSessionState = .saved,
        openIn: SavedSessionHolder? = nil, project: String? = nil, flags: ThreadFlags = .init(), harness: String? = nil, model: String? = nil,
        sidebarFolder: String? = nil, sidebarKey: String? = nil, sidebarOrder: Int64? = nil, sidebarPosition: Int64? = nil,
        manualFolder: String? = nil, manualKey: String? = nil, manualOrder: Int64? = nil, manualPosition: Int64? = nil,
        status: String? = nil, parentID: String? = nil, scheduledJob: String? = nil, snoozedUntil: Date? = nil
    ) {
        self.id = id
        self.title = title
        self.workspace = workspace
        self.updatedAt = updatedAt
        self.messageCount = messageCount
        self.state = state
        self.openIn = openIn
        self.project = project
        self.sidebarFolder = sidebarFolder
        self.manualFolder = manualFolder
        self.sidebarKey = sidebarKey
        self.manualKey = manualKey
        self.sidebarOrder = sidebarOrder
        self.manualOrder = manualOrder
        self.sidebarPosition = sidebarPosition
        self.manualPosition = manualPosition
        self.status = status
        self.parentID = parentID
        self.scheduledJob = scheduledJob
        self.snoozedUntil = snoozedUntil
        self.flags = flags
        self.harness = harness
        self.model = model
    }

    public var displayTitle: String {
        title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Thread \(id.prefix(8))" : title
    }

    /// Where an `.open` session is open, ready to show under its title.
    public var openElsewhereDetail: String {
        switch openIn {
        case .app: "Open in the RustCode app on your Mac"
        case .terminal: "Open in a terminal on your Mac"
        case .remote, nil: "Open on your Mac"
        }
    }

    /// Only a session nothing holds, with a recorded workspace, can be reopened from here.
    public var canOpen: Bool { state == .saved && workspace?.isEmpty == false }
}

/// One page of saved sessions, newest first.
public struct SavedSessionPage: Sendable, Equatable {
    public var sessions: [SavedSession]
    /// Continues the listing; absent on the last page.
    public var nextCursor: String?

    public init(sessions: [SavedSession], nextCursor: String? = nil) {
        self.sessions = sessions
        self.nextCursor = nextCursor
    }
}

public enum SidebarSection: Sendable {
    case attention, pinned, snoozed, active, settled, nested

    public static func placement(
        live: SessionSummary?, saved: SavedSession?, flags: ThreadFlags,
        selected: Bool, searching: Bool, now: Date
    ) -> Self {
        if let live, !live.attention.isEmpty || live.activity == .waitingForUser { return .attention }
        if !searching && !selected && saved?.scheduledJob?.isEmpty == false { return .nested }
        if flags.settled { return .settled }
        if flags.pinned { return .pinned }
        if let until = saved?.snoozedUntil, until > now { return .snoozed }
        if !searching && !selected && (live?.parentID ?? saved?.parentID) != nil { return .nested }
        if selected || live?.activity == .running || ["running", "needs_input", "review"].contains(saved?.status) {
            return .active
        }
        let last = max(live?.lastActiveAt ?? .distantPast, saved?.updatedAt ?? .distantPast)
        if !searching && last == .distantPast && (live?.turnCount ?? 0) == 0 && (saved?.messageCount ?? 0) == 0 &&
            (live?.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            (saved?.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return .nested
        }
        if last != .distantPast && now.timeIntervalSince(last) >= 3 * 86400 { return .settled }
        return .active
    }
}

public enum SidebarSort: String, CaseIterable, Sendable {
    case manual = "Manual"
    case title = "Title"
    case activity = "Activity"
    case recent = "Last updated"

    public func precedes(title: String, working: Bool, otherTitle: String, otherWorking: Bool) -> Bool {
        switch self {
        case .title: title.localizedStandardCompare(otherTitle) == .orderedAscending
        case .manual, .activity: working && !otherWorking
        case .recent: false
        }
    }
}
