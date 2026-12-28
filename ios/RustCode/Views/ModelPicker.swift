import RustCodeRemote
import SwiftUI

struct ModelPicker: View {
    let settings: SessionSettings
    let apply: (String, String) -> Void
    @State private var choosing = false
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        let model = settings.models.first { $0.id == settings.selectedModel }
        let name = model?.model ?? settings.selectedModel
        let effort = SessionModelChoice.effortLabel(settings.reasoningEffort)
        Button { choosing = true } label: {
            HStack(spacing: 5) {
                Text(name).fontWeight(.semibold).truncationMode(.middle)
                Text(effort).foregroundStyle(.secondary).layoutPriority(1)
                Image(systemName: "chevron.down").font(.caption2.bold()).foregroundStyle(.secondary)
            }
            .font(.subheadline)
            .lineLimit(1)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Model and effort")
        .accessibilityValue("\(name), \(effort)")
        .accessibilityIdentifier("model-picker")
        .sensoryFeedback(.selection, trigger: choosing) { _, shown in shown }
        .onChange(of: enabled) { if !enabled { choosing = false } }
        .sheet(isPresented: $choosing) {
            ModelOptions(settings: settings, apply: apply)
                .id(settings)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
    }
}

private struct ModelOptions: View {
    let settings: SessionSettings
    let apply: (String, String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var selection: SessionModelChoice?
    @State private var effort: String?
    @State private var query = ""

    private var selected: SessionModelChoice? {
        selection ?? settings.models.first { $0.id == settings.selectedModel }
    }

    private var level: String { effort ?? settings.reasoningEffort }

    var body: some View {
        NavigationStack {
            List {
                if let levels = selected?.reasoningEfforts, !levels.isEmpty {
                    Section("Reasoning effort") {
                        if levels.count <= 4 && !typeSize.isAccessibilitySize {
                            Picker("Reasoning effort", selection: Binding(get: { level }, set: { effort = $0 })) {
                                ForEach(levels, id: \.self) { value in
                                    Text(SessionModelChoice.effortLabel(value)).tag(value)
                                }
                            }
                            .pickerStyle(.segmented)
                            .listRowBackground(Color.clear)
                            .listRowInsets(EdgeInsets())
                        } else {
                            ForEach(levels, id: \.self) { value in
                                option(SessionModelChoice.effortLabel(value), checked: value == level) { effort = value }
                            }
                        }
                    }
                }
                Section("Model") {
                    if settings.models.count > 6 {
                        TextField("Search models", text: $query)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                    ForEach(settings.models.filter { query.isEmpty || $0.model.localizedStandardContains(query) }, id: \.id) { model in
                        option(model.model, checked: selected?.id == model.id) {
                            selection = model
                            if !model.reasoningEfforts.contains(level) {
                                effort = model.reasoningEfforts.contains("default") ? "default" : model.reasoningEfforts.first
                            }
                        }
                        .disabled(model.reasoningEfforts.isEmpty)
                    }
                }
            }
            .sensoryFeedback(.selection, trigger: selected?.id)
            .sensoryFeedback(.selection, trigger: level)
            .navigationTitle("Model and effort")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", role: .cancel) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        if let selected, selected.id != settings.selectedModel || level != settings.reasoningEffort {
                            apply(selected.id, level)
                        }
                        dismiss()
                    }
                    .disabled(selected?.reasoningEfforts.contains(level) != true)
                }
            }
        }
    }

    private func option(_ title: String, checked: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Text(title).foregroundStyle(.primary)
                Spacer()
                if checked { Image(systemName: "checkmark").foregroundStyle(.tint).fontWeight(.semibold) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(checked ? .isSelected : [])
    }
}
