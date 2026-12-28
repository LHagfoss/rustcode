import RustCodeRemote
import SwiftUI

struct StartLocation: Identifiable {
    let id = UUID()
    let machine: String
    var path: String?
}

struct NewThread: View {
    let fleet: RemoteFleet
    let location: StartLocation
    let open: (FleetThread.ID, String) -> Void
    @State private var machine = ""
    @State private var path = ""
    @State private var prompt = ""
    @State private var harness = ""
    @State private var model = ""
    @State private var choosing = false
    @State private var editingPath = false
    @State private var manualPath = ""
    @State private var browsing = false
    @State private var customHarness = false
    @State private var customModel = false
    @State private var creating = false
    @State private var failure: String?
    @FocusState private var focused: Bool

    private var store: RemoteStore? { fleet.connectedStore(machine) }
    private var options: Bool { store?.hostCapabilities.contains(HostCapability.threadCreateOptions) == true }

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 0)
            if !focused {
                VStack(spacing: 12) {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: 34, weight: .medium))
                        .frame(width: 76, height: 76)
                        .background(.fill.quaternary, in: Circle())
                    Text("What’s next?").font(.title.bold())
                    Text("Choose a machine and project. You’ll review your draft before sending.")
                        .font(.subheadline).foregroundStyle(.secondary)
                        .frame(maxWidth: 280)
                }
                .multilineTextAlignment(.center)
                Spacer(minLength: 0)
            }
            if failure != nil || store == nil || options {
                ScrollView {
                    VStack(spacing: 10) {
                        if let failure {
                            Text(failure).foregroundStyle(.red)
                        } else if store == nil {
                            Label("Choose a connected machine or check Machines.", systemImage: "wifi.slash")
                                .foregroundStyle(.secondary)
                        }
                        if let store, options {
                            VStack(spacing: 10) {
                                choice("Harness", value: $harness, choices: harnesses(store), custom: $customHarness)
                                    .onChange(of: harness) { model = ""; customModel = false }
                                if !harness.isEmpty {
                                    choice("Model", value: $model, choices: models(store), custom: $customModel)
                                }
                            }
                            .padding(.horizontal, 12)
                        }
                    }
                    .font(.subheadline)
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(maxHeight: 150, alignment: .bottom)
                .defaultScrollAnchor(.bottom)
            }
            targets
            composer
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
        .disabled(creating)
        .navigationTitle("New Thread")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            if machine.isEmpty { choose(location.machine, folder: location.path ?? "") }
        }
        .alert("Project Path", isPresented: $editingPath) {
            TextField("Default folder", text: $manualPath)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
            Button("Use Folder") { path = manualPath.trimmingCharacters(in: .whitespacesAndNewlines) }
            Button("Cancel", role: .cancel) {}
        }
        .sheet(isPresented: $choosing) {
            FleetProjects(fleet: fleet) { id, folder in
                choose(id, folder: folder)
                choosing = false
            }
        }
        .sheet(isPresented: $browsing) {
            if let store {
                FolderBrowser(store: store) { folder in
                    path = folder
                    browsing = false
                }
            } else { ContentUnavailableView("Machine Offline", systemImage: "wifi.slash") }
        }
    }

    private var targets: some View {
        HStack(spacing: 8) {
            Menu {
                ForEach(fleet.gatewayIDs, id: \.self) { id in
                    Button {
                        if id != machine { choose(id, folder: "") }
                    } label: {
                        if id == machine { Label(fleet.displayName(id), systemImage: "checkmark") }
                        else { Text(fleet.displayName(id)) }
                    }
                }
            } label: {
                targetLabel(machine.isEmpty ? "Machine" : fleet.displayName(machine), icon: "desktopcomputer")
            }
            .accessibilityLabel("Machine")
            .accessibilityValue(fleet.displayName(machine))
            .accessibilityIdentifier("start-machine")
            Menu {
                Button("Default Folder", systemImage: "house") { path = "" }
                if let store {
                    ForEach(knownPaths(store), id: \.self) { folder in
                        Button { path = folder } label: {
                            if folder == path { Label(folder, systemImage: "checkmark") }
                            else { Text(folder) }
                        }
                    }
                }
                Divider()
                Button("All Projects", systemImage: "magnifyingglass") { choosing = true }
                Button("Browse Folders", systemImage: "folder") { browsing = true }
                Button("Enter Path", systemImage: "keyboard") { manualPath = path; editingPath = true }
            } label: {
                targetLabel(path.isEmpty ? "Project" : URL(fileURLWithPath: path).lastPathComponent, icon: "folder")
            }
            .disabled(store == nil)
            .accessibilityLabel("Project")
            .accessibilityValue(path.isEmpty ? "Default folder" : path)
            .accessibilityIdentifier("start-project")
            Spacer(minLength: 0)
        }
        .foregroundStyle(.primary)
        .padding(.vertical, 10)
    }

    private var composer: some View {
        VStack(alignment: .trailing, spacing: 8) {
            TextField("What would you like to do?", text: $prompt, axis: .vertical)
                .lineLimit(1...5).focused($focused)
                .padding(.horizontal, 12).padding(.top, 8)
                .accessibilityIdentifier("first-message")
            Button { create() } label: {
                if creating { ProgressView() }
                else { Text("Create Thread").fontWeight(.semibold) }
            }
            .buttonStyle(.borderedProminent)
            .buttonBorderShape(.capsule)
            .tint(.primary)
            .foregroundStyle(Color(uiColor: .systemBackground))
            .disabled(creating || store == nil)
            .accessibilityIdentifier("create-thread")
        }
        .padding(10)
        .glassSurface(in: RoundedRectangle(cornerRadius: 28))
    }

    private func targetLabel(_ text: String, icon: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: icon)
            Text(text).lineLimit(1).truncationMode(.middle)
            Image(systemName: "chevron.down").font(.caption2.bold()).foregroundStyle(.secondary)
        }
        .font(.subheadline.weight(.medium))
        .padding(.horizontal, 12).frame(minHeight: 44)
        .background(.fill.quaternary, in: Capsule())
    }

    private func knownPaths(_ store: RemoteStore) -> [String] {
        let paths = store.sessions.map(\.workspace) + store.savedSessions.compactMap(\.workspace)
        var seen = Set<String>()
        return Array(paths.filter { !$0.isEmpty && seen.insert($0).inserted }.prefix(6))
    }

    private func choose(_ id: String, folder: String) {
        if id != machine {
            machine = id
            harness = ""
            model = ""
            customHarness = false
            customModel = false
        }
        path = folder
        failure = nil
    }

    @ViewBuilder
    private func choice(_ label: String, value: Binding<String>, choices: [String], custom: Binding<Bool>) -> some View {
        Menu {
            Button("Use Default") { custom.wrappedValue = false; value.wrappedValue = "" }
            if !choices.isEmpty {
                Section("Recently Used") {
                    ForEach(choices, id: \.self) { item in
                        Button(item) { custom.wrappedValue = false; value.wrappedValue = item }
                    }
                }
            }
            Button("Enter ID…") { custom.wrappedValue = true; value.wrappedValue = "" }
        } label: {
            LabeledContent(label, value: value.wrappedValue.isEmpty ? "Default" : value.wrappedValue)
        }
        if custom.wrappedValue {
            TextField(label + " ID", text: value).textInputAutocapitalization(.never).autocorrectionDisabled()
        }
    }

    private func harnesses(_ store: RemoteStore) -> [String] {
        Set(store.savedSessions.compactMap(\.harness)).sorted()
    }

    private func models(_ store: RemoteStore) -> [String] {
        Set(store.savedSessions.filter { $0.harness == harness }.compactMap(\.model)).sorted()
    }

    private func create() {
        guard let store, !creating else { return }
        creating = true
        focused = false
        failure = nil
        let folder = path.trimmingCharacters(in: .whitespacesAndNewlines)
        let target = machine
        Task {
            defer { creating = false }
            guard fleet.connectedStore(target) === store,
                  await store.createSession(directory: folder.isEmpty ? nil : folder,
                                            harness: harness.isEmpty ? nil : harness,
                                            model: model.isEmpty ? nil : model),
                  let ref = store.selectedSession?.ref,
                  let thread = fleet.threads.first(where: { $0.id.gatewayID == target && $0.id.session == ref })
            else {
                failure = store.notice ?? "Creation wasn’t confirmed. Check this machine’s threads before retrying."
                return
            }
            open(thread.id, prompt)
        }
    }
}

