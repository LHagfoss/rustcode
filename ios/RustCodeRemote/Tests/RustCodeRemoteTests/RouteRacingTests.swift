import CryptoKit
import Foundation
import Synchronization
import Testing
@testable import RustCodeRemote

private final class DurationLog: Sendable {
    private let storage = Mutex<[Duration]>([])

    var values: [Duration] { storage.withLock { $0 } }

    func append(_ delay: Duration) {
        storage.withLock { $0.append(delay) }
    }
}

private final class IntBox: Sendable {
    private let storage = Mutex(0)

    var value: Int { storage.withLock { $0 } }

    @discardableResult
    func increment() -> Int {
        storage.withLock { current in
            current += 1
            return current
        }
    }
}

private final class FlagBox: Sendable {
    private let storage = Mutex(false)

    var value: Bool { storage.withLock { $0 } }

    func set() {
        storage.withLock { $0 = true }
    }
}

private final class CipherBox: Sendable {
    private struct Pair: Sendable {
        var client: GatewayCipher
        var host: GatewayCipher
    }

    private let storage: Mutex<Pair>

    init(client: GatewayCipher, host: GatewayCipher) {
        storage = Mutex(Pair(client: client, host: host))
    }

    func respond(to frame: String) -> [String] {
        storage.withLock { pair in
            guard let raw = try? Data(gatewayText: frame),
                  let plain = try? pair.client.open(raw),
                  let json = try? JSONSerialization.jsonObject(with: plain) as? [String: Any],
                  let reqID = json["request_id"] as? String else { return [] }
            let sessions = #"{"kind":"response","protocol_version":1,"request_id":"\#(reqID)","result":{"type":"sessions","gateway_id":"gw","instance_id":"i","sessions":[],"subscribed":true}}"#
            guard let sealed = try? pair.host.seal(Data(sessions.utf8)) else { return [] }
            return [sealed.gatewayText]
        }
    }
}

private func waitUntilCancelled() async throws {
    let (stream, continuation) = AsyncStream<Void>.makeStream()
    defer { continuation.finish() }
    for await _ in stream {}
    try Task.checkCancellation()
}

@Suite struct RouteRacingTests {
    private let pin = "pOCSkrZRwni5dyxWn1-puxPZBrRqtoyd-dwrRAn4ogk"
    private let challenge = Data(repeating: 4, count: 32).gatewayText

