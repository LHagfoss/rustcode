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
    @Environment(\.dismiss) private var dismiss
    @State private var machine = ""
    @State private var path = ""
    @State private var prompt = ""
    @State private var harness = ""
    @State private var model = ""
    @State private var choosing = false
    @State private var browsing = false
    @State private var customHarness = false
    @State private var customModel = false
    @State private var creating = false
    @State private var failure: String?
    @FocusState private var focused: Bool

    private var store: RemoteStore? { fleet.connectedStore(machine) }
    private var options: Bool { store?.hostCapabilities.contains(HostCapability.threadCreateOptions) == true }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Machine", selection: Binding(get: { machine }, set: { choose($0, folder: "") })) {
                        ForEach(fleet.gatewayIDs, id: \.self) { id in
                            Text(fleet.displayName(id)).tag(id)
                        }
                    }
                    Button("Choose Project", systemImage: "folder") { choosing = true }
                    if let store {
                        Button("Browse Folders", systemImage: "folder.badge.gearshape") { browsing = true }
                        TextField("Default folder", text: $path, axis: .vertical)
                            .accessibilityLabel("Project path")
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                        if options {
                            choice("Harness", value: $harness, choices: harnesses(store), custom: $customHarness)
                                .onChange(of: harness) { model = ""; customModel = false }
                            if !harness.isEmpty {
                                choice("Model", value: $model, choices: models(store), custom: $customModel)
                            }
                        }
                    } else {
                        Label("Unavailable. Check Machines or choose a connected computer.", systemImage: "wifi.slash")
                    }
                } footer: {
                    Text("Use an existing project or worktree on this machine. Leave the path blank for its default folder.")
                }
                Section {
                    VStack(alignment: .leading) {
                        TextField("What would you like to do?", text: $prompt, axis: .vertical)
                            .lineLimit(3...12).focused($focused)
                            .accessibilityIdentifier("first-message")
                        HStack {
                            Spacer()
                            Button(action: create) {
                                Image(systemName: "arrow.up.circle.fill")
                                    .font(.system(size: 34)).frame(width: 44, height: 44)
                            }
                            .buttonStyle(.plain)
                            .foregroundStyle(.tint)
                            .disabled(creating || store == nil)
                            .accessibilityLabel(prompt.isEmpty ? "Create thread" : "Send")
                            .accessibilityIdentifier("create-thread")
                        }
                    }
                    .padding(12)
                    .glassSurface(in: RoundedRectangle(cornerRadius: 24))
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                }
                if let failure { Text(failure).foregroundStyle(.red) }
                if creating { ProgressView("Creating on " + fleet.displayName(machine)) }
            }
            .disabled(creating)
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("New Thread")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(creating) }
            }
        }
        .interactiveDismissDisabled(creating)
        .onAppear {
            if machine.isEmpty { choose(location.machine, folder: location.path ?? "") }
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
                        Button {
                            custom.wrappedValue = false
                            value.wrappedValue = item
                        } label: {
                            Label(item, systemImage: harnessIcon(label == "Harness" ? item : harness))
                        }
                    }
                }
            }
            Button("Enter ID…") { custom.wrappedValue = true; value.wrappedValue = "" }
        } label: {
            LabeledContent(label) {
                Label(value.wrappedValue.isEmpty ? "Default" : value.wrappedValue, systemImage: harnessIcon(harness))
            }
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
            dismiss()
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
