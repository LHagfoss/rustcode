import RustCodeRemote
import SwiftUI

struct ThreadSidebar: View {
    let fleet: RemoteFleet
    let selection: FleetThread.ID?
    @Binding var filter: String?
    @Binding var managing: Bool
    var select: (FleetThread.ID) -> Void
    @State private var query = ""
    @State private var collapsed = Set<String>()
    @AppStorage("groupThreadsByProject") private var projects = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Threads").font(.title2.bold()).accessibilityAddTraits(.isHeader)
                Spacer()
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
            }
            .padding(.leading, 8)
            .padding(.bottom, 8)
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
            .frame(minHeight: 40)
            .background(.fill.quaternary, in: .rect(cornerRadius: 13))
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
            Divider()
            Button { managing = true } label: {
                HStack(spacing: 12) {
                    Image(systemName: fleet.gatewayIDs.isEmpty ? "plus.circle" : "desktopcomputer")
                        .font(.title3)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(fleet.gatewayIDs.isEmpty ? "Add Machine" : "Machines").font(.body.weight(.medium))
                        if !fleet.gatewayIDs.isEmpty {
                            let connected = fleet.gatewayIDs.filter { fleet.store(for: $0)?.connection == .connected }.count
                            HStack(spacing: 6) {
                                Circle().fill(connected == fleet.gatewayIDs.count ? .green : .orange).frame(width: 7, height: 7)
                                Text("\(connected) of \(fleet.gatewayIDs.count) connected").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    Spacer()
                    Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.secondary)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 14)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("manage-machines")
        }
        .padding(.horizontal, 12)
        .background(ChatSurface.sidebar)
    }

    private var content: some View {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let visible = fleet.threads.filter { thread in
            (filter == nil || filter == thread.id.gatewayID) &&
            (term.isEmpty || [thread.summary.displayTitle, thread.summary.workspace, thread.host.name]
                .contains { $0.localizedStandardContains(term) })
        }
        let urgent = visible.filter(\.needsAttention)
        let recent = visible.filter { !$0.needsAttention }
        let groups = Dictionary(grouping: recent, by: \.summary.workspace)
        var seen = Set<String>()
        let paths = recent.map(\.summary.workspace).filter { seen.insert($0).inserted }
        return LazyVStack(alignment: .leading, spacing: 2) {
            if !urgent.isEmpty {
                heading("Needs You")
                rows(urgent)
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
                            Image(systemName: "folder")
                            Text(projectName(path))
                                .lineLimit(1)
                            Spacer()
                            Image(systemName: hidden ? "chevron.right" : "chevron.down").font(.caption2.bold())
                        }
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!term.isEmpty)
                    .accessibilityHint(path)
                    if !hidden { rows(groups[path] ?? []) }
                }
            } else if !recent.isEmpty {
                heading("Recent")
                rows(recent)
            }
            if visible.isEmpty {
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
        let connecting = ids.contains { fleet.store(for: $0)?.connection == .connecting }
        return VStack(spacing: 12) {
            if connecting {
                ProgressView("Connecting…")
            } else if ids.isEmpty {
                ContentUnavailableView("No machines", systemImage: "desktopcomputer",
                    description: Text("Add a machine to see shared threads here."))
            } else {
                Text("No shared threads").font(.headline)
                ForEach(ids, id: \.self) { id in
                    MachineStatus(name: fleet.displayName(id), state: fleet.store(for: id)?.connection ?? .unpaired)
                }
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
    }

    private func heading(_ title: String) -> some View {
        Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
            .padding(10).accessibilityAddTraits(.isHeader)
    }

    private func rows(_ threads: [FleetThread]) -> some View {
        ForEach(threads) { thread in
            Button { select(thread.id) } label: {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    status(thread)
                        .font(.subheadline).frame(width: 16)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(thread.summary.displayTitle)
                            .font(.callout.weight(.medium)).lineLimit(1)
                        HStack(spacing: 6) {
                            Text(fleet.displayName(thread.id.gatewayID))
                            if thread.needsAttention {
                                Text(thread.summary.attention.pendingApprovals > 0 ? "Approval" : "Question")
                                    .foregroundStyle(.orange)
                            }
                            Spacer(minLength: 0)
                            if let date = thread.summary.lastActiveAt {
                                Text(LastActivePresentation.label(for: date))
                            }
                        }
                        .font(.caption)
                        .lineLimit(1)
                        .foregroundStyle(.secondary)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 9)
                .background(.primary.opacity(selection == thread.id ? 0.08 : 0), in: .rect(cornerRadius: 12))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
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
        } else {
            Image(systemName: "bubble.left").foregroundStyle(.tertiary).accessibilityHidden(true)
        }
    }
}

private extension FleetThread {
    var needsAttention: Bool { !summary.attention.isEmpty || summary.activity == .waitingForUser }
}
