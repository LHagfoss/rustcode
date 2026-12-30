import Foundation

public enum ThreadAction: String, Sendable {
    case pin = "thread_pin"
    case unpin = "thread_unpin"
    case settle = "thread_settle"
    case reopen = "thread_unsettle"

    func operation(_ id: String) -> WireOperation {
        let target = WireThreadTarget(sessionID: id)
        switch self {
        case .pin: return .pinThread(target)
        case .unpin: return .unpinThread(target)
        case .settle: return .settleThread(target)
        case .reopen: return .unsettleThread(target)
        }
    }

    func confirms(_ reply: RemoteReply, id: String) -> Bool {
        switch (self, reply) {
        case (.pin, .threadPinned(let value)), (.unpin, .threadPinned(let value)):
            value.sessionID == id && value.pinned == (self == .pin)
        case (.settle, .threadSettled(let value)), (.reopen, .threadSettled(let value)):
            value.sessionID == id && value.settled == (self == .settle)
        default: false
        }
    }
}

public struct ThreadFlags: Hashable, Sendable {
    public var pinned = false
    public var settled = false

    public init(pinned: Bool = false, settled: Bool = false) {
        self.pinned = pinned
        self.settled = settled
    }

    public mutating func apply(_ action: ThreadAction) {
        switch action {
        case .pin, .unpin: pinned = action == .pin
        case .settle, .reopen: settled = action == .settle
        }
    }
}
