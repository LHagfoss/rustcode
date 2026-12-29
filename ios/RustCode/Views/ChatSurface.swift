import SwiftUI
import UIKit

enum ChatSurface {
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
    func composerPopup<Popup: View>(_ panel: Binding<ComposerPanel?>, @ViewBuilder popup: () -> Popup) -> some View {
        let view = AnyView(popup())
        return anchorPreference(key: ComposerOverlayKey.self, value: .bounds) { bounds in
            ComposerOverlay(bounds: bounds, panel: panel.wrappedValue, dismiss: { panel.wrappedValue = nil }, popup: view)
        }
        .onChange(of: panel.wrappedValue) { previous, current in
            if current != nil { ComposerHaptics.shared.pulse() }
            else if previous != nil { ComposerHaptics.shared.pulse(short: true) }
        }
    }

    func composerOverlayHost() -> some View {
        overlayPreferenceValue(ComposerOverlayKey.self) { overlay in
            if let overlay {
                GeometryReader { proxy in
                    ComposerPopup(overlay: overlay, bounds: proxy[overlay.bounds])
                }
            }
        }
    }
}

private struct ComposerPopup: View {
    let overlay: ComposerOverlay
    @Environment(\.colorScheme) private var colorScheme
    let bounds: CGRect
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let panel = overlay.panel
        let photos = panel == .photos
        let width = min(bounds.width, panel == .options ? 210 : photos ? bounds.width : 332)
        Color.clear.allowsHitTesting(false)
        .overlay {
            if panel != nil {
                Button(action: overlay.dismiss) {
                    Rectangle().fill(.ultraThinMaterial)
                        .overlay(Color.black.opacity(colorScheme == .dark ? 0.48 : 0.04))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .ignoresSafeArea()
                .accessibilityLabel("Dismiss controls")
                .accessibilityIdentifier("dismiss-composer-panel")
                .transition(.opacity)
            }
        }
        .overlay(alignment: .topLeading) {
            VStack(spacing: 0) {
                overlay.popup
                if photos {
                    HStack {
                        Button(action: overlay.dismiss) {
                            AttachmentSymbol(open: true)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Close recent photos")
                        Spacer()
                    }
                }
            }
            .padding(panel == .effort ? 0 : 5)
            .frame(width: width)
            .fixedSize(horizontal: false, vertical: true)
            .background {
                if photos || panel == .options {
                    Color.clear.glassSurface(in: RoundedRectangle(cornerRadius: 27))
                }
            }
            .scaleEffect(reduceMotion || panel != nil ? 1 : 0.94, anchor: .bottom)
            .opacity(panel == nil ? 0 : 1)
            .allowsHitTesting(panel != nil)
            .accessibilityHidden(panel == nil)
            .alignmentGuide(.top) { $0.height }
            .offset(x: panel == .options ? bounds.minX : bounds.midX - width / 2, y: bounds.maxY)
        }
        .accessibilityAction(.escape, overlay.dismiss)
        .animation(reduceMotion ? nil : .smooth(duration: 0.34), value: panel)
    }
}
