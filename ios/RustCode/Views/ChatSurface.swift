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

extension View {
    func composerPopup<Popup: View>(_ panel: Binding<ComposerPanel?>, @ViewBuilder popup: () -> Popup) -> some View {
        modifier(ComposerPopup(panel: panel, popup: popup()))
    }
}

private struct ComposerPopup<Popup: View>: ViewModifier {
    @Binding var panel: ComposerPanel?
    let popup: Popup
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        let photos = panel == .photos
        let alignment: Alignment = photos ? .bottom : panel == .options ? .topLeading : .top
        content
            .blur(radius: panel == .effort ? 3 : 0)
            .opacity(photos ? 0 : 1)
            .allowsHitTesting(!photos)
            .accessibilityHidden(photos)
            .overlay(alignment: alignment) {
                VStack(spacing: 0) {
                    popup
                    if photos {
                        HStack {
                            Button { panel = nil } label: {
                                Image(systemName: "plus").rotationEffect(.degrees(45))
                                    .frame(width: 44, height: 44).contentShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Close recent photos")
                            Spacer()
                        }
                    }
                }
                .padding(panel == nil ? 0 : 6)
                .frame(maxWidth: photos ? .infinity : panel == .models ? 360 : panel == .options ? 204 : 306)
                .fixedSize(horizontal: false, vertical: true)
                .glassSurface(in: RoundedRectangle(cornerRadius: photos ? 28 : 23))
                .alignmentGuide(.top) { $0.height + 10 }
                .opacity(panel == nil ? 0 : 1)
                .accessibilityAction(.escape) { panel = nil }
            }
            .animation(reduceMotion ? nil : .smooth(duration: 0.4), value: panel)
            .sensoryFeedback(.impact(flexibility: .soft, intensity: 0.32), trigger: panel) { _, next in next != nil }
            .zIndex(panel == nil ? 0 : 1)
    }
}
