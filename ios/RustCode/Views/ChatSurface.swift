import SwiftUI
import UIKit

enum ChatSurface {
    static func panelFade(visible: Bool, reduceMotion: Bool) -> Animation? {
        guard !reduceMotion else { return nil }
        return visible ? .timingCurve(0.22, 0.8, 0.25, 1, duration: 0.30) : .easeInOut(duration: 0.24)
    }

    static let background = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark ? UIColor(white: 0.07, alpha: 1) : .systemBackground
    })
    static let sidebar = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark ? .black : .systemBackground
    })
}

extension View {
    @ViewBuilder
    func glassSurface(in shape: some Shape, interactive: Bool = false) -> some View {
        if #available(iOS 26, *) {
            glassEffect(.regular.interactive(interactive), in: shape)
        } else {
            background {
                shape
                    .fill(.ultraThinMaterial)
                    .shadow(color: .black.opacity(0.12), radius: 12, y: 4)
            }
            .overlay {
                shape.stroke(.separator.opacity(0.6), lineWidth: 0.5)
            }
        }
    }

    @ViewBuilder
    func floatingBottomBar(@ViewBuilder _ bar: () -> some View) -> some View {
        if #available(iOS 26, *) {
            safeAreaBar(edge: .bottom, spacing: 0, content: bar)
        } else {
            safeAreaInset(edge: .bottom, spacing: 0, content: bar)
        }
    }

    @ViewBuilder
    func softNavigationChrome() -> some View {
        if #available(iOS 26, *) {
            toolbarBackground(.hidden, for: .navigationBar)
                .scrollEdgeEffectStyle(.soft, for: .top)
        } else {
            self
        }
    }
}

private struct ComposerOverlay {
    let bounds: Anchor<CGRect>
    let panel: ComposerPanel?
    let dismiss: () -> Void
    let popup: AnyView
}

private struct ComposerOverlayKey: PreferenceKey {
    static var defaultValue: ComposerOverlay? { nil }
    static func reduce(value: inout ComposerOverlay?, nextValue: () -> ComposerOverlay?) {
        if let next = nextValue() { value = next }
    }
}

extension View {
    func composerBackdrop(_ visible: Bool) -> some View {
        compositingGroup()
            .blur(radius: visible ? 6 : 0)
            .animation(.easeInOut(duration: 0.24), value: visible)
            .accessibilityHidden(visible)
    }

    func composerPopup<Popup: View>(_ panel: Binding<ComposerPanel?>, @ViewBuilder popup: () -> Popup) -> some View {
        let view = AnyView(popup())
        return self
            .compositingGroup()
            .blur(radius: panel.wrappedValue == nil ? 0 : 9)
            .opacity(panel.wrappedValue == nil ? 1 : 0.55)
            .animation(.easeInOut(duration: 0.24), value: panel.wrappedValue != nil)
            .anchorPreference(key: ComposerOverlayKey.self, value: .bounds) { bounds in
                ComposerOverlay(bounds: bounds, panel: panel.wrappedValue, dismiss: { panel.wrappedValue = nil }, popup: view)
            }
            .onChange(of: panel.wrappedValue) { _, current in
                ComposerHaptics.shared.pulse(current == nil ? .dismiss : .open)
            }
    }

    func composerOverlayHost() -> some View {
        overlayPreferenceValue(ComposerOverlayKey.self) { overlay in
            if let overlay {
                GeometryReader { proxy in
                    ComposerPopup(overlay: overlay, bounds: proxy[overlay.bounds])
                }
                .allowsHitTesting(overlay.panel != nil)
                .accessibilityHidden(overlay.panel == nil)
            }
        }
    }
}

private struct ComposerPopup: View {
    let overlay: ComposerOverlay
    let bounds: CGRect
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let visible = overlay.panel != nil
        Color.clear.allowsHitTesting(false)
            .overlay {
                if overlay.panel == .effort || overlay.panel == .photos {
                    Rectangle()
                        .fill(.ultraThinMaterial)
                        .opacity(0.86)
                        .mask(LinearGradient(colors: [.clear, .black, .black, .black, .clear], startPoint: .top, endPoint: .bottom))
                        .frame(height: bounds.height + 170)
                        .position(x: bounds.midX, y: bounds.midY - 5)
                        .allowsHitTesting(false)
                        .transition(.opacity)
                }
                if visible {
                    Button(action: overlay.dismiss) {
                        Color.clear.contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .ignoresSafeArea(.container)
                    .accessibilityLabel("Dismiss controls")
                    .accessibilityIdentifier("dismiss-composer-panel")
                }
            }
            .animation(ChatSurface.panelFade(visible: visible, reduceMotion: reduceMotion), value: overlay.panel)
            .overlay(alignment: .topLeading) {
                ZStack(alignment: .bottom) {
                    overlay.popup
                }
                .fixedSize(horizontal: false, vertical: true)
                .frame(width: bounds.width, height: bounds.height, alignment: .bottom)
                .animation(ChatSurface.panelFade(visible: visible, reduceMotion: reduceMotion), value: overlay.panel)
                .offset(x: bounds.minX, y: bounds.minY)
            }
            .accessibilityAddTraits(.isModal)
            .accessibilityAction(.escape, overlay.dismiss)
    }
}
