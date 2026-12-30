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
    func machineSymbol(_ id: String) -> String {
        switch store(for: id)?.machineIcon {
        case "laptop": return "laptopcomputer"
        case "server": return "server.rack"
        case "studio": return "macmini"
        case "desktop": return "display"
        case "linux": return "terminal"
        case "cloud": return "cloud"
        case "tower": return "macpro.gen3"
        case "phone": return "iphone"
        default: break
        }
        let name = member(id)?.name ?? store(for: id)?.host?.name ?? ""
        if name.localizedCaseInsensitiveContains("vps") || name.localizedCaseInsensitiveContains("server") {
            return "server.rack"
        }
        if name.localizedCaseInsensitiveContains("studio") || name.localizedCaseInsensitiveContains("mini") {
            return "macmini"
        }
        return "laptopcomputer"
    }

    func displayName(_ id: String) -> String {
        if let member = member(id), let hub = hub(id) {
            return member.name + " via " + entryName(hub)
        }
        return shortName(id)
    }

    func shortName(_ id: String) -> String {
        if let member = member(id) { return member.name }
        if let host = store(for: id)?.host {
            return host.name.isEmpty ? host.address.host : host.name
        }
        return "Machine \((gatewayIDs.firstIndex(of: id) ?? 0) + 1)"
    }
}

struct FirstSend {
    let id: FleetThread.ID
    let effort: String
    let fast: Bool
}

private struct Inbox: View {
    let demo: Bool
    @State private var newThread: StartLocation?
    @State private var images: [FleetThread.ID: [PromptImage]] = [:]
    @State private var firstSend: FirstSend?
    @State private var drafts: [FleetThread.ID: String] = [:]
    @Environment(\.scenePhase) private var phase
    @State private var fleet: RemoteFleet?
    @State private var failure: String?
    @State private var selection: FleetThread.ID?
    @State private var open = false
    @State private var managing = false
    @State private var filter: String?

    var body: some View {
        Group {
            if let fleet {
                ThreadDrawer(open: $open) {
                    ThreadSidebar(fleet: fleet, open: open, selection: selection, filter: $filter, managing: $managing, newThread: $newThread) { id in
                        newThread = nil
                        selection = id
                        open = false
                    }
                } detail: {
                    NavigationStack {
                        Group {
                            if let location = newThread {
                                NewThread(fleet: fleet, demo: demo, location: location, managing: $managing) { id, prompt, attachments, effort, fast in
                                    images[id] = attachments
                                    drafts[id] = prompt
                                    guard newThread?.id == location.id else { return }
                                    firstSend = FirstSend(id: id, effort: effort, fast: fast)
                                    selection = id
                                    newThread = nil
                                    open = false
                                }
                                .id(location.id)
                            } else if let id = selection {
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
                            if selection == nil || newThread != nil {
                                ToolbarItem(placement: .topBarTrailing) {
                                    Button("Machines", systemImage: "laptopcomputer") { managing = true }
                                }
                            }
                        }
                    }
                }
                .composerOverlayHost()
                .toastHost()
                .sensoryFeedback(.impact(weight: .light), trigger: open)
                .sensoryFeedback(.selection, trigger: selection) { _, id in id != nil }
                .onChange(of: selection) {
                    if firstSend?.id != selection { firstSend = nil }
                }
                .onChange(of: newThread?.id) {
                    if newThread != nil {
                        selection = nil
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
                let initial = loaded.gatewayIDs.first { loaded.connectedStore($0) != nil } ?? loaded.gatewayIDs.first
                newThread = StartLocation(machine: initial ?? "")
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
            if phase == .active {
                if demo { fleet?.resume() }
                else { fleet?.verifyConnections() }
            }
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

extension ConnectionState {
    var label: String {
        switch self {
        case .connected: "Connected"
        case .connecting: "Connecting"
        case .waitingToRetry: "Retrying"
        case .offline: "Offline"
        case .suspended: "Paused"
        case .unauthorized: "Pair again"
        case .unpaired: "Unlock and retry"
        }
    }
}

struct MachineStatus: View {
    let name: String
    let state: ConnectionState

    var body: some View {
        HStack {
            Text(name)
            Spacer()
            Label(state.label, systemImage: state == .connected ? "checkmark.circle.fill" : "wifi.slash")
                .foregroundStyle(state == .connected ? Color.green : Color.secondary)
                .font(.subheadline)
        }
    }
}
