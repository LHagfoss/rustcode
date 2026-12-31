import CoreTransferable
import ImageIO
import RustCodeRemote
import SwiftUI
import UniformTypeIdentifiers

private struct Project: Hashable, Codable, Transferable {
    let machine: String
    let path: String
    var folderKey: String?

    static var transferRepresentation: some TransferRepresentation {
        CodableRepresentation(contentType: .init(exportedAs: "com.lhagfoss.rustcode.project"))
            .visibility(.ownProcess)
    }
}

private struct SidebarItem: Identifiable {
    struct ID: Hashable {
        let machine: String
        let session: String
    }

    let id: ID
    let live: FleetThread?
    let metadata: SavedSession?
    let flags: ThreadFlags
    let title: String
    var working: Bool {
        if let live { return live.summary.activity == .running }
        return metadata?.status == "running"
    }
    var project: Project {
        Project(machine: id.machine, path: metadata?.project ?? live?.summary.workspace ?? metadata?.workspace ?? "")
    }
    var date: Date { live?.summary.lastActiveAt ?? metadata?.updatedAt ?? .distantPast }
    var grouping = "Groups"
    var groupLabel: String? { grouping == "Groups" ? metadata?.manualFolder : metadata?.sidebarFolder }
    var groupOrder: Int64? { grouping == "Groups" ? metadata?.manualOrder : metadata?.sidebarOrder }
    var groupPosition: Int64? { grouping == "Groups" ? metadata?.manualPosition : metadata?.sidebarPosition }
    var group: Project {
        if grouping == "Groups", let key = metadata?.manualKey {
            return Project(machine: "", path: "", folderKey: key)
        }
        guard grouping == "Folders" else { return project }
        if let folder = metadata?.sidebarFolder, metadata?.sidebarKey != "unassigned" {
            return Project(machine: metadata?.sidebarKey == nil ? id.machine : "", path: "", folderKey: metadata?.sidebarKey ?? folder)
        }
        return project
    }
}

struct ThreadSidebar: View {
    let fleet: RemoteFleet
    let open: Bool
    let selection: FleetThread.ID?
    @Binding var filter: String?
    @Binding var managing: Bool
    @Binding var newThread: StartLocation?
    var select: (FleetThread.ID) -> Void
    @State private var query = ""
    @AppStorage("sidebarCollapsedProjects") private var collapsedData = Data()
    @State private var showEmptyFolders = false
    @State private var expanded = Set<Project>()
    @State private var searchCollapsed = Set<Project>()
    @AppStorage("threadSort") private var sort = SidebarSort.manual
    @AppStorage("workingAtTop") private var workingAtTop = false
    @AppStorage("compactThreads") private var compact = false
    @State private var projectFilter: Project?
    @State private var searching = false
    @FocusState private var searchFocused: Bool
    private var term: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var machines: [String] { fleet.gatewayIDs.filter { filter == nil || $0 == filter } }

