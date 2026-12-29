import RustCodeRemote
import SwiftUI

enum ComposerPanel {
    case models, effort, options, photos
}

func harnessTitle(_ id: String) -> String {
    switch id.lowercased() {
    case "claude-code", "claude": "Claude Code"
    case "gemini-cli", "gemini": "Gemini CLI"
    case "opencode": "OpenCode"
    case "rustcode": "RustCode"
    default: id.capitalized
    }
}

func modelTitle(_ raw: String, labels: [String: String]? = nil) -> String {
    if let label = labels?[raw], !label.isEmpty { return label }
    let name = String(raw.split(separator: "/").last ?? "")
    let key = name.lowercased()
    let aliases = ["opus": "Opus", "sonnet": "Sonnet", "haiku": "Haiku", "fable": "Fable"]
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
    var model = ""
    var body: some View {
        let key = LaunchChoice.mark(for: model, harness: harness)?.lowercased() ?? ""
        let names = ["codex": "OPENAI", "openai": "OPENAI", "claude": "CLAUDE", "claude-code": "CLAUDE",
                     "antigravity": "GEMINI", "gemini": "GEMINI", "gemini-cli": "GEMINI", "opencode": "OPENCODE", "pi": "PI"]
        Group {
            if names[key] == "GEMINI" {
                Image("MarkGEMINI").renderingMode(.template).resizable().scaledToFit()
                    .foregroundStyle(AngularGradient(colors: [.blue, .blue, .green, .yellow, .red, .blue], center: .center))
            } else if let name = names[key] {
                Image("Mark" + name).renderingMode(name == "PI" ? .original : .template).resizable().scaledToFit()
                    .foregroundStyle(name == "CLAUDE" ? Color.orange : .primary)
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
    var labels: [String: String]? = nil
    let selected: Bool
    let choose: () -> Void

    var body: some View {
        Button(action: choose) {
            HStack(spacing: 10) {
                HarnessMark(harness: harness, model: title)
                Text(modelTitle(title, labels: labels)).font(.body.weight(selected ? .semibold : .regular))
                    .multilineTextAlignment(.leading)
                Spacer(minLength: 4)
                if selected { Image(systemName: "checkmark").font(.subheadline.bold()) }
            }
            .frame(minHeight: 44)
            .padding(.horizontal, 12)
            .background(.primary.opacity(selected ? 0.075 : 0), in: .rect(cornerRadius: 16))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(modelTitle(title, labels: labels))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct ModelGroupTitle: View {
    let harness: String

    var body: some View {
        Text(harnessTitle(harness))
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.secondary)
            .accessibilityAddTraits(.isHeader)
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
    }
}

struct ModelList<Content: View>: View {
    @Binding var panel: ComposerPanel?
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(spacing: 12) {
            ScrollView {
                LazyVStack(spacing: 1) { content() }
            }
            .scrollBounceBehavior(.basedOnSize)
            Button { panel = nil } label: {
                Text("Done").font(.body.weight(.semibold))
                    .foregroundStyle(Color(uiColor: .systemBackground))
                    .frame(maxWidth: .infinity, minHeight: 50)
                    .background(Color(uiColor: .label), in: Capsule())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 16)
        .padding(.top, 20)
        .padding(.bottom, 10)
        .presentationDetents([.fraction(0.64), .large])
        .presentationDragIndicator(.visible)
    }
}

private func effortLabel(_ value: String) -> String {
    value.isEmpty ? "Auto" : SessionModelChoice.effortLabel(value)
}

struct ModelControl<Models: View>: View {
    @Binding var panel: ComposerPanel?
    let title: String
    let effort: String
    let identifier: String
    @ViewBuilder let models: () -> Models

    var body: some View {
        Button { panel = .effort } label: {
            HStack(spacing: 5) {
                Text(title).fontWeight(.semibold).truncationMode(.middle)
                Text(effortLabel(effort)).foregroundStyle(.secondary).layoutPriority(1)
            }
            .font(.subheadline)
            .lineLimit(1)
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Model and effort")
        .accessibilityValue(title + ", " + effortLabel(effort))
        .accessibilityIdentifier(identifier)
        .sheet(isPresented: Binding(get: { panel == .models }, set: { shown in
            if !shown && panel == .models { panel = nil }
        })) {
            models()
        }
    }
}

struct ModelPicker: View {
    @Binding var panel: ComposerPanel?
    let expanded: Bool
    let settings: SessionSettings
    let harness: String?
    let labels: [String: String]?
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
        let levels = SessionModelChoice.orderedEfforts(selected?.reasoningEfforts ?? [])
        if expanded {
            if panel == .effort {
                EffortPicker(panel: $panel, title: modelTitle(title, labels: labels), levels: levels, value: settings.reasoningEffort) {
                    apply(settings.selectedModel, $0)
                }
            }
        } else {
            ModelControl(panel: $panel, title: modelTitle(title, labels: labels), effort: settings.reasoningEffort, identifier: "model-picker") {
                ModelList(panel: $panel) {
                    if let harness { ModelGroupTitle(harness: harness) }
                    ForEach(settings.models, id: \.id) { model in
                        ModelRow(title: model.model.isEmpty ? model.id : model.model, harness: harness, labels: labels,
                                 selected: model.id == settings.selectedModel) { choose(model) }
                            .disabled(model.reasoningEfforts.isEmpty)
                    }
                }
            }
            .disabled(settings.models.isEmpty)
        }
    }
}

struct EffortPicker: View {
    @Binding var panel: ComposerPanel?
    let title: String
    let levels: [String]
    let value: String
    let apply: (String) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var preview: Double?

    var body: some View {
        let index = levels.firstIndex(of: value) ?? 0
        let progress = min(preview ?? Double(index), Double(max(levels.count - 1, 0)))
        let position = Int(progress.rounded())
        let label = effortLabel(levels.indices.contains(position) ? levels[position] : value)
        VStack(spacing: 18) {
            Button { panel = .models } label: {
                HStack(spacing: 5) {
                    Text(title).fontWeight(.semibold).lineLimit(1)
                    Text(label).foregroundStyle(.secondary).contentTransition(.numericText())
                    Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.secondary)
                }
                .font(.title3).frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Choose model")
            .accessibilityValue(title + ", " + label)
            .accessibilityIdentifier("choose-model")
            if levels.count > 1 {
                effortSlider(progress: progress, label: label)
                    .onChange(of: value) { preview = nil }
                    .onChange(of: position) { ComposerHaptics.shared.pulse(.step) }
            } else {
                Text("Fixed effort").font(.callout).foregroundStyle(.secondary).frame(height: 52)
            }
        }
        .frame(maxWidth: 340)
        .transition(.opacity)
    }

    private func chooseEffort(_ level: String) {
        withAnimation(reduceMotion ? nil : .smooth(duration: 0.28)) {
            preview = levels.firstIndex(of: level).map { Double($0) }
        }
        if level != value { apply(level) }
    }

    private func effortSlider(progress: Double, label: String) -> some View {
        GeometryReader { geo in
            let step = max(0, geo.size.width - 48) / Double(levels.count - 1)
            let offset = progress * step
            ZStack(alignment: .leading) {
                Capsule().fill(Color(red: 0.30, green: 0.65, blue: 0.96)).frame(width: offset + 48)
                ForEach(levels.indices, id: \.self) { i in
                    Circle().fill(Color(uiColor: .label).opacity(0.3)).frame(width: 12, height: 12)
                        .offset(x: 18 + Double(i) * step)
                }
                Circle().fill(.white).shadow(color: .black.opacity(0.16), radius: 3, y: 1)
                    .frame(width: 40, height: 40).offset(x: offset + 4)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: 48)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { drag in
                preview = min(Double(levels.count - 1), max(0, (drag.location.x - 24) / max(step, 1)))
            }.onEnded { drag in
                let end = Int(((drag.location.x - 24) / max(step, 1)).rounded())
                chooseEffort(levels[min(levels.count - 1, max(0, end))])
            })
        }
        .frame(height: 48)
        .accessibilityRepresentation {
            Slider(value: Binding(get: { progress }, set: { next in
                chooseEffort(levels[min(levels.count - 1, max(0, Int(next.rounded())))])
            }), in: 0...Double(levels.count - 1), step: 1)
            .accessibilityLabel("Reasoning effort")
            .accessibilityValue(label)
        }
        .padding(12)
        .glassSurface(in: Capsule())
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
