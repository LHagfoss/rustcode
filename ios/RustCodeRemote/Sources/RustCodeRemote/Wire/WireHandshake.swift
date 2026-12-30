import Foundation

// DTOs for `handshake-request.schema.json`, `handshake-response.schema.json` and
// `pairing-qr.schema.json`. Handshake frames are tagged by `type` and carry no `kind`, which
// is how they are told apart from protocol frames. After the handshake a frame of this
// family can only be an `error`, and the gateway closes the connection behind it.

public enum WireHandshakeRequest: Codable, Equatable, Sendable {
    case describe(WireDescribe)
    case connectRequest(WireConnectRequest)
    case tokenAck(WireTokenAck)
    case unpair
    case pair(Pair)
    case authenticate(Authenticate)

    public struct Pair: Codable, Equatable, Sendable {
        public var protocolVersion: UInt32
        public var method: WireOpen<WirePairingMethod>
        public var secret: String
        public var deviceName: String
        /// Kept by the app across pairings, so the host replaces this install's earlier
        /// device record instead of adding one. Left out when unknown.
        public var installID: String?
        /// `"thread"` asks for the thread names on the wire (`WireNames`).
        public var wireNames: String? = WireNames.thread
        public var deviceKind: String?
        public var platform: String?
        public var hostID: String?
        public var capabilities: [String]?
        public var publicKey: String?

        enum CodingKeys: String, CodingKey {
            case deviceKind = "device_kind"
            case platform
            case hostID = "host_id"
            case capabilities
            case publicKey = "public_key"
            case protocolVersion = "protocol_version"
            case method
            case secret
            case deviceName = "device_name"
            case installID = "install_id"
            case wireNames = "wire_names"
        }
    }

    public struct Authenticate: Codable, Equatable, Sendable {
        public var protocolVersion: UInt32
        public var deviceID: String
        public var token: String?
        /// `"thread"` asks for the thread names on the wire (`WireNames`).
        public var wireNames: String? = WireNames.thread
        public var publicKey: String?
        public var signature: String?
        public var capabilities: [String]?
        public var accessToken: String?
        public var refreshToken: String?

        enum CodingKeys: String, CodingKey {
            case publicKey = "public_key"
            case signature
            case capabilities
            case accessToken = "access_token"
            case refreshToken = "refresh_token"
            case protocolVersion = "protocol_version"
            case deviceID = "device_id"
            case token
            case wireNames = "wire_names"
        }
    }

    public init(from decoder: any Decoder) throws {
        let type = try WireTag.read("type", from: decoder)
        switch type {
        case "describe": self = .describe(try WireDescribe(from: decoder))
        case "connect_request": self = .connectRequest(try WireConnectRequest(from: decoder))
        case "token_ack": self = .tokenAck(try WireTokenAck(from: decoder))
        case "unpair": self = .unpair
        case "pair": self = .pair(try Pair(from: decoder))
        case "authenticate": self = .authenticate(try Authenticate(from: decoder))
        default:
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "unknown handshake request"))
        }
    }

    public func encode(to encoder: any Encoder) throws {
        switch self {
        case .describe(let payload): try WireTag.write("describe", as: "type", payload: payload, to: encoder)
        case .connectRequest(let payload): try WireTag.write("connect_request", as: "type", payload: payload, to: encoder)
        case .tokenAck(let payload): try WireTag.write("token_ack", as: "type", payload: payload, to: encoder)
        case .unpair: try WireTag.write("unpair", as: "type", payload: nil, to: encoder)
        case .pair(let payload): try WireTag.write("pair", as: "type", payload: payload, to: encoder)
        case .authenticate(let payload): try WireTag.write("authenticate", as: "type", payload: payload, to: encoder)
        }
    }
}

public enum WirePairingMethod: String, Sendable, Equatable, CaseIterable {
    case machine
    case credential
    case code
}

/// Frames the gateway sends during the handshake, and the error frame it uses for the rest
/// of the connection.
public enum WireGatewayFrame: Codable, Equatable, Sendable {
    case described(WireDescribed)
    case connectPending(WireConnectPending)
    case connectApproved(WireConnectApproved)
    case connectDenied
    case connectExpired
    case paired(Paired)
    case authenticated(Authenticated)
    case error(Failure)
    case unknown(type: String, JSONValue)

    public struct Paired: Codable, Equatable, Sendable {
        public var protocolVersion: UInt32
        public var gatewayID: String
        public var instanceID: String
        public var deviceID: String
        public var deviceName: String
        public var token: String?
        /// The host's own name, for display.
        public var hostName: String?
        /// When the pairing stops being accepted, RFC 3339. Absent from older hosts.
        public var expiresAt: String?
        /// `"thread"` when the host confirmed the thread names (`WireNames`).
        public var wireNames: String?
        public var platform: String?
        public var version: String?
        public var routes: [WireHostRoute]?
        public var keyRegistered: Bool?
        public var accessToken: String?
        public var refreshToken: String?
        public var accessExpiresAt: String?

