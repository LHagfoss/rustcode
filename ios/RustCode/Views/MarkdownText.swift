import RustCodeRemote
import SwiftUI

@MainActor
private final class MarkdownCache {
    static let shared = MarkdownCache()

    private final class BlocksBox {
        let blocks: [MarkdownBlock]
        init(_ blocks: [MarkdownBlock]) { self.blocks = blocks }
    }

    private final class InlineBox {
        let attributed: AttributedString
        init(_ attributed: AttributedString) { self.attributed = attributed }
    }

    private let blockCache: NSCache<NSString, BlocksBox> = {
        let cache = NSCache<NSString, BlocksBox>()
        cache.countLimit = 256
        cache.totalCostLimit = 2 * 1024 * 1024
        return cache
    }()

    private let inlineCache: NSCache<NSString, InlineBox> = {
        let cache = NSCache<NSString, InlineBox>()
        cache.countLimit = 512
        cache.totalCostLimit = 2 * 1024 * 1024
        return cache
    }()

    func blocks(for text: String) -> [MarkdownBlock] {
        let key = text as NSString
        if let hit = blockCache.object(forKey: key) { return hit.blocks }
        let parsed = MarkdownBlock.parse(text)
        blockCache.setObject(BlocksBox(parsed), forKey: key, cost: text.utf8.count)
        return parsed
    }

    func inline(for text: String) -> AttributedString {
        let key = text as NSString
        if let hit = inlineCache.object(forKey: key) { return hit.attributed }
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        let parsed = (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
        inlineCache.setObject(InlineBox(parsed), forKey: key, cost: text.utf8.count)
        return parsed
    }
}

/// Assistant text. Blocks come from `MarkdownBlock`; inline styling from
/// `AttributedString(markdown:)`. Tables scroll horizontally on narrow screens.
struct MarkdownText: View, Equatable {
    let text: String
    var prepared: [MarkdownBlock]? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array((prepared ?? MarkdownCache.shared.blocks(for: text)).enumerated()), id: \.offset) { _, block in
                view(for: block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func view(for block: MarkdownBlock) -> some View {
        switch block {
        case .paragraph(let text):
            Text(Self.inline(text))
        case .heading(let level, let text):
            Text(Self.inline(text))
                .font(level <= 1 ? .title2.bold() : level == 2 ? .title3.bold() : .headline)
                .padding(.top, 4)
                .accessibilityAddTraits(.isHeader)
        case .listItem(let marker, let text):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(marker)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
                Text(Self.inline(text))
            }
        case .quote(let text):
            Text(Self.inline(text))
                .foregroundStyle(.secondary)
                .padding(.leading, 12)
                .overlay(alignment: .leading) {
                    Capsule().fill(.quaternary).frame(width: 3)
                }
        case .code(let language, let text):
            CodeBlock(language: language, text: text).equatable()
        case .table(let headers, let rows):
            ScrollView(.horizontal) {
                Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 10) {
                    GridRow {
                        ForEach(Array(headers.enumerated()), id: \.offset) { _, cell in
                            Text(Self.inline(cell)).fontWeight(.semibold)
                        }
                    }
                    Divider().gridCellUnsizedAxes(.horizontal)
                    ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                        GridRow {
                            ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                                Text(Self.inline(cell))
                            }
                        }
                    }
                }
                .padding(12)
            }
            .background(.fill.quaternary, in: .rect(cornerRadius: 12))
            .accessibilityIdentifier("markdownTable")
        case .rule:
            Divider().padding(.vertical, 4)
        }
    }

    static func inline(_ text: String) -> AttributedString {
        MarkdownCache.shared.inline(for: text)
    }
}

struct CodeBlock: View, Equatable {
    var language: String?
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language ?? "Code").font(.caption.monospaced())
                Spacer()
                Button("Copy code", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
                    .labelStyle(.iconOnly)
                    .font(.subheadline)
                    .frame(width: 44, height: 40)
            }
            .padding(.leading, 12)
            .foregroundStyle(.secondary)
            Divider()
            ScrollView(.horizontal) {
                Text(verbatim: text)
                    .font(.callout.monospaced())
                    .fixedSize(horizontal: true, vertical: true)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("code-block")
                    .padding(12)
            }
        }
        .background(.fill.quaternary, in: .rect(cornerRadius: 12))
    }
}
