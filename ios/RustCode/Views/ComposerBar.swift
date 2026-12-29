import RustCodeRemote
import SwiftUI
import UIKit

struct ComposerBar: View {
    let store: RemoteStore
    let snapshot: SessionSnapshot
    let owner: () -> RemoteStore?
    let consumeFirstSend: () -> String?
    @Binding var draft: String
    @Binding var images: [PromptImage]
    @FocusState private var focused: Bool
    @State private var preparing = false
    @State private var panel: ComposerPanel?
    @State private var importing = false
    @State private var sending = false
    @State private var steering = false
    @Binding var sent: Int

    private var hasDraft: Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty
    }

    private var canSend: Bool {
        !preparing && !sending && !importing && !store.hasPendingSettings && hasDraft
    }

    @ViewBuilder
    private func picker(expanded: Bool) -> some View {
        let saved = store.savedByID[snapshot.session.sessionID]
        let live = store.selectedSession
        let harness = live?.harness ?? saved?.harness
        if let settings = snapshot.settings, !snapshot.isRunning {
            ModelPicker(panel: $panel, expanded: expanded, settings: settings, harness: harness, labels: store.modelLabels[harness ?? ""]) { model, effort in
                Task {
                    guard let current = owner(), current.attached?.session == snapshot.session else { return }
                    if !(await current.setSessionSettings(model: model, reasoningEffort: effort)) {
                        current.notice = "Couldn’t change settings. Check the current turn."
                    }
                }
            }
            .disabled(!settings.canChange || store.hasPendingSettings || sending)
        } else if !expanded, !snapshot.isRunning, let model = [live?.model, saved?.model].compactMap({ $0 }).first(where: { !$0.isEmpty }) {
            HStack(spacing: 5) {
                HarnessMark(harness: harness, model: model)
                Text(modelTitle(model, labels: store.modelLabels[harness ?? ""])).font(.subheadline.weight(.medium)).lineLimit(1)
            }
            .foregroundStyle(.secondary)
            .padding(.leading, store.supportsImageUpload ? 0 : 12)
            .accessibilityHint("This thread’s model is set on the machine.")
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let notice = store.notice {
                HStack {
                    Text(notice).font(.footnote).foregroundStyle(.secondary)
                    Spacer()
                    Button("Dismiss", systemImage: "xmark.circle") { store.notice = nil }
                        .labelStyle(.iconOnly).frame(width: 44, height: 44)
                }
                .padding(.horizontal, 10)
            }
            if let pending = store.visibleRequests.first(where: \.isUncertain) {
                Button("Delivery unconfirmed · Check status") { Task { await owner()?.checkStatus(of: pending.id) } }
                    .font(.footnote).frame(minHeight: 44)
            }
            if !images.isEmpty { AttachmentPreviews(images: $images).disabled(sending) }
            VStack(alignment: .leading, spacing: 0) {
                TextField(snapshot.isRunning ? "Add a follow-up" : "Message RustCode", text: $draft, axis: .vertical)
                    .focused($focused)
                    .textFieldStyle(.plain)
                    .lineLimit(1...7)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 11)
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("reply-draft")
                HStack(spacing: 4) {
                    if store.supportsImageUpload {
                        AttachmentButton(panel: $panel, importing: importing).disabled(sending || images.count >= 4)
                    }
                    picker(expanded: false)
                    if snapshot.isRunning && hasDraft {
                        if snapshot.canSteer {
                            Menu {
                                Picker("Send mode", selection: $steering) {
                                    Text("Queue").tag(false)
                                    Text("Steer").tag(true)
                                }
                            } label: {
                                HStack(spacing: 5) {
                                    Text(steering ? "Steer" : "Queue")
                                    Image(systemName: "chevron.down").font(.caption2.bold())
                                }
                                .font(.subheadline.weight(.medium))
                                .padding(.horizontal, 12).frame(height: 32)
                                .background(.fill.quaternary, in: Capsule())
                                .frame(minHeight: 44)
                            }
                        } else { Text("Queue").font(.subheadline) }
                    }
                    Spacer(minLength: 0)
                    if snapshot.isRunning && !hasDraft {
                        Button {
                            let turn = snapshot.activeTurnID
                            Task {
                                guard let current = owner(), current.attached?.activeTurnID == turn else { return }
                                _ = await current.cancelTurn()
                            }
                        } label: {
                            Image(systemName: "stop.circle.fill").font(.system(size: 31)).foregroundStyle(.primary).frame(width: 44, height: 44)
                        }
                        .accessibilityLabel("Stop turn").disabled(store.hasPendingCancellation)
                    } else {
                        Button(action: send) {
                            Image(systemName: "arrow.up.circle.fill")
                                .font(.system(size: 31)).opacity(sending ? 0.2 : 1)
                                .frame(width: 44, height: 44)
                                .overlay { if sending { ProgressView() } }
                        }
                        .disabled(!canSend)
                        .accessibilityLabel(snapshot.isRunning ? (steering && snapshot.canSteer ? "Steer" : "Queue") : "Send")
                        .accessibilityIdentifier("send-reply")
                    }
                }
            }
        }
        .disabled(preparing)
        .onAppear {
            guard let effort = consumeFirstSend(), !snapshot.isRunning else { return }
            guard !effort.isEmpty, snapshot.settings?.reasoningEffort != effort else { send(); return }
            preparing = true
            Task {
                guard let current = owner(), let settings = current.attached?.settings,
                      await current.setSessionSettings(model: settings.selectedModel, reasoningEffort: effort),
                      owner() === current, current.attached?.isRunning == false,
                      !current.hasPendingSettings else {
                    preparing = false
                    store.notice = "Effort wasn’t confirmed. Check the picker and send your draft."
                    return
                }
                preparing = false
                send()
            }
        }
        .padding(5)
        .glassSurface(in: RoundedRectangle(cornerRadius: 26))
        .composerPopup($panel) {
            if store.supportsImageUpload {
                AttachmentPanel(panel: $panel, images: $images, importing: $importing,
                                notice: Binding(get: { store.notice }, set: { store.notice = $0 }))
                    .disabled(sending)
            }
            picker(expanded: true)
        }
        .sensoryFeedback(.impact(weight: .light), trigger: sent)
        .onChange(of: snapshot.activeTurnID) { steering = false; panel = nil }
    }

    private func send() {
        guard canSend else { return }
        let text = draft
        let attachments = images
        let turn = snapshot.activeTurnID
        let mode: SendMode = snapshot.isRunning ? (steering && snapshot.canSteer ? .steer : .queue) : .automatic
        panel = nil
        sending = true
        store.notice = nil
        Task {
            defer { sending = false }
            guard let current = owner(), current.attached?.activeTurnID == turn,
                  await current.send(text, images: attachments, mode: mode) else {
                if store.notice == nil { store.notice = "Couldn’t send. Check the thread before retrying." }
                return
            }
            guard !current.visibleRequests.contains(where: \.isUncertain) else {
                current.notice = "Draft kept. Check delivery before sending again."
                return
            }
            sent += 1
            if draft == text { draft = "" }
            images.removeAll { attachments.contains($0) }
        }
    }
}
