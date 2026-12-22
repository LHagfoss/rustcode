import Network
import RustCodeRemote
import SwiftUI

@main
struct RustCodeApp: App {
    var body: some Scene {
        WindowGroup {
            Inbox(demo: ProcessInfo.processInfo.arguments.contains("-demo"))
        }
    }
}

extension RemoteFleet {
    func displayName(_ id: String) -> String {
        if let host = store(for: id)?.host {
            return host.name.isEmpty ? host.address.host : host.name
        }
        return "Machine \((gatewayIDs.firstIndex(of: id) ?? 0) + 1)"
    }
}

private struct Inbox: View {
    let demo: Bool
    @State private var drafts: [FleetThread.ID: String] = [:]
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
                        ThreadView(fleet: fleet, id: id, draft: Binding(
                            get: { drafts[id] ?? "" },
                            set: { drafts[id] = $0.isEmpty ? nil : $0 }
                        ))
                            .id(id)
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
                                        Text(fleet.displayName(name)).tag(Optional(name))
                                    }
                                }
                            } label: {
                                Label(filter.map { fleet.displayName($0) } ?? "All Machines", systemImage: "line.3.horizontal.decrease.circle")
                                    .labelStyle(.titleAndIcon)
                            }
                        }
                    }
                    .sheet(isPresented: $managing) {
                        Machines(fleet: fleet, demo: demo)
                    }
                    .onChange(of: fleet.gatewayIDs) {
                        drafts = drafts.filter { fleet.gatewayIDs.contains($0.key.gatewayID) }
                        if let filter, !fleet.gatewayIDs.contains(filter) { self.filter = nil }
                    }
            } else if let failure {
                ContentUnavailableView("Machines Unavailable", systemImage: "exclamationmark.triangle",
                                       description: Text(failure))
            } else {
                ProgressView()
            }
        }
        .task {
            guard fleet == nil else { return }
            do {
                let loaded = try await loadFleet()
                fleet = loaded
                if phase == .background { loaded.suspend() }
            } catch {
                failure = "Couldn’t open the machine list. Unlock your device and reopen RustCode."
            }
        }
        .task(id: !demo && fleet != nil && phase != .background) {
            guard !Task.isCancelled, !demo, let fleet, phase != .background else { return }
            fleet.resume()
            await monitorNetwork(for: fleet)
        }
        .onChange(of: phase) {
            if phase == .background { fleet?.suspend() }
            if demo && phase == .active { fleet?.resume() }
        }
    }

    @MainActor
    private func monitorNetwork(for fleet: RemoteFleet) async {
        let monitor = NWPathMonitor()
        let (paths, updates) = AsyncStream<NWPath>.makeStream()
        monitor.pathUpdateHandler = { path in updates.yield(path) }
        monitor.start(queue: DispatchQueue(label: "com.lhagfoss.rustcode.paths"))
        defer {
            monitor.cancel()
            updates.finish()
        }
        var previous: NWPath?
        for await path in paths {
            guard !Task.isCancelled else { return }
            guard path != previous else { continue }
            previous = path
            guard path.status == .satisfied else { continue }
            let local = path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet)
            fleet.networkPathChanged(prefersLAN: local)
            for id in fleet.gatewayIDs where fleet.store(for: id)?.canRetry == true {
                fleet.retry(id)
            }
        }
    }

    private func loadFleet() async throws -> RemoteFleet {
        if !demo {
            let directory = URL.applicationSupportDirectory.appending(path: "RustCode")
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            return try RemoteFleet(indexURL: directory.appending(path: "machines.json"),
                                   makeClient: { LiveRemoteClient() })
        }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let credentials = DemoCredentials()
        let fleet = try RemoteFleet(indexURL: url, credentials: { credentials.store(for: $0) },
                                    makeClient: { DemoMachine() })
        if !ProcessInfo.processInfo.arguments.contains("-empty") {
            for name in DemoMachine.names.prefix(2) {
                try await fleet.add(.scanned(name), deviceName: "Demo iPhone")
            }
        }
        return fleet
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
                    Text(demo ? "Demo machines" : "Machines").font(.caption).foregroundStyle(.secondary)
                    ForEach(fleet.gatewayIDs, id: \.self) { name in
                        MachineStatus(name: fleet.displayName(name), state: fleet.store(for: name)?.connection ?? .unpaired)
                    }
                    if fleet.gatewayIDs.isEmpty {
                        Label("Add Machine", systemImage: "plus.circle.fill").foregroundStyle(.tint)
                        Text("Connect a machine to see shared threads here.")
                            .font(.subheadline).foregroundStyle(.secondary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .accessibilityIdentifier("manage-machines")
            .buttonStyle(.plain)
            rows("Needs You", visible.filter { pending.contains($0.id) }, urgent: true)
            rows("Recent", visible.filter { !pending.contains($0.id) }, urgent: false)
            if visible.isEmpty && !fleet.gatewayIDs.isEmpty {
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
        case .unauthorized: "Pair again"
        case .unpaired: "Unlock and retry"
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
    let demo: Bool
    @Environment(\.dismiss) private var dismiss
    @State private var scanning = false
    @State private var pairing = false
    @State private var forgetting: String?
    @State private var failure: String?

    var body: some View {
        NavigationStack {
            List {
                Section(demo ? "Add Demo Machine" : "Add Machine") {
                    Button("Scan QR Code", systemImage: "qrcode.viewfinder") { scanning = true }
                    if demo {
                        ForEach(DemoMachine.names.filter { !fleet.gatewayIDs.contains($0) }, id: \.self) { name in
                            Button("Add \(name)") { add(name) }
                        }
                        Text("Use a QR containing only Studio, MacBook or Lab. Live pairing is disabled.")
                            .font(.footnote).foregroundStyle(.secondary)
                    } else {
                        Text("Use only a QR from a machine you trust. To paste its text, tap Paste. Keep the code private.")
                            .font(.footnote).foregroundStyle(.secondary)
                        PasteButton(payloadType: String.self) { values in
                            if let text = values.first { add(text) }
                        }
                    }
                    if pairing { ProgressView("Connecting…") }
                    if let failure { Text(failure).foregroundStyle(.red) }
                }
                ForEach(fleet.gatewayIDs, id: \.self) { id in
                    Section {
                        MachineStatus(name: fleet.displayName(id), state: fleet.store(for: id)?.connection ?? .unpaired)
                        HStack {
                            Button("Retry") { fleet.retry(id) }
                                .disabled(!canRetry(id))
                            Spacer()
                            Button("Forget", role: .destructive) { forgetting = id }
                        }
                        .buttonStyle(.borderless)
                    }
                }
            }
            .disabled(pairing)
            .navigationTitle("Machines")
            .toolbar { Button("Done") { dismiss() }.disabled(pairing) }
            .interactiveDismissDisabled(pairing)
            .sheet(isPresented: $scanning) {
                QRScannerSheet(demo: demo) { code in
                    scanning = false
                    add(code)
                }
            }
            .alert("Forget Machine?", isPresented: Binding(
                get: { forgetting != nil }, set: { if !$0 { forgetting = nil } }
            ), presenting: forgetting) { id in
                Button("Forget", role: .destructive) {
                    do { try fleet.remove(id) }
                    catch { failure = "Couldn’t forget this machine. Unlock your device and retry." }
                }
                Button("Cancel", role: .cancel) {}
            } message: { id in
                Text("Remove \(fleet.displayName(id)) and its drafts from this device? You’ll need to pair again.")
            }
        }
    }

    private func canRetry(_ id: String) -> Bool {
        guard let store = fleet.store(for: id) else { return false }
        return store.canRetry || store.connection == .unpaired
    }

    private func add(_ payload: String) {
        guard !pairing else { return }
        let text = payload.trimmingCharacters(in: .whitespacesAndNewlines)
        if demo && (!DemoMachine.names.contains(text) || fleet.gatewayIDs.contains(text)) {
            failure = "Choose an unused demo machine."
            return
        }
        failure = nil
        pairing = true
        Task {
            defer { pairing = false }
            do {
                try await fleet.add(.scanned(text), deviceName: demo ? "Demo iPhone" : UIDevice.current.model)
            } catch RemoteFleet.Failure.duplicateGateway {
                failure = "This machine is already paired."
            } catch RemoteError.timeout {
                failure = "Connection timed out. Check the network and retry."
            } catch RemoteError.rateLimited {
                failure = "Too many attempts. Try again later."
            } catch {
                failure = "Couldn’t pair. Check the connection and use a fresh, trusted QR code."
            }
        }
    }
}
