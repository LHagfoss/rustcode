import RustCodeRemote
import SwiftUI

struct ThreadView: View {
    let fleet: RemoteFleet
    let id: FleetThread.ID
    @Binding var firstSend: FirstSend?
    @Binding var draft: String
    @Binding var images: [PromptImage]
    @State private var reviewing = false
    @State private var showingInfo = false
    @State private var panel: ComposerPanel?
    @State private var sent = 0
    @State private var historyRetry: HistoryCursor?

    private func owner() -> RemoteStore? {
        guard let store = fleet.owner(of: id), store.attached?.session == id.session else { return nil }
        return store
    }

    private var displayedStore: RemoteStore? {
        if let store = fleet.owner(of: id) { return store }
        guard let store = fleet.store(for: id.gatewayID), store.host?.gatewayID == id.gatewayID,
              store.attached?.session == id.session else { return nil }
        switch fleet.connectionState(id.gatewayID) {
        case .suspended, .connecting, .waitingToRetry, .offline: return store
        case .connected, .unauthorized, .unpaired: return nil
        }
    }

    var body: some View {
        Group {
            if let store = displayedStore {
                VStack(spacing: 0) {
                    if let snapshot = store.attached, snapshot.session == id.session {
                        transcript(snapshot, store: store)
                            .composerBackdrop(panel != nil)
                            .floatingBottomBar {
                                VStack(spacing: 8) {
                                    if owner() != nil {
                                        composer(snapshot)
                                    } else {
                                        HStack {
                                            MachineStatus(name: fleet.displayName(id.gatewayID), state: fleet.connectionState(id.gatewayID))
                                            if store.canRetry {
                                                Button("Retry") { fleet.retry(id.gatewayID) }
                                            }
                                        }
                                        .padding()
                                        .glassSurface(in: Capsule())
                                    }
                                }
                                .padding(.horizontal, 14)
                                .padding(.vertical, 8)
                            }
                            .sheet(isPresented: $reviewing) {
                                if let approval = snapshot.pendingApproval {
                                    ApprovalSheet(owner: owner, batchID: approval.batchID, initial: approval)
                                        .environment(store)
                                } else if let question = snapshot.pendingQuestion {
                                    QuestionSheet(owner: owner, question: question)
                                        .environment(store)
                                        .id(question.id)
                                }
                            }
                            .onChange(of: snapshot.pendingApproval?.batchID) { reviewing = false }
                            .onChange(of: snapshot.pendingQuestion?.id) { reviewing = false }
                    } else if store.attachFailure != nil {
                        Button("Retry Loading Thread") { store.retryAttachment() }
                    } else {
                        ProgressView()
                    }
                }
                .onChange(of: fleet.connectionState(id.gatewayID)) {
                    if owner() == nil { reviewing = false }
                }
                .task(id: ObjectIdentifier(store)) {
                    reviewing = false
                    if fleet.owner(of: id) === store { store.select(id.session.sessionID) }
                }
                .onDisappear {
                    if store.attached?.session == id.session || store.selectedSession?.ref == id.session {
                        store.detach()
                    }
                }
            } else {
                ContentUnavailableView("Thread Unavailable", systemImage: "wifi.slash",
                    description: Text("Check the machine in Threads. Your draft will be here when this thread reconnects."))
            }
        }
        .background(ChatSurface.background.ignoresSafeArea())
        .softNavigationChrome()
        .navigationTitle(fleet.shortName(id.gatewayID))
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Thread info", systemImage: "ellipsis") { showingInfo = true }
                    .sheet(isPresented: $showingInfo) {
                        if let store = displayedStore {
                            ThreadInfo(fleet: fleet, store: store, id: id)
                                .presentationDetents([.fraction(0.65), .large])
                                .presentationDragIndicator(.visible)
                        }
                    }
                    .onChange(of: showingInfo) { _, shown in
                        ComposerHaptics.shared.pulse(shown ? .open : .dismiss)
                    }
            }
            ToolbarItem(placement: .principal) {
                VStack(spacing: 2) {
                    if let thread = fleet.store(for: id.gatewayID)?.sessions.first(where: { $0.ref == id.session }) {
                        Text(thread.displayTitle(saved: displayedStore?.savedByID[thread.id])).font(.headline).lineLimit(1)
                    }
                    Label(fleet.shortName(id.gatewayID), systemImage: fleet.machineSymbol(id.gatewayID))
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
    }

    private func transcript(_ snapshot: SessionSnapshot, store: RemoteStore) -> some View {
        TranscriptList(
            snapshot: snapshot,
            isConnected: store.connection == .connected,
            isLoadingHistory: store.isLoadingHistory,
            sent: sent,
            historyRetry: historyRetry,
            onRetryHistory: { historyRetry = nil },
            loadEarlier: { cursor in
                guard let current = owner(), current.attached?.historyCursor == cursor else { return }
                Task {
                    await current.loadEarlierHistory()
                    if current.attached?.historyCursor == cursor { historyRetry = cursor }
                }
            }
        )
        .equatable()
    }

    @ViewBuilder
    private func composer(_ snapshot: SessionSnapshot) -> some View {
        if snapshot.pendingApproval != nil || snapshot.pendingQuestion != nil {
            Button { reviewing = true } label: {
                Label(snapshot.pendingApproval == nil ? "Answer Question" : "Review Approval",
                      systemImage: snapshot.pendingApproval == nil ? "questionmark.bubble" : "shield.lefthalf.filled")
                    .font(.body.weight(.semibold))
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
        } else {
            if let store = owner() {
                ComposerBar(store: store, snapshot: snapshot, owner: owner, consumeFirstSend: {
                    guard let request = firstSend, request.id == id else { return nil }
                    firstSend = nil
                    return request
                }, draft: $draft, images: $images, panel: $panel, sent: $sent)
                .onDisappear { panel = nil }
            }
        }
    }
}

private struct TranscriptScrolling: ViewModifier {
    let sent: Int
    @State private var position = ScrollPosition(idType: String.self)
    @State private var phase = ScrollPhase.idle
    @State private var follow = TranscriptFollow()
    @State private var nearby = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private struct Viewport: Equatable {
        let height: CGFloat
        let contentHeight: CGFloat
        let distance: CGFloat

        init(_ geometry: ScrollGeometry) {
            height = geometry.containerSize.height - geometry.contentInsets.top - geometry.contentInsets.bottom
            contentHeight = geometry.contentSize.height
            let bottom = geometry.contentOffset.y + geometry.containerSize.height - geometry.contentInsets.bottom
            distance = contentHeight - bottom
        }
    }

    private func latest() {
        follow.resume()
        scroll(animated: nearby)
    }

    private func scroll(animated: Bool) {
        withAnimation(animated && !reduceMotion ? .easeOut(duration: 0.14) : nil) {
            position.scrollTo(edge: .bottom)
        }
    }

    func body(content: Content) -> some View {
        content
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(.top, for: .alignment)
            .scrollPosition($position)
            .overlay(alignment: .bottom) {
                if !follow.following {
                    Button(action: latest) {
                        Label("Latest", systemImage: "arrow.down")
                            .font(.subheadline.weight(.medium))
                            .padding(.horizontal, 16).frame(height: 44)
                            .glassSurface(in: Capsule(), interactive: true)
                    }
                    .buttonStyle(.plain)
                    .padding(.bottom, 8)
                    .transition(.identity)
                }
            }
            .onChange(of: sent) { latest() }
            .scrollDismissesKeyboard(.interactively)
            .onScrollPhaseChange { previous, next, context in
                phase = next
                guard next == .idle else { return }
                let view = Viewport(context.geometry)
                if previous == .interacting || previous == .decelerating {
                    follow.update(distance: view.distance, readerMoved: true)
                }
                if follow.following && view.distance > 1 {
                    scroll(animated: previous != .animating && view.distance <= view.height)
                }
            }
            .onScrollGeometryChange(for: Viewport.self) { Viewport($0) } action: { previous, current in
                guard current.height > 0 else { return }
                nearby = current.distance <= current.height
                let reading = phase == .interacting || phase == .decelerating
                follow.update(distance: current.distance, readerMoved: reading)
                guard follow.following, !reading, phase != .tracking, current.distance > 1,
                      previous.height != current.height || previous.contentHeight != current.contentHeight else { return }
                scroll(animated: previous.height > 0 && follow.animate(distance: current.distance, viewport: current.height))
            }
    }
}

private struct TranscriptList: View, Equatable {
    let snapshot: SessionSnapshot
    let isConnected: Bool
    let isLoadingHistory: Bool
    let sent: Int
    let historyRetry: HistoryCursor?
    let onRetryHistory: () -> Void
    let loadEarlier: (HistoryCursor) -> Void

    @State private var frame: TranscriptFrame?
    @State private var input: AsyncStream<SessionSnapshot>.Continuation?

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.snapshot.sequence == rhs.snapshot.sequence
            && lhs.snapshot == rhs.snapshot
            && lhs.isConnected == rhs.isConnected
            && lhs.isLoadingHistory == rhs.isLoadingHistory
            && lhs.sent == rhs.sent
            && lhs.historyRetry == rhs.historyRetry
    }

    private struct Input: Equatable {
        let snapshot: SessionSnapshot

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.snapshot.sequence == rhs.snapshot.sequence && lhs.snapshot == rhs.snapshot
        }
    }