    @State private var error: String?
    @State private var pending: [SidebarItem.ID: ThreadAction] = [:]
    @AppStorage("sidebarProjectOrder") private var order = Data()
    @State private var aliases: [String: String] = [:]
    @State private var renaming: FleetThread?
    @State private var title = ""
    @AppStorage("threadGrouping") private var grouping = "Groups"
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Threads").font(.title.bold()).accessibilityAddTraits(.isHeader)
                Spacer()
                HStack(spacing: 0) {
                    Button {
                        searching.toggle()
                        if !searching { query = "" }
                    } label: {
                        Image(systemName: searching ? "xmark" : "magnifyingglass").frame(width: 44, height: 44)
                    }
                    .accessibilityLabel(searching ? "Close search" : "Search threads")
                    .accessibilityIdentifier("toggle-search")
                    Menu {
                        Picker("Group by", selection: $grouping) {
                            Label("Groups", systemImage: "square.3.layers.3d").tag("Groups")
                            Label("Project folders", systemImage: "folder").tag("Folders")
                            Label("Projects", systemImage: "folder.badge.gearshape").tag("Projects")
                            Label("Recent", systemImage: "clock").tag("Recent")
                        }
                        Picker("Sort by", selection: $sort) {
                            ForEach(SidebarSort.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                        }
                        Toggle("Working at the top", isOn: $workingAtTop)
                        Toggle("Compact rows", isOn: $compact)
                        if let project = selectedProject {
                            Toggle("Only " + projectName(project.path), isOn: Binding(
                                get: { projectFilter == project },
                                set: { projectFilter = $0 ? project : nil }
                            ))
                        }
                        if grouping == "Folders" {
                            Toggle("Show empty folders", isOn: $showEmptyFolders)
                        }
                        Section("Machine") {
                            Picker("Machine", selection: $filter) {
                                Text("All Machines").tag(String?.none)
                                ForEach(fleet.gatewayIDs, id: \.self) { id in
                                    Label(fleet.shortName(id), systemImage: fleet.connectedStore(id) == nil ? "wifi.slash" : fleet.machineSymbol(id)).tag(Optional(id))
                                }
                            }
                        }
                    } label: {
                        Image(systemName: filter == nil && projectFilter == nil && sort == .manual ? "slider.horizontal.3" : "line.3.horizontal.decrease.circle.fill")
                            .frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("Group and filter threads")
                    Button {
                        if let id = filter ?? fleet.gatewayIDs.first(where: { fleet.connectedStore($0) != nil }) ?? fleet.gatewayIDs.first {
                            newThread = StartLocation(machine: id)
                        } else { managing = true }
                    } label: {
                        Image(systemName: "square.and.pencil").frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("New Thread")
                }
                .font(.body.weight(.medium))
                .foregroundStyle(.primary)
                .glassSurface(in: Capsule())
            }
            .padding(.leading, 8)
            Button { managing = true } label: {
                let ids = fleet.gatewayIDs
                let connected = ids.filter { fleet.connectedStore($0) != nil }.count
                HStack(spacing: 6) {
                    if ids.isEmpty {
                        Label("Add Machine", systemImage: "plus.circle")
                    } else {
                        Circle().fill(connected == ids.count ? .green : .orange).frame(width: 7, height: 7)
                        if ids.count == 1 {
                            Text(fleet.shortName(ids[0]))
                            if connected == 0 { Text("Offline") }
                        } else if ids.count == 2 && connected == 2 {
                            ViewThatFits(in: .horizontal) {
                                Text(ids.map { fleet.shortName($0) }.joined(separator: " · "))
                                    .fixedSize()
                                Text("2 machines connected")
                            }
                        } else {
                            Text("\(connected) of \(ids.count) machines connected")
                        }
                    }
                    Image(systemName: "chevron.right").font(.caption2.weight(.semibold))
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Machines")
            .accessibilityIdentifier("manage-machines")
            .padding(.leading, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            if searching {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("Search threads", text: $query)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .submitLabel(.search)
                        .focused($searchFocused)
                        .onAppear { searchFocused = true }
                    if !query.isEmpty {
                        Button("Clear", systemImage: "xmark.circle.fill") { query = "" }
                            .labelStyle(.iconOnly)
                    }
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .background(.fill.quaternary, in: Capsule())
                .padding(.horizontal, 4)
            }
            if let filter {
                Button { self.filter = nil } label: {
                    Label(fleet.shortName(filter), systemImage: "xmark.circle.fill").font(.subheadline)
                }
                .padding(8)
                .accessibilityHint("Show all machines")
            }
            if let projectFilter {
                Button { self.projectFilter = nil } label: {
                    Label(projectName(projectFilter.path), systemImage: "xmark.circle.fill").font(.subheadline)
                }
                .padding(8)
                .accessibilityHint("Show all projects")
            }
            GeometryReader { bounds in
                VStack(spacing: 0) { content(height: bounds.size.height) }
            }
        }
        .padding(.horizontal, 12)
        .onChange(of: filter) {
            if let filter, filter != projectFilter?.machine { projectFilter = nil }
        }
        .background(ChatSurface.sidebar)
        .background {
            ForEach(fleet.gatewayIDs, id: \.self) { id in
                if let store = fleet.connectedStore(id) {
                    Color.clear
                        .id(ObjectIdentifier(store))
                        .id(store.listingEpoch)
                        .task { _ = try? await store.projects() }
                        .task(id: term) {
                            guard store.supportsSavedSessions else { return }
                            if !term.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
                            guard !Task.isCancelled else { return }
                            await store.loadSavedSessions(query: term)
                        }
                }
            }
        }
        .onChange(of: term) { searchCollapsed.removeAll() }
        .onChange(of: open) {
            guard open else { return }
            for id in machines {
                guard let store = fleet.connectedStore(id) else { continue }
                Task { _ = try? await store.projects(forceRefresh: !store.isReceivingSavedUpdates) }
                guard store.supportsSavedSessions, !store.isLoadingSavedSessions,
                      store.needsSavedSessionsRefresh else { continue }
                Task { await store.loadSavedSessions(query: term) }
            }
        }
        .onChange(of: fleet.gatewayIDs) {
            if let stored = try? JSONDecoder().decode([Project].self, from: order) {
                let active = stored.filter { ($0.machine.isEmpty || fleet.gatewayIDs.contains($0.machine)) }
                if let data = try? JSONEncoder().encode(active) { order = data }
            }
            aliases = aliases.filter { item in fleet.gatewayIDs.contains { item.key.hasPrefix($0 + ":") } }
        }
        .toastNotice($error)
        .alert("Rename on This Device", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }), presenting: renaming) { thread in
            TextField("Title", text: $title)
            Button("Save") {
                let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
                aliases[key(thread)] = trimmed.isEmpty ? nil : trimmed
            }
            Button("Cancel", role: .cancel) {}
        } message: { _ in Text("Leave blank to restore the machine’s title.") }
    }

    private func key(_ thread: FleetThread) -> String { thread.id.gatewayID + ":" + thread.summary.id }

    private func flags(_ store: RemoteStore, _ machine: String, _ id: String) -> ThreadFlags {
        var result = store.flags(id)
        if let action = pending[.init(machine: machine, session: id)] { result.apply(action) }
        return result
    }

    private func change(_ store: RemoteStore, _ machine: String, _ id: String, _ action: ThreadAction) {
        let key = SidebarItem.ID(machine: machine, session: id)
        guard pending[key] == nil else { return }
        pending[key] = action
        Task {
            defer { pending[key] = nil }
            guard fleet.connectedStore(machine) === store else {
                error = "This thread is no longer connected."
                return
            }
            do { try await store.organize(id, action: action) }
            catch { self.error = error.localizedDescription }
        }
    }

    private func move(_ source: Project, before target: Project, in list: [Project]) {
        guard source != target, list.contains(source), list.contains(target) else { return }
        let existing = (try? JSONDecoder().decode([Project].self, from: order)) ?? []
        var result = existing + list.filter { !existing.contains($0) }
        result.removeAll { $0 == source }
        result.insert(source, at: result.firstIndex(of: target) ?? 0)
        if let data = try? JSONEncoder().encode(result) { order = data }
    }

    private var selectedProject: Project? {
        guard let selection, machines.contains(selection.gatewayID),
              let store = fleet.connectedStore(selection.gatewayID),
              let path = store.savedByID[selection.session.sessionID]?.project ?? store.sessions.first(where: { $0.ref == selection.session })?.workspace,
              !path.isEmpty else { return nil }
        return Project(machine: selection.gatewayID, path: path)
    }

    private var items: [SidebarItem] {
        var result: [SidebarItem] = []
        let live = fleet.threads
        for id in machines {
            guard let store = fleet.connectedStore(id) else { continue }
            for thread in live where thread.id.gatewayID == id {
                let info = store.savedByID[thread.summary.id]
                let title = aliases[key(thread)] ?? thread.summary.displayTitle(saved: info)
                let tokens = [title, thread.summary.id, thread.summary.workspace, thread.host.name, info?.title ?? "", (grouping == "Groups" ? info?.manualFolder : info?.sidebarFolder) ?? "", store.projectNames[info?.project ?? thread.summary.workspace] ?? ""]
                guard term.isEmpty || tokens.contains(where: { $0.localizedStandardContains(term) }) else { continue }
                result.append(SidebarItem(id: .init(machine: id, session: thread.summary.id),
                                          live: thread, metadata: info, flags: flags(store, id, thread.summary.id), title: title))
            }
            for item in store.recentSessions {
                let tokens = [item.title, item.id, item.workspace ?? "", item.project ?? "", (grouping == "Groups" ? item.manualFolder : item.sidebarFolder) ?? ""]
                guard term.isEmpty || store.savedSessionsQuery == term || tokens.contains(where: { $0.localizedStandardContains(term) }) else { continue }
                result.append(SidebarItem(id: .init(machine: id, session: item.id),
                                          live: nil, metadata: item, flags: flags(store, id, item.id), title: item.displayTitle))
            }
        }
        if let projectFilter { result.removeAll { $0.project != projectFilter } }
        return result.sorted { $0.date > $1.date }
    }

    private var folders: [Project: (label: String, rank: Int64)] {
        guard grouping == "Folders", projectFilter == nil, term.isEmpty else { return [:] }
        var result: [Project: (label: String, rank: Int64)] = [:]
        for id in machines {
            guard let store = fleet.connectedStore(id) else { continue }
            if store.sidebarFolders.isEmpty {
                for item in store.savedByID.values {
                    guard let key = item.sidebarKey, key != "unassigned", let label = item.sidebarFolder else { continue }
                    let project = Project(machine: "", path: "", folderKey: key)
                    if result[project] == nil { result[project] = (label, item.sidebarOrder ?? .max) }
                }
            }
            for folder in store.sidebarFolders {
                result[Project(machine: "", path: "", folderKey: folder.key)] = (folder.label, folder.rank)
            }
        }
        return result
    }

    @ViewBuilder
    private func content(height: CGFloat) -> some View {
        let visible = items.map { item in
            var row = item
            row.grouping = grouping
            return row
        }
        let now = Date.now
        let sections = Dictionary(grouping: visible) { item in
            SidebarSection.placement(live: item.live?.summary, saved: item.metadata, flags: item.flags,
                                     selected: selection?.gatewayID == item.id.machine && selection?.session.sessionID == item.id.session,
                                     searching: !term.isEmpty, now: now)
        }
        let urgent = sections[.attention] ?? []
        let pinned = sections[.pinned] ?? []
        let settled = sections[.settled] ?? []
        let done = sort == .title ? sortedThreads(settled) : settled
        let snoozed = (sections[.snoozed] ?? []).sorted {
            ($0.metadata?.snoozedUntil ?? .distantFuture) < ($1.metadata?.snoozedUntil ?? .distantFuture)
        }
        let active = sections[.active] ?? []
        let working = workingAtTop ? active.filter(\.working) : []
        let recent = sortedThreads(workingAtTop ? active.filter { !$0.working } : active)
        let grouped = recent.filter { grouping == "Projects" || $0.group.folderKey != nil }
        let groups = Dictionary(grouping: grouped, by: \.group)
        let collapsed = (try? JSONDecoder().decode(Set<Project>.self, from: collapsedData)) ?? []
        let preferred = (try? JSONDecoder().decode([Project].self, from: order)) ?? []
        var seen = Set<Project>()
        let catalog = folders
        let keys = catalog.keys.sorted { ($0.folderKey ?? "") < ($1.folderKey ?? "") }
        let ordered = (grouped.map(\.group) + keys).sorted {
            let lhs = catalog[$0]?.rank ?? groups[$0]?.first?.groupOrder ?? .max
            let rhs = catalog[$1]?.rank ?? groups[$1]?.first?.groupOrder ?? .max
            return lhs < rhs
        }
        let paths = (preferred + ordered)
            .filter { (groups[$0] != nil || (showEmptyFolders && catalog[$0] != nil)) && seen.insert($0).inserted }
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 2) {
                if !urgent.isEmpty {
                    heading("Needs You", count: urgent.count)
                    rows(urgent)
                }
                if !working.isEmpty {
                    heading("Working", count: working.count)
                    rows(working)
                }
                if !pinned.isEmpty {
                    heading("Pinned")
                    rows(pinned)
                }
                if !paths.isEmpty {
                    heading(grouping)
                    ForEach(paths, id: \.self) { path in
                        projectRows(path, children: groups[path] ?? [], paths: paths, label: catalog[path]?.label, collapsed: collapsed)
                    }
                }
                let loose = recent.filter { groups[$0.group] == nil }
                if !loose.isEmpty {
                    heading(grouping == "Recent" ? "Recent" : "Threads")
                    rows(loose)
                }
                if !term.isEmpty && !snoozed.isEmpty {
                    heading("Snoozed")
                    rows(snoozed)
                }
                if !term.isEmpty && !done.isEmpty {
                    heading("Settled")
                    rows(done)
                }
                ForEach(machines, id: \.self) { id in
                    if let store = fleet.connectedStore(id), store.supportsSavedSessions {
                        if store.isLoadingSavedSessions {
                            ProgressView().frame(maxWidth: .infinity)
                        } else if let problem = store.historyError {
                            Button {
                                Task { await store.loadSavedSessions(query: term) }
                            } label: {
                                Label(fleet.shortName(id) + " · Retry", systemImage: "arrow.clockwise")
                            }
                            Text(problem).font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                }
                if paths.isEmpty && visible.isEmpty && !machines.contains(where: { fleet.connectedStore($0)?.isLoadingSavedSessions == true || fleet.connectedStore($0)?.historyError != nil }) {
                    if !term.isEmpty {
                        ContentUnavailableView.search(text: term)
                    } else {
                        emptyState
                    }
                }
            }
            .padding(.vertical, 12)
        }
        .scrollDismissesKeyboard(.interactively)
        .refreshable {
            for id in fleet.gatewayIDs {
                if let store = fleet.connectedStore(id) {
                    await store.refreshSessions()
                    await store.loadSavedSessions(query: term)
                    _ = try? await store.projects(forceRefresh: true)
                } else { fleet.retry(id) }
            }
        }
        .onScrollGeometryChange(for: Bool.self, of: atEnd) { _, reached in
            if reached { loadEarlier() }
        }
        if term.isEmpty {
            ThreadShelves(snoozed: snoozed, done: done, height: height, compact: compact,
                          loadEarlier: loadEarlier) { rows($0) }
        }
    }

    private func sortedThreads(_ threads: [SidebarItem]) -> [SidebarItem] {
        let mode = sort
        guard mode != .recent else { return threads }
        return threads.sorted { lhs, rhs in
            mode.precedes(title: lhs.title, working: lhs.working, otherTitle: rhs.title, otherWorking: rhs.working)
        }
    }

    private func loadEarlier() {
        guard open else { return }
        for id in machines {
            guard let store = fleet.connectedStore(id), store.savedSessionsQuery == term,
                  store.hasMoreSavedSessions, store.historyError == nil else { continue }
            Task { await store.loadMoreSavedSessions() }
        }
    }

    @ViewBuilder
    private func projectRows(_ path: Project, children items: [SidebarItem], paths: [Project], label: String?, collapsed: Set<Project>) -> some View {
        let children = sort == .manual ? items.sorted {
            ($0.groupPosition ?? .max) < ($1.groupPosition ?? .max)
        } : items
        let name = label ?? (path.folderKey == nil ? nil : children.first?.groupLabel) ??
            fleet.store(for: path.machine)?.projectNames[path.path] ?? projectName(path.path)
        let hidden = term.isEmpty ? collapsed.contains(path) : searchCollapsed.contains(path)
        Button {
            withAnimation(reduceMotion ? nil : .snappy(duration: 0.22)) {
                if term.isEmpty {
                    let updated = collapsed.symmetricDifference([path])
                    if let data = try? JSONEncoder().encode(updated) { collapsedData = data }
                } else {
                    if hidden { searchCollapsed.remove(path) } else { searchCollapsed.insert(path) }
                }
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: grouping == "Groups" ? "square.3.layers.3d" : (hidden ? "folder" : "folder.fill"))
                    .foregroundStyle(hidden && grouping != "Groups" ? Color.secondary : .accentColor)
                Text(name).font(.subheadline.bold()).lineLimit(1)
                Spacer(minLength: 4)
                if machines.count > 1 && !path.machine.isEmpty {
                    Text(fleet.shortName(path.machine)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                let running = children.filter { $0.live?.summary.activity == .running }.count
                if running > 0 {
                    Label(String(running), systemImage: "circle.dotted").font(.caption2.bold())
                        .padding(.horizontal, 6).padding(.vertical, 3).foregroundStyle(.blue)
                        .background(.blue.opacity(0.12), in: Capsule())
                }
                if !children.isEmpty { Text(children.count, format: .number).font(.caption).foregroundStyle(.secondary) }
                Image(systemName: "chevron.right").font(.caption2.bold()).foregroundStyle(.secondary)
                    .rotationEffect(.degrees(hidden ? 0 : 90))
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("sidebar-group-" + (path.folderKey ?? path.machine + path.path))
        .accessibilityValue(hidden ? "Collapsed" : "Expanded")
        .accessibilityHint(path.path)
        .contextMenu {
            if !path.path.isEmpty {
                Button("New Thread Here", systemImage: "square.and.pencil") {
                    newThread = StartLocation(machine: path.machine, path: path.path)
                }
            }
            if !path.machine.isEmpty {
                Button("Show Only This Machine", systemImage: "desktopcomputer") { filter = path.machine }
            }
            if let first = paths.first, first != path {
                Button("Move to Top", systemImage: "arrow.up.to.line") { move(path, before: first, in: paths) }
            }
            Button("Reset Project Order", systemImage: "arrow.counterclockwise") { order = Data() }
        }
        .draggable(path)
        .dropDestination(for: Project.self) { items, _ in
            guard let item = items.first, paths.contains(item), item != path else { return false }
            move(item, before: path, in: paths)
            return true
        }
        if !hidden {
            if children.isEmpty {
                Text("No active threads here").font(.footnote).foregroundStyle(.secondary).padding(.leading, 32)
            }
            let limited = children.count > 5 && term.isEmpty && !expanded.contains(path)
            rows(limited ? Array(children.prefix(5)) : children, inProject: !path.machine.isEmpty)
            if children.count > 5 && term.isEmpty {
                Button(limited ? "Show \(children.count - 5) more" : "Show less") {
                    if limited { expanded.insert(path) } else { expanded.remove(path) }
                }
                .font(.subheadline).padding(.leading, 32).frame(minHeight: 44)
            }
        }
    }

    private func projectName(_ path: String) -> String {
        guard !path.isEmpty else { return "Other" }
        return path.replacingOccurrences(of: "\\", with: "/").split(separator: "/").last.map(String.init) ?? path
    }

    private var emptyState: some View {
        let ids = fleet.gatewayIDs.filter { filter == nil || $0 == filter }
        let available = ids.first { fleet.connectedStore($0) != nil }
        let pending = ids.first { id in
            switch fleet.connectionState(id) {
            case .connecting, .waitingToRetry: true
            default: false
            }
        }
        return VStack(spacing: 14) {
            if ids.isEmpty {
                placeholder("Connect a machine", symbol: "laptopcomputer.and.iphone",
                            detail: "Pair your computer to see its threads here.")
            } else if projectFilter != nil {
                Button("Show all projects") { projectFilter = nil }
            } else if let available {
                placeholder("No threads yet", symbol: "bubble.left.and.bubble.right",
                            detail: "Start a conversation on " + fleet.shortName(available) + ".")
                Button("Start a Thread") { newThread = StartLocation(machine: available) }
            } else if let pending {
                let retrying = fleet.connectionState(pending) != .connecting
                placeholder(retrying ? "Reconnecting" : "Connecting", symbol: "antenna.radiowaves.left.and.right",
                            detail: ids.count == 1 ? fleet.shortName(pending) : "Looking for your machines…")
                ProgressView()
            } else {
                placeholder("Connection unavailable", symbol: "wifi.slash",
                            detail: ids.count == 1 ? fleet.shortName(ids[0]) + " · " + fleet.connectionState(ids[0]).label
                                : "Check your machines to reconnect.")
                Button("Check Machines") { managing = true }
            }
        }
        .multilineTextAlignment(.center)
        .buttonStyle(.bordered)
        .buttonBorderShape(.capsule)
        .padding(.horizontal, 16)
        .frame(maxWidth: .infinity)
        .containerRelativeFrame(.vertical) { height, _ in max(0, height - 24) }
    }

    private func placeholder(_ title: String, symbol: String, detail: String) -> some View {
        VStack(spacing: 8) {
            Image(systemName: symbol).font(.title2)
                .frame(width: 64, height: 64)
                .background(.fill.quaternary, in: Circle())
                .padding(.bottom, 6)
            Text(title).font(.title3.bold())
            Text(detail).font(.subheadline).foregroundStyle(.secondary)
        }
    }

    private func heading(_ title: String, count: Int? = nil) -> some View {
        HStack(spacing: 8) {
            Text(title).font(.caption.weight(.medium)).foregroundStyle(.secondary)
            if let count {
                Text(count, format: .number).font(.caption.bold())
                    .padding(.horizontal, 7).frame(minHeight: 21)
                    .background(.orange.opacity(0.18), in: Capsule())
            }
        }
        .padding(10)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private func saved(_ item: SavedSession, store: RemoteStore, id: String, inProject: Bool) -> some View {
        Button {
            guard open else { return }
            guard item.canOpen else {
                error = item.state == .open ? item.openElsewhereDetail : "This machine can’t reopen this thread."
                return
            }
            Task {
                guard fleet.connectedStore(id) === store, await store.openSavedSession(item.id),
                      let thread = fleet.threads.first(where: { $0.id.gatewayID == id && $0.summary.id == item.id }) else {
                    error = store.notice ?? "Couldn’t reopen the saved thread."
                    return
                }
                select(thread.id)
            }
        } label: {
            threadLabel(item.displayTitle, machine: id, info: item, live: nil)
                .opacity(item.canOpen ? 1 : 0.7)
        }
        .buttonStyle(.plain)
        .disabled(store.reopeningSessionID != nil)
        .contextMenu {
            let pinned = flags(store, id, item.id).pinned
            let action: ThreadAction = pinned ? .unpin : .pin
            if store.hostCapabilities.contains(action.rawValue) {
                Button(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin") {
                    change(store, id, item.id, action)
                }
            }
            let settled = flags(store, id, item.id).settled
            let status: ThreadAction = settled ? .reopen : .settle
            if store.hostCapabilities.contains(status.rawValue), !["running", "needs_input"].contains(item.status) {
                Button(settled ? "Reopen" : "Settle", systemImage: settled ? "arrow.uturn.left" : "checkmark") {
                    change(store, id, item.id, status)
                }
            }
            if let path = item.workspace {
                Button("New Thread Here", systemImage: "square.and.pencil") {
                    newThread = StartLocation(machine: id, path: path)
                }
            }
        }
        .overlay(alignment: .trailing) { if store.reopeningSessionID == item.id { ProgressView() } }
        .accessibilityIdentifier(id + "-" + item.id)
    }

    private func threadFlags(_ thread: FleetThread) -> ThreadFlags {
        guard let store = fleet.owner(of: thread.id) else { return ThreadFlags() }
        return flags(store, thread.id.gatewayID, thread.summary.id)
    }

    @ViewBuilder
    private func actions(_ thread: FleetThread) -> some View {
        let state = threadFlags(thread)
        let pin: ThreadAction = state.pinned ? .unpin : .pin
        let settle: ThreadAction = state.settled ? .reopen : .settle
        if let store = fleet.owner(of: thread.id) {
            Button("Rename on This Device", systemImage: "pencil") {
                title = aliases[key(thread)] ?? thread.summary.displayTitle
                renaming = thread
            }
            if store.hostCapabilities.contains(pin.rawValue) {
                Button(state.pinned ? "Unpin" : "Pin", systemImage: state.pinned ? "pin.slash" : "pin") { change(store, thread.id.gatewayID, thread.summary.id, pin) }
            }
            if store.hostCapabilities.contains(settle.rawValue) && thread.summary.activity == .idle {
                Button(state.settled ? "Reopen" : "Settle", systemImage: state.settled ? "arrow.uturn.left" : "checkmark") {
                    change(store, thread.id.gatewayID, thread.summary.id, settle)
                }
            }
            Button("New Thread Here", systemImage: "square.and.pencil") {
                newThread = StartLocation(machine: thread.id.gatewayID, path: thread.summary.workspace)
            }
        }
    }

    private func rows(_ threads: [SidebarItem], inProject: Bool = false) -> some View {
        ForEach(threads) { row in
            if let thread = row.live {
                liveRow(thread, inProject: inProject)
            } else if let item = row.metadata, let store = fleet.connectedStore(row.id.machine) {
                saved(item, store: store, id: row.id.machine, inProject: inProject)
            }
        }
    }

    private func liveRow(_ thread: FleetThread, inProject: Bool) -> some View {
        Button { if open { select(thread.id) } } label: {
            let info = fleet.owner(of: thread.id)?.savedByID[thread.summary.id]
            threadLabel(aliases[key(thread)] ?? thread.summary.displayTitle(saved: info), machine: thread.id.gatewayID,
                        info: info, live: thread)
            .background(.primary.opacity(selection == thread.id ? 0.08 : 0), in: .rect(cornerRadius: 16))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contextMenu { actions(thread) }
        .disabled(fleet.owner(of: thread.id)?.changesInFlight.contains(thread.summary.id) == true)
        .accessibilityIdentifier("\(thread.id.gatewayID)-\(thread.summary.id)")
        .accessibilityAddTraits(selection == thread.id ? .isSelected : [])
    }

    private func threadLabel(_ title: String, machine: String, info: SavedSession?, live: FleetThread?) -> some View {
        let path = info?.project ?? live?.summary.workspace ?? info?.workspace ?? ""
        let name = fleet.store(for: machine)?.projectNames[path] ?? projectName(path)
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 5) {
                ProjectMark(name: name, icon: fleet.store(for: machine)?.projectIcons[path])
                Text(name)
                Spacer(minLength: 4)
                if let live, live.needsAttention {
                    Label(live.summary.attention.pendingApprovals > 0 ? "Approval" : "Question", systemImage: "bell").foregroundStyle(.orange)
                } else if live?.summary.activity == .running {
                    ProgressView().controlSize(.mini).accessibilityLabel("Working")
                } else if info?.status == "review" {
                    Label("Review", systemImage: "eye").foregroundStyle(.blue)
                } else if info?.flags.settled == true {
                    Label("Done", systemImage: "checkmark.circle").foregroundStyle(.mint)
                } else if let date = live?.summary.lastActiveAt ?? info?.updatedAt {
                    Text(LastActivePresentation.label(for: date))
                }
            }
            .font(.caption).foregroundStyle(.secondary)
            Text(title).font(.subheadline.weight(.semibold))
            if !compact {
                HStack(spacing: 4) {
                    Image(systemName: fleet.machineSymbol(machine))
                    Text(fleet.shortName(machine))
                    if live == nil && info?.state == .open { Text("· Open elsewhere") }
                    Spacer(minLength: 4)
                    let model = [live?.summary.model, info?.model].compactMap { $0 }.first { !$0.isEmpty } ?? ""
                    let harness = live?.summary.harness ?? info?.harness
                    if !model.isEmpty { Text(modelTitle(model, labels: fleet.store(for: machine)?.modelLabels[harness ?? ""])).truncationMode(.middle) }
                    if harness != nil || !model.isEmpty { HarnessMark(harness: harness, model: model) }
                }
                .font(.caption2).foregroundStyle(.secondary)
            }
        }
        .lineLimit(1)
        .padding(.horizontal, 10).padding(.vertical, 8)
        .contentShape(Rectangle())
    }

}

private func atEnd(_ geometry: ScrollGeometry) -> Bool {
    geometry.contentOffset.y > 0 && geometry.visibleRect.maxY >= geometry.contentSize.height - 2
}

private struct ThreadShelves<Rows: View>: View {
    let snoozed: [SidebarItem]
    let done: [SidebarItem]
    let height: CGFloat
    let compact: Bool
    let loadEarlier: () -> Void
    let rows: ([SidebarItem]) -> Rows
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage("showSettledThreads") private var showSettled = false
    @AppStorage("showSnoozedThreads") private var showSnoozed = false

    var body: some View {
        let bothOpen = showSnoozed && !snoozed.isEmpty && showSettled && !done.isEmpty
        let limit = min(318, max(0, height - 94) * 0.6) / (bothOpen ? 2 : 1)
        VStack(spacing: 0) {
            shelf("Snoozed", symbol: "clock", items: snoozed, expanded: $showSnoozed, limit: limit)
            shelf("Settled", symbol: "checkmark.circle", items: done, expanded: $showSettled, limit: limit)
        }
    }

    @ViewBuilder
    private func shelf(_ title: String, symbol: String, items: [SidebarItem], expanded: Binding<Bool>, limit: CGFloat) -> some View {
        if !items.isEmpty {
            Divider()
            Button {
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) {
                    expanded.wrappedValue.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: symbol).foregroundStyle(.secondary)
                    Text(title).font(.subheadline.weight(.semibold))
                    Spacer()
                    Text(items.count, format: .number).font(.caption).foregroundStyle(.secondary)
                    Image(systemName: "chevron.right")
                        .rotationEffect(.degrees(expanded.wrappedValue ? 90 : 0))
                        .frame(width: 14, height: 14)
                        .font(.caption.bold()).foregroundStyle(.secondary)
                }
                .padding(.horizontal, 10).frame(minHeight: 46).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier(title.lowercased() + "-shelf")
            .accessibilityValue(expanded.wrappedValue ? "Expanded" : "Collapsed")
            .sensoryFeedback(.selection, trigger: expanded.wrappedValue)
            let listHeight = min(limit, CGFloat(items.count) * (compact ? 64 : 96))
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) { rows(items) }
            }
            .onScrollGeometryChange(for: Bool.self, of: atEnd) { _, reached in
                if reached && expanded.wrappedValue { loadEarlier() }
            }
            .frame(height: listHeight)
            .frame(height: expanded.wrappedValue ? listHeight : 0, alignment: .top)
            .clipped()
            .allowsHitTesting(expanded.wrappedValue)
            .accessibilityHidden(!expanded.wrappedValue)
        }
    }
}

private extension FleetThread {
    var needsAttention: Bool { !summary.attention.isEmpty || summary.activity == .waitingForUser }
}

struct ProjectMark: View {
    let name: String
    var icon: String?

