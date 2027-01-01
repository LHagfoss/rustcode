import RustCodeRemote
import SwiftUI

struct Machines: View {
    let fleet: RemoteFleet
    let demo: Bool
    @Environment(\.dismiss) private var dismiss
    @State private var account = ConnectAccount()
    @State private var authorization: Task<Void, Never>?
    @State private var expectedGateway: String?
    @State private var adding = false
    @State private var machinePath: [String] = []
    @State private var scanning = false
    @State private var pairing = false
    @State private var forgetting: String?
    @State private var failure: String?

    var body: some View {
        NavigationStack(path: $machinePath) {
            Group {
                if fleet.gatewayIDs.isEmpty {
                    connect
                } else {
                    List {
                        let shared = fleet.gatewayIDs.filter { !fleet.entries.contains($0) }
                        Section("Paired with this iPhone") {
                            ForEach(fleet.entries, id: \.self) { machineRow($0) }
                        }
                        if !shared.isEmpty {
                            Section {
                                ForEach(shared, id: \.self) { machineRow($0) }
                            } header: {
                                Text("Shared through a paired machine")
                            } footer: {
                                Text("The computer sharing a machine must stay online. To use it independently, pair it directly with this iPhone.")
                            }
                        }
                        Section {
                            Button { adding = true } label: {
                                Label("Add Machine", systemImage: "plus.circle.fill").frame(minHeight: 40)
                            }
                            DisclosureGroup("Missing a machine?") {
                                Text("Desktop pairings stay on that computer. Pair another machine directly with this iPhone, or allow this phone through a hub on both computers.")
                                if !demo {
                                    let pending = fleet.entries.filter { fleet.needsRosterReconnect($0) }
                                    Text("Shared machines update every 15 seconds while connected.")
                                    if !pending.isEmpty {
                                        Text("Just enabled sharing? Reconnect the paired computer to check for new machines.")
                                    }
                                    ForEach(pending, id: \.self) { entry in
                                        Button("Reconnect " + fleet.entryName(entry)) {
                                            Task { await fleet.reconnectForRoster(entry) }
                                        }
                                    }
                                }
                            }
                            .font(.subheadline)
                        }
                        if !demo {
                            Section("RustCode Connect") { discovery }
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
                        if let failure { Text(failure).foregroundStyle(.red) }
                    }
                    .navigationTitle("Machines")
                }
            }
            .toolbar { Button("Done") { dismiss() }.disabled(pairing) }
            .navigationDestination(for: String.self) { id in details(id) }
            .onChange(of: fleet.gatewayIDs) {
                machinePath.removeAll { !fleet.gatewayIDs.contains($0) }
            }
            .navigationDestination(isPresented: $adding) { connect }
            .interactiveDismissDisabled(pairing)
            .task { if !demo { await account.refresh() } }
            .onDisappear { authorization?.cancel() }
            .onChange(of: adding) { if !adding { expectedGateway = nil } }
        }
    }

    @ViewBuilder private var discovery: some View {
        Text("Optional GitHub sign-in finds computers. Pair with a trusted QR code to grant access.")
            .font(.footnote).foregroundStyle(.secondary)
        if let message = account.message { Text(message).font(.footnote) }
        if let code = account.userCode {
            Text(code).font(.title2.monospaced()).textSelection(.enabled)
            Link("Enter code on GitHub", destination: account.verificationURL)
            Button("Cancel Sign-In") { authorization?.cancel() }
        } else if account.busy {
            ProgressView("Contacting Connect…")
        } else if account.signedIn {
            if let login = account.login {
                Text("Signed in as " + login)
                if account.machines.isEmpty { Text("No computers published to Connect.") }
            }
            ForEach(account.machines) { machine in
                let known = fleet.gatewayIDs.contains(machine.id)
                Button {
                    expectedGateway = known ? nil : machine.id
                    if known { machinePath.append(machine.id) }
                    else if fleet.gatewayIDs.isEmpty { scanning = true }
                    else { adding = true }
                } label: {
                    HStack {
                        VStack(alignment: .leading) {
                            Text(machine.name)
                            Text(machine.online ? "Online on Connect" : "Offline on Connect")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Text(known ? "Connection" : "Pair")
                    }
                }
            }
            Button("Refresh Machines") { Task { await account.refresh() } }
            Button("Sign Out") { Task { await account.logout() } }
        } else {
            Button("Sign in with GitHub") {
                authorization = Task { await account.refresh(signIn: true) }
            }
        }
    }

    private func machineRow(_ id: String) -> some View {
        let state = fleet.connectionState(id)
        let route = fleet.hub(id)
        return NavigationLink(value: id) {
            HStack(spacing: 14) {
                Image(systemName: fleet.entries.contains(id) ? "desktopcomputer" : "network")
                    .font(.title3)
                    .frame(width: 46, height: 46)
                    .background(.fill.quaternary, in: .rect(cornerRadius: 14))
                VStack(alignment: .leading, spacing: 5) {
                    Text(fleet.member(id)?.name ?? fleet.displayName(id)).font(.headline)
                    HStack(spacing: 6) {
                        Circle().fill(state == .connected ? .green : .orange).frame(width: 7, height: 7)
                        Text(state.label + (route.map { " via " + fleet.entryName($0) } ?? ""))
                            .font(.subheadline).foregroundStyle(.secondary)
                    }
                }
            }
            .padding(.vertical, 6)
        }
        .accessibilityIdentifier("machine-" + id)
    }

    private var connect: some View {
        ScrollView {
            VStack(spacing: 20) {
                Image(systemName: "laptopcomputer.and.iphone")
                    .font(.system(size: 50, weight: .light))
                    .frame(width: 116, height: 116)
                    .glassSurface(in: Circle())
                    .padding(.top, 40)
                Text("Connect a machine").font(.title.bold())
                Text("On your computer, open RustCode Settings → Remote access → Pair phone.")
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: 310)
                if let expectedGateway, let target = account.machines.first(where: { $0.id == expectedGateway }) {
                    Text("Pairing with " + target.name)
                    Button("Choose any computer") { self.expectedGateway = nil }
                }
                Button { scanning = true } label: {
                    Label("Scan QR Code", systemImage: "qrcode.viewfinder")
                        .font(.headline).frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.capsule)
                .tint(.primary)
                .foregroundStyle(Color(uiColor: .systemBackground))
                .padding(.top, 12)
                if demo {
                    ForEach(DemoMachine.names.filter { !fleet.gatewayIDs.contains($0) }, id: \.self) { name in
                        Button("Add \(name)") { add(name) }.frame(minHeight: 44)
                    }
                    Text("Demo only. Live pairing is disabled.").font(.footnote).foregroundStyle(.secondary)
                } else {
                    PasteButton(payloadType: String.self) { values in
                        if let text = values.first { add(text) }
                    }
                    Text("Only scan or paste a code from a computer you trust. Keep the code private.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                if !demo && fleet.gatewayIDs.isEmpty {
                    Divider()
                    Text("RustCode Connect").font(.headline)
                    discovery
                }
                if pairing { ProgressView("Connecting…") }
                if let failure { Text(failure).foregroundStyle(.red) }
            }
            .frame(maxWidth: 420)
            .padding(24)
            .multilineTextAlignment(.center)
        }
        .disabled(pairing)
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(pairing)
        .sheet(isPresented: $scanning) {
            QRScannerSheet(demo: demo) { code in
                scanning = false
                add(code)
            }
        }
    }

    private func details(_ id: String) -> some View {
        let state = fleet.connectionState(id)
        return List {
            Section {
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
                if canRetry(id) {
                    Button("Retry") { fleet.retry(id) }
                }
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
            if fleet.entries.contains(id) {
                Section {
                    Button("Forget", role: .destructive) { forgetting = id }
                }
            }
            if let failure { Text(failure).foregroundStyle(.red) }
        }
        .navigationTitle("Connection")
        .navigationBarTitleDisplayMode(.inline)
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
        if let expectedGateway,
           (try? WireCodec().pairingTarget(for: .scanned(text)).expectedGatewayID) != expectedGateway {
            failure = "Scan the selected computer’s private QR code."
            return
        }
        failure = nil
        pairing = true
        Task {
            defer { pairing = false }
            do {
                try await fleet.add(.scanned(text), deviceName: demo ? "Demo iPhone" : UIDevice.current.model)
                adding = false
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
