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
    @State private var choosingModel = false
    @State private var picking: PhotosPickerItem?
    @State private var importing = false
    @State private var sending = false
    @State private var steering = false
    @State private var sent = 0

    private var compact: Bool { !focused && draft.isEmpty && images.isEmpty && !snapshot.isRunning }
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
                        PhotosPicker(selection: $picking, matching: .images, preferredItemEncoding: .compatible) {
                            Image(systemName: "plus").frame(width: 44, height: 44)
                                .overlay { if importing { ProgressView() } }
                        }
                        .accessibilityLabel("Add photo")
                        .disabled(sending || importing || images.count >= 4)
                    }
                    if !compact, let settings = snapshot.settings, !snapshot.isRunning { models(settings) }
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
        .glassSurface(in: RoundedRectangle(cornerRadius: compact ? 30 : 24))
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

    private func models(_ settings: SessionSettings) -> some View {
        let selected = settings.models.first { $0.id == settings.selectedModel }
        let harness = store.savedSessions.first { $0.id == snapshot.session.sessionID }?.harness
        return Button {
            choosingModel = true
        } label: {
            HStack(spacing: 6) {
                Image(systemName: harnessIcon(harness))
                Text(selected?.model ?? settings.selectedModel).lineLimit(1).truncationMode(.middle)
                Text(SessionModelChoice.effortLabel(settings.reasoningEffort)).foregroundStyle(.secondary)
                Image(systemName: "chevron.down").font(.caption2)
            }
            .font(.footnote.weight(.medium)).frame(minHeight: 44)
        }
        .disabled(!settings.canChange || store.hasPendingSettings || sending)
        .accessibilityHint("Choose model and reasoning effort")
        .popover(isPresented: $choosingModel) {
            ModelPicker(settings: settings, harness: harness) { model, effort in
                choosingModel = false
                guard model != settings.selectedModel || effort != settings.reasoningEffort else { return }
                Task {
                    guard let current = owner() else { return }
                    if !(await current.setSessionSettings(model: model, reasoningEffort: effort)) {
                        current.notice = "Couldn’t change settings. Check the current turn."
                    }
                }
            }
            .presentationCompactAdaptation(.popover)
        }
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

func harnessIcon(_ harness: String?) -> String {
    switch harness?.lowercased() {
    case "codex": "command"
    case "claude", "claude-code": "sun.max.fill"
    case "gemini", "gemini-cli": "sparkle"
    case "opencode": "square.inset.filled"
    case "pi": "pi"
    case "rustcode": "gearshape.fill"
    default: "terminal"
    }
}

private struct ModelPicker: View {
    let settings: SessionSettings
    let harness: String?
    let apply: (String, String) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var preview: Int?

    var body: some View {
        VStack(spacing: 8) {
            if let selected = settings.models.first(where: { $0.id == settings.selectedModel }),
               let index = selected.reasoningEfforts.firstIndex(of: settings.reasoningEffort),
               selected.reasoningEfforts.count > 1 {
                effortSlider(selected.reasoningEfforts, index: index)
            }
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(settings.models, id: \.id) { model in
                        Button {
                            let levels = model.reasoningEfforts
                            if let effort = levels.first(where: { $0 == settings.reasoningEffort }) ?? levels.first {
                                apply(model.id, effort)
                            }
                        } label: {
                            HStack {
                                Image(systemName: harnessIcon(harness)).frame(width: 24)
                                Text(model.model).multilineTextAlignment(.leading)
                                Spacer()
                                if model.id == settings.selectedModel {
                                    Image(systemName: "checkmark").foregroundStyle(.tint)
                                }
                            }
                            .frame(minHeight: 44).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(model.reasoningEfforts.isEmpty)
                        .accessibilityAddTraits(model.id == settings.selectedModel ? .isSelected : [])
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: 264)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(16).frame(width: 300)
    }

    private func effortSlider(_ levels: [String], index: Int) -> some View {
        let position = min(preview ?? index, levels.count - 1)
        let label = SessionModelChoice.effortLabel(levels[position])
        return VStack(spacing: 4) {
            HStack {
                Image(systemName: "dial.medium")
                    .rotationEffect(.degrees(reduceMotion ? 0 : Double(position) * 45))
                    .animation(reduceMotion ? nil : .snappy, value: position)
                Text("Effort")
                Spacer()
                Text(label).foregroundStyle(.secondary)
            }
            .font(.subheadline.weight(.medium))
            Slider(value: Binding(get: { Double(position) }, set: { preview = Int($0.rounded()) }),
                   in: 0...Double(levels.count - 1), step: 1) { editing in
                if !editing, let preview, levels.indices.contains(preview) {
                    apply(settings.selectedModel, levels[preview])
                }
            }
            .accessibilityLabel("Reasoning effort")
            .accessibilityValue(label)
            .accessibilityAdjustableAction { direction in
                let next = position + (direction == .increment ? 1 : -1)
                if levels.indices.contains(next) { apply(settings.selectedModel, levels[next]) }
            }
            .sensoryFeedback(.selection, trigger: position)
        }
        .padding(12)
        .glassSurface(in: RoundedRectangle(cornerRadius: 18))
    }
}