    private static let symbols = [
        "Code": "chevron.left.forwardslash.chevron.right", "Terminal": "terminal", "Branch": "arrow.triangle.branch",
        "Box": "cube", "Layers": "square.3.layers.3d", "CPU": "cpu", "Globe": "globe", "Cloud": "cloud",
        "Server": "server.rack", "Smartphone": "iphone", "Laptop": "laptopcomputer", "Shield": "shield",
        "Bot": "face.smiling", "Sparkles": "sparkles", "Zap": "bolt", "Flame": "flame", "Star": "star",
        "Bug": "ladybug", "Palette": "paintpalette", "Book": "book", "Chart": "chart.bar",
        "Chat": "bubble.left", "Folder": "folder", "Network": "network"
    ]
    private static let colors: [String: Color] = [
        "Gray": .secondary, "Red": .red, "Amber": .orange, "Green": .green,
        "Blue": .accentColor, "Violet": .purple, "Pink": .pink
    ]

    private var artwork: CGImage? {
        let prefix = "data:image/png;base64,"
        guard let icon, icon.hasPrefix(prefix), icon.utf8.count <= 32 * 1024 + prefix.count,
              let data = Data(base64Encoded: String(icon.dropFirst(prefix.count))),
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetType(source) == UTType.png.identifier as CFString,
              let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = info[kCGImagePropertyPixelWidth] as? Int, (1...64).contains(width),
              let height = info[kCGImagePropertyPixelHeight] as? Int, (1...64).contains(height) else { return nil }
        return CGImageSourceCreateImageAtIndex(source, 0, nil)
    }

