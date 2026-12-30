import RustCodeRemote
import SwiftUI

struct ThreadInfo: View {
    let fleet: RemoteFleet
    let store: RemoteStore
    let id: FleetThread.ID

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView { details }
                .navigationTitle("Thread info")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Close thread info", systemImage: "xmark") { dismiss() }
                    }
                }
        }
        .task(id: store.listingEpoch) {
            guard store.connection == .connected else { return }
            await store.refreshSessions()
            _ = try? await store.projects()
        }
        .task(id: store.attached?.session) {
            if store.supportsSessionChanges, store.attached?.session == id.session { await store.loadChanges() }
        }
    }

    private var details: some View {
        let saved = store.savedByID[id.session.sessionID]
        let live = store.sessions.first { $0.ref == id.session }
        let path = saved?.project ?? live?.workspace ?? saved?.workspace ?? ""
        let project = store.projectNames[path] ?? URL(fileURLWithPath: path).lastPathComponent
        let harness = live?.harness ?? saved?.harness
        let snapshot = store.attached?.session == id.session ? store.attached : nil
        let settings = snapshot?.settings
        let selected = settings?.models.first { $0.id == settings?.selectedModel }
        let model = [selected?.model, live?.model, saved?.model].compactMap { $0 }.first { !$0.isEmpty } ?? ""
        let lastActive = live?.lastActiveAt ?? saved?.updatedAt
        return VStack(spacing: 16) {
            if let live {
                Text(live.displayTitle(saved: saved)).font(.headline)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            LabeledContent("Machine") {
                Label(fleet.displayName(id.gatewayID), systemImage: fleet.machineSymbol(id.gatewayID))
            }
            if !path.isEmpty {
                LabeledContent("Project") {
                    HStack(spacing: 5) {
                        ProjectMark(name: project, icon: store.projectIcons[path])
                        Text(project)
                    }
                }
            }
            if let workspace = live?.workspace ?? saved?.workspace, !workspace.isEmpty {
                LabeledContent("Folder", value: workspace).textSelection(.enabled)
            }
            if let harness {
                LabeledContent("Harness") {
                    HStack(spacing: 5) {
                        HarnessMark(harness: harness)
                        Text(harnessTitle(harness))
                    }
                }
            }
            if !model.isEmpty {
                LabeledContent("Model") {
                    HStack(spacing: 5) {
                        HarnessMark(harness: harness, model: model)
                        Text(modelTitle(model, labels: store.modelLabels[harness ?? ""]))
                    }
                }
            }
            if let settings {
                LabeledContent("Effort", value: SessionModelChoice.effortLabel(settings.reasoningEffort))
            }
            if store.supportsSessionChanges {
                Divider()
                switch store.changes {
                case .loaded(let changes, let session) where session == id.session.sessionID:
                    if let branch = changes.branch {
                        LabeledContent("Branch") { Label(branch, systemImage: "arrow.triangle.branch") }
                    }
                    if changes.isAvailable {
                        LabeledContent("Changes", value: "\(changes.files.count + changes.omittedFiles) files")
                        if !changes.files.isEmpty {
                            LabeledContent("Lines shown", value: "+\(changes.additions)  −\(changes.deletions)")
                        }
                    } else if let reason = changes.reason {
                        Text(reason).foregroundStyle(.secondary)
                    }
                case .failed(let reason):
                    Text(reason).foregroundStyle(.secondary)
                    Button("Retry") { Task { await store.loadChanges() } }
                default: ProgressView().controlSize(.small)
                }
            }
            let duration = snapshot?.lastTurn?.elapsedWorkMilliseconds
            if live?.turnCount != nil || duration != nil || lastActive != nil {
                Divider()
                HStack {
                    if let count = live?.turnCount { metric("Turns", count.formatted()) }
                    if let duration { metric("Last turn", TimingPresentation.duration(duration)) }
                    if let date = lastActive { metric("Last active", LastActivePresentation.label(for: date)) }
                }
                .padding(.vertical, 10)
                .background(.fill.quaternary, in: .rect(cornerRadius: 15))
            }
        }
        .font(.subheadline.weight(.medium))
        .labeledContentStyle(InfoRowStyle())
        .padding(18)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("thread-info")

    }

    private func metric(_ label: String, _ value: String) -> some View {
        VStack(spacing: 3) {
            Text(value).font(.subheadline.weight(.semibold))
            Text(label).font(.caption).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
    }
}

private struct InfoRowStyle: LabeledContentStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 8) {
            configuration.label.foregroundStyle(.secondary)
            Spacer(minLength: 0)
            configuration.content.lineLimit(2).truncationMode(.middle).multilineTextAlignment(.trailing)
        }
    }
}
