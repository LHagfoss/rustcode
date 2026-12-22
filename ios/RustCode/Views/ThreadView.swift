import RustCodeRemote
import SwiftUI

struct ThreadView: View {
    let fleet: RemoteFleet
    let id: FleetThread.ID
    @Binding var draft: String
    @State private var sending = false
    @State private var reviewing = false
    @State private var failed = false

    private func owner() -> RemoteStore? {
        guard let store = fleet.owner(of: id), store.attached?.session == id.session else { return nil }
        return store
    }

    var body: some View {
        Group {
            if let store = fleet.owner(of: id) {
                VStack(spacing: 0) {
                    if let snapshot = store.attached, snapshot.session == id.session {
                        transcript(snapshot)
                            .safeAreaInset(edge: .bottom) {
                                composer(snapshot)
                                    .padding()
                                    .background(.bar)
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
                .onAppear { store.select(id.session.sessionID) }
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
        .navigationTitle(fleet.displayName(id.gatewayID))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func transcript(_ snapshot: SessionSnapshot) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 18) {
                ForEach(snapshot.items) { item in
                    TranscriptRow(item: item)
                }
                if snapshot.isRunning && snapshot.pendingApproval == nil && snapshot.pendingQuestion == nil {
                    ProgressView("Working…")
                }
            }
            .padding()
            .textSelection(.enabled)
        }
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
    }

    @ViewBuilder
    private func composer(_ snapshot: SessionSnapshot) -> some View {
        if snapshot.pendingApproval != nil || snapshot.pendingQuestion != nil {
            Button(snapshot.pendingApproval == nil ? "Answer Question" : "Review Approval") {
                reviewing = true
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
        } else {
            VStack {
                if failed { Text("Message not sent. Try again.").foregroundStyle(.red) }
                HStack(alignment: .bottom) {
                    TextField(snapshot.isRunning ? "Queue a message" : "Reply", text: $draft, axis: .vertical)
                        .lineLimit(1...6)
                        .textFieldStyle(.roundedBorder)
                    Button("Send", systemImage: "arrow.up.circle.fill") {
                        sending = true
                        let text = draft
                        Task {
                            defer { sending = false }
                            guard let store = owner(), await store.send(text) else {
                                failed = true
                                return
                            }
                            failed = false
                            if draft == text { draft = "" }
                        }
                    }
                    .labelStyle(.iconOnly)
                    .accessibilityIdentifier("send-reply")
                    .font(.title)
                    .disabled(sending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}

private struct TranscriptRow: View {
    let item: TranscriptItem

    var body: some View {
        switch item.content {
        case .user(let text):
            Text(text)
                .padding(12)
                .background(.quaternary, in: RoundedRectangle(cornerRadius: 16))
                .frame(maxWidth: .infinity, alignment: .trailing)
        case .assistant(let assistant):
            MarkdownText(text: assistant.text)
        case .tool(let tool):
            DisclosureGroup(tool.name + " · " + tool.summary) {
                Text(tool.output ?? tool.input ?? "").font(.caption.monospaced())
            }
        case .subagent(let agent):
            Label(agent.name + " · " + agent.task, systemImage: "person.2")
        case .notice(let message):
            Text(message).foregroundStyle(.secondary)
        }
    }
}
