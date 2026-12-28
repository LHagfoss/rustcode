import RustCodeRemote
import SwiftUI

struct ModelPicker: View {
    let settings: SessionSettings
    let harness: String?
    let apply: (String, String) -> Void
    private var selected: SessionModelChoice? {
        settings.models.first { $0.id == settings.selectedModel }
    }

    private func choose(_ model: SessionModelChoice) {
        guard model.id != settings.selectedModel, let first = model.reasoningEfforts.first else { return }
        let levels = model.reasoningEfforts
        let fallback = levels.contains("default") ? "default" : first
        apply(model.id, levels.contains(settings.reasoningEffort) ? settings.reasoningEffort : fallback)
    }

    var body: some View {
        let title = [selected?.model, settings.selectedModel].compactMap { $0 }.first { !$0.isEmpty } ?? "Model"
        let levels = selected?.reasoningEfforts ?? []
        HStack(spacing: 4) {
            Menu {
                ForEach(settings.models, id: \.id) { model in
                    Button { choose(model) } label: {
                        Label(model.model.isEmpty ? model.id : model.model,
                              systemImage: model.id == settings.selectedModel ? "checkmark" : harnessIcon(harness))
                    }
                    .disabled(model.reasoningEfforts.isEmpty)
                }
            } label: {
                ModelLabel(title: title, harness: harness)
            }
            .disabled(settings.models.isEmpty)
            .accessibilityLabel("Model")
            .accessibilityValue(title)
            .accessibilityIdentifier("model-picker")
            EffortPicker(levels: levels, value: settings.reasoningEffort) { apply(settings.selectedModel, $0) }
        }
        .sensoryFeedback(.selection, trigger: settings.selectedModel)
    }
}

struct ModelLabel: View {
    let title: String
    let harness: String?

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: harnessIcon(harness))
            Text(title).lineLimit(1).truncationMode(.middle)
            Image(systemName: "chevron.down").font(.caption2.bold()).foregroundStyle(.secondary)
        }
        .foregroundStyle(.primary)
        .font(.subheadline.weight(.medium)).padding(.horizontal, 8)
        .frame(minHeight: 44).contentShape(Rectangle())
    }
}

struct EffortPicker: View {
    let levels: [String]
    let value: String
    let apply: (String) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var preview: Int?
    @State private var choosingEffort = false

    private func label(_ level: String) -> String {
        level.isEmpty ? "Auto" : SessionModelChoice.effortLabel(level)
    }

    var body: some View {
        let index = levels.firstIndex(of: value) ?? 0
        Button {
            preview = nil
            choosingEffort = true
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "dial.medium")
                    .rotationEffect(.degrees(reduceMotion ? 0 : Double(index) * 45))
                    .animation(reduceMotion ? nil : .snappy, value: index)
                Text(label(value)).lineLimit(1).contentTransition(.numericText())
            }
            .font(.caption.weight(.semibold))
            .padding(.horizontal, 10).frame(minHeight: 32)
            .glassSurface(in: Capsule(), interactive: true)
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .layoutPriority(1)
        .accessibilityLabel("Reasoning effort")
        .accessibilityValue(label(value))
        .accessibilityIdentifier("effort-picker")
        .popover(isPresented: $choosingEffort) {
            Group {
                if levels.count > 1 {
                    effortSlider(levels, index: index)
                } else {
                    Text("This model uses the machine’s default effort.").font(.subheadline).padding()
                }
            }
            .frame(width: 268).padding(10)
            .presentationCompactAdaptation(.popover)
        }
    }

    private func chooseEffort(_ level: String) {
        choosingEffort = false
        if level != value { apply(level) }
    }

    private func effortSlider(_ levels: [String], index: Int) -> some View {
        let position = min(preview ?? index, levels.count - 1)
        let label = self.label(levels[position])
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
                    chooseEffort(levels[preview])
                }
            }
            .accessibilityLabel("Reasoning effort")
            .accessibilityValue(label)
            .accessibilityAdjustableAction { direction in
                let next = position + (direction == .increment ? 1 : -1)
                if levels.indices.contains(next) { chooseEffort(levels[next]) }
            }
            .sensoryFeedback(.selection, trigger: position)
        }
        .padding(12)
        .glassSurface(in: RoundedRectangle(cornerRadius: 18))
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
