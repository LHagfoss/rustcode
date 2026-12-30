import Photos
import PhotosUI
import RustCodeRemote
import SwiftUI
import UniformTypeIdentifiers

struct AttachmentSymbol: View {
    let open: Bool

    var body: some View {
        ZStack {
            Capsule().fill(Color(uiColor: .label)).frame(width: 18, height: 2)
            Capsule().fill(Color(uiColor: .label)).frame(width: 2, height: 18)
        }
        .rotationEffect(.degrees(open ? 45 : 0))
        .frame(width: 50, height: 48)
        .contentShape(Rectangle())
    }
}

struct AttachmentButton: View {
    @Binding var panel: ComposerPanel?
    let importing: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var open: Bool { panel == .options || panel == .photos }

    var body: some View {
        AttachmentSymbol(open: open)
            .animation(reduceMotion ? nil : .smooth, value: open)
            .opacity(importing ? 0 : 1)
            .overlay { if importing { ProgressView() } }
            .gesture(LongPressGesture(minimumDuration: 0.35, maximumDistance: 24).exclusively(before: TapGesture()).onEnded { value in
                switch value {
                case .first: panel = .photos
                case .second: panel = open ? nil : .options
                }
            })
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Add attachment")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { panel = open ? nil : .options }
            .accessibilityAction(named: "Recent photos") { panel = .photos }
            .disabled(importing)
    }
}

struct AttachmentPanel: View {
    @Binding var panel: ComposerPanel?
    @Binding var images: [PromptImage]
    @Binding var importing: Bool
    @Binding var notice: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var library = false
    @State private var files = false
    @State private var picked: PhotosPickerItem?

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            if panel == .options {
                VStack(spacing: 1) {
                    action("Photos", "photo") { panel = nil; library = true }
                    action("Recents", "clock") { panel = .photos }
                    if UIPasteboard.general.hasImages {
                        action("Paste Image", "doc.on.clipboard") {
                            panel = nil
                            load { UIPasteboard.general.image?.pngData() }
                        }
                    }
                    action("Files", "paperclip") { panel = nil; files = true }
                }
                .padding(.vertical, 12).padding(.horizontal, 13)
                .frame(maxWidth: 280)
                .glassSurface(in: RoundedRectangle(cornerRadius: 44))
                .transition(.opacity)
            } else if panel == .photos {
                VStack(alignment: .leading, spacing: 0) {
                    RecentPhotos { asset in
                        panel = nil
                        load { await photo(asset, size: 2560) }
                    } browse: {
                        panel = nil
                        library = true
                    }
                    Button { panel = nil } label: { AttachmentSymbol(open: true) }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Close recent photos")
                }
                .padding(.bottom, 5)
                .frame(maxWidth: .infinity, alignment: .leading)
                .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
            .photosPicker(isPresented: $library, selection: $picked, matching: .images, preferredItemEncoding: .compatible)
            .onChange(of: picked) {
                guard let item = picked else { return }
                picked = nil
                load { try? await item.loadTransferable(type: Data.self) }
            }
            .fileImporter(isPresented: $files, allowedContentTypes: [.jpeg, .png, .heic]) { result in
                guard case .success(let url) = result else { return }
                load {
                    await Task.detached {
                        let access = url.startAccessingSecurityScopedResource()
                        defer { if access { url.stopAccessingSecurityScopedResource() } }
                        guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                              size <= PromptImage.maximumBytes else { return nil as Data? }
                        return try? Data(contentsOf: url)
                    }.value
                }
            }
    }

    private func action(_ title: String, _ symbol: String, perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            HStack(spacing: 16) {
                Image(systemName: symbol).font(.title2).frame(width: 44, height: 44).background(.fill.quaternary, in: Circle())
                Text(title).font(.title3)
                Spacer()
            }
            .padding(.horizontal, 10).frame(maxWidth: .infinity, minHeight: 64).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func load(_ read: @escaping @MainActor () async -> Data?) {
        guard !importing, images.count < 4 else { return }
        importing = true
        Task {
            defer { importing = false }
            guard let data = await read(), let image = await prepareImage(data) else {
                notice = "Couldn’t load that photo. Try an image up to 8 MB."
                return
            }
            notice = nil
            withAnimation(reduceMotion ? nil : .smooth) { images.append(image) }
        }
    }
}

struct ComposerInput: UIViewRepresentable {
    let placeholder: String
    @Binding var text: String
    @Binding var images: [PromptImage]
    @Binding var importing: Bool
    let enabled: Bool
    @Binding var notice: String?

    final class Editor: UITextView, UITextViewDelegate {
        var input: ComposerInput?
        let hint = UILabel()

        func textViewDidChange(_ textView: UITextView) {
            hint.isHidden = !text.isEmpty
            input?.text = text
            invalidateIntrinsicContentSize()
        }

        override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
            if action == #selector(paste(_:)), UIPasteboard.general.hasImages { return true }
            return super.canPerformAction(action, withSender: sender)
        }

        override func paste(_ sender: Any?) {
            guard UIPasteboard.general.hasImages, let input else { return super.paste(sender) }
            guard input.enabled, !input.importing else {
                input.notice = "Attachments aren’t available right now."
                return
            }
            guard let pasted = UIPasteboard.general.images, !pasted.isEmpty else {
                input.notice = "Couldn’t read that image."
                return
            }
            guard input.images.count + pasted.count <= 4 else {
                input.notice = "Attach up to four images per message."
                return
            }
            input.importing = true
            Task {
                defer { input.importing = false }
                for photo in pasted {
                    guard let data = photo.pngData(), let image = await prepareImage(data) else {
                        input.notice = "Couldn’t paste that image. Try an image up to 8 MB."
                        continue
                    }
                    guard window != nil else { return }
                    input.images.append(image)
                }
            }
        }
    }

