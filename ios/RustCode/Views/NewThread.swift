import RustCodeRemote
import SwiftUI

struct StartLocation: Identifiable {
    let id = UUID()
    let machine: String
    var path: String?
}

struct NewThread: View {
    let fleet: RemoteFleet
    let demo: Bool
    let location: StartLocation
    @Binding var managing: Bool
    let open: (FleetThread.ID, String, [PromptImage], String, Bool) -> Void
    @State private var panel: ComposerPanel?
    @State private var fast = false
    @State private var effort = ""
    @State private var images: [PromptImage] = []
    @State private var importing = false
    @State private var machine = ""
    @State private var path = ""
    @State private var prompt = ""
    @State private var choice: LaunchChoice?
    @State private var choosing = false
    @State private var editingPath = false
    @State private var manualPath = ""
    @State private var browsing = false
    @State private var creating = false
    @State private var failure: String?
    @FocusState private var focused: Bool

    private var store: RemoteStore? { fleet.connectedStore(machine) }
    private var options: Bool { store?.hostCapabilities.contains(HostCapability.threadCreateOptions) == true }

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(spacing: 6) {
                    Text("What’s next?").font(.title3.weight(.medium))
                    Text(path.isEmpty ? "Choose a project to get started." : "Describe the task below.")
                        .font(.title3).foregroundStyle(.secondary)
                }
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .containerRelativeFrame(.vertical)
                .contentShape(Rectangle())
                .onTapGesture { focused = false; panel = nil }
            }
            .scrollDismissesKeyboard(.interactively)
            .composerBackdrop(panel != nil)
            if store == nil {
                Button { managing = true } label: {
                    Label(machine.isEmpty ? "Connect a machine" : fleet.connectionState(machine).label + " · Check connection",
                          systemImage: machine.isEmpty ? "plus.circle" : "wifi.slash")
                        .font(.subheadline).frame(minHeight: 44)
                }
                .foregroundStyle(.secondary)
            }
            targets
                .compositingGroup()
                .blur(radius: panel == nil ? 0 : 9)
                .opacity(panel == nil ? 1 : 0.6)
                .allowsHitTesting(panel == nil)
                .animation(.easeInOut(duration: 0.22), value: panel)
            composer
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
        .contentShape(Rectangle())
        .simultaneousGesture(DragGesture(minimumDistance: 24).onEnded { value in
            if value.translation.height > 36 && value.translation.height > abs(value.translation.width) {
                focused = false
            }
        })
        .disabled(creating)
        .toastNotice($failure)
        .onChange(of: modelGroups.first?.first, initial: true) { _, first in
            if choice == nil { restoreChoice(first) }
        }
        .onChange(of: store?.launchModels) {
            if choice?.available(in: store?.launchModels) != true { restoreChoice(modelGroups.first?.first) }
        }
        .onChange(of: choice) { effort = ""; fast = false }
        .onChange(of: machine) { fast = false }
        .sensoryFeedback(.selection, trigger: machine) { previous, _ in !previous.isEmpty }
        .sensoryFeedback(.selection, trigger: path)
        .sensoryFeedback(.impact(weight: .light), trigger: creating) { _, started in started }
        .navigationTitle("New Thread")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            if machine.isEmpty { choose(location.machine, folder: location.path ?? "") }
        }
        .onChange(of: fleet.gatewayIDs) {
            if !fleet.gatewayIDs.contains(machine) {
                choose(fleet.gatewayIDs.first ?? "", folder: machine.isEmpty ? path : "")
            }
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
                let names = fleet.gatewayIDs.map { fleet.shortName($0) }
                Picker("Machine", selection: Binding(get: { machine }, set: { id in
                    if id != machine { choose(id, folder: "") }
                })) {
                    ForEach(fleet.gatewayIDs, id: \.self) { id in
                        let name = fleet.shortName(id)
                        let duplicate = names.firstIndex(of: name) != names.lastIndex(of: name)
                        Label(duplicate ? fleet.displayName(id) : name, systemImage: fleet.machineSymbol(id)).tag(id)
                    }
                }
                .pickerStyle(.inline)
                Divider()
                Button("Manage Machines", systemImage: "laptopcomputer") { managing = true }
            } label: {
                targetLabel(machine.isEmpty ? "Machine" : fleet.shortName(machine), icon: fleet.machineSymbol(machine))
            }
            .accessibilityLabel("Machine")
            .accessibilityValue(machine.isEmpty ? "None" : fleet.displayName(machine))
            .accessibilityIdentifier("start-machine")
            Menu {
                Picker("Project", selection: $path) {
                    Label("Default Folder", systemImage: "house").tag("")
                    if let known = fleet.store(for: machine) {
                        let paths = knownPaths(known)
                        let names = paths.map { known.projectNames[$0] ?? URL(fileURLWithPath: $0).lastPathComponent }
                        ForEach(paths.indices, id: \.self) { index in
                            let folder = paths[index]
                            let name = names[index]
                            let duplicate = names.firstIndex(of: name) != names.lastIndex(of: name)
                            Label(duplicate ? folder : name, systemImage: "folder")
                                .accessibilityIdentifier(folder)
                                .tag(folder)
                        }
                    }
                }
                .pickerStyle(.inline)
                Divider()
                if !fleet.gatewayIDs.isEmpty {
                    Button("All Projects", systemImage: "magnifyingglass") { choosing = true }
                }
                if store != nil {
                    Button("Browse Folders", systemImage: "folder") { browsing = true }
                } else {
                    Button("Manage Machines", systemImage: "laptopcomputer") { managing = true }
                }
                Button("Enter Path", systemImage: "keyboard") { manualPath = path; editingPath = true }
            } label: {
                targetLabel(path.isEmpty ? "Project" : store?.projectNames[path] ?? URL(fileURLWithPath: path).lastPathComponent, icon: "folder")
            }
            .accessibilityLabel("Project")
            .accessibilityValue(path.isEmpty ? "Default folder" : path)
            .accessibilityIdentifier("start-project")
            Spacer(minLength: 0)
        }
        .foregroundStyle(.primary)
        .padding(.vertical, 10)
    }

    private var modelGroups: [[LaunchChoice]] {
        guard let store else { return [] }
        return LaunchChoice.groups(history: store.history, live: store.sessions, catalog: store.launchModels, including: choice)
    }

    private var choiceKey: String { "newThread.model." + machine }

    private func restoreChoice(_ first: LaunchChoice?) {
        guard options else { return }
        let saved = UserDefaults.standard.data(forKey: choiceKey).flatMap {
            try? JSONDecoder().decode(LaunchChoice.self, from: $0)
        }
        choice = saved?.available(in: store?.launchModels) == true ? saved : first
    }

    private func select(_ model: LaunchChoice) {
        guard options else {
            panel = nil
            failure = "Update RustCode on the machine to start a thread with this model."
            return
        }
        choice = model
        UserDefaults.standard.set(try? JSONEncoder().encode(model), forKey: choiceKey)
        panel = nil
    }

    private var offersFast: Bool {
        guard options, let choice else { return false }
        return store?.fastModels[choice.harness]?.contains(choice.model) == true
    }

    private var levels: [String] {
        if demo { return DemoRemoteClient.efforts }
        guard let choice else { return [] }
        return SessionModelChoice.pickerEfforts(advertised, current: initialEffort, harness: choice.harness)
    }

    private var advertised: [String] {
        if demo { return DemoRemoteClient.efforts }
        guard let choice else { return [] }
        return SessionModelChoice.orderedEfforts(store?.modelEfforts[choice.harness]?[choice.model] ?? [])
    }

    private var selectedEffort: String {
        if levels.contains(effort) { return effort }
        return levels.contains(initialEffort) ? initialEffort : (levels.first ?? "")
    }

    private var initialEffort: String {
        if let choice, let preferred = store?.modelDefaults[choice.harness]?[choice.model],
           advertised.contains(preferred) { return preferred }
        return ""
    }

    private var launchTitle: String { choice.map { modelTitle($0.model, labels: store?.modelLabels[$0.harness]) } ?? "Model" }

    private var launchPicker: some View {
        ModelControl(panel: $panel, title: launchTitle, effort: selectedEffort, identifier: "start-model") {
            if let store {
                ModelList(panel: $panel, groups: modelGroups, store: store, selected: choice, choose: select)
            } else {
                ContentUnavailableView("Model selection unavailable", systemImage: "desktopcomputer",
                    description: Text("Connect a machine to see its models."))
            }
        }
    }

    private var composer: some View {
        VStack(spacing: 0) {
            if !images.isEmpty { AttachmentPreviews(images: $images) }
            VStack(alignment: .leading, spacing: 0) {
                ComposerInput(placeholder: "Message RustCode", text: $prompt,
                              images: $images, importing: $importing,
                              enabled: !creating, notice: $failure)
                    .focused($focused)
                    .opacity(panel == nil ? 1 : 0.05)
                    .padding(.horizontal, 12)
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("first-message")
                HStack(spacing: 4) {
                    AttachmentButton(panel: $panel, importing: importing).disabled(images.count >= 4)
                    launchPicker
                    Spacer(minLength: 0)
                    Button { create() } label: {
                        Group {
                            if creating {
                                ProgressView()
                            } else {
                                Image(systemName: "arrow.up.circle.fill").font(.system(size: 31))
                            }
                        }
                        .frame(width: 44, height: 44)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Send")
                    .disabled(!canSend)
                    .opacity(canSend ? 1 : 0.35)
                    .accessibilityIdentifier("create-thread")
                }
            }
        }
        .padding(5)
        .glassSurface(in: RoundedRectangle(cornerRadius: 26))
        .composerPopup($panel) {
            AttachmentPanel(panel: $panel, images: $images, importing: $importing, notice: $failure)
            if panel == .effort {
                EffortPicker(panel: $panel, title: launchTitle, levels: levels, value: selectedEffort, fastMode: offersFast ? $fast : nil) {
                    effort = $0
                }
            }
        }
    }

    private func targetLabel(_ text: String, icon: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: icon)
            Text(text).lineLimit(1).truncationMode(.middle)
            Image(systemName: "chevron.down").font(.caption2.bold()).foregroundStyle(.secondary)
        }
        .font(.subheadline.weight(.medium))
        .padding(.horizontal, 12).frame(minHeight: 44)
        .glassSurface(in: Capsule(), interactive: true)
    }

    private func knownPaths(_ store: RemoteStore) -> [String] {
        let paths = [path] + store.sessions.map { store.savedByID[$0.id]?.project ?? $0.workspace } + store.history.compactMap { $0.project ?? $0.workspace }
        var seen = Set<String>()
        return Array(paths.filter { !$0.isEmpty && seen.insert($0).inserted }.prefix(6))
    }

    private func choose(_ id: String, folder: String) {
        if id != machine {
            panel = nil
            machine = id
            choice = nil
            effort = ""
            restoreChoice(modelGroups.first?.first)
        }
        path = folder
        failure = nil
    }

    private var canSend: Bool {
        !creating && !importing && store != nil && (!options || choice?.available(in: store?.launchModels) == true) &&
        (!prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty)
    }

    private func create() {
        guard canSend, let store else { return }
        creating = true
        focused = false
        failure = nil
        let folder = path.trimmingCharacters(in: .whitespacesAndNewlines)
        let target = machine
        let launch = options ? choice : nil
        let requested = launch != nil && (advertised.contains(selectedEffort) || !effort.isEmpty) ? selectedEffort : nil
        let wantsFast = offersFast && fast
        Task {
            defer { creating = false }
            guard fleet.connectedStore(target) === store,
                  await store.createSession(directory: folder.isEmpty ? nil : folder,
                                            harness: launch?.harness, model: launch?.model, effort: requested),
                  let ref = store.selectedSession?.ref,
                  let thread = fleet.threads.first(where: { $0.id.gatewayID == target && $0.id.session == ref })
            else {
                failure = store.notice ?? "Creation wasn’t confirmed. Check this machine’s threads before retrying."
                return
            }
            open(thread.id, prompt, images, demo ? effort : "", wantsFast)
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
                        ProjectPaths(store: store, filter: filter, machine: fleet.shortName(id), symbol: fleet.machineSymbol(id)) { path in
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
    let symbol: String
    let choose: (String) -> Void
    @State private var paths: [String] = []
    @State private var loading = true
    @State private var failure: String?

    var body: some View {
        Section {
            if let failure { Text(failure).font(.footnote) }
            if loading { ProgressView() }
            else if paths.isEmpty { Text("No projects").foregroundStyle(.secondary) }
            ForEach(paths.filter { filter.isEmpty || $0.localizedStandardContains(filter) || store.projectNames[$0]?.localizedStandardContains(filter) == true }, id: \.self) { folder in
                Button { choose(folder) } label: {
                    let name = store.projectNames[folder] ?? URL(fileURLWithPath: folder).lastPathComponent
                    HStack {
                        ProjectMark(name: name, icon: store.projectIcons[folder])
                        VStack(alignment: .leading) {
                            Text(name).font(.headline)
                            Text(folder).font(.caption).foregroundStyle(.secondary).truncationMode(.middle)
                        }
                        .lineLimit(1)
                    }.frame(minHeight: 44)
                }
            }
        } header: {
            Label(machine, systemImage: symbol)
        }
        .task {
            var result = store.sessions.map { store.savedByID[$0.id]?.project ?? $0.workspace } + store.history.compactMap { $0.project ?? $0.workspace }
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
