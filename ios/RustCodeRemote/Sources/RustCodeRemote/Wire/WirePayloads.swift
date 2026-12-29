public struct WireSettings: Codable, Equatable, Sendable {
    public var harness: String?
    public var model: String?
    public var effort: String?
}

public struct WireSetSettings: Codable, Equatable, Sendable {
    public var settings: WireSettings
}

public struct WireThreadTarget: Codable, Equatable, Sendable {
    public var sessionID: String

    enum CodingKeys: String, CodingKey {
        case sessionID = "session_id"
    }
}

public struct WireThreadPinned: Codable, Equatable, Sendable {
    public var sessionID: String
    public var pinned: Bool

    enum CodingKeys: String, CodingKey {
        case sessionID = "session_id"
        case pinned
    }
}

public struct WireThreadSettled: Codable, Equatable, Sendable {
    public var sessionID: String
    public var settled: Bool

    enum CodingKeys: String, CodingKey {
        case sessionID = "session_id"
        case settled
    }
}

public struct WireThreadParent: Codable, Equatable, Sendable {
    public var sessionID: String
    public var relationship: String

    enum CodingKeys: String, CodingKey {
        case sessionID = "session_id"
        case relationship
    }
}

public struct WireProject: Codable, Equatable, Sendable {
    public var icon: String?
    public var name: String
    public var path: String
    public var threadCount: UInt64
    public var running: Bool
    public var needsInput: Bool
    public var updatedAt: String?

    enum CodingKeys: String, CodingKey {
        case name, icon
        case path
        case threadCount = "thread_count"
        case running
        case needsInput = "needs_input"
        case updatedAt = "updated_at"
    }
}

public struct WireSidebarFolder: Codable, Equatable, Sendable {
    public var key: String
    public var label: String
    public var rank: Int64
}

public struct WireProjects: Codable, Equatable, Sendable {
    public var projects: [WireProject]
    public var truncated: Bool?
    public var fastModels: [String: [String]]?
    public var modelEfforts: [String: [String: [String]]]?
    public var modelDefaults: [String: [String: String]]?
    public var modelLabels: [String: [String: String]]?
    public var sidebarSessions: [WireSavedSession]?
    public var sidebarFolders: [WireSidebarFolder]?
    public var machineIcon: String?
    public var launchModels: [String: [String]]?

    enum CodingKeys: String, CodingKey {
        case projects, truncated
        case fastModels = "fast_models"
        case modelEfforts = "model_efforts"
        case modelDefaults = "model_defaults"
        case modelLabels = "model_labels"
        case sidebarSessions = "sidebar_sessions"
        case sidebarFolders = "sidebar_folders"
        case machineIcon = "machine_icon"
        case launchModels = "launch_models"
    }
}

public struct WireSavedSessionsChanged: Codable, Equatable, Sendable {
    public var protocolVersion: UInt32
    public var sessions: [WireSavedSession]?
    public var removed: [String]?
    public var projects: [WireProject]?
    public var removedProjects: [String]?

    enum CodingKeys: String, CodingKey {
        case protocolVersion = "protocol_version"
        case sessions
        case removed
        case projects
        case removedProjects = "removed_projects"
    }
}

public struct WireUsageTotals: Codable, Equatable, Sendable {
    public var turns: UInt64
    public var inputTokens: UInt64?
    public var outputTokens: UInt64?
    public var cachedTokens: UInt64?
    public var cacheWriteTokens: UInt64?
    public var costUsd: Double?

    enum CodingKeys: String, CodingKey {
        case turns
        case inputTokens = "input_tokens"
        case outputTokens = "output_tokens"
        case cachedTokens = "cached_tokens"
        case cacheWriteTokens = "cache_write_tokens"
        case costUsd = "cost_usd"
    }
}

public struct WireUsageDay: Codable, Equatable, Sendable {
    public var day: String
    public var usage: WireUsageTotals
}

public struct WireUsageHarness: Codable, Equatable, Sendable {
    public var harness: String
    public var usage: WireUsageTotals
}

public struct WireUsageModel: Codable, Equatable, Sendable {
    public var harness: String
    public var model: String
    public var usage: WireUsageTotals
}

public struct WireUsage: Codable, Equatable, Sendable {
    public var since: String
    public var until: String
    public var totals: WireUsageTotals
    public var byDay: [WireUsageDay]
    public var byHarness: [WireUsageHarness]
    public var byModel: [WireUsageModel]

    enum CodingKeys: String, CodingKey {
        case since
        case until
        case totals
        case byDay = "by_day"
        case byHarness = "by_harness"
        case byModel = "by_model"
    }
}

public struct WireDescribe: Codable, Equatable, Sendable {
    public var protocolVersion: UInt32

    enum CodingKeys: String, CodingKey {
        case protocolVersion = "protocol_version"
    }
}

public struct WireConnectRequest: Codable, Equatable, Sendable {
    public var protocolVersion: UInt32
    public var deviceName: String
    public var platform: String
    public var installID: String?
    public var deviceKind: String?
    public var hostID: String?

    enum CodingKeys: String, CodingKey {
        case protocolVersion = "protocol_version"
        case deviceName = "device_name"
        case platform
        case installID = "install_id"
        case deviceKind = "device_kind"
        case hostID = "host_id"
    }
}

public struct WireTokenAck: Codable, Equatable, Sendable {
    public var rotationID: String

    enum CodingKeys: String, CodingKey {
        case rotationID = "rotation_id"
    }
}

public struct WireDescribed: Codable, Equatable, Sendable {
    public var protocolVersion: UInt32
    public var gatewayID: String
    public var instanceID: String
    public var hostName: String?
    public var version: String?
    public var platform: String?
    public var capabilities: [String]?
    public var challenge: String?
    public var tlsFingerprint: String?
    public var sealedKey: String?

    enum CodingKeys: String, CodingKey {
        case protocolVersion = "protocol_version"
        case gatewayID = "gateway_id"
        case instanceID = "instance_id"
        case hostName = "host_name"
        case version
        case platform
        case capabilities
        case challenge
        case tlsFingerprint = "tls_fingerprint"
        case sealedKey = "sealed_key"
    }
}

public struct WireConnectPending: Codable, Equatable, Sendable {
    public var requestID: String
    public var expiresInSecs: UInt64

    enum CodingKeys: String, CodingKey {
        case requestID = "request_id"
        case expiresInSecs = "expires_in_secs"
    }
}

public struct WireConnectApproved: Codable, Equatable, Sendable {
    public var requestID: String
    public var expiresInSecs: UInt64
    public var codeLength: UInt32

    enum CodingKeys: String, CodingKey {
        case requestID = "request_id"
        case expiresInSecs = "expires_in_secs"
        case codeLength = "code_length"
    }
}

public struct WireHostRoute: Codable, Equatable, Sendable {
    public var address: String
    public var kind: String
    public var provider: String?
}

public struct WireMCPApp: Codable, Equatable, Sendable {
    public var uri: String
    public var mimeType: String
    public var totalBytes: UInt64
    public var available: Bool

    enum CodingKeys: String, CodingKey {
        case uri
        case mimeType = "mime_type"
        case totalBytes = "total_bytes"
        case available
    }
}