    func makeUIView(context: Context) -> Editor {
        let view = Editor()
        view.delegate = view
        view.backgroundColor = .clear
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textContainer.lineFragmentPadding = 0
        view.textContainerInset = UIEdgeInsets(top: 10, left: 0, bottom: 10, right: 0)
        view.hint.font = view.font
        view.hint.adjustsFontForContentSizeCategory = true
        view.hint.textColor = .placeholderText
        view.hint.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(view.hint)
        NSLayoutConstraint.activate([
            view.hint.leadingAnchor.constraint(equalTo: view.frameLayoutGuide.leadingAnchor),
            view.hint.centerYAnchor.constraint(equalTo: view.frameLayoutGuide.centerYAnchor)
        ])
        return view
    }

    func updateUIView(_ view: Editor, context: Context) {
        view.input = self
        view.hint.text = placeholder
        view.accessibilityLabel = placeholder
        view.isEditable = context.environment.isEnabled
        if view.text != text && view.markedTextRange == nil { view.text = text }
        view.hint.isHidden = !view.text.isEmpty
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: Editor, context: Context) -> CGSize? {
        guard let width = proposal.width, let font = uiView.font else { return nil }
        let size = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        return CGSize(width: width, height: min(max(44, size.height), ceil(font.lineHeight * 6) + 20))
    }
}

private func prepareImage(_ data: Data) async -> PromptImage? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
    if data.count <= PromptImage.maximumBytes,
       data.starts(with: [0xff, 0xd8]) || data.starts(with: [137, 80, 78, 71]) {
        return PromptImage(data: data, mimeType: data.first == 137 ? "image/png" : "image/jpeg")
    }
    let options = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                   kCGImageSourceCreateThumbnailWithTransform: true,
                   kCGImageSourceThumbnailMaxPixelSize: 2560] as CFDictionary
    guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options),
          let jpeg = UIImage(cgImage: cg).jpegData(compressionQuality: 0.9),
          jpeg.count <= PromptImage.maximumBytes else { return nil }
    return PromptImage(data: jpeg, mimeType: "image/jpeg")
}

private func photo(_ asset: PHAsset, size: CGFloat) async -> Data? {
    await withCheckedContinuation { continuation in
        let request = PHImageRequestOptions()
        request.deliveryMode = .highQualityFormat
        request.resizeMode = .fast
        request.isNetworkAccessAllowed = size > 200
        PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: size, height: size),
                                              contentMode: .aspectFit, options: request) { image, _ in
            continuation.resume(returning: image?.jpegData(compressionQuality: 0.9))
        }
    }
}

private struct RecentPhotos: View {
    let select: (PHAsset) -> Void
    let browse: () -> Void
    @State private var assets: [PHAsset] = []
    @State private var loading = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(spacing: 10) {
            if loading { ProgressView().frame(height: 80) }
            else if assets.isEmpty {
                Button("Browse Photos", action: browse)
                Text("Browse Photos to choose an image, or allow access to recent photos in Settings.")
                    .font(.callout).foregroundStyle(.secondary)
            } else {
                ScrollView(.horizontal) {
                    HStack(spacing: 10) {
                        ForEach(assets, id: \.localIdentifier) { asset in
                            Button { select(asset) } label: { PhotoTile(asset: asset) }
                                .accessibilityLabel("Attach photo")
                                .accessibilityValue(asset.creationDate?.formatted() ?? "")
                        }
                    }
                }
                .scrollIndicators(.hidden)
                .transition(.opacity)
            }
        }
        .padding(.vertical, 12)
        .task {
            let status = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
            guard !Task.isCancelled else { return }
            defer { loading = false }
            guard status == .authorized || status == .limited else { return }
            let options = PHFetchOptions()
            options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
            options.fetchLimit = 12
            let result = PHAsset.fetchAssets(with: .image, options: options)
            withAnimation(ChatSurface.panelFade(visible: true, reduceMotion: reduceMotion)) {
                assets = (0..<result.count).map { result.object(at: $0) }
            }
        }
    }
}

private struct PhotoTile: View {
    let asset: PHAsset
    @State private var preview: UIImage?

    var body: some View {
        Group {
            if let preview { Image(uiImage: preview).resizable().scaledToFill() }
            else { Image(systemName: "icloud").foregroundStyle(.secondary) }
        }
        .frame(width: 80, height: 80)
        .background(.fill.quaternary).clipShape(.rect(cornerRadius: 14))
        .task(id: asset.localIdentifier) {
            if let data = await photo(asset, size: 200) { preview = UIImage(data: data) }
        }
    }
}

struct AttachmentPreviews: View {
    @Binding var images: [PromptImage]
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ScrollView(.horizontal) {
            HStack {
                ForEach(images) { image in
                    Button {
                        withAnimation(reduceMotion ? nil : .smooth) { images.removeAll { $0.id == image.id } }
                    } label: {
                        if let preview = UIImage(data: image.data) {
                            Image(uiImage: preview).resizable().scaledToFill().frame(width: 64, height: 64)
                                .clipShape(.rect(cornerRadius: 12))
                                .overlay(alignment: .topTrailing) {
                                    Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette).foregroundStyle(.white, .black)
                                }
                        } else { Label("Remove image", systemImage: "xmark.circle") }
                    }
                    .accessibilityLabel("Remove image")
                    .transition(reduceMotion ? .opacity : .scale(scale: 0.65, anchor: .bottomLeading).combined(with: .opacity))
                }
            }
        }
        .scrollIndicators(.hidden)
        .sensoryFeedback(.selection, trigger: images.count)
    }
}
