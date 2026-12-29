import RustCodeRemote
import SwiftUI

enum ComposerPanel {
    case models, effort, options, photos
}

func harnessTitle(_ id: String) -> String {
    switch id.lowercased() {
    case "claude-code", "claude": "Claude Code"
    case "gemini-cli": "Gemini CLI"
    case "opencode": "OpenCode"
    case "rustcode": "RustCode"
    default: id.capitalized
    }
}

func modelTitle(_ raw: String) -> String {
    let name = String(raw.split(separator: "/").last ?? "")
    let key = name.lowercased()
    let aliases = ["opus": "Opus 5.5", "sonnet": "Sonnet 5", "haiku": "Haiku 5.5", "fable": "Fable 5.2"]
    if let alias = aliases[key] { return alias }
    var parts = key.split { $0 == "-" || $0 == " " }.map(String.init)
    guard let first = parts.first else { return name }
    if first.hasPrefix("glm") {
        let version = first.dropFirst(3)
        let number = version.count == 2 && version.allSatisfy(\.isNumber)
            ? String(version.prefix(1)) + "." + version.suffix(1) : String(version)
        parts.removeFirst()
        return (["GLM", number] + parts.map { $0 == "unc" ? "UNC" : $0.capitalized })
            .filter { !$0.isEmpty }.joined(separator: " ")
    }
    guard ["claude", "gpt", "gemini"].contains(first) else { return name }
    if first == "claude", parts.count > 1 {
        parts.removeFirst()
        if parts.count >= 3, Int(parts[1]) != nil, parts[2].count == 1, Int(parts[2]) != nil {
            let minor = parts.remove(at: 2)
            parts[1] += "." + minor
        }
    }
    return parts.map { $0 == "gpt" ? "GPT" : $0.capitalized }.joined(separator: " ")
        .replacingOccurrences(of: "Flash Lite", with: "Flash-Lite")
}

struct HarnessMark: View {
    let harness: String?
    var body: some View {
        let key = harness?.lowercased() ?? ""
        let names = ["codex": "OPENAI", "openai": "OPENAI", "claude": "CLAUDE", "claude-code": "CLAUDE",
                     "gemini": "GEMINI", "gemini-cli": "GEMINI", "opencode": "OPENCODE", "pi": "PI"]
        Group {
            if let name = names[key] {
                Image("Mark" + name).renderingMode(name == "PI" ? .original : .template).resizable().scaledToFit()
                    .foregroundStyle(name == "CLAUDE" ? Color.orange : name == "GEMINI" ? .blue : .primary)
            } else if key == "rustcode" {
                Image("Logo").resizable().scaledToFit()
            } else { Image(systemName: harnessIcon(harness)).resizable().scaledToFit() }
        }
        .frame(width: 17, height: 17).padding(2).fixedSize().accessibilityHidden(true)
    }
}

struct ModelRow: View {
    let title: String
    let harness: String?
    let selected: Bool
    let choose: () -> Void

