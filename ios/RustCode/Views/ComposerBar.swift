import RustCodeRemote
import SwiftUI
import UIKit

struct ComposerBar: View {
    let store: RemoteStore
    let snapshot: SessionSnapshot
    let owner: () -> RemoteStore?
    let consumeFirstSend: () -> FirstSend?
    @Binding var draft: String
    @Binding var images: [PromptImage]
    @FocusState private var focused: Bool
    @State private var pendingEffort: String?
    @State private var preparing = false
    @Binding var panel: ComposerPanel?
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
        if let settings = store.pickerSettings {
            let fast = snapshot.fastMode.map { enabled in
                Binding(get: { enabled }, set: { next in
                    Task {
                        guard let current = owner(), current.attached?.session == snapshot.session else { return }
                        guard !snapshot.isRunning else { current.notice = "Change Fast mode after this turn finishes."; return }
                        await current.setFastMode(next)
                    }
                })
            }
            ModelPicker(panel: $panel, expanded: expanded, pendingEffort: pendingEffort, store: store, settings: settings, harness: harness, labels: store.modelLabels[harness ?? ""], fastMode: fast) { model, effort in
                guard !snapshot.isRunning else { store.notice = "Change model or effort after this turn finishes."; return }
                let effort = model != settings.selectedModel && snapshot.capabilities.contains("harness_settings") ? "default" : effort
                if model == settings.selectedModel { pendingEffort = effort }
                Task {
                    defer { if !store.hasPendingSettings { pendingEffort = nil } }
                    guard let current = owner(), current.attached?.session == snapshot.session else { return }
                    if !(await current.setSessionSettings(model: model, reasoningEffort: effort)), current.notice == nil {
                        current.notice = "Couldn’t change settings. Check the current turn."
                    }
                }
            }
            .disabled(store.hasPendingSettings || sending)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let pending = store.visibleRequests.first(where: \.isUncertain) {
                Button("Delivery unconfirmed · Check status") { Task { await owner()?.checkStatus(of: pending.id) } }
                    .font(.footnote).frame(minHeight: 44)
            }
            if !images.isEmpty { AttachmentPreviews(images: $images).disabled(sending) }
            VStack(alignment: .leading, spacing: 0) {
                ComposerInput(placeholder: snapshot.isRunning ? "Add a follow-up" : "Message RustCode", text: $draft,
                              images: $images, importing: $importing,
                              enabled: store.supportsImageUpload && !sending,
                              notice: Binding(get: { store.notice }, set: { store.notice = $0 }))
                    .focused($focused)
                    .opacity(panel == nil ? 1 : 0.05)
                    .padding(.horizontal, 12)
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("reply-draft")
                HStack(spacing: 4) {
                    AttachmentButton(panel: Binding(get: { panel }, set: { next in
                        if next != nil && !store.supportsImageUpload {
                            store.notice = "Attachments unavailable. Update RustCode on this machine and reconnect."
                        } else {
                            panel = next
                        }
                    }), importing: importing)
                    .disabled(sending || images.count >= 4)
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
                        .buttonStyle(.plain)
                        .disabled(!canSend)
                        .opacity(canSend ? 1 : 0.35)
                        .accessibilityLabel(snapshot.isRunning ? (steering && snapshot.canSteer ? "Steer" : "Queue") : "Send")
                        .accessibilityIdentifier("send-reply")
                    }
                }
            }
        }
        .toastNotice(Binding(get: { store.notice }, set: { store.notice = $0 }))
        .disabled(preparing)
        .onChange(of: store.hasPendingSettings) { if !store.hasPendingSettings { pendingEffort = nil } }
        .onChange(of: snapshot.session) { pendingEffort = nil }
        .onAppear {
            guard let request = consumeFirstSend(), !snapshot.isRunning else { return }
            if request.fast {
                preparing = true
                Task {
                    defer { preparing = false }
                    guard let current = owner(), current.attached?.session == snapshot.session,
                          await current.setFastMode(true), owner() === current,
                          current.attached?.session == snapshot.session, !current.hasPendingSettings else {
                        store.notice = "Fast mode wasn’t confirmed. Check the picker and send your draft."
                        return
                    }
                    preparing = false
                    send()
                }
                return
            }
            let effort = request.effort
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
