import PhotosUI
import RustCodeRemote
import SwiftUI
import UIKit

struct ComposerBar: View {
    let store: RemoteStore
    let snapshot: SessionSnapshot
    let owner: () -> RemoteStore?
    let consumeFirstSend: () -> Bool
    @Binding var draft: String
    @Binding var images: [PromptImage]
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var focused: Bool
    @State private var picking: PhotosPickerItem?
    @State private var importing = false
    @State private var sending = false
    @State private var steering = false
    @State private var sent = 0

    private var compact: Bool { snapshot.settings == nil && !focused && draft.isEmpty && images.isEmpty && !snapshot.isRunning }
    private var canSend: Bool {
        !sending && !importing && !store.hasPendingSettings &&
        (!draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty)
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
            if !images.isEmpty { previews }
            ZStack(alignment: .bottom) {
                TextField(snapshot.isRunning ? "Add a follow-up" : "Message RustCode", text: $draft, axis: .vertical)
                    .focused($focused)
                    .textFieldStyle(.plain)
                    .lineLimit(1...7)
                    .padding(.leading, compact && store.supportsImageUpload ? 50 : 12)
                    .padding(.trailing, compact ? 50 : 12)
                    .padding(.vertical, 11)
                    .frame(minHeight: 44)
                    .padding(.bottom, compact ? 0 : 44)
                    .accessibilityIdentifier("reply-draft")
                HStack(spacing: 4) {
                    if store.supportsImageUpload {
                        let loading = importing
                        PhotosPicker(selection: $picking, matching: .images, preferredItemEncoding: .compatible) {
                            Image(systemName: "plus").frame(width: 44, height: 44)
                                .overlay { if loading { ProgressView() } }
                        }
                        .accessibilityLabel("Add photo")
                        .disabled(sending || importing || images.count >= 4)
                    }
                    if let settings = snapshot.settings, !snapshot.isRunning {
                        ModelPicker(settings: settings, harness: store.savedByID[snapshot.session.sessionID]?.harness) { model, effort in
                            Task {
                                guard let current = owner(), current.attached?.session == snapshot.session else { return }
                                if !(await current.setSessionSettings(model: model, reasoningEffort: effort)) {
                                    current.notice = "Couldn’t change settings. Check the current turn."
                                }
                            }
                        }
                        .disabled(!settings.canChange || store.hasPendingSettings || sending)
                    }
                    if snapshot.isRunning {
                        if snapshot.canSteer {
                            Menu {
                                Picker("Send mode", selection: $steering) {
                                    Text("Queue").tag(false)
                                    Text("Steer").tag(true)
                                }
                            } label: {
                                Label(steering ? "Steer" : "Queue", systemImage: "chevron.down")
                                    .font(.subheadline).frame(minHeight: 44)
                            }
                        } else { Text("Queue").font(.subheadline) }
                    }
                    Spacer(minLength: 0)
                    if snapshot.activeTurnID != nil {
                        Button {
                            let turn = snapshot.activeTurnID
                            Task {
                                guard let current = owner(), current.attached?.activeTurnID == turn else { return }
                                _ = await current.cancelTurn()
                            }
                        } label: {
                            Image(systemName: "stop.circle.fill").font(.title).frame(width: 44, height: 44)
                        }
                        .accessibilityLabel("Stop turn").disabled(store.hasPendingCancellation)
                    }
                    Button(action: send) {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 34)).opacity(sending ? 0.2 : 1)
                            .frame(width: 44, height: 44)
                            .overlay { if sending { ProgressView() } }
                    }
                    .disabled(!canSend)
                    .accessibilityLabel(snapshot.isRunning ? (steering && snapshot.canSteer ? "Steer" : "Queue") : "Send")
                    .accessibilityIdentifier("send-reply")
                }
            }
        }
        .onAppear {
            if consumeFirstSend(), !snapshot.isRunning { send() }
        }
        .padding(6)
        .glassSurface(in: RoundedRectangle(cornerRadius: compact ? 30 : 24), interactive: true)
        .animation(reduceMotion ? nil : .snappy(duration: 0.2), value: compact)
        .sensoryFeedback(.impact(weight: .light), trigger: sent)
        .onChange(of: snapshot.activeTurnID) { steering = false }
        .task(id: picking) {
            guard let item = picking else { return }
            importing = true
            defer { importing = false; picking = nil }
            guard let data = try? await item.loadTransferable(type: Data.self), !Task.isCancelled,
                  data.count <= PromptImage.maximumBytes, images.count < 4,
                  data.starts(with: [0xff, 0xd8]) || data.starts(with: [137, 80, 78, 71]) else {
                if !Task.isCancelled { store.notice = "Choose a JPEG or PNG up to 8 MB." }
                return
            }
            images.append(PromptImage(data: data, mimeType: data.first == 137 ? "image/png" : "image/jpeg"))
        }
    }

    private var previews: some View {
        ScrollView(.horizontal) {
            HStack {
                ForEach(images) { image in
                    Button {
                        images.removeAll { $0.id == image.id }
                    } label: {
                        if let preview = UIImage(data: image.data) {
                            Image(uiImage: preview).resizable().scaledToFill().frame(width: 64, height: 64)
                                .clipShape(.rect(cornerRadius: 12))
                                .overlay(alignment: .topTrailing) { Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette).foregroundStyle(.white, .black) }
                        } else { Label("Remove image", systemImage: "xmark.circle") }
                    }
                    .accessibilityLabel("Remove image")
                    .disabled(sending)
                }
            }
        }
        .scrollIndicators(.hidden)
    }

    private func send() {
        guard canSend else { return }
        let text = draft
        let attachments = images
        let turn = snapshot.activeTurnID
        let mode: SendMode = snapshot.isRunning ? (steering && snapshot.canSteer ? .steer : .queue) : .automatic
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
