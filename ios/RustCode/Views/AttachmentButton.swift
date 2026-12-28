import Photos
import PhotosUI
import RustCodeRemote
import SwiftUI
import UniformTypeIdentifiers

struct AttachmentButton: View {
    @Binding var images: [PromptImage]
    @Binding var importing: Bool
    @Binding var notice: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var options = false
    @State private var recents = false
    @State private var library = false
    @State private var files = false
    @State private var picked: PhotosPickerItem?
    @State private var holdCount = 0

    var body: some View {
        Image(systemName: "plus")
            .font(.body.weight(.medium))
            .rotationEffect(.degrees(options || recents ? 45 : 0))
            .animation(reduceMotion ? nil : .snappy, value: options || recents)
            .opacity(importing ? 0 : 1)
            .frame(width: 44, height: 44)
            .overlay { if importing { ProgressView() } }
            .contentShape(Circle())
            .gesture(LongPressGesture(minimumDuration: 0.35).exclusively(before: TapGesture()).onEnded { value in
                switch value {
                case .first: showRecents()
                case .second: options = true
                }
            })
            .accessibilityLabel("Add attachment")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { options = true }
            .accessibilityAction(named: "Recent photos") { showRecents() }
            .sensoryFeedback(.impact(weight: .medium), trigger: holdCount)
            .disabled(importing || images.count >= 4)
            .popover(isPresented: $options) {
                VStack(alignment: .leading, spacing: 0) {
                    action("Photo Library", "photo.on.rectangle") { library = true }
                    action("Recent Photos", "clock") { showRecents() }
                    action("Choose Image File", "folder") { files = true }
                }
                .padding(12)
                .presentationCompactAdaptation(.popover)
            }
            .popover(isPresented: $recents) {
                RecentPhotos { asset in
                    recents = false
                    load { await photo(asset, size: 2560) }
                } browse: {
                    recents = false
                    library = true
                }
                .frame(width: 274).padding(10)
                .presentationCompactAdaptation(.popover)
            }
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
        Button {
            options = false
            perform()
        } label: {
            Label(title, systemImage: symbol).frame(width: 210, alignment: .leading)
                .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func showRecents() {
        holdCount += 1
        recents = true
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
            withAnimation(reduceMotion ? nil : .snappy) { images.append(image) }
        }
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
            HStack {
                Text("Recents").fontWeight(.semibold)
                Spacer()
                Button("Browse", action: browse)
            }
            .font(.subheadline)
            if loading { ProgressView().frame(height: 76) }
            else if assets.isEmpty {
                Text("Browse Photos to choose an image, or allow access to recent photos in Settings.")
                    .font(.callout).foregroundStyle(.secondary)
            } else {
                ScrollView(.horizontal) {
                    HStack(spacing: 6) {
                        ForEach(assets, id: \.localIdentifier) { asset in
                            Button { select(asset) } label: { PhotoTile(asset: asset) }
                                .accessibilityLabel("Attach photo")
                                .accessibilityValue(asset.creationDate?.formatted() ?? "")
                        }
                    }
                }
                .scrollIndicators(.hidden)
                .transition(reduceMotion ? .opacity : .scale(scale: 0.92, anchor: .bottomLeading).combined(with: .opacity))
            }
        }
        .padding(12)
        .glassSurface(in: RoundedRectangle(cornerRadius: 22))
        .task {
            let status = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
            guard !Task.isCancelled else { return }
            defer { loading = false }
            guard status == .authorized || status == .limited else { return }
            let options = PHFetchOptions()
            options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
            options.fetchLimit = 12
            let result = PHAsset.fetchAssets(with: .image, options: options)
            withAnimation(reduceMotion ? nil : .snappy) {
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
        .frame(width: 76, height: 76)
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
                        withAnimation(reduceMotion ? nil : .snappy) { images.removeAll { $0.id == image.id } }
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