    var body: some View {
        ZStack {
            if let frame {
                transcript(frame)
            } else {
                ProgressView()
            }
        }
        .onChange(of: Input(snapshot: snapshot)) { _, value in input?.yield(value.snapshot) }
        .task {
            let (updates, continuation) = AsyncStream<SessionSnapshot>.makeStream(bufferingPolicy: .bufferingNewest(1))
            input = continuation
            continuation.yield(snapshot)
            for await value in updates {
                let next = await TranscriptFrame.prepare(value)
                guard !Task.isCancelled else { return }
                frame = next
                if next.working { try? await Task.sleep(for: .milliseconds(40)) }
            }
        }
    }

    private func transcript(_ frame: TranscriptFrame) -> some View {
        let rows = frame.rows
        let working = isConnected && frame.working
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
                if let cursor = frame.cursor, isConnected {
                    Group {
                        if historyRetry == cursor {
                            Button("Retry earlier messages") { onRetryHistory() }
                        } else {
                            ProgressView().controlSize(.small)
                                .onScrollVisibilityChange(threshold: 0.1) { visible in
                                    guard visible, !isLoadingHistory else { return }
                                    loadEarlier(cursor)
                                }
                        }
                    }
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .id(cursor)
                }
                ForEach(rows) { row in
                    if row.activity {
                        ActivityRow(row: row, running: working && row.id == rows.last?.id).equatable()
                    } else if let item = row.items.first {
                        let last = row.id == rows.last?.id
                        TranscriptRow(item: item, timing: frame.footers[item.id],
                                      blocks: last ? frame.tail : nil, markdown: last ? frame.markdown : [:]).equatable()
                    }
                }
                if working && rows.last?.activity != true {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Working…").font(.subheadline).foregroundStyle(.secondary)
                    }
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 16)
            .textSelection(.enabled)
            .transaction { transaction in
                if frame.working { transaction.animation = nil }
            }
        }
        .modifier(TranscriptScrolling(sent: sent))
    }
}

