import RustCodeRemote
import SwiftUI

struct ThreadDrawer<Sidebar: View, Detail: View>: View {
    @Binding var open: Bool
    @ViewBuilder var sidebar: () -> Sidebar
    @ViewBuilder var detail: () -> Detail
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @GestureState(resetTransaction: Transaction(animation: UIAccessibility.isReduceMotionEnabled ? nil : .snappy(duration: 0.26)))
    private var drag = Drag()

    private struct Drag {
        var horizontal: Bool?
        var offset: CGFloat = 0
    }

    var body: some View {
        GeometryReader { bounds in
            let width = min(bounds.size.width * 0.86, 380)
            let x = min(width, max(0, (open ? width : 0) + drag.offset))
            let progress = x / max(1, width)
            ZStack(alignment: .leading) {
                sidebar()
                    .frame(width: width)
                    .offset(x: x - width)
                    .disabled(drag.horizontal == true)
                    .allowsHitTesting(open && drag.horizontal != true)
                    .accessibilityHidden(!open)
                    .accessibilityAction(.escape) { open = false }

                detail()
                    .background(ChatSurface.background.ignoresSafeArea())
                    .disabled(open)
                    .accessibilityHidden(open)
                    .overlay {
                        if open || x > 0 {
                            Button { open = false } label: {
                                Color.black.opacity(0.18 * progress).ignoresSafeArea()
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Close threads")
                        }
                    }
                    .clipShape(ChatScreenShape(radius: 30 * progress,
                                               topInset: bounds.safeAreaInsets.top,
                                               bottomInset: bounds.safeAreaInsets.bottom))
                    .shadow(color: .black.opacity(0.16 * progress), radius: 14, x: -3)
                    .offset(x: x)
            }
            .background(ChatSurface.sidebar.ignoresSafeArea())
            .animation(reduceMotion ? nil : .snappy(duration: 0.26), value: open)
            .simultaneousGesture(gesture(width: width))
            .onChange(of: open) { dismissKeyboard() }
        }
    }

    private func dismissKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    private func gesture(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 10)
            .updating($drag) { value, state, transaction in
                guard open || value.startLocation.x < 38 else { return }
                if state.horizontal == nil {
                    state.horizontal = abs(value.translation.width) > abs(value.translation.height) * 1.4
                }
                guard state.horizontal == true else { return }
                transaction.animation = nil
                state.offset = value.translation.width
            }
            .onEnded { value in
                guard open || value.startLocation.x < 38, drag.horizontal != false,
                      abs(value.translation.width) > abs(value.translation.height) * 1.4 else { return }
                open = (open ? width : 0) + value.predictedEndTranslation.width > width / 2
            }
    }
}

private struct ChatScreenShape: Shape {
    var radius: CGFloat
    var topInset: CGFloat
    var bottomInset: CGFloat
    var animatableData: CGFloat {
        get { radius }
        set { radius = newValue }
    }

    func path(in rect: CGRect) -> Path {
        UnevenRoundedRectangle(topLeadingRadius: radius, bottomLeadingRadius: radius)
            .path(in: CGRect(x: rect.minX, y: rect.minY - topInset,
                             width: rect.width, height: rect.height + topInset + bottomInset))
    }
}
