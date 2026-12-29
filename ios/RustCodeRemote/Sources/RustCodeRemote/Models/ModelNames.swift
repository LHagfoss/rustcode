import Foundation

public func modelTitle(_ raw: String, labels: [String: String]? = nil) -> String {
    let path = raw.split(separator: "/").map(String.init)
    func normalized(_ part: String) -> String { part.lowercased().filter { $0.isLetter || $0.isNumber } }
    let providers = path.dropLast().map(normalized)
    let label = labels?[raw]?.split(whereSeparator: \.isWhitespace).joined(separator: " ") ?? ""
    var name = label.isEmpty || label == raw ? path.last ?? raw : label
    while let slash = name.firstIndex(of: "/"), providers.contains(normalized(String(name[..<slash]))) {
        name = String(name[name.index(after: slash)...])
    }
    if name.hasSuffix(")"), let start = name.range(of: " (", options: .backwards) {
        let words = name[start.upperBound...].dropLast().lowercased().split { !$0.isLetter && !$0.isNumber }
        if !words.isEmpty && words.allSatisfy({ word in providers.contains { $0.contains(String(word)) } }) {
            name = String(name[..<start.lowerBound])
        }
    }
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
    if first == "deepseek", parts.count > 1 {
        return "DeepSeek " + parts.dropFirst().map { $0.capitalized }.joined(separator: " ")
    }
    if first == "gpt" || first == "gemini" {
        guard parts.count > 1, parts[1].first?.isNumber == true else { return name }
    } else if first != "claude" { return name }
    if first == "claude", parts.count > 1 {
        parts.removeFirst()
        parts.removeAll { $0.count == 8 && Int($0) != nil }
        if parts.count >= 3, Int(parts[1]) != nil, parts[2].count == 1, Int(parts[2]) != nil {
            let minor = parts.remove(at: 2)
            parts[1] += "." + minor
        }
    }
    return parts.map { $0 == "gpt" ? "GPT" : $0.capitalized }.joined(separator: " ")
        .replacingOccurrences(of: "Flash Lite", with: "Flash-Lite")
}

extension LaunchChoice {
    public static func recent(history: [SavedSession], live: [SessionSummary], available: Set<Self>) -> [Self] {
        var entries = [(Date, Self)]()
        for item in live {
            if let harness = item.harness, let date = item.lastActiveAt {
                entries.append((date, Self(harness: harness, model: item.model)))
            }
        }
        for item in history {
            if let harness = item.harness, let model = item.model, let date = item.updatedAt {
                entries.append((date, Self(harness: harness, model: model)))
            }
        }
        var remaining = available
        var result = [Self]()
        for (_, choice) in entries.sorted(by: { $0.0 > $1.0 }) where remaining.remove(choice) != nil {
            result.append(choice)
            if result.count == 5 { break }
        }
        return result
    }
}