private struct ActivityRow: View, Equatable {
    let row: CompactRow
    let running: Bool
    @State private var expanded = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.row == rhs.row && lhs.running == rhs.running
    }

    private var label: String {
        if running { return "Working…" }
        if row.items.count == 1, let first = row.items.first {
            switch first.content {
            case .tool(let tool): return ToolPresentation.title(tool.name)
            case .subagent(let agent): return agent.name
            default: return "Thoughts"
            }
        }
        return "\(row.items.count) steps"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(reduceMotion ? nil : .snappy) { expanded.toggle() }
            } label: {
                HStack(spacing: 6) {
                    if running { ProgressView().controlSize(.mini) }
                    Text(label).lineLimit(1)
                    if row.items.contains(where: { if case .tool(let t) = $0.content { return t.status == .failed }; return false }) {
                        Image(systemName: "exclamationmark.circle").foregroundStyle(.orange).accessibilityLabel("Failed step")
                    }
                    Image(systemName: "chevron.right").font(.caption2).rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .font(.footnote.weight(.medium)).foregroundStyle(.secondary).frame(minHeight: 32).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .sensoryFeedback(.selection, trigger: expanded)
            if expanded {
                ForEach(row.items) { item in TranscriptRow(item: item, timing: nil).equatable() }
            }
        }
    }
}

