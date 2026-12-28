import RustCodeRemote
import SwiftUI

struct ThreadView: View {
    let fleet: RemoteFleet
    let id: FleetThread.ID
    @Binding var firstSend: FleetThread.ID?
    @Binding var draft: String
    @Binding var images: [PromptImage]
    @State private var reviewing = false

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
        .navigationTitle(fleet.displayName(id.gatewayID))
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 2) {
                    if let thread = fleet.store(for: id.gatewayID)?.sessions.first(where: { $0.ref == id.session }) {
                        Text(thread.displayTitle).font(.headline).lineLimit(1)
                    }
                    Text(fleet.displayName(id.gatewayID)).font(.caption).foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
    }

    private func transcript(_ snapshot: SessionSnapshot, store: RemoteStore) -> some View {
        let footers = TimingPresentation.footerOwners(items: snapshot.items, lastTurn: snapshot.lastTurn)
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                if snapshot.historyCursor != nil {
                    Button("Load earlier messages") {
                        Task { await owner()?.loadEarlierHistory() }
                    }
                    .font(.subheadline)
                    .disabled(store.isLoadingHistory || store.connection != .connected)
                    .frame(maxWidth: .infinity)
                }
                ForEach(snapshot.items) { item in
                    TranscriptRow(item: item, timing: footers[item.id]).equatable()
                }
                if store.connection == .connected && snapshot.isRunning && snapshot.pendingApproval == nil && snapshot.pendingQuestion == nil {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Working…").font(.subheadline).foregroundStyle(.secondary)
                    }
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 16)
            .textSelection(.enabled)
        }
        .defaultScrollAnchor(.bottom)
        .defaultScrollAnchor(.top, for: .alignment)
        .scrollDismissesKeyboard(.interactively)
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
                    guard firstSend == id else { return false }
                    firstSend = nil
                    return true
                }, draft: $draft, images: $images)
            }
        }
    }
}

private struct TranscriptRow: View, Equatable {
    let item: TranscriptItem
    let timing: TurnTiming?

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
            Text(text)
                .lineSpacing(2)
                .padding(.horizontal, 15)
                .padding(.vertical, 11)
                .background(.primary.opacity(0.065), in: .rect(cornerRadius: 20))
                .padding(.leading, 36)
                .frame(maxWidth: .infinity, alignment: .trailing)
        case .assistant(let assistant):
            let blocks = AssistantBlock.parse(assistant.text, isStreaming: assistant.isStreaming)
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .markdown(let text):
                    MarkdownText(text: text).lineSpacing(3)
                case .thinking(let text, let complete):
                    DisclosureGroup(complete ? "Thoughts" : "Thinking…") {
                        MarkdownText(text: text).font(.callout)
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
