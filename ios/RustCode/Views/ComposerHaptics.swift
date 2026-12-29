import CoreHaptics
import UIKit

@MainActor
final class ComposerHaptics {
    static let shared = ComposerHaptics()
    private var engine: CHHapticEngine?
    private var player: (any CHHapticPatternPlayer)?

    enum Feedback {
        case open, dismiss, step

        var duration: TimeInterval {
            switch self {
            case .open: 0.32
            case .dismiss: 0.28
            case .step: 0.14
            }
        }

        var intensity: Float {
            switch self {
            case .open: 0.34
            case .dismiss: 0.28
            case .step: 0.23
            }
        }
    }

    private func intensityCurve(duration: TimeInterval) -> CHHapticParameterCurve {
        let peak = duration * 0.12
        var points: [CHHapticParameterCurve.ControlPoint] = [
            .init(relativeTime: 0, value: 0),
            .init(relativeTime: peak * 0.5, value: 0.55),
            .init(relativeTime: peak, value: 1)
        ]
        for i in 1...12 {
            let t = Double(i) / 12
            let remaining = 1 - t
            let strength = remaining * remaining * (remaining + 1.2 * t)
            points.append(.init(relativeTime: peak + t * (duration - peak), value: Float(strength)))
        }
        return CHHapticParameterCurve(parameterID: .hapticIntensityControl, controlPoints: points, relativeTime: 0)
    }

    func pulse(_ feedback: Feedback) {
        guard CHHapticEngine.capabilitiesForHardware().supportsHaptics else { return }
        do {
            if engine == nil {
                let engine = try CHHapticEngine()
                engine.playsHapticsOnly = true
                engine.isAutoShutdownEnabled = true
                self.engine = engine
            }
            guard let engine else { return }
            try engine.start()
            let duration = feedback.duration
            let wave = CHHapticEvent(eventType: .hapticContinuous, parameters: [
                .init(parameterID: .hapticIntensity, value: feedback.intensity),
                .init(parameterID: .hapticSharpness, value: 0.02)
            ], relativeTime: 0, duration: duration)
            let pattern = try CHHapticPattern(events: [wave], parameterCurves: [intensityCurve(duration: duration)])
            try? player?.stop(atTime: CHHapticTimeImmediate)
            player = try engine.makePlayer(with: pattern)
            try player?.start(atTime: CHHapticTimeImmediate)
        } catch {
            player = nil
            engine = nil
            UIImpactFeedbackGenerator(style: .soft).impactOccurred(intensity: CGFloat(feedback.intensity))
        }
    }
}
