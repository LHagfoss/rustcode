import RustCodeRemote
import SwiftUI

@main
struct RustCodeApp: App {
    var body: some Scene {
        WindowGroup {
            if ProcessInfo.processInfo.arguments.contains("-demo") {
                DemoInbox()
            } else {
                ContentUnavailableView("Pairing Unavailable", systemImage: "lock.shield",
                    description: Text("Live connections are disabled until secure transport is integrated. Launch with -demo to explore sample threads."))
            }
        }
    }
}

private struct DemoInbox: View {
    @Environment(\.scenePhase) private var phase
    @State private var fleet: RemoteFleet?
    @State private var failure: String?
    @State private var query = ""
    @State private var filter: String?
    @State private var managing = false

    var body: some View {
        NavigationStack {
            if let fleet {
                inbox(fleet)
                    .navigationTitle("Threads")
                    .navigationDestination(for: FleetThread.ID.self) { id in
                        ThreadView(fleet: fleet, id: id)
                    }
                    .searchable(text: $query, prompt: "Threads, projects or machines")
                    .toolbar {
                        ToolbarItem(placement: .topBarLeading) {
                            Button { managing = true } label: {
                                Label("Machines", systemImage: "desktopcomputer")
                            }
                        }
                        ToolbarItem(placement: .topBarTrailing) {
                            Menu {
                                Picker("Machine", selection: $filter) {
                                    Text("All Machines").tag(String?.none)
                                    ForEach(fleet.gatewayIDs, id: \.self) { name in
                                        Text(name).tag(Optional(name))
                                    }
                                }
                            } label: {
                                Label(filter ?? "All Machines", systemImage: "line.3.horizontal.decrease.circle")
                                    .labelStyle(.titleAndIcon)
                            }
                        }
                    }
                    .sheet(isPresented: $managing) {
                        Machines(fleet: fleet)
                    }
                    .onChange(of: fleet.gatewayIDs) {
                        if let filter, !fleet.gatewayIDs.contains(filter) { self.filter = nil }
                    }
            } else if let failure {
                ContentUnavailableView("Demo Unavailable", systemImage: "exclamationmark.triangle",
                                       description: Text(failure))
            } else {
                ProgressView()
            }
        }
        .task {
            guard fleet == nil else { return }
            do {
                let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
                let demo = try RemoteFleet(indexURL: url, credentials: { _ in InMemoryCredentialStore() },
                                           makeClient: { DemoMachine() })
                for name in DemoMachine.names.prefix(2) {
                    try await demo.add(.scanned(name), deviceName: "Demo iPhone")
                }
                fleet = demo
                if phase == .background { demo.suspend() }
            } catch {
                failure = error.localizedDescription
            }
        }
        .onChange(of: phase) {
            if phase == .background { fleet?.suspend() }
            if phase == .active { fleet?.resume() }
        }
    }

    private func inbox(_ fleet: RemoteFleet) -> some View {
        let visible = fleet.threads.filter { thread in
            (filter == nil || filter == thread.id.gatewayID) &&
            (query.isEmpty || [thread.summary.displayTitle, thread.summary.workspace, thread.host.name]
                .contains { $0.localizedStandardContains(query) })
        }
        let pending = Set(fleet.needsYou.map(\.id))
        return List {
            Button { managing = true } label: {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Demo machines").font(.caption).foregroundStyle(.secondary)
                    ForEach(fleet.gatewayIDs, id: \.self) { name in
                        MachineStatus(name: name, state: fleet.store(for: name)?.connection ?? .unpaired)
                    }
                    if fleet.gatewayIDs.isEmpty { Label("Add Machine", systemImage: "plus") }
                }
            }
            .buttonStyle(.plain)
            rows("Needs You", visible.filter { pending.contains($0.id) }, urgent: true)
            rows("Recent", visible.filter { !pending.contains($0.id) }, urgent: false)
            if visible.isEmpty {
                ContentUnavailableView("No Threads", systemImage: "tray",
                    description: Text("Check your machines or change your search and filter."))
            }
        }
    }

    @ViewBuilder
    private func rows(_ title: String, _ threads: [FleetThread], urgent: Bool) -> some View {
        if !threads.isEmpty {
            Section(title) {
                ForEach(threads) { thread in
                    NavigationLink(value: thread.id) {
                        VStack(alignment: .leading, spacing: 5) {
                            Text(thread.summary.displayTitle).font(.headline).lineLimit(2)
                            HStack {
                                Text(thread.host.name)
                                if urgent {
                                    Text(thread.summary.attention.pendingApprovals > 0 ? "Approval" : "Question")
                                        .foregroundStyle(.orange)
                                }
                            }
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 3)
                    }
                    .accessibilityIdentifier("\(thread.id.gatewayID)-\(thread.summary.id)")
                }
            }
        }
    }
}

private struct MachineStatus: View {
    let name: String
    let state: ConnectionState

    var status: String {
        switch state {
        case .connected: "Connected"
        case .connecting: "Connecting"
        case .waitingToRetry: "Retrying"
        case .offline: "Offline"
        case .suspended: "Paused"
        case .unauthorized: "Access revoked"
        case .unpaired: "Unpaired"
        }
    }

    var body: some View {
        HStack {
            Text(name)
            Spacer()
            Label(status, systemImage: state == .connected ? "checkmark.circle.fill" : "wifi.slash")
                .foregroundStyle(state == .connected ? Color.green : Color.secondary)
                .font(.subheadline)
        }
    }
}

private struct Machines: View {
    let fleet: RemoteFleet
    @Environment(\.dismiss) private var dismiss
    @State private var scanning = false
    @State private var failure: String?

    var body: some View {
        NavigationStack {
            List {
                ForEach(fleet.gatewayIDs, id: \.self) { name in
                    Section {
                        MachineStatus(name: name, state: fleet.store(for: name)?.connection ?? .unpaired)
                        HStack {
                            Button("Retry") { fleet.retry(name) }
                                .disabled(fleet.store(for: name)?.canRetry != true)
                            Spacer()
                            Button("Remove", role: .destructive) {
                                do { try fleet.remove(name) } catch { failure = error.localizedDescription }
                            }
                        }
                        .buttonStyle(.borderless)
                    }
                }
                Section("Add Demo Machine") {
                    Button("Scan Demo QR", systemImage: "qrcode.viewfinder") { scanning = true }
                    ForEach(DemoMachine.names.filter { !fleet.gatewayIDs.contains($0) }, id: \.self) { name in
                        Button("Add \(name)") { add(name) }
                    }
                    Text("Use a QR containing only Studio, MacBook or Lab. Live pairing is disabled.")
                        .font(.footnote).foregroundStyle(.secondary)
                    if let failure { Text(failure).foregroundStyle(.red) }
                }
            }
            .navigationTitle("Machines")
            .toolbar { Button("Done") { dismiss() } }
            .sheet(isPresented: $scanning) {
                QRScannerSheet { code in
                    scanning = false
                    add(code)
                }
            }
        }
    }

    private func add(_ name: String) {
        guard DemoMachine.names.contains(name), !fleet.gatewayIDs.contains(name) else {
            failure = "Choose an unused demo machine."
            return
        }
        failure = nil
        Task {
            do { try await fleet.add(.scanned(name), deviceName: "Demo iPhone") }
            catch { failure = error.localizedDescription }
        }
    }
}
