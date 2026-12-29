import SwiftUI

@MainActor @Observable
private final class ToastCenter {
    struct Toast: Identifiable {
        let id = UUID()
        let message: String
    }

    var items: [Toast] = []

    func show(_ message: String) {
        items.removeAll { $0.message == message }
        items.insert(Toast(message: message), at: 0)
        if items.count > 3 { items.removeLast() }
        UIAccessibility.post(notification: .announcement, argument: message)
    }

    func dismiss(_ toast: Toast) {
        items.removeAll { $0.id == toast.id }
    }
}

private struct ToastHost: ViewModifier {
    @State private var center = ToastCenter()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content.environment(center)
            .overlay(alignment: .top) {
                VStack(spacing: 8) {
                    ForEach(center.items) { toast in
                        ToastCard(toast: toast) { center.dismiss(toast) }
                            .transition(reduceMotion ? .opacity : .scale(scale: 0.96, anchor: .top).combined(with: .opacity))
                    }
                }
                .frame(maxWidth: 440)
                .padding(.horizontal, 14)
                .padding(.top, 58)
                .animation(reduceMotion ? nil : .smooth(duration: 0.26), value: center.items.map(\.id))
            }
    }
}

private struct ToastCard: View {
    let toast: ToastCenter.Toast
    let dismiss: () -> Void
    @GestureState private var drag: CGFloat = 0
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.circle").foregroundStyle(.orange).accessibilityHidden(true)
            Text(toast.message).font(.subheadline).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Button(action: dismiss) {
                Image(systemName: "xmark").font(.footnote.bold()).frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Dismiss")
            .accessibilityIdentifier("dismiss-toast")
            .buttonStyle(.plain)
        }
        .padding(.leading, 16)
        .padding(.vertical, 5)
        .glassSurface(in: RoundedRectangle(cornerRadius: 26), interactive: true)
        .offset(y: drag)
        .gesture(DragGesture(minimumDistance: 8)
            .updating($drag) { value, offset, _ in offset = min(0, value.translation.height) }
            .onEnded { if $0.predictedEndTranslation.height < -40 { dismiss() } })
        .accessibilityAction(.escape, dismiss)
        .task(id: voiceOver) {
            guard !voiceOver else { return }
            do { try await Task.sleep(for: .seconds(6)) } catch { return }
            dismiss()
        }
    }
}

private struct ToastNotice: ViewModifier {
    @Environment(ToastCenter.self) private var center
    @Binding var message: String?

    func body(content: Content) -> some View {
        content.onChange(of: message, initial: true) { _, value in
            guard let value else { return }
            center.show(value)
            message = nil
        }
    }
}

extension View {
    func toastHost() -> some View { modifier(ToastHost()) }
    func toastNotice(_ message: Binding<String?>) -> some View { modifier(ToastNotice(message: message)) }
}