    private func sealedSocket(
        response: String,
        gateway: String = "gw",
        onConnect: (@Sendable (URL) async throws -> Void)? = nil
    ) async throws -> (socket: ScriptedTransport, hostCipher: GatewayCipher) {
        let socket = onConnect.map { ScriptedTransport(onConnect: $0) } ?? ScriptedTransport()
        await socket.push(#"{"type":"sealed","message":"Xf7dO2vUf2-ijuFdlp1bsOpTd01Ii9r53xxuASSz7yKYbvLAF7SOElxKLK7G2ozc"}"#)
        var cipher = GatewayCipher(SymmetricKey(data: try Data(gatewayText: "78HMXGgA2_OtIkvZv36BNbnRqZRWSIgTQ12wnmbFT18")))
        let describe = #"{"type":"described","protocol_version":1,"gateway_id":"\#(gateway)","instance_id":"i","sealed_key":"\#(pin)","challenge":"\#(challenge)","capabilities":["key_auth","sealed"]}"#
        for text in [describe, response] where !text.isEmpty {
            await socket.push(try cipher.seal(Data(text.utf8)).gatewayText)
        }
        return (socket, cipher)
    }

    private func signedCredential(
        primary: HostAddress,
        alternates: [HostAddress] = [],
        relay: String? = nil
    ) -> StoredCredential {
        var grant = StoredCredential(
            host: PairedHost(
                gatewayID: "gw",
                name: "Studio",
                address: primary,
                device: DeviceIdentity(id: "d", name: "Phone"),
                pairedAt: Date(timeIntervalSince1970: 0)
            ),
            deviceToken: ""
        )
        grant.sealedKey = pin
        grant.signingKey = Data(repeating: 3, count: 32)
        grant.alternates = alternates
        grant.relay = relay
        return grant
    }

    @Test func plannerOrdersByNetworkAffinityAndAppliesShortStaggers() {
        #expect(RoutePlanner.Timing.standard.maxConcurrent == 2)
        let lan = HostAddress(host: "192.168.1.20", port: 17879)
        let lan2 = HostAddress(host: "10.0.0.5", port: 17879)
        let overlay = HostAddress(host: "100.90.1.2", port: 17879)

        let cellularSteps = RoutePlanner.plan(
            addresses: [lan, lan2, overlay],
            lastDirect: lan,
            relay: true,
            prefersLAN: false
        )
        #expect(cellularSteps.map(\.route) == [.direct(overlay), .direct(lan), .direct(lan2), .relay])
        #expect(cellularSteps[0].staggerAfter == .milliseconds(250))
        #expect(cellularSteps[1].staggerAfter == .milliseconds(150))
        #expect(cellularSteps[2].staggerAfter == .milliseconds(400))

        let cellularLANOnlySteps = RoutePlanner.plan(
            addresses: [lan],
            lastDirect: lan,
            relay: true,
            prefersLAN: false
        )
        #expect(cellularLANOnlySteps.map(\.route) == [.direct(lan), .relay])
        #expect(cellularLANOnlySteps[0].staggerAfter == .milliseconds(150))

        let wifiSteps = RoutePlanner.plan(
            addresses: [overlay, lan],
            lastDirect: overlay,
            relay: true,
            prefersLAN: true
        )
        #expect(wifiSteps.map(\.route) == [.direct(lan), .direct(overlay), .relay])
        #expect(wifiSteps[0].staggerAfter == .milliseconds(250))
        #expect(wifiSteps[1].staggerAfter == .milliseconds(400))
    }

    @Test func mergeLearnedUpdatesDirectAlternatesAndRelaySafely() {
        let lan = HostAddress(host: "192.168.1.20", port: 17879)
        let overlay = HostAddress(host: "100.90.1.2", port: 17879)
        let nextLAN = HostAddress(host: "192.168.1.44", port: 17879)
        let base = signedCredential(primary: lan)

        let merged = RoutePlanner.mergeLearned(
            wireRoutes: [
                WireHostRoute(address: "127.0.0.1:17879", kind: "lan", provider: nil),
                WireHostRoute(address: "mac.local:17879", kind: "hostname", provider: nil),
                WireHostRoute(address: nextLAN.description, kind: "lan", provider: nil),
                WireHostRoute(address: overlay.description, kind: "overlay", provider: "netbird"),
                WireHostRoute(address: "rustcode-relay://relay.example:17880", kind: "relay", provider: nil),
                WireHostRoute(address: "ws://bad.example:80", kind: "relay", provider: nil),
            ],
            connectedAddress: overlay,
            existing: base
        )
        #expect(merged?.host.address == overlay)
        #expect(merged?.alternates == [nextLAN, lan])
        #expect(merged?.relay == "rustcode-relay://relay.example:17880")

        var custom = base
        custom.relay = "rustcode-relay://relay.example:17880"
        #expect(RoutePlanner.mergeLearned(
            wireRoutes: [WireHostRoute(address: ConnectDial.route, kind: "relay", provider: nil)],
            connectedAddress: nil,
            existing: custom
        ) == nil)

