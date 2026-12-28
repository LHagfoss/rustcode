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
        if let member = member(id), let hub = hub(id) {
            return member.name + " via " + entryName(hub)
        }
        if let member = member(id) { return member.name }
        if let host = store(for: id)?.host {
            return host.name.isEmpty ? host.address.host : host.name
        }
        return "Machine \((gatewayIDs.firstIndex(of: id) ?? 0) + 1)"
    }
}

private struct Inbox: View {
    let demo: Bool
    @State private var firstSend: FleetThread.ID?
    @State private var newThread: StartLocation?
    @State private var images: [FleetThread.ID: [PromptImage]] = [:]
    @State private var drafts: [FleetThread.ID: String] = [:]
    @Environment(\.scenePhase) private var phase
    @State private var fleet: RemoteFleet?
    @State private var failure: String?
    @State private var selection: FleetThread.ID?
    @State private var open = true
    @State private var managing = false
    @State private var filter: String?

    var body: some View {
        Group {
            if let fleet {
                ThreadDrawer(open: $open) {
                    ThreadSidebar(fleet: fleet, selection: selection, filter: $filter, managing: $managing, newThread: $newThread) { id in
                        selection = id
                        open = false
                    }
                } detail: {
                    NavigationStack {
                        Group {
                            if let id = selection {
                                ThreadView(fleet: fleet, id: id, firstSend: $firstSend, draft: Binding(
                                    get: { drafts[id] ?? "" },
                                    set: { drafts[id] = $0.isEmpty ? nil : $0 }
                                ), images: Binding(
                                    get: { images[id] ?? [] },
                                    set: { images[id] = $0.isEmpty ? nil : $0 }
                                ))
                                .id(id)
                            } else {
                                ContentUnavailableView {
                                    Label("RustCode", systemImage: "bubble.left.and.text.bubble.right")
                                } actions: {
                                    Button("Show Threads") { open = true }
                                }
                            }
                        }
                        .toolbar {
                            ToolbarItem(placement: .topBarLeading) {
                                Button("Show Threads", systemImage: "sidebar.left") { open = true }
                            }
                            ToolbarItem(placement: .topBarTrailing) {
                                Button("Machines", systemImage: "desktopcomputer") { managing = true }
                            }
                        }
                    }
                }
                .onChange(of: selection) {
                    if firstSend != selection { firstSend = nil }
                }
                .sheet(item: $newThread) { location in
                    NewThread(fleet: fleet, location: location) { id, prompt in
                        drafts[id] = prompt
                        firstSend = prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : id
                        selection = id
                        open = false
                    }
                }
                .sheet(isPresented: $managing) {
                    Machines(fleet: fleet, demo: demo)
                }
                .onChange(of: fleet.gatewayIDs) {
                    images = images.filter { fleet.gatewayIDs.contains($0.key.gatewayID) }
                    drafts = drafts.filter { fleet.gatewayIDs.contains($0.key.gatewayID) }
                    if let filter, !fleet.gatewayIDs.contains(filter) { self.filter = nil }
                    if let selection, !fleet.gatewayIDs.contains(selection.gatewayID) {
                        self.selection = nil
                        open = true
                    }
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
}

struct MachineStatus: View {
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
                if fleet.entries.count > 1 {
                    Section {
                        Picker("Preferred Entry", selection: Binding(
                            get: { fleet.preferredEntry ?? "" },
                            set: { entry in
                                do { try fleet.prefer(entry.isEmpty ? nil : entry) }
                                catch { failure = "Couldn’t save the preferred entry." }
                            }
                        )) {
                            Text("Automatic").tag("")
                            ForEach(fleet.entries, id: \.self) { entry in
                                Text(fleet.entryName(entry)).tag(entry)
                            }
                        }
                        .pickerStyle(.menu)
                        .accessibilityIdentifier("preferred-entry")
                        .accessibilityValue(Text(fleet.preferredEntry.map { fleet.entryName($0) } ?? "Automatic"))
                    } footer: {
                        Text("Automatic uses a direct connection first. If an entry disconnects, RustCode tries another trusted route.")
                    }
                }
                ForEach(fleet.gatewayIDs, id: \.self) { id in
                    Section {
                        let state = fleet.connectionState(id)
                        MachineStatus(name: fleet.displayName(id), state: state)
                        if let member = fleet.member(id), !member.online, member.seen > 0 {
                            Text("Last linked " + Date(timeIntervalSince1970: member.seen).formatted())
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        switch state {
                        case .offline(let reason), .waitingToRetry(_, _, let reason):
                            Text(reason).font(.footnote).foregroundStyle(.secondary)
                        default: EmptyView()
                        }
                        HStack {
                            Button("Retry") { fleet.retry(id) }
                                .disabled(!canRetry(id))
                            Spacer()
                            if fleet.entries.contains(id) {
                                Button("Forget", role: .destructive) { forgetting = id }
                            }
                        }
                        .buttonStyle(.borderless)
                        let alternatives = fleet.routes(to: id).filter { !fleet.isPrimary($0, for: id) }
                        if !alternatives.isEmpty {
                            Text("Only trust an entry you control. It can read messages and forward approvals for this machine.")
                                .font(.footnote).foregroundStyle(.secondary)
                            ForEach(alternatives, id: \.self) { entry in
                                Toggle(isOn: Binding(
                                    get: { fleet.isTrusted(entry, for: id) },
                                    set: { enabled in
                                        do { try fleet.trust(entry, for: id, enabled: enabled) }
                                        catch { failure = "Unlock your device and retry saving the route." }
                                    }
                                )) {
                                    Text("Trust via " + fleet.entryName(entry))
                                    Text(entry).font(.caption.monospaced())
                                }
                            }
                        }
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
                if !demo { dismiss() }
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