private struct FleetProjects: View {
    let fleet: RemoteFleet
    let choose: (String, String) -> Void
    @State private var filter = ""
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                ForEach(fleet.gatewayIDs, id: \.self) { id in
                    if let store = fleet.connectedStore(id) {
                        ProjectPaths(store: store, filter: filter, machine: fleet.displayName(id)) { path in
                            if fleet.connectedStore(id) === store { choose(id, path) }
                        }
                        .id(ObjectIdentifier(store))
                    } else { MachineStatus(name: fleet.displayName(id), state: fleet.connectionState(id)) }
                }
            }
            .searchable(text: $filter, prompt: "Search project paths")
            .navigationTitle("Projects")
            .toolbar { Button("Cancel") { dismiss() } }
        }
    }
}

private struct ProjectPaths: View {
    let store: RemoteStore
    let filter: String
    let machine: String
    let choose: (String) -> Void
    @State private var paths: [String] = []
    @State private var loading = true
    @State private var failure: String?

    var body: some View {
        Section(machine) {
            if let failure { Text(failure).font(.footnote) }
            if loading { ProgressView() }
            else if paths.isEmpty { Text("No projects").foregroundStyle(.secondary) }
            ForEach(paths.filter { filter.isEmpty || $0.localizedStandardContains(filter) }, id: \.self) { folder in
                Button { choose(folder) } label: {
                    VStack(alignment: .leading) {
                        Text(URL(fileURLWithPath: folder).lastPathComponent).font(.headline)
                        Text(folder).font(.caption).foregroundStyle(.secondary)
                    }.frame(minHeight: 44)
                }
            }
        }
        .task {
            var result = store.sessions.map(\.workspace) + store.savedSessions.compactMap(\.workspace)
            if store.hostCapabilities.contains("projects") {
                do {
                    let page = try await store.projects()
                    result += page.projects.map(\.path)
                    if page.truncated == true { failure = "Partial list. Browse folders to find other projects." }
                } catch { failure = "Couldn’t load projects. Showing known folders." }
            }
            paths = Set(result.filter { !$0.isEmpty }).sorted()
            loading = false
        }
    }
}

private struct FolderBrowser: View {
    let store: RemoteStore
    let choose: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var folder: String?
    @State private var listing: DirectoryListing?
    @State private var failure: String?

    var body: some View {
        NavigationStack {
            List {
                if let failure {
                    Text(failure)
                    if folder != nil { Button("Return to Root") { folder = nil } }
                } else if let listing {
                    Section(listing.path) {
                        Button("Use This Folder") { choose(listing.path) }
                        if let parent = listing.parent { Button("Up One Level") { folder = parent } }
                    }
                    ForEach(listing.directories) { child in
                        Button(child.name, systemImage: "folder") { folder = child.path }
                    }
                    if listing.truncated { Text("More folders available. Enter the full path in New Thread.") }
                } else { ProgressView() }
            }
            .navigationTitle("Folders")
            .toolbar { Button("Cancel") { dismiss() } }
            .task(id: folder) {
                listing = nil
                failure = nil
                do {
                    let page = try await store.browseDirectories(path: folder)
                    if !Task.isCancelled { listing = page }
                } catch { if !Task.isCancelled { failure = error.localizedDescription } }
            }
        }
    }
}
