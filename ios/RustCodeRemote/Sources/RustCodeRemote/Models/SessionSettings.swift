import Foundation

public struct LaunchChoice: Codable, Hashable, Sendable {
    public let harness: String
    public let model: String

    public init(harness: String, model: String) {
        self.harness = harness
        self.model = model
    }

    public func available(in catalog: [String: [String]]?) -> Bool {
        guard !(harness == "claude-code" && model == "default") else { return false }
        guard let catalog else { return true }
        guard let models = catalog[harness] else { return false }
        return models.isEmpty || models.contains(model)
    }

    public static func groups(history: [SavedSession], live: [SessionSummary],
                              catalog: [String: [String]]? = nil, including selection: LaunchChoice? = nil) -> [[Self]] {
        var order = [String]()
        var grouped = [String: [Self]]()
        var seen = Set<Self>()

        func add(_ harness: String?, _ model: String?) {
            guard let harness, !harness.isEmpty, let model, !model.isEmpty else { return }
            let choice = Self(harness: harness, model: model)
            guard seen.insert(choice).inserted, choice.available(in: catalog) else { return }
            if grouped[harness] == nil { order.append(harness) }
            grouped[harness, default: []].append(choice)
        }

        for item in history { add(item.harness, item.model) }
        for item in live { add(item.harness, item.model) }
        if let catalog {
            for harness in catalog.keys.sorted() {
                for model in catalog[harness] ?? [] { add(harness, model) }
            }
        }
        if let selection { add(selection.harness, selection.model) }
        return order.compactMap { grouped[$0] }
    }

    public static func mark(for model: String, harness: String?) -> String? {
        let name = model.lowercased()
        if name.contains("gemini") { return "gemini" }
        let parts = name.split { !$0.isLetter && !$0.isNumber }
        if parts.contains(where: { ["claude", "opus", "sonnet", "haiku", "fable"].contains($0) }) { return "claude" }
        if parts.contains(where: { ["gpt", "chatgpt", "openai", "codex", "o1", "o3", "o4"].contains($0) }) { return "codex" }
        return harness
    }
}

public struct SessionModelChoice: Hashable, Sendable {
    public var id: String
    public var model: String
    public var reasoningEfforts: [String]
    public init(id: String, model: String, reasoningEfforts: [String]) {
        self.id = id
        self.model = model
        self.reasoningEfforts = reasoningEfforts
    }

    public static func orderedEfforts(_ values: [String]) -> [String] {
        let order = ["off", "none", "default", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
        func rank(_ value: String) -> Int { order.firstIndex(of: value.lowercased()) ?? order.count }
        return values.sorted { rank($0) < rank($1) }
    }

    /// How an effort level reads in the picker: `Off` for the desktop default,
    /// `xHigh` (not the awkward `Xhigh`), else the first letter capitalised.
    /// The wire value is unchanged.
    public static func effortLabel(_ effort: String) -> String {
        switch effort {
        case "default", "none", "off": return "Off"
        case "xhigh": return "xHigh"
        default: return effort.prefix(1).uppercased() + effort.dropFirst()
        }
    }
}

/// Choices supplied by the host, scoped to this session. Absence means unsupported.
public struct SessionSettings: Hashable, Sendable {
    public var models: [SessionModelChoice]
    public var selectedModel: String
    public var reasoningEffort: String
    public var canChange: Bool
    public init(models: [SessionModelChoice], selectedModel: String, reasoningEffort: String, canChange: Bool) {
        self.models = models
        self.selectedModel = selectedModel
        self.reasoningEffort = reasoningEffort
        self.canChange = canChange
    }
}

/// The terminal's command catalog, including actions presented natively by the app.
public struct SessionCommandChoice: Codable, Hashable, Sendable, Identifiable {
    public var name: String
    public var description: String
    public var insertion: String
    public var action: String
    public var id: String { name }
    public init(name: String, description: String, insertion: String, action: String = "execute") {
        self.name = name; self.description = description; self.insertion = insertion; self.action = action
    }
}