    var body: some View {
        Button(action: choose) {
            HStack(spacing: 10) {
                HarnessMark(harness: harness)
                Text(modelTitle(title)).font(.subheadline.weight(.medium))
                Spacer()
                if let harness, !harness.isEmpty { Text(harnessTitle(harness)).font(.caption).foregroundStyle(.secondary) }
                if selected { Image(systemName: "checkmark").font(.caption.bold()).foregroundStyle(.tint) }
            }
            .lineLimit(1).frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(modelTitle(title))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct ModelList<Content: View>: View {
    let count: Int
    @ViewBuilder let content: () -> Content
    var body: some View {
        ScrollView {
            LazyVStack(spacing: 0) { content() }
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: CGFloat(min(count, 4) * 44))
        .padding(.horizontal, 12)
    }
}

struct ModelPicker: View {
    @Binding var panel: ComposerPanel?
    let expanded: Bool
    let settings: SessionSettings
    let harness: String?
    let apply: (String, String) -> Void
    private var selected: SessionModelChoice? {
        settings.models.first { $0.id == settings.selectedModel }
    }

    private func choose(_ model: SessionModelChoice) {
        panel = nil
        guard model.id != settings.selectedModel, let first = model.reasoningEfforts.first else { return }
        let levels = model.reasoningEfforts
        let fallback = levels.contains("default") ? "default" : first
        apply(model.id, levels.contains(settings.reasoningEffort) ? settings.reasoningEffort : fallback)
    }

    var body: some View {
        let title = [selected?.model, settings.selectedModel].compactMap { $0 }.first { !$0.isEmpty } ?? "Model"
        let levels = selected?.reasoningEfforts ?? []
        if expanded && panel == .models {
            ModelList(count: settings.models.count) {
                ForEach(settings.models, id: \.id) { model in
                    ModelRow(title: model.model.isEmpty ? model.id : model.model, harness: harness,
                             selected: model.id == settings.selectedModel) { choose(model) }
                        .disabled(model.reasoningEfforts.isEmpty)
                }
            }
        } else {
            if !expanded {
                Button { panel = panel == .models ? nil : .models } label: { ModelLabel(title: title, harness: harness) }
                    .buttonStyle(.plain)
                    .disabled(settings.models.isEmpty)
                    .accessibilityLabel("Model")
                    .accessibilityValue(modelTitle(title))
                    .accessibilityIdentifier("model-picker")
                    .sensoryFeedback(.impact(flexibility: .soft, intensity: 0.32), trigger: settings.selectedModel)
            }
            EffortPicker(panel: $panel, expanded: expanded, title: modelTitle(title), levels: levels, value: settings.reasoningEffort) {
                apply(settings.selectedModel, $0)
            }
        }
    }
}

struct ModelLabel: View {
    let title: String
    let harness: String?

    var body: some View {
        HStack(spacing: 5) {
            HarnessMark(harness: harness)
            Text(modelTitle(title)).lineLimit(1).truncationMode(.middle)
            Image(systemName: "chevron.down").font(.caption2.bold()).foregroundStyle(.secondary)
        }
        .foregroundStyle(.primary)
        .font(.subheadline.weight(.medium)).padding(.horizontal, 8)
        .frame(minHeight: 44).contentShape(Rectangle())
    }
}

struct EffortPicker: View {
    @Binding var panel: ComposerPanel?
    let expanded: Bool
    var title: String = "Effort"
    let levels: [String]
    let value: String
    let apply: (String) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var preview: Double?

    private func label(_ level: String) -> String {
        level.isEmpty ? "Auto" : SessionModelChoice.effortLabel(level)
    }

    var body: some View {
        let index = levels.firstIndex(of: value) ?? 0
        if expanded {
            if panel == .effort {
                if levels.count > 1 {
                    effortSlider(levels, index: index)
                        .onChange(of: value) { preview = nil }
                        .onDisappear { preview = nil }
                } else {
                    Text("This model has a fixed effort.").font(.subheadline).padding()
                }
            }
        } else {
            Button {
                panel = panel == .effort ? nil : .effort
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "dial.medium")
                        .rotationEffect(.degrees(reduceMotion ? 0 : Double(index) * 45))
                        .animation(reduceMotion ? nil : .smooth, value: index)
                    Text(label(value)).lineLimit(1).contentTransition(.numericText())
                }
                .font(.caption.weight(.semibold))
                .padding(.horizontal, 10).frame(minHeight: 32)
                .background(.fill.quaternary, in: Capsule())
                .frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .layoutPriority(1)
            .accessibilityLabel("Reasoning effort")
            .accessibilityValue(label(value))
            .accessibilityIdentifier("effort-picker")
        }
    }

    private func chooseEffort(_ level: String) {
        withAnimation(reduceMotion ? nil : .smooth(duration: 0.28)) {
            preview = levels.firstIndex(of: level).map { Double($0) }
        }
        if level != value { apply(level) }
    }

    private func effortSlider(_ levels: [String], index: Int) -> some View {
        let progress = min(preview ?? Double(index), Double(levels.count - 1))
        let position = Int(progress.rounded())
        let label = self.label(levels[position])
        return VStack(spacing: 4) {
            Button { panel = .models } label: {
                HStack(spacing: 6) {
                    Text(title).fontWeight(.semibold).lineLimit(1)
                    Text(label).foregroundStyle(.secondary).contentTransition(.numericText())
                    Image(systemName: "chevron.right").font(.caption2.bold()).foregroundStyle(.secondary)
                }
                .font(.subheadline).frame(minHeight: 36)
            }
            .buttonStyle(.plain)
            GeometryReader { geo in
                let step = max(0, geo.size.width - 44) / Double(levels.count - 1)
                let offset = progress * step
                ZStack(alignment: .leading) {
                    Capsule().fill(.fill.tertiary)
                    Capsule().fill(.blue.gradient).frame(width: offset + 44)
                    ForEach(levels.indices, id: \.self) { i in
                        Circle().fill(.primary.opacity(0.32)).frame(width: 7, height: 7)
                            .offset(x: 18.5 + Double(i) * step)
                    }
                    Circle().fill(.white).shadow(color: .black.opacity(0.16), radius: 3, y: 1)
                        .frame(width: 36, height: 36).offset(x: offset + 4)
                }
                .frame(height: 44).padding(.vertical, 4)
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0).onChanged { drag in
                    preview = min(Double(levels.count - 1), max(0, (drag.location.x - 22) / max(step, 1)))
                }.onEnded { drag in
                    let end = Int(((drag.location.x - 22) / max(step, 1)).rounded())
                    chooseEffort(levels[min(levels.count - 1, max(0, end))])
                })
            }
            .frame(height: 52)
            .accessibilityRepresentation {
                Slider(value: Binding(get: { progress }, set: { next in
                    chooseEffort(levels[min(levels.count - 1, max(0, Int(next.rounded())))])
                }), in: 0...Double(levels.count - 1), step: 1)
                .accessibilityLabel("Reasoning effort")
                .accessibilityValue(label)
            }
            .sensoryFeedback(.impact(flexibility: .soft, intensity: 0.24), trigger: position)
        }
        .padding(12)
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
