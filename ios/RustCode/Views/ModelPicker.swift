import RustCodeRemote
import SwiftUI

struct ModelPicker: View {
    let settings: SessionSettings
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
                Menu {
                    Section("Reasoning effort") {
                        ForEach(levels, id: \.self) { level in
                            Button {
                                if level != settings.reasoningEffort { apply(settings.selectedModel, level) }
                            } label: {
                                option(SessionModelChoice.effortLabel(level), checked: settings.reasoningEffort == level)
                            }
                        }
                    }
                } label: {
                    Label(effort, systemImage: "gauge.with.dots.needle.67percent")
                        .font(.subheadline.weight(.medium))
                        .padding(.horizontal, 10).frame(minHeight: 32)
                        .background(.fill.quaternary, in: Capsule())
                        .frame(minHeight: 44).contentShape(Rectangle())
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
        .sensoryFeedback(.selection, trigger: [settings.selectedModel, settings.reasoningEffort])
        .onChange(of: enabled) { if !enabled { choosing = false } }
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

    @ViewBuilder
    private func option(_ title: String, checked: Bool) -> some View {
        if checked { Label(title, systemImage: "checkmark") }
        else { Text(title) }
    }
}
