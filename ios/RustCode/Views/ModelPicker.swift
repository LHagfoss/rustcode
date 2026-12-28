import RustCodeRemote
import SwiftUI

struct ModelPicker: View {
    let settings: SessionSettings
    let harness: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var preview: Int?
    @State private var choosingEffort = false
    let apply: (String, String) -> Void
    @State private var choosing = false
    @State private var query = ""
    @Environment(\.isEnabled) private var enabled

    private var selected: SessionModelChoice? {
        settings.models.first { $0.id == settings.selectedModel }
    }

    private func choose(_ model: SessionModelChoice) {
        choosing = false
        guard model.id != settings.selectedModel, let first = model.reasoningEfforts.first else { return }
        let levels = model.reasoningEfforts
        let fallback = levels.contains("default") ? "default" : first
        apply(model.id, levels.contains(settings.reasoningEffort) ? settings.reasoningEffort : fallback)
    }

    var body: some View {
        let title = [selected?.model, settings.selectedModel].compactMap { $0 }.first { !$0.isEmpty } ?? "Model"
        let effort = SessionModelChoice.effortLabel(settings.reasoningEffort)
        HStack(spacing: 8) {
            Button { query = ""; choosing = true } label: { modelLabel(title) }
                .disabled(settings.models.isEmpty)
                .accessibilityLabel("Model")
                .accessibilityValue(title)
                .accessibilityIdentifier("model-picker")
            if let levels = selected?.reasoningEfforts, levels.count > 1 {
                Button {
                    preview = nil
                    choosingEffort = true
                } label: {
                    Label(effort, systemImage: "gauge.with.dots.needle.67percent")
                        .font(.subheadline.weight(.medium))
                        .padding(.horizontal, 10).frame(minHeight: 32)
                        .background(.fill.quaternary, in: Capsule())
                        .frame(minHeight: 44).contentShape(Rectangle())
                }
                .popover(isPresented: $choosingEffort) {
                    effortSlider(levels, index: levels.firstIndex(of: settings.reasoningEffort) ?? 0)
                        .frame(width: 268).padding(10)
                        .presentationCompactAdaptation(.popover)
                }
                .layoutPriority(1)
                .accessibilityLabel("Reasoning effort")
                .accessibilityValue(effort)
                .accessibilityIdentifier("effort-picker")
            }
        }
        .lineLimit(1)
        .buttonStyle(.plain)
        .foregroundStyle(.primary)
        .sensoryFeedback(.selection, trigger: settings.selectedModel)
        .onChange(of: enabled) { if !enabled { choosing = false; choosingEffort = false } }
        .sheet(isPresented: $choosing) {
            NavigationStack {
                Group {
                    if settings.models.count > 6 {
                        choices.searchable(text: $query, prompt: "Search models")
                    } else {
                        choices
                    }
                }
                .navigationTitle("Model")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("Cancel", role: .cancel) { choosing = false } }
            }
            .presentationDetents(settings.models.count <= 4 ? [.height(CGFloat(104 + 56 * settings.models.count)), .large] : [.medium, .large])
            .presentationDragIndicator(.visible)
        }
    }

    private func modelLabel(_ title: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: harnessIcon(harness))
            Text(title).fontWeight(.semibold).truncationMode(.middle)
            Image(systemName: "chevron.down").font(.caption2.bold()).foregroundStyle(.secondary)
        }
        .font(.subheadline).frame(minHeight: 44).contentShape(Rectangle())
    }

    private var choices: some View {
        List(settings.models.filter { query.isEmpty || $0.model.localizedStandardContains(query) }, id: \.id) { model in
            let checked = model.id == settings.selectedModel
            Button { choose(model) } label: {
                HStack {
                    Image(systemName: harnessIcon(harness))
                    Text(model.model.isEmpty ? model.id : model.model)
                    Spacer()
                    if checked { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(.tint) }
                }
                .frame(minHeight: 36)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(checked ? .isSelected : [])
            .disabled(model.reasoningEfforts.isEmpty)
        }
    }

    private func chooseEffort(_ level: String) {
        choosingEffort = false
        if level != settings.reasoningEffort { apply(settings.selectedModel, level) }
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
