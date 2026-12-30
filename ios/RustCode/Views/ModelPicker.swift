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
    let model: String
    let showHarness: Bool
    let selected: Bool
    let choose: () -> Void

    var body: some View {
        Button(action: choose) {
            HStack(spacing: 10) {
                HarnessMark(harness: harness, model: model)
                Text(title).font(.subheadline.weight(selected ? .semibold : .regular))
                    .lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 4)
                if showHarness, let harness {
                    Text(harnessTitle(harness)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                if selected { Image(systemName: "checkmark").font(.subheadline.bold()) }
            }
            .frame(minHeight: 44)
            .padding(.horizontal, 12)
            .background(.primary.opacity(selected ? 0.075 : 0), in: .rect(cornerRadius: 16))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityHint(showHarness ? harnessTitle(harness ?? "") : "")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct ModelGroupTitle: View {
    let title: String

    var body: some View {
        Text(title)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.secondary)
            .accessibilityAddTraits(.isHeader)
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
    }
}

struct ModelList: View {
    @Binding var panel: ComposerPanel?
    let groups: [[LaunchChoice]]
    let store: RemoteStore
    let selected: LaunchChoice?
    var names: [String: String] = [:]
    let choose: (LaunchChoice) -> Void
    @State private var query = ""

    private func title(_ item: LaunchChoice) -> String {
        let label = store.modelLabels[item.harness]?[item.model] ?? names[item.model]
        return modelTitle(item.model, labels: label.map { [item.model: $0] })
    }

    private func row(_ item: LaunchChoice, showHarness: Bool = false) -> some View {
        ModelRow(title: title(item), harness: item.harness, model: item.model,
                 showHarness: showHarness, selected: item == selected) { choose(item) }
    }

    var body: some View {
        let models = groups.flatMap { $0 }
        let terms = query.split(whereSeparator: \.isWhitespace)
        let recent = terms.isEmpty ? LaunchChoice.recent(history: store.history, live: store.sessions, available: Set(models)) : []
        let matches = groups.map { group in
            group.filter { item in
                guard !terms.isEmpty else { return !recent.contains(item) }
                let text = harnessTitle(item.harness) + " " + item.model + " " + title(item)
                return terms.allSatisfy { text.localizedStandardContains(String($0)) }
            }
        }.filter { !$0.isEmpty }
        VStack(spacing: 8) {
            HStack {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("Search models", text: $query)
                    .autocorrectionDisabled().textInputAutocapitalization(.never)
                if !query.isEmpty {
                    Button("Clear", systemImage: "xmark.circle.fill") { query = "" }
                        .labelStyle(.iconOnly)
                }
            }
            .padding(.horizontal, 14).frame(minHeight: 44)
            .background(.fill.quaternary, in: Capsule())
            ScrollView {
                LazyVStack(spacing: 0) {
                    if !recent.isEmpty {
                        ModelGroupTitle(title: "Recent")
                        ForEach(recent, id: \.self) { row($0, showHarness: groups.count > 1) }
                    }
                    ForEach(matches, id: \.self) { group in
                        if let first = group.first, !first.harness.isEmpty {
                            ModelGroupTitle(title: harnessTitle(first.harness))
                        }
                        ForEach(group, id: \.self) { row($0) }
                    }
                    if matches.isEmpty && recent.isEmpty {
                        ContentUnavailableView("No models found", systemImage: "magnifyingglass")
                    }
                }
            }
            .id(query)
            .scrollDismissesKeyboard(.interactively)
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
        .presentationDetents([.fraction(0.78), .large])
        .presentationDragIndicator(.visible)
    }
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
                Text(title).fontWeight(.medium).truncationMode(.tail)
                    .foregroundStyle(.primary)
                if !effort.isEmpty && effort != "auto" {
                    Text(SessionModelChoice.effortLabel(effort)).foregroundStyle(.secondary).layoutPriority(1)
                }
                Image(systemName: "chevron.down")
                    .font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
            .font(.subheadline)
            .lineLimit(1)
            .minimumScaleFactor(0.9)
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Model and effort")
        .accessibilityValue(effort.isEmpty || effort == "auto" ? title : title + ", " + SessionModelChoice.effortLabel(effort))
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
    let pendingEffort: String?
    let store: RemoteStore
    let settings: SessionSettings
    let harness: String?
    let labels: [String: String]?
    let fastMode: Binding<Bool>?
    let apply: (String, String) -> Void
    private var selected: SessionModelChoice? {
        settings.models.first { $0.id == settings.selectedModel }
    }

    private func choose(_ model: SessionModelChoice) {
        panel = nil
        guard model.id != settings.selectedModel else { return }
        let levels = SessionModelChoice.pickerEfforts(model.reasoningEfforts, current: "", harness: harness)
            .filter { model.reasoningEfforts.contains($0) }
        let fallback = levels.first ?? "low"
        apply(model.id, levels.contains(settings.reasoningEffort) ? settings.reasoningEffort : fallback)
    }

    var body: some View {
        let id = settings.selectedModel
        let label = labels?[id] ?? selected?.model
        let title = id.isEmpty ? "Model" : modelTitle(id, labels: label.map { [id: $0] })
        let effort = pendingEffort ?? settings.displayEffort(defaultEffort: store.modelDefaults[harness ?? ""]?[id])
        let levels = SessionModelChoice.pickerEfforts(selected?.reasoningEfforts ?? [], current: effort, harness: harness)
        if expanded {
            if panel == .effort {
                EffortPicker(panel: $panel, title: title, levels: levels, value: effort, fastMode: fastMode) {
                    apply(settings.selectedModel, $0.isEmpty ? "default" : $0)
                }
            }
        } else {
            ModelControl(panel: $panel, title: title, effort: effort.isEmpty ? "Effort" : effort, identifier: "model-picker") {
                let choices = settings.models.map { LaunchChoice(harness: harness ?? "", model: $0.id) }
                let names = Dictionary(settings.models.map { ($0.id, $0.model) }, uniquingKeysWith: { first, _ in first })
                ModelList(panel: $panel, groups: [choices], store: store,
                          selected: choices.first { $0.model == settings.selectedModel }, names: names) { item in
                    if let model = settings.models.first(where: { $0.id == item.model }) { choose(model) }
                }
            }
        }
    }
}

struct EffortPicker: View {
    @Binding var panel: ComposerPanel?
    let title: String
    let levels: [String]
    let value: String
    let fastMode: Binding<Bool>?
    let apply: (String) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @GestureState private var preview: Double?

    var body: some View {
        let index = levels.firstIndex(of: value) ?? 0
        let progress = min(max(preview ?? Double(index), 0), Double(max(levels.count - 1, 0)))
        let position = Int(progress.rounded())
        let label = SessionModelChoice.effortLabel(levels.indices.contains(position) ? levels[position] : value)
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
                    .animation(reduceMotion || preview != nil ? nil : .spring(duration: 0.34, bounce: 0.15), value: preview == nil)
                    .animation(reduceMotion ? nil : .smooth(duration: 0.22), value: value)
                    .onChange(of: position) { ComposerHaptics.shared.pulse(.step) }
            }
            if let fastMode {
                Toggle(isOn: fastMode) {
                    Label("Fast mode", systemImage: "bolt")
                        .font(.subheadline.weight(.medium))
                }
                .padding(.horizontal, 18)
                .frame(minHeight: 52)
                .glassSurface(in: Capsule())
                .accessibilityHint("Uses your plan’s allowance faster")
            }
        }
        .frame(maxWidth: 340)
        .transition(.opacity)
    }

    private func chooseEffort(_ level: String) {
        if level != value { apply(level) }
    }

    private func effortSlider(progress: Double, label: String) -> some View {
        GeometryReader { geo in
            let last = Double(levels.count - 1)
            let step = max(1, (geo.size.width - 72) / last)
            let offset = progress * step
            let overflow = ((preview ?? progress) - progress) * step
            let stretch = reduceMotion ? 0 : 10 * overflow / (42 + abs(overflow))
            let center = 36 + Double(levels.firstIndex(of: value) ?? 0) * step
            let position: (DragGesture.Value) -> Double = { drag in
                let grab = drag.startLocation.x - center
                let correction = abs(grab) <= 20 ? grab : 0
                return (drag.location.x - correction - 36) / step
            }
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
            .padding(12)
            .glassSurface(in: Capsule())
            .scaleEffect(x: 1 + abs(stretch) / max(1, geo.size.width), y: 1 - abs(stretch) / 240)
            .offset(x: stretch / 2)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0)
                .updating($preview) { drag, state, transaction in
                    transaction.disablesAnimations = true
                    state = position(drag)
                }
                .onEnded { drag in
                    let end = min(last, max(0, position(drag))).rounded()
                    chooseEffort(levels[Int(end)])
                })
        }
        .frame(height: 72)
        .accessibilityRepresentation {
            Slider(value: Binding(get: { progress }, set: { next in
                chooseEffort(levels[min(levels.count - 1, max(0, Int(next.rounded())))])
            }), in: 0...Double(levels.count - 1), step: 1)
            .accessibilityLabel("Reasoning effort")
            .accessibilityValue(label)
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
