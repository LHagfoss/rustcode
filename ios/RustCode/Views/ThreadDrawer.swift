import RustCodeRemote
import SwiftUI

struct ThreadDrawer<Sidebar: View, Detail: View>: View {
    @Binding var open: Bool
    let sidebar: Sidebar
    let detail: Detail

    init(open: Binding<Bool>, @ViewBuilder sidebar: () -> Sidebar, @ViewBuilder detail: () -> Detail) {
        _open = open
        self.sidebar = sidebar()
        self.detail = detail()
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @GestureState(resetTransaction: Transaction(animation: UIAccessibility.isReduceMotionEnabled ? nil : .snappy(duration: 0.26)))
    private var drag = Drag()

    private struct Drag {
        var horizontal: Bool?
        var position: CGFloat?
    }

    var body: some View {
        GeometryReader { bounds in
            let width = min(bounds.size.width * 0.86, 380)
            let x = min(width, max(0, drag.position ?? (open ? width : 0)))
            let progress = x / max(1, width)
            ZStack(alignment: .leading) {
                sidebar
                    .frame(width: width)
                    .offset(x: x - width)
                    .disabled(drag.horizontal == true)
                    .allowsHitTesting(open && drag.horizontal != true)
                    .accessibilityHidden(!open)
                    .accessibilityAction(.escape) { open = false }

                detail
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
        DragGesture(minimumDistance: 8, coordinateSpace: .global)
            .updating($drag) { value, state, transaction in
                guard open || value.startLocation.x < 38 else { return }
                if state.horizontal == nil {
                    state.horizontal = abs(value.translation.width) > abs(value.translation.height) * 1.4
                }
                guard state.horizontal == true else { return }
                transaction.animation = nil
                state.position = (open ? width : 0) + value.translation.width
            }
            .onEnded { value in
                guard open || value.startLocation.x < 38, drag.horizontal != false,
                      abs(value.translation.width) > abs(value.translation.height) * 1.4 else { return }
                let position = (open ? width : 0) + value.translation.width
                let momentum = min(width * 0.4, max(-width * 0.4, value.velocity.width * 0.16))
                open = position + momentum > width / 2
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