        enum CodingKeys: String, CodingKey {
            case platform
            case version
            case routes
            case keyRegistered = "key_registered"
            case accessToken = "access_token"
            case refreshToken = "refresh_token"
            case accessExpiresAt = "access_expires_at"
            case protocolVersion = "protocol_version"
            case gatewayID = "gateway_id"
            case instanceID = "instance_id"
            case deviceID = "device_id"
            case deviceName = "device_name"
            case token
            case hostName = "host_name"
            case expiresAt = "expires_at"
            case wireNames = "wire_names"
        }
    }

    public struct Authenticated: Codable, Equatable, Sendable {
        public var protocolVersion: UInt32
        public var gatewayID: String
        public var instanceID: String
        public var deviceID: String
        public var deviceName: String
        public var hostName: String?
        /// When the pairing stops being accepted, RFC 3339. Absent from older hosts.
        public var expiresAt: String?
        /// `"thread"` when the host confirmed the thread names (`WireNames`).
        public var wireNames: String?
        public var platform: String?
        public var version: String?
        public var routes: [WireHostRoute]?
        public var keyRegistered: Bool?
        public var accessToken: String?
        public var refreshToken: String?
        public var accessExpiresAt: String?
        public var rotationID: String?

        enum CodingKeys: String, CodingKey {
            case platform
            case version
            case routes
            case keyRegistered = "key_registered"
            case accessToken = "access_token"
            case refreshToken = "refresh_token"
            case accessExpiresAt = "access_expires_at"
            case rotationID = "rotation_id"
            case protocolVersion = "protocol_version"
            case gatewayID = "gateway_id"
            case instanceID = "instance_id"
            case deviceID = "device_id"
            case deviceName = "device_name"
            case hostName = "host_name"
            case expiresAt = "expires_at"
            case wireNames = "wire_names"
        }
    }

    public struct Failure: Codable, Equatable, Sendable {
        public var code: WireOpen<WireGatewayErrorCode>
        public var message: String
        public var retryAfterSeconds: UInt64?
        public var supportedVersions: [UInt32]?

        enum CodingKeys: String, CodingKey {
            case supportedVersions = "supported_versions"
            case code
            case message
            case retryAfterSeconds = "retry_after_secs"
        }
    }

    public init(from decoder: any Decoder) throws {
        let type = try WireTag.read("type", from: decoder)
        switch type {
        case "described": self = .described(try WireDescribed(from: decoder))
        case "connect_pending": self = .connectPending(try WireConnectPending(from: decoder))
        case "connect_approved": self = .connectApproved(try WireConnectApproved(from: decoder))
        case "connect_denied": self = .connectDenied
        case "connect_expired": self = .connectExpired
        case "paired": self = .paired(try Paired(from: decoder))
        case "authenticated": self = .authenticated(try Authenticated(from: decoder))
        case "error": self = .error(try Failure(from: decoder))
        default: self = .unknown(type: type, try JSONValue(from: decoder))
        }
    }

    public func encode(to encoder: any Encoder) throws {
        switch self {
        case .described(let payload): try WireTag.write("described", as: "type", payload: payload, to: encoder)
        case .connectPending(let payload): try WireTag.write("connect_pending", as: "type", payload: payload, to: encoder)
        case .connectApproved(let payload): try WireTag.write("connect_approved", as: "type", payload: payload, to: encoder)
        case .connectDenied: try WireTag.write("connect_denied", as: "type", payload: nil, to: encoder)
        case .connectExpired: try WireTag.write("connect_expired", as: "type", payload: nil, to: encoder)
        case .paired(let payload): try WireTag.write("paired", as: "type", payload: payload, to: encoder)
        case .authenticated(let payload): try WireTag.write("authenticated", as: "type", payload: payload, to: encoder)
        case .error(let payload): try WireTag.write("error", as: "type", payload: payload, to: encoder)
        case .unknown(_, let raw): try raw.encode(to: encoder)
        }
    }
}

public enum WireGatewayErrorCode: String, Sendable, Equatable, CaseIterable {
    case invalidFrame = "invalid_frame"
    case frameTooLarge = "frame_too_large"
    case unsupportedVersion = "unsupported_version"
    case handshakeTimeout = "handshake_timeout"
    case pairingFailed = "pairing_failed"
    case rateLimited = "rate_limited"
    case tokenReplayed = "token_replayed"
    case accessExpired = "access_expired"
    case keyRequired = "key_required"
    case unauthorizedAccess = "unauthorized_access"
    case connectBusy = "connect_busy"
    case connectRateLimited = "connect_rate_limited"
    case unauthorized
    case busy
    case revoked
    case slowConsumer = "slow_consumer"
    case idleTimeout = "idle_timeout"
    case shuttingDown = "shutting_down"
    case notImplemented = "not_implemented"
    case `internal`
}

/// What a pairing QR code encodes: compact JSON.
public struct WirePairingPayload: Codable, Equatable, Sendable {
    public var protocolVersion: UInt32
    /// Direct host and port or secure gateway URL to dial.
    public var address: String
    public var gatewayID: String
    public var credential: String
    public var hostName: String?
    public var alternates: [String]?
    public var sealedKey: String?
    public var relay: String?
    var connectInvite: String?

    enum CodingKeys: String, CodingKey {
        case alternates
        case sealedKey = "sealed_key"
        case relay
        case connectInvite = "connect_invite"
        case protocolVersion = "protocol_version"
        case address
        case gatewayID = "gateway_id"
        case credential
        case hostName = "host_name"
    }
}
