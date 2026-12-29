import RustCodeRemote
import SwiftUI

struct ThreadInfo: View {
    let fleet: RemoteFleet
    let store: RemoteStore
    let id: FleetThread.ID

    var body: some View {
        let saved = store.savedByID[id.session.sessionID]
        let live = store.sessions.first { $0.ref == id.session }
        let path = saved?.project ?? live?.workspace ?? saved?.workspace ?? ""
        let project = store.projectNames[path] ?? URL(fileURLWithPath: path).lastPathComponent
        let harness = live?.harness ?? saved?.harness
        let snapshot = store.attached?.session == id.session ? store.attached : nil
        let settings = snapshot?.settings
        let selected = settings?.models.first { $0.id == settings?.selectedModel }
        let model = [selected?.model, live?.model, saved?.model].compactMap { $0 }.first { !$0.isEmpty } ?? ""
        VStack(spacing: 14) {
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
            if case .loaded(let changes, let session) = store.changes, session == id.session.sessionID,
               let branch = changes.branch {
                LabeledContent("Branch") { Label(branch, systemImage: "arrow.triangle.branch") }
            }
            let duration = snapshot?.lastTurn?.elapsedWorkMilliseconds
            if live?.turnCount != nil || duration != nil || live?.lastActiveAt != nil {
                Divider()
                HStack {
                    if let count = live?.turnCount { metric("Turns", count.formatted()) }
                    if let duration { metric("Last turn", TimingPresentation.duration(duration)) }
                    if let date = live?.lastActiveAt { metric("Last active", LastActivePresentation.label(for: date)) }
                }
                .padding(.vertical, 10)
                .background(.fill.quaternary, in: .rect(cornerRadius: 15))
            }
        }
        .font(.subheadline.weight(.medium))
        .labeledContentStyle(InfoRowStyle())
        .padding(18)
        .frame(width: 304)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("thread-info")
        .task {
            if store.supportsSessionChanges, store.attached?.session == id.session { await store.loadChanges() }
        }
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
