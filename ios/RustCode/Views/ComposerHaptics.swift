import UIKit

@MainActor
final class ComposerHaptics {
    static let shared = ComposerHaptics()
    private let impact = UIImpactFeedbackGenerator(style: .soft)
    private let selection = UISelectionFeedbackGenerator()

    enum Feedback {
        case open, dismiss, step
    }

    func pulse(_ feedback: Feedback) {
        switch feedback {
        case .open:
            impact.impactOccurred()
            selection.prepare()
            impact.prepare()
        case .dismiss:
            impact.impactOccurred(intensity: 0.75)
        case .step:
            selection.selectionChanged()
            selection.prepare()
        }
    }
}