    private var initials: String {
        let words = name.split { !$0.isLetter && !$0.isNumber }
        guard let first = words.first else { return "?" }
        if words.count > 1 { return (String(first.prefix(1)) + words[1].prefix(1)).uppercased() }
        return first.count < 3 ? first.uppercased() : (String(first.prefix(1)) + first.suffix(1)).uppercased()
    }

    var body: some View {
        let hash = name.unicodeScalars.reduce(0) { ($0 * 31 + Int($1.value)) % 9973 }
        let tint: Color = [.accentColor, .green, .orange, .red, .secondary][hash % 5]
        Group {
            let parts = icon?.split(separator: ":", maxSplits: 1).map(String.init) ?? []
            if let artwork {
                Image(decorative: artwork, scale: 1).resizable().scaledToFit().clipShape(.rect(cornerRadius: 4))
            } else if parts.count == 2, let symbol = Self.symbols[parts[0]], let color = Self.colors[parts[1]] {
                Image(systemName: symbol).font(.system(size: 14, weight: .medium)).foregroundStyle(color)
            } else if name.lowercased() == "rustcode" {
                Image("Logo").resizable().scaledToFit()
            } else {
                Text(initials).font(.system(size: 9, weight: .bold)).foregroundStyle(tint)
                    .frame(width: 18, height: 18).background(tint.opacity(0.15), in: .rect(cornerRadius: 4))
            }
        }
        .frame(width: 18, height: 18).accessibilityHidden(true)
    }
}
