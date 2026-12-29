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
    @Binding var managing: Bool
    let open: (FleetThread.ID, String, [PromptImage], String) -> Void
    @State private var panel: ComposerPanel?
    @State private var effort = ""
    @State private var images: [PromptImage] = []
    @State private var importing = false
    @State private var machine = ""
    @State private var path = ""
    @State private var prompt = ""
    @State private var harness = ""
    @State private var model = ""
    @State private var showingModel = false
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
            ScrollView {
                VStack(spacing: 12) {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: 34, weight: .medium))
                        .frame(width: focused ? 52 : 76, height: focused ? 52 : 76)
                        .background(.fill.quaternary, in: Circle())
                    Text("What’s next?").font(.title.bold())
                    Text("Choose a machine and project. Tap the arrow to send.")
                        .font(.subheadline).foregroundStyle(.secondary)
                        .frame(maxWidth: 280)
                }
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .containerRelativeFrame(.vertical)
                .contentShape(Rectangle())
                .onTapGesture { focused = false; panel = nil }
            }
            .scrollDismissesKeyboard(.interactively)
            if let failure {
                Text(failure).font(.footnote).foregroundStyle(.red)
            } else if store == nil {
                Button { managing = true } label: {
                    Label(machine.isEmpty ? "Connect a machine" : fleet.connectionState(machine).label + " · Check connection",
                          systemImage: machine.isEmpty ? "plus.circle" : "wifi.slash")
                        .font(.subheadline).frame(minHeight: 44)
                }
                .foregroundStyle(.secondary)
            }
            targets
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
        .onChange(of: recentChoices, initial: true) { _, choices in
            if harness.isEmpty && !customHarness { restoreChoice(choices) }
        }
        .onChange(of: model) { effort = "" }
        .onChange(of: harness) { effort = "" }
        .sensoryFeedback(.selection, trigger: machine) { previous, _ in !previous.isEmpty }
        .sensoryFeedback(.selection, trigger: path)
        .sensoryFeedback(.selection, trigger: showingModel) { _, shown in shown }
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
        .sheet(isPresented: $showingModel, onDismiss: {
            if model.isEmpty || harness.isEmpty { restoreChoice(recentChoices) }
            else { rememberChoice() }
        }) { launchOptions }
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

    private var launchOptions: some View {
        NavigationStack {
            Form {
                if let store, options {
                    Section {
                        choice("Harness", value: $harness, choices: harnesses(store), custom: $customHarness)
                            .onChange(of: harness) { model = models(store).first ?? ""; customModel = false }
                        if !harness.isEmpty {
                            choice("Model", value: $model, choices: models(store), custom: $customModel)
                        }
                    } footer: {
                        Text("Choose a harness and model or enter their IDs.")
                    }
                } else {
                    Section {
                        Label("Model selection unavailable", systemImage: "info.circle")
                    } footer: {
                        Text(store == nil ? "Connect a machine to see its model options." :
                            "This machine does not support selecting a model before creation.")
                    }
                }
            }
            .navigationTitle("Model")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { showingModel = false } }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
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
                Divider()
                Button("Manage Machines", systemImage: "desktopcomputer") { managing = true }
            } label: {
                targetLabel(machine.isEmpty ? "Machine" : fleet.displayName(machine), icon: "desktopcomputer")
            }
            .accessibilityLabel("Machine")
            .accessibilityValue(machine.isEmpty ? "None" : fleet.displayName(machine))
            .accessibilityIdentifier("start-machine")
            Menu {
                Button("Default Folder", systemImage: "house") { path = "" }
                if let known = fleet.store(for: machine) {
                    ForEach(knownPaths(known), id: \.self) { folder in
                        Button { path = folder } label: {
                            let name = known.projectNames[folder] ?? folder
                            if folder == path { Label(name, systemImage: "checkmark") }
                            else { Text(name) }
                        }
                    }
                }
                Divider()
                if !fleet.gatewayIDs.isEmpty {
                    Button("All Projects", systemImage: "magnifyingglass") { choosing = true }
                }
                if store != nil {
                    Button("Browse Folders", systemImage: "folder") { browsing = true }
                } else {
                    Button("Manage Machines", systemImage: "desktopcomputer") { managing = true }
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

    private struct LaunchChoice: Hashable, Codable {
        let harness: String
        let model: String
    }

    private var recentChoices: [LaunchChoice] {
        guard let store, options else { return [] }
        var seen = Set<LaunchChoice>()
        return store.history.compactMap { item -> LaunchChoice? in
            guard let harness = item.harness, !harness.isEmpty, let model = item.model, !model.isEmpty else { return nil }
            let choice = LaunchChoice(harness: harness, model: model)
            return seen.insert(choice).inserted ? choice : nil
        }
    }

    private var choiceKey: String { "newThread.model." + machine }

    private func rememberChoice() {
        guard options, !harness.isEmpty, !model.isEmpty else { return }
        let choice = LaunchChoice(harness: harness, model: model)
        UserDefaults.standard.set(try? JSONEncoder().encode(choice), forKey: choiceKey)
    }

    private func restoreChoice(_ choices: [LaunchChoice]) {
        guard options else { return }
        let saved = UserDefaults.standard.data(forKey: choiceKey).flatMap {
            try? JSONDecoder().decode(LaunchChoice.self, from: $0)
        }
        if let choice = saved ?? choices.first { use(choice) }
    }

    private func use(_ choice: LaunchChoice) {
        harness = choice.harness
        model = choice.model
        customHarness = false
        customModel = false
    }

    private var launchPicker: some View {
        let title = model.isEmpty ? "Model" : model
        return Button {
            if options { panel = panel == .models ? nil : .models }
            else { focused = false; showingModel = true }
        } label: { ModelLabel(title: title, harness: harness) }
        .buttonStyle(.plain)
        .accessibilityLabel(modelTitle(title))
        .accessibilityIdentifier("start-model")
        .sensoryFeedback(.impact(flexibility: .soft, intensity: 0.32), trigger: model)
    }

    private var modelList: some View {
        let current = LaunchChoice(harness: harness, model: model)
        let recent = recentChoices
        let choices = model.isEmpty || recent.contains(current) ? recent : [current] + recent
        return ModelList(count: choices.count + 1) {
            ForEach(choices, id: \.self) { choice in
                ModelRow(title: choice.model, harness: choice.harness,
                         selected: harness == choice.harness && model == choice.model) {
                    use(choice)
                    rememberChoice()
                    panel = nil
                }
            }
            Button("More Options…", systemImage: "slider.horizontal.3") {
                panel = nil
                focused = false
                showingModel = true
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        }
    }

    private func effortControl(expanded: Bool) -> some View {
        EffortPicker(panel: $panel, expanded: expanded, title: model.isEmpty ? "Effort" : modelTitle(model), levels: ["", "low", "medium", "high", "xhigh"], value: effort) { effort = $0 }
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var compact: Bool { !focused && prompt.isEmpty && images.isEmpty && panel != .effort && panel != .models }

    private var composer: some View {
        VStack(spacing: 0) {
            if !images.isEmpty { AttachmentPreviews(images: $images) }
            ZStack(alignment: .bottom) {
                TextField("Message RustCode", text: $prompt, axis: .vertical)
                    .lineLimit(1...5).focused($focused)
                    .multilineTextAlignment(compact ? .center : .leading)
                    .padding(.horizontal, compact ? 48 : 12)
                    .frame(minHeight: 44)
                    .padding(.bottom, compact ? 0 : 44)
                    .accessibilityIdentifier("first-message")
                HStack(spacing: 4) {
                    AttachmentButton(panel: $panel, importing: importing).disabled(images.count >= 4)
                    if !compact {
                        launchPicker
                        effortControl(expanded: false)
                    }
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
        .glassSurface(in: RoundedRectangle(cornerRadius: compact ? 27 : 24))
        .animation(reduceMotion ? nil : .smooth(duration: 0.42), value: compact)
        .composerPopup($panel) {
            AttachmentPanel(panel: $panel, images: $images, importing: $importing, notice: $failure)
            if panel == .models { modelList }
            effortControl(expanded: true)
        }
        .onChange(of: focused) { if focused { panel = nil } }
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
        let paths = store.sessions.map { store.savedByID[$0.id]?.project ?? $0.workspace } + store.history.compactMap { $0.project ?? $0.workspace }
        var seen = Set<String>()
        return Array(paths.filter { !$0.isEmpty && seen.insert($0).inserted }.prefix(6))
    }

    private func choose(_ id: String, folder: String) {
        if id != machine {
            panel = nil
            machine = id
            harness = ""
            model = ""
            customHarness = false
            customModel = false
            restoreChoice(recentChoices)
        }
        path = folder
        failure = nil
    }

    @ViewBuilder
    private func choice(_ label: String, value: Binding<String>, choices: [String], custom: Binding<Bool>) -> some View {
        Menu {
            if !choices.isEmpty {
                Section("Recently Used") {
                    ForEach(choices, id: \.self) { item in
                        Button(label == "Model" ? modelTitle(item) : harnessTitle(item)) { custom.wrappedValue = false; value.wrappedValue = item }
                    }
                }
            }
            Button("Enter ID…") { custom.wrappedValue = true; value.wrappedValue = "" }
        } label: {
            LabeledContent(label, value: value.wrappedValue.isEmpty ? "Choose" : (label == "Model" ? modelTitle(value.wrappedValue) : harnessTitle(value.wrappedValue)))
        }
        if custom.wrappedValue {
            TextField(label + " ID", text: value).textInputAutocapitalization(.never).autocorrectionDisabled()
        }
    }

    private func harnesses(_ store: RemoteStore) -> [String] {
        Set(store.history.compactMap(\.harness)).sorted()
    }

    private func models(_ store: RemoteStore) -> [String] {
        Set(store.history.filter { $0.harness == harness }.compactMap(\.model)).sorted()
    }

    private var canSend: Bool {
        !creating && !importing && store != nil && (!options || (!model.isEmpty && !harness.isEmpty)) &&
        (!prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty)
    }

    private func create() {
        guard canSend, let store else { return }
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
            open(thread.id, prompt, images, effort)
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
            ForEach(paths.filter { filter.isEmpty || $0.localizedStandardContains(filter) || store.projectNames[$0]?.localizedStandardContains(filter) == true }, id: \.self) { folder in
                Button { choose(folder) } label: {
                    VStack(alignment: .leading) {
                        Text(store.projectNames[folder] ?? URL(fileURLWithPath: folder).lastPathComponent).font(.headline)
                        Text(folder).font(.caption).foregroundStyle(.secondary)
                    }.frame(minHeight: 44)
                }
            }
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