        var routed = base
        routed.routingHub = "hub"
        routed.routingMember = "member"
        #expect(RoutePlanner.mergeLearned(
            wireRoutes: [WireHostRoute(address: overlay.description, kind: "overlay", provider: nil)],
            connectedAddress: overlay,
            existing: routed
        ) == nil)
    }

    @Test func staggeredRaceBeatsBlackholedLANAndCancelsLoserDeterministically() async throws {
        let lan = HostAddress(host: "192.168.1.20", port: 17879)
        let overlay = HostAddress(host: "100.90.1.2", port: 17879)
        let grant = signedCredential(primary: lan, alternates: [overlay])

        let (lanStartedStream, lanStarted) = AsyncStream<Void>.makeStream()
        let (staggerGateStream, staggerGate) = AsyncStream<Void>.makeStream()
        let recordedStaggers = DurationLog()

        let blackholedLAN = ScriptedTransport(onConnect: { _ in
            lanStarted.yield()
            try await waitUntilCancelled()
        })
        let reply = #"{"type":"authenticated","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone"}"#
        let liveOverlay = try await sealedSocket(response: reply).socket

        let queue = TransportQueue([blackholedLAN, liveOverlay])
        let client = LiveRemoteClient(
            protected: true,
            codec: WireCodec(),
            requestTimeout: .seconds(20),
            transport: { queue.next() },
            ephemeral: { try! .init(rawRepresentation: Data(repeating: 2, count: 32)) },
            staggerSleep: { delay in
                recordedStaggers.append(delay)
                for await _ in staggerGateStream { break }
            }
        )

        let connectTask = Task { try await client.connect(using: grant) }
        var lanIterator = lanStartedStream.makeAsyncIterator()
        _ = await lanIterator.next()
        staggerGate.yield()

        let identity = try await connectTask.value
        #expect(identity.gatewayID == "gw")
        #expect(await client.activeRoute == .direct(overlay))
        #expect(await blackholedLAN.isClosed)
        #expect(await blackholedLAN.sent.isEmpty)

        let staggers = recordedStaggers.values
        #expect(staggers == [.milliseconds(250)])
        let legacySerialWait = LiveRemoteClient.openBudget(hasFallback: true, timeout: .seconds(20))
        #expect(legacySerialWait == .seconds(3))
        #expect(legacySerialWait / staggers[0] >= 10)
        await client.disconnect()
    }

    @Test func raceBoundsConcurrentAttemptsToTwoAndLaunchesThirdOnSlotRelease() async throws {
        let lan1 = HostAddress(host: "192.168.1.20", port: 17879)
        let lan2 = HostAddress(host: "192.168.1.21", port: 17879)
        let overlay = HostAddress(host: "100.90.1.2", port: 17879)
        let grant = signedCredential(primary: lan1, alternates: [lan2, overlay])

        let (startedStream, started) = AsyncStream<Void>.makeStream()
        let (failFirstStream, failFirst) = AsyncStream<Void>.makeStream()
        let (staggerGateStream, staggerGate) = AsyncStream<Void>.makeStream()
        let staggerCount = IntBox()

        let first = ScriptedTransport(onConnect: { _ in
            started.yield()
            for await _ in failFirstStream { break }
            throw URLError(.timedOut)
        })
        let second = ScriptedTransport(onConnect: { _ in
            started.yield()
            try await waitUntilCancelled()
        })
        let reply = #"{"type":"authenticated","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone"}"#
        let third = try await sealedSocket(response: reply).socket

        let queue = TransportQueue([first, second, third])
        let client = LiveRemoteClient(
            protected: true,
            codec: WireCodec(),
            requestTimeout: .seconds(20),
            transport: { queue.next() },
            ephemeral: { try! .init(rawRepresentation: Data(repeating: 2, count: 32)) },
            staggerSleep: { _ in
                if staggerCount.increment() == 1 {
                    for await _ in staggerGateStream { break }
                }
            }
        )

        let connectTask = Task { try await client.connect(using: grant) }
        var iterator = startedStream.makeAsyncIterator()
        _ = await iterator.next()
        staggerGate.yield()
        _ = await iterator.next()
        while staggerCount.value < 2 { await Task.yield() }
        await Task.yield()

        #expect(await third.connectedURL == nil)

        failFirst.yield()
        let identity = try await connectTask.value
        #expect(identity.gatewayID == "gw")
        #expect(await client.activeRoute == .direct(overlay))
        #expect(await second.isClosed)
        await client.disconnect()
    }

    @Test func stalledHandshakeDoesNotBlockFallbackRoute() async throws {
        let lan = HostAddress(host: "192.168.1.20", port: 17879)
        let overlay = HostAddress(host: "100.90.1.2", port: 17879)
        let grant = signedCredential(primary: lan, alternates: [overlay])

        let (staggerGateStream, staggerGate) = AsyncStream<Void>.makeStream()
        let stalledLAN = ScriptedTransport()
        let reply = #"{"type":"authenticated","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone"}"#
        let liveOverlay = try await sealedSocket(response: reply).socket

        let queue = TransportQueue([stalledLAN, liveOverlay])
        let client = LiveRemoteClient(
            protected: true,
            codec: WireCodec(),
            transport: { queue.next() },
            ephemeral: { try! .init(rawRepresentation: Data(repeating: 2, count: 32)) },
            staggerSleep: { _ in
                for await _ in staggerGateStream { break }
            }
        )

        let connectTask = Task { try await client.connect(using: grant) }
        while await stalledLAN.sent.isEmpty { await Task.yield() }
        staggerGate.yield()

        let identity = try await connectTask.value
        #expect(identity.gatewayID == "gw")
        #expect(await client.activeRoute == .direct(overlay))
        #expect(await stalledLAN.isClosed)
        await client.disconnect()
    }

    @Test func identityRejectionAbortsRaceWithoutFallback() async throws {
        let lan = HostAddress(host: "192.168.1.20", port: 17879)
        let overlay = HostAddress(host: "100.90.1.2", port: 17879)
        let grant = signedCredential(primary: lan, alternates: [overlay], relay: "rustcode-relay://relay.example:17880")

        let impostor = ScriptedTransport { _ in ["{}"] }
        let untouched = ScriptedTransport()
        let queue = TransportQueue([impostor, untouched])
        let client = LiveRemoteClient(
            protected: true,
            codec: WireCodec(),
            transport: { queue.next() },
            fetchChallenge: { _ in
                Issue.record("Relay must not be dialed after identity failure")
                return Data()
            },
            staggerSleep: { _ in
                try await waitUntilCancelled()
            }
        )

        await #expect(throws: RemoteError.hostIdentityChanged) {
            try await client.connect(using: grant)
        }
        #expect(await impostor.isClosed)
        #expect(await untouched.connectedURL == nil)
    }

    @Test func pairingRacesEstablishAndSendsSingleUseCredentialOnce() async throws {
        let (lanStartedStream, lanStarted) = AsyncStream<Void>.makeStream()
        let (staggerGateStream, staggerGate) = AsyncStream<Void>.makeStream()

        let blackholed = ScriptedTransport(onConnect: { _ in
            lanStarted.yield()
            try await waitUntilCancelled()
        })
        let pairedReply = #"{"type":"paired","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone","key_registered":true}"#
        let live = try await sealedSocket(response: pairedReply).socket
        let queue = TransportQueue([blackholed, live])
        let client = LiveRemoteClient(
            protected: true,
            codec: WireCodec(),
            transport: { queue.next() },
            ephemeral: { try! .init(rawRepresentation: Data(repeating: 2, count: 32)) },
            staggerSleep: { _ in
                for await _ in staggerGateStream { break }
            }
        )

        let qr = #"{"protocol_version":1,"address":"192.168.1.20:17879","alternates":["100.90.1.2:17879"],"gateway_id":"gw","credential":"one-use","sealed_key":"\#(pin)"}"#
        let pairTask = Task { try await client.pair(.scanned(qr), deviceName: "Phone") }
        var iterator = lanStartedStream.makeAsyncIterator()
        _ = await iterator.next()
        staggerGate.yield()

        let stored = try await pairTask.value
        #expect(stored.host.address == HostAddress(host: "100.90.1.2", port: 17879))
        #expect(await blackholed.isClosed)
        #expect(await blackholed.sent.isEmpty)
        #expect(await live.sent.count == 3)
        #expect(await live.isClosed)
    }

    @Test func pairingNeverDuplicatesSingleUseCredentialWhenTwoRoutesEstablish() async throws {
        let lan = HostAddress(host: "192.168.1.20", port: 17879)
        let (firstStartedStream, firstStarted) = AsyncStream<Void>.makeStream()
        let (secondStartedStream, secondStarted) = AsyncStream<Void>.makeStream()
        let (firstReleaseStream, firstRelease) = AsyncStream<Void>.makeStream()
        let (staggerGateStream, staggerGate) = AsyncStream<Void>.makeStream()

        let pairedReply = #"{"type":"paired","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone","key_registered":true}"#
        let first = try await sealedSocket(response: pairedReply, onConnect: { _ in
            firstStarted.yield()
            for await _ in firstReleaseStream { break }
        }).socket
        let second = try await sealedSocket(response: pairedReply, onConnect: { _ in
            secondStarted.yield()
        }).socket
        let queue = TransportQueue([first, second])
        let client = LiveRemoteClient(
            protected: true,
            codec: WireCodec(),
            transport: { queue.next() },
            ephemeral: { try! .init(rawRepresentation: Data(repeating: 2, count: 32)) },
            staggerSleep: { _ in
                for await _ in staggerGateStream { break }
            }
        )

        let qr = #"{"protocol_version":1,"address":"192.168.1.20:17879","alternates":["100.90.1.2:17879"],"gateway_id":"gw","credential":"one-use","sealed_key":"\#(pin)"}"#
        let pairTask = Task { try await client.pair(.scanned(qr), deviceName: "Phone") }
        var firstIt = firstStartedStream.makeAsyncIterator()
        _ = await firstIt.next()
        staggerGate.yield()
        var secondIt = secondStartedStream.makeAsyncIterator()
        _ = await secondIt.next()
        firstRelease.yield()

        let stored = try await pairTask.value
        let winner = stored.host.address == lan ? first : second
        let loser = stored.host.address == lan ? second : first
        #expect(await winner.sent.count == 3)
        #expect(await loser.sent.count <= 2)
        #expect(await winner.isClosed)
        #expect(await loser.isClosed)
    }

    @Test func cancellingSlowLosingRelayFetchDoesNotStallDirectWinner() async throws {
        let lan = HostAddress(host: "192.168.1.20", port: 17879)
        let grant = signedCredential(primary: lan, relay: "rustcode-relay://relay.example:17880")

        let (directStartedStream, directStarted) = AsyncStream<Void>.makeStream()
        let (directReleaseStream, directRelease) = AsyncStream<Void>.makeStream()
        let (relayFetchStartedStream, relayFetchStarted) = AsyncStream<Void>.makeStream()
        let relayCancelled = FlagBox()

        let reply = #"{"type":"authenticated","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone"}"#
        let direct = try await sealedSocket(response: reply, onConnect: { _ in
            directStarted.yield()
            for await _ in directReleaseStream { break }
        }).socket
        let unusedRelaySocket = ScriptedTransport()
        let queue = TransportQueue([direct, unusedRelaySocket])
        let client = LiveRemoteClient(
            protected: true,
            codec: WireCodec(),
            requestTimeout: .seconds(20),
            transport: { queue.next() },
            fetchChallenge: { _ in
                try await withTaskCancellationHandler {
                    relayFetchStarted.yield()
                    try await waitUntilCancelled()
                    return Data()
                } onCancel: {
                    relayCancelled.set()
                }
            },
            ephemeral: { try! .init(rawRepresentation: Data(repeating: 2, count: 32)) },
            staggerSleep: { _ in }
        )

        let connectTask = Task { try await client.connect(using: grant) }
        var directIt = directStartedStream.makeAsyncIterator()
        _ = await directIt.next()
        var relayIt = relayFetchStartedStream.makeAsyncIterator()
        _ = await relayIt.next()
        directRelease.yield()

        let identity = try await connectTask.value
        #expect(identity.gatewayID == "gw")
        #expect(await client.activeRoute == .direct(lan))
        #expect(relayCancelled.value)
        #expect(await direct.isClosed == false)
        #expect(await unusedRelaySocket.isClosed)
        await client.disconnect()
    }

    @MainActor
    @Test func verifyConnectionTearsDownSilentHalfOpenSocketAndReconnects() async throws {
        let first = ScriptedTransport(responder: scriptedResponder([
            "authenticate": ["authenticated"],
            "subscribe": ["sessions|1"],
        ]))
        await first.setProbeHandler { _ in throw RemoteError.timeout }
        let replacement = ScriptedTransport(responder: scriptedResponder([
            "authenticate": ["authenticated"],
            "subscribe": ["sessions|2"],
        ]))
        let sockets = TransportQueue([first, replacement])
        let client = LiveRemoteClient(codec: LineCodec()) { sockets.next() }
        let store = RemoteStore(
            client: client,
            credentials: InMemoryCredentialStore(makeCredential()),
            sleep: { _ in }
        )

        store.bootstrap()
        #expect(await waitUntil { store.connection == .connected && store.sessions.count == 1 })

        store.verifyConnection(timeout: .seconds(2), force: true)
        #expect(await waitUntil { store.connection == .connected && store.sessions.count == 2 })
        #expect(await first.probeCount == 1)
        #expect(await first.isClosed)
        await store.suspend()
    }

    @MainActor
    @Test func storePersistsRoutesLearnedFromAuthenticatedGateway() async throws {
        let lan = HostAddress(host: "192.168.1.20", port: 17879)
        let overlay = HostAddress(host: "100.90.1.2", port: 17879)
        let reply = #"{"type":"authenticated","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone","host_name":"Updated Mac","routes":[{"address":"100.90.1.2:17879","kind":"overlay","provider":"netbird"},{"address":"rustcode-relay://relay.example:17880","kind":"relay"}]}"#
        let (socket, hostCipher) = try await sealedSocket(response: reply)
        let clientCipher = GatewayCipher(SymmetricKey(data: try Data(gatewayText: "tEa2US4UabLw-vTmwvb2hjVJK2ggSjTMHF08s9-6kB0")))
        let ciphers = CipherBox(client: clientCipher, host: hostCipher)
        await socket.setResponder { frame in
            ciphers.respond(to: frame)
        }
        let credentials = InMemoryCredentialStore(signedCredential(primary: lan))
        let client = LiveRemoteClient(
            protected: true,
            codec: WireCodec(),
            transport: { socket },
            ephemeral: { try! .init(rawRepresentation: Data(repeating: 2, count: 32)) }
        )
        let store = RemoteStore(client: client, credentials: credentials, sleep: { _ in })
        store.bootstrap()
        #expect(await waitUntil { store.connection == .connected })
        let saved = try #require(credentials.load())
        #expect(saved.host.name == "Updated Mac")
        #expect(saved.host.address == lan)
        #expect(saved.alternates == [overlay])
        #expect(saved.relay == "rustcode-relay://relay.example:17880")
        await store.suspend()
    }
}
