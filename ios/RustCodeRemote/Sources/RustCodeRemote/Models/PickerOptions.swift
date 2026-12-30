import Foundation

extension SessionSnapshot {
    public var fastMode: Bool? {
        if capabilities.contains("fast_mode_on") { return true }
        if capabilities.contains("fast_mode_off") { return false }
        return nil
    }
}

extension SessionModelChoice {
    public static func pickerEfforts(_ advertised: [String], current: String, harness: String?) -> [String] {
        let off = ["off", "none", "default"]
        var levels = orderedEfforts(advertised.filter { !$0.isEmpty && $0 != "auto" })
        let supportedOff = levels.first { off.contains($0) }
        levels.removeAll { off.contains($0) && $0 != supportedOff }
        if levels.count < 2 {
            let extra = switch harness {
            case "claude-code", "claude": ["low", "medium", "high", "max"]
            case "codex": ["low", "medium", "high", "xhigh"]
            default: ["low", "medium", "high"]
            }
            levels = orderedEfforts(levels + extra.filter { !levels.contains($0) })
        }
        if !current.isEmpty, current != "auto", !off.contains(current), !levels.contains(current) {
            levels = orderedEfforts(levels + [current])
        }
        if supportedOff == nil, levels.contains("low") { levels.removeAll { $0 == "minimal" } }
        return levels
    }
}

extension RemoteStore {
    public var pickerSettings: SessionSettings? {
        guard let snapshot = attached else { return nil }
        let saved = savedByID[snapshot.session.sessionID]
        let live = selectedSession
        let harness = live?.harness ?? saved?.harness
        var settings = snapshot.settings ?? SessionSettings(
            models: [], selectedModel: "", reasoningEffort: "", canChange: false
        )
        if settings.selectedModel.isEmpty {
            settings.selectedModel = [live?.model, saved?.model].compactMap { $0 }.first { !$0.isEmpty } ?? ""
        }
        guard !settings.selectedModel.isEmpty else { return nil }
        if let harness {
            let catalog = modelEfforts[harness] ?? [:]
            for i in settings.models.indices where settings.models[i].reasoningEfforts.isEmpty {
                let item = settings.models[i]
                settings.models[i].reasoningEfforts = catalog[item.id] ?? catalog[item.model] ?? []
            }
            var known = Set(settings.models.flatMap { [$0.model, $0.id] })
            let groups = LaunchChoice.groups(history: history, live: sessions, catalog: launchModels)
            for item in groups.first(where: { $0.first?.harness == harness }) ?? [] {
                guard known.insert(item.model).inserted else { continue }
                settings.models.append(SessionModelChoice(id: item.model, model: item.model,
                    reasoningEfforts: modelEfforts[harness]?[item.model] ?? []))
            }
        }
        if !settings.models.contains(where: { $0.id == settings.selectedModel }) {
            settings.models.insert(SessionModelChoice(id: settings.selectedModel, model: settings.selectedModel,
                                                     reasoningEfforts: harness.flatMap { modelEfforts[$0]?[settings.selectedModel] } ?? []), at: 0)
        }
        return settings
    }
}

extension SessionSettings {
    public func displayEffort(defaultEffort: String?) -> String {
        if !reasoningEffort.isEmpty && reasoningEffort != "auto" { return reasoningEffort }
        guard let value = defaultEffort, value != "auto",
              models.first(where: { $0.id == selectedModel })?.reasoningEfforts.contains(value) == true else { return "" }
        return value
    }
}
