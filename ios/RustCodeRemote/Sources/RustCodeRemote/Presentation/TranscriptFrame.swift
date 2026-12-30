import Foundation

public struct TranscriptFollow: Sendable, Equatable {
    public private(set) var following = true

    public init() {}

    public mutating func resume() { following = true }

    public mutating func update(distance: Double, readerMoved: Bool) {
        if distance < 48 {
            following = true
        } else if readerMoved {
            following = false
        }
    }

    public func animate(distance: Double, viewport: Double) -> Bool {
        following && distance > 1 && distance <= viewport
    }
}

public struct TranscriptFrame: Sendable {
    public let rows: [CompactRow]
    public let footers: [String: TurnTiming]
    public let cursor: HistoryCursor?
    public let working: Bool
    public let tail: [AssistantBlock]?
    public let markdown: [Int: [MarkdownBlock]]

    public static func prepare(_ snapshot: SessionSnapshot) async -> Self {
        let rows = CompactRow.group(snapshot.items)
        var tail: [AssistantBlock]?
        var markdown: [Int: [MarkdownBlock]] = [:]
        if let last = rows.last, !last.activity, case .assistant(let message) = last.items.first?.content {
            let blocks = AssistantBlock.parse(message.text, isStreaming: message.isStreaming)
            tail = blocks
            for (index, block) in blocks.enumerated() {
                if case .markdown(let text) = block { markdown[index] = MarkdownBlock.parse(text) }
            }
        }
        return Self(
            rows: rows,
            footers: TimingPresentation.footerOwners(items: snapshot.items, lastTurn: snapshot.lastTurn),
            cursor: snapshot.historyCursor,
            working: snapshot.isRunning && snapshot.pendingApproval == nil && snapshot.pendingQuestion == nil,
            tail: tail, markdown: markdown
        )
    }
}