private struct TranscriptRow: View, Equatable {
    let item: TranscriptItem
    let timing: TurnTiming?
    var blocks: [AssistantBlock]? = nil
    var markdown: [Int: [MarkdownBlock]] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            content
            if let timing, let footer = TimingPresentation.footerLine(timing: timing, legacyCompletedAt: nil) {
                Text(footer).font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder
    private var content: some View {
        switch item.content {
        case .user(let text):
            UserMessage(text: text)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(.primary.opacity(0.065), in: .rect(cornerRadius: 18))
                .padding(.leading, 36)
                .frame(maxWidth: .infinity, alignment: .trailing)
        case .assistant(let assistant):
            let blocks = self.blocks ?? AssistantBlock.parse(assistant.text, isStreaming: assistant.isStreaming)
            ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                switch block {
                case .markdown(let text):
                    MarkdownText(text: text, prepared: markdown[index]).equatable().font(.callout).lineSpacing(2)
                case .thinking(let text, let complete):
                    DisclosureGroup(complete ? "Thoughts" : "Thinking…") {
                        MarkdownText(text: text).equatable().font(.callout)
                    }
                    .foregroundStyle(.secondary)
                }
            }
        case .tool(let tool):
            DisclosureGroup {
                if !tool.summary.isEmpty { Text(tool.summary).font(.callout) }
                if let input = tool.input, !input.isEmpty { CodeBlock(language: "Input", text: input) }
                if let output = tool.output, !output.isEmpty { CodeBlock(language: "Output", text: output) }
            } label: {
                HStack(spacing: 8) {
                    switch tool.status {
                    case .failed: Image(systemName: "exclamationmark.circle").foregroundStyle(.red)
                    case .running: ProgressView().controlSize(.mini)
                    case .succeeded: Image(systemName: "checkmark.circle")
                    }
                    Text(ToolPresentation.title(tool.name)).fontWeight(.medium)
                    if let detail = ToolPresentation.description(for: tool) {
                        Text(detail).lineLimit(1).truncationMode(.middle)
                    }
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
            }
            .tint(.secondary)
        case .subagent(let agent):
            Label(agent.name + " · " + agent.task, systemImage: "person.2").font(.callout)
        case .notice(let message):
            Text(message).font(.callout).foregroundStyle(.secondary)
        }
    }
}

private struct UserMessage: View {
    let text: String
    @State private var expanded = false

    var body: some View {
        let long = text.count > 480 || text.split(separator: "\n", omittingEmptySubsequences: false).count > 8
        VStack(alignment: .leading, spacing: 6) {
            Text(text).font(.callout).lineSpacing(2)
                .lineLimit(long && !expanded ? 6 : nil)
            if long {
                Button(expanded ? "Show less" : "Show more") { expanded.toggle() }
                    .font(.footnote.weight(.medium)).foregroundStyle(.secondary)
            }
        }
    }
}
