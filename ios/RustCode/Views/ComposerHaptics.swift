import CoreHaptics
import UIKit

@MainActor
final class ComposerHaptics {
    static let shared = ComposerHaptics()
    private var engine: CHHapticEngine?
    private var player: (any CHHapticPatternPlayer)?

    func pulse(short: Bool = false) {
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
            let duration = short ? 0.085 : 0.17
            let touch = CHHapticEvent(eventType: .hapticTransient, parameters: [
                .init(parameterID: .hapticIntensity, value: short ? 0.68 : 0.82),
                .init(parameterID: .hapticSharpness, value: 0.26)
            ], relativeTime: 0)
            let tail = CHHapticEvent(eventType: .hapticContinuous, parameters: [
                .init(parameterID: .hapticIntensity, value: short ? 0.42 : 0.58),
                .init(parameterID: .hapticSharpness, value: 0.09)
            ], relativeTime: 0, duration: duration)
            let fade = CHHapticParameterCurve(parameterID: .hapticIntensityControl, controlPoints: [
                .init(relativeTime: 0, value: 1),
                .init(relativeTime: duration * 0.35, value: 0.65),
                .init(relativeTime: duration, value: 0)
            ], relativeTime: 0)
            let pattern = try CHHapticPattern(events: [touch, tail], parameterCurves: [fade])
            try? player?.stop(atTime: CHHapticTimeImmediate)
            player = try engine.makePlayer(with: pattern)
            try player?.start(atTime: CHHapticTimeImmediate)
        } catch {
            player = nil
            engine = nil
            UIImpactFeedbackGenerator(style: short ? .light : .medium).impactOccurred()
        }
    }
}
