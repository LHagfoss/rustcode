import CoreTransferable
import RustCodeRemote
import SwiftUI
import UniformTypeIdentifiers

private struct Project: Hashable, Codable, Transferable {
    let machine: String
    let path: String

    static var transferRepresentation: some TransferRepresentation {
        CodableRepresentation(contentType: .init(exportedAs: "com.lhagfoss.rustcode.project"))
            .visibility(.ownProcess)
    }
}

struct ThreadSidebar: View {
    let fleet: RemoteFleet
    let selection: FleetThread.ID?
    @Binding var filter: String?
    @Binding var managing: Bool
    @Binding var newThread: StartLocation?
    var select: (FleetThread.ID) -> Void
    @State private var query = ""
    @State private var collapsed = Set<Project>()
    @State private var error: String?
    @State private var settling: FleetThread?
    @AppStorage("sidebarProjectOrder") private var order = Data()
    @State private var aliases: [String: String] = [:]
    @State private var renaming: FleetThread?
    @State private var title = ""
    @AppStorage("groupThreadsByProject") private var projects = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Threads").font(.title.bold()).accessibilityAddTraits(.isHeader)
                Spacer()
                HStack(spacing: 0) {
                    Menu {
                        Picker("Group by", selection: $projects) {
                            Label("Projects", systemImage: "folder").tag(true)
                            Label("Recent", systemImage: "clock").tag(false)
                        }
                        Section("Machine") {
                            Picker("Machine", selection: $filter) {
                                Text("All Machines").tag(String?.none)
                                ForEach(fleet.gatewayIDs, id: \.self) { id in
                                    Text(fleet.displayName(id)).tag(Optional(id))
                                }
                            }
                        }
                    } label: {
                        Image(systemName: filter == nil ? "slider.horizontal.3" : "line.3.horizontal.decrease.circle.fill")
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
            .padding(.bottom, 14)
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("Search threads", text: $query)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .submitLabel(.search)
                if !query.isEmpty {
                    Button("Clear", systemImage: "xmark.circle.fill") { query = "" }
                        .labelStyle(.iconOnly)
                }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .background(.fill.quaternary, in: Capsule())
            .padding(.horizontal, 4)
            if let filter {
                Button { self.filter = nil } label: {
                    Label(fleet.displayName(filter), systemImage: "xmark.circle.fill").font(.subheadline)
                }
                .padding(8)
                .accessibilityHint("Show all machines")
            }
            ScrollView {
                content
                    .padding(.vertical, 12)
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                for id in fleet.gatewayIDs {
                    if let store = fleet.connectedStore(id) {
                        await store.refreshSessions()
                        await store.loadSavedSessions()
                    } else { fleet.retry(id) }
                }
            }
            Button { managing = true } label: {
                HStack(spacing: 12) {
                    Image(systemName: fleet.gatewayIDs.isEmpty ? "plus.circle" : "desktopcomputer")
                        .font(.body.weight(.medium))
                    VStack(alignment: .leading, spacing: 3) {
                        Text(fleet.gatewayIDs.isEmpty ? "Add Machine" : "Machines").font(.body.weight(.medium))
                        if !fleet.gatewayIDs.isEmpty {
                            let connected = fleet.gatewayIDs.filter { fleet.connectedStore($0) != nil }.count
                            HStack(spacing: 6) {
                                Circle().fill(connected == fleet.gatewayIDs.count ? .green : .orange).frame(width: 7, height: 7)
                                Text("\(connected) of \(fleet.gatewayIDs.count) connected").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    Spacer()
                    Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.secondary)
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .glassSurface(in: Capsule())
            .padding(.vertical, 6)
            .accessibilityIdentifier("manage-machines")
        }
        .padding(.horizontal, 12)
        .background(ChatSurface.sidebar)
        .background {
            ForEach(fleet.gatewayIDs, id: \.self) { id in
                if let store = fleet.connectedStore(id), store.supportsSavedSessions {
                    Color.clear.task { await store.loadSavedSessions() }
                }
            }
        }
        .onChange(of: fleet.gatewayIDs) {
            if let stored = try? JSONDecoder().decode([Project].self, from: order) {
                let active = stored.filter { fleet.gatewayIDs.contains($0.machine) }
                if let data = try? JSONEncoder().encode(active) { order = data }
            }
            aliases = aliases.filter { item in fleet.gatewayIDs.contains { item.key.hasPrefix($0 + ":") } }
        }
        .alert("Couldn’t update thread", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
            Button("OK") { error = nil }
        } message: { Text(error ?? "") }
        .alert("Settle Thread?", isPresented: Binding(get: { settling != nil }, set: { if !$0 { settling = nil } }), presenting: settling) { thread in
            Button("Settle") { change(thread, .settle) }
            Button("Cancel", role: .cancel) {}
        } message: { Text($0.summary.displayTitle) }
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

    private func flags(_ thread: FleetThread) -> ThreadFlags {
        fleet.owner(of: thread.id)?.flags(thread.summary.id) ?? ThreadFlags()
    }

    private func change(_ thread: FleetThread, _ action: ThreadAction) {
        Task {
            guard let store = fleet.owner(of: thread.id) else {
                error = "This thread is no longer connected."
                return
            }
            do { try await store.organize(thread.summary.id, action: action) }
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

    private var content: some View {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let titles = aliases
        let visible = fleet.threads.filter { thread in
            (filter == nil || filter == thread.id.gatewayID) &&
            (term.isEmpty || [titles[key(thread)] ?? thread.summary.displayTitle, thread.summary.workspace, thread.host.name]
                .contains { $0.localizedStandardContains(term) })
        }
        let urgent = visible.filter(\.needsAttention)
        let rest = visible.filter { !$0.needsAttention }
        let pinned = rest.filter { flags($0).pinned && !flags($0).settled }
        let done = rest.filter { flags($0).settled }
        let recent = rest.filter { !flags($0).pinned && !flags($0).settled }
        let groups = Dictionary(grouping: recent) { Project(machine: $0.id.gatewayID, path: $0.summary.workspace) }
        let preferred = (try? JSONDecoder().decode([Project].self, from: order)) ?? []
        var seen = Set<Project>()
        let paths = (preferred + recent.map { Project(machine: $0.id.gatewayID, path: $0.summary.workspace) })
            .filter { groups[$0] != nil && seen.insert($0).inserted }
        return LazyVStack(alignment: .leading, spacing: 2) {
            if !urgent.isEmpty {
                heading("Needs You", count: urgent.count)
                rows(urgent)
            }
            if !pinned.isEmpty {
                heading("Pinned")
                rows(pinned)
            }
            if projects {
                ForEach(paths, id: \.self) { path in
                    let hidden = collapsed.contains(path) && term.isEmpty
                    Button {
                        withAnimation(reduceMotion ? nil : .snappy(duration: 0.22)) {
                            if hidden { collapsed.remove(path) } else { collapsed.insert(path) }
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: hidden ? "chevron.right" : "chevron.down")
                                .font(.caption.bold()).foregroundStyle(.secondary).frame(width: 14)
                            Text(projectName(path.path)).font(.headline).lineLimit(1)
                            Spacer(minLength: 4)
                            Text(fleet.displayName(path.machine)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!term.isEmpty)
                    .accessibilityHint(path.path)
                    .contextMenu {
                        Button("New Thread Here", systemImage: "square.and.pencil") {
                            newThread = StartLocation(machine: path.machine, path: path.path)
                        }
                        Button("Show Only This Machine", systemImage: "desktopcomputer") { filter = path.machine }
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
                    if !hidden { rows(groups[path] ?? [], inProject: true) }
                }
            } else if !recent.isEmpty {
                heading("Recent")
                rows(recent)
            }
            if !done.isEmpty {
                heading("Settled")
                rows(done)
            }
            ForEach(fleet.gatewayIDs.filter { filter == nil || $0 == filter }, id: \.self) { id in
                if let store = fleet.connectedStore(id), store.supportsSavedSessions {
                    saved(store, id: id, term: term)
                }
            }
            if visible.isEmpty && !fleet.gatewayIDs.contains(where: {
                (filter == nil || $0 == filter) && fleet.connectedStore($0)?.recentSessions.isEmpty == false
            }) {
                if !term.isEmpty {
                    ContentUnavailableView.search(text: term)
                } else {
                    emptyState
                }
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
            } else if let available {
                placeholder("No threads yet", symbol: "bubble.left.and.bubble.right",
                            detail: "Start a conversation on " + fleet.displayName(available) + ".")
                Button("Start a Thread") { newThread = StartLocation(machine: available) }
            } else if let pending {
                let retrying = fleet.connectionState(pending) != .connecting
                placeholder(retrying ? "Reconnecting" : "Connecting", symbol: "antenna.radiowaves.left.and.right",
                            detail: ids.count == 1 ? fleet.displayName(pending) : "Looking for your machines…")
                ProgressView()
            } else {
                placeholder("Connection unavailable", symbol: "wifi.slash",
                            detail: ids.count == 1 ? fleet.displayName(ids[0]) + " · " + fleet.connectionState(ids[0]).label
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
            Text(title).font(.headline)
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

    private func saved(_ store: RemoteStore, id: String, term: String) -> some View {
        let saved = store.recentSessions.filter {
            term.isEmpty || $0.displayTitle.localizedStandardContains(term) || ($0.project ?? $0.workspace ?? "").localizedStandardContains(term)
        }
        return VStack(alignment: .leading, spacing: 0) {
            if !saved.isEmpty { heading("Saved · " + fleet.displayName(id)) }
            ForEach(saved) { item in
                Button {
                    Task {
                        guard fleet.connectedStore(id) === store, await store.openSavedSession(item.id),
                              let thread = fleet.threads.first(where: { $0.id.gatewayID == id && $0.summary.id == item.id }) else {
                            error = store.notice ?? "Couldn’t reopen the saved thread."
                            return
                        }
                        select(thread.id)
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack {
                            if store.flags(item.id).pinned { Image(systemName: "pin.fill").accessibilityLabel("Pinned") }
                            Text(item.displayTitle).font(.callout).lineLimit(1)
                        }
                        Text(item.state == .open ? "Open elsewhere" : projectName(item.project ?? item.workspace ?? ""))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 10).frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(item.state != .saved || store.reopeningSessionID != nil)
                .contextMenu {
                    let pinned = store.flags(item.id).pinned
                    let action: ThreadAction = pinned ? .unpin : .pin
                    if store.hostCapabilities.contains(action.rawValue) {
                        Button(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin") {
                            Task {
                                guard fleet.connectedStore(id) === store else { return }
                                do { try await store.organize(item.id, action: action) }
                                catch { self.error = error.localizedDescription }
                            }
                        }
                    }
                    if let path = item.workspace {
                        Button("New Thread Here", systemImage: "square.and.pencil") {
                            newThread = StartLocation(machine: id, path: path)
                        }
                    }
                }
                .overlay(alignment: .trailing) { if store.reopeningSessionID == item.id { ProgressView() } }
            }
            if store.isLoadingSavedSessions { ProgressView().frame(maxWidth: .infinity) }
            if store.hasMoreSavedSessions {
                Button("Load Earlier Threads") { Task { await store.loadMoreSavedSessions() } }.frame(minHeight: 44)
            }
        }
    }

    @ViewBuilder
    private func actions(_ thread: FleetThread) -> some View {
        let state = flags(thread)
        let pin: ThreadAction = state.pinned ? .unpin : .pin
        let settle: ThreadAction = state.settled ? .reopen : .settle
        if let store = fleet.owner(of: thread.id) {
            Button("Rename on This Device", systemImage: "pencil") {
                title = aliases[key(thread)] ?? thread.summary.displayTitle
                renaming = thread
            }
            if store.hostCapabilities.contains(pin.rawValue) {
                Button(state.pinned ? "Unpin" : "Pin", systemImage: state.pinned ? "pin.slash" : "pin") { change(thread, pin) }
            }
            if store.hostCapabilities.contains(settle.rawValue) && thread.summary.activity == .idle {
                Button(state.settled ? "Reopen" : "Settle", systemImage: state.settled ? "arrow.uturn.left" : "checkmark") {
                    if state.settled { change(thread, settle) } else { settling = thread }
                }
            }
            Button("New Thread Here", systemImage: "square.and.pencil") {
                newThread = StartLocation(machine: thread.id.gatewayID, path: thread.summary.workspace)
            }
        }
    }

    private func rows(_ threads: [FleetThread], inProject: Bool = false) -> some View {
        ForEach(threads) { thread in
            Button { select(thread.id) } label: {
                HStack(spacing: 10) {
                    if thread.needsAttention {
                        status(thread)
                            .font(.body.weight(.medium))
                            .frame(width: 36, height: 36)
                            .background(.orange.opacity(0.12), in: Circle())
                    } else if thread.summary.activity == .running {
                        status(thread)
                    } else if inProject {
                        Color.clear.frame(width: 12, height: 1)
                    }
                    VStack(alignment: .leading, spacing: 3) {
                        Text(aliases[key(thread)] ?? thread.summary.displayTitle)
                            .font(.callout.weight(selection == thread.id ? .semibold : .regular)).lineLimit(1)
                        if !inProject {
                            HStack(spacing: 5) {
                                Text(fleet.displayName(thread.id.gatewayID))
                                if thread.needsAttention {
                                    Text("·")
                                    Text(thread.summary.attention.pendingApprovals > 0 ? "Approval" : "Question")
                                }
                            }
                            .font(.caption)
                            .lineLimit(1)
                            .foregroundStyle(.secondary)
                        }
                    }
                    Spacer(minLength: 0)
                    if let date = thread.summary.lastActiveAt {
                        Text(LastActivePresentation.label(for: date))
                            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, inProject ? 5 : 8)
                .frame(minHeight: 44)
                .background(.primary.opacity(selection == thread.id ? 0.08 : 0), in: .rect(cornerRadius: 16))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .contextMenu { actions(thread) }
            .disabled(fleet.owner(of: thread.id)?.changesInFlight.contains(thread.summary.id) == true)
            .accessibilityIdentifier("\(thread.id.gatewayID)-\(thread.summary.id)")
            .accessibilityAddTraits(selection == thread.id ? .isSelected : [])
        }
    }

    @ViewBuilder
    private func status(_ thread: FleetThread) -> some View {
        if thread.needsAttention {
            Image(systemName: thread.summary.attention.pendingApprovals > 0 ? "shield.lefthalf.filled" : "questionmark.bubble")
                .foregroundStyle(.orange).accessibilityHidden(true)
        } else if thread.summary.activity == .running {
            ProgressView().controlSize(.small).accessibilityLabel("Working")
        }
    }
}

private extension FleetThread {
    var needsAttention: Bool { !summary.attention.isEmpty || summary.activity == .waitingForUser }
}
