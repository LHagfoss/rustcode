import CryptoKit
import Foundation
import Testing
@testable import RustCodeRemote

@Suite struct GatewaySecurityTests {
    private let pin = "pOCSkrZRwni5dyxWn1-puxPZBrRqtoyd-dwrRAn4ogk"
    private let challenge = Data(repeating: 4, count: 32).gatewayText

    private func hex(_ text: String) throws -> Data {
        var bytes = Data()
        var rest = text[...]
        while !rest.isEmpty {
            bytes.append(try #require(UInt8(rest.prefix(2), radix: 16)))
            rest = rest.dropFirst(2)
        }
        return bytes
    }

    @Test func cacophonyNK() throws {
        var noise = try GatewayNoise(
            pin: hex("31e0303fd6418d2f8c0e78b91f22e8caed0fbe48656dcf4767e4834f701b8f62"),
            ephemeral: .init(rawRepresentation: hex("893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a")),
            prologue: Data("John Galt".utf8), payload: Data("Ludwig von Mises".utf8)
        )
        let first = try hex("ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c79448134d00711fdb390a0d178fa008f6d47d2891e5ea18ae136c3b4c23ac384efb0")
        #expect(noise.first == first)
        var keys = try noise.finish(hex("95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f1448088438ea16e3701bc0d77744f117bee22451c9afa7f4cdbbcff00c04a8ee0913c88"))
        #expect(keys.payload == Data("Murray Rothbard".utf8))
        let sent = try keys.send.seal(Data("F. A. Hayek".utf8))
        let expected = try hex("a62de29ce27cb80245d440d986ed816c156e9d757d7008df2198b0")
        #expect(sent == expected)
        let fourth = try hex("174a35f11c689f4530d7208618e0564ae12f2f50ba8eb4df5382ff")
        let received = try keys.receive.open(fourth)
        #expect(received == Data("Carl Menger".utf8))
        #expect(throws: (any Error).self) { try keys.receive.open(fourth) }
    }

    private func script(_ response: String, gateway: String = "gw", mobile: String? = nil) async throws -> ScriptedTransport {
        let socket = ScriptedTransport()
        try await socket.connect(to: WireCodec().endpoint(for: .init(host: "localhost", port: 1234)).url, headers: [:])
        await socket.push(#"{"type":"sealed","message":"Xf7dO2vUf2-ijuFdlp1bsOpTd01Ii9r53xxuASSz7yKYbvLAF7SOElxKLK7G2ozc"}"#)
        var cipher = GatewayCipher(SymmetricKey(data: try Data(gatewayText: "78HMXGgA2_OtIkvZv36BNbnRqZRWSIgTQ12wnmbFT18")))
        let extra = mobile == nil ? "" : #","mobile_fleet""#
        let describe = #"{"type":"described","protocol_version":1,"gateway_id":"\#(gateway)","instance_id":"i","sealed_key":"\#(pin)","challenge":"\#(challenge)","capabilities":["key_auth","sealed"\#(extra)]}"#
        for text in [describe, response] + (mobile.map { [$0] } ?? []) {
            await socket.push(try cipher.seal(Data(text.utf8)).gatewayText)
        }
        return socket
    }

    private func session(_ socket: ScriptedTransport, key: String) async throws -> GatewaySession {
        try await GatewaySession.establish(socket: socket, gatewayID: "gw", pin: key,
                                           ephemeral: .init(rawRepresentation: Data(repeating: 2, count: 32)))
    }

    private func request(_ socket: ScriptedTransport) async throws -> WireHandshakeRequest {
        var cipher = GatewayCipher(SymmetricKey(data: try Data(gatewayText: "tEa2US4UabLw-vTmwvb2hjVJK2ggSjTMHF08s9-6kB0")))
        let sent = await socket.sent
        try #require(sent.count == 3)
        _ = try cipher.open(Data(gatewayText: sent[1]))
        let bytes = try cipher.open(Data(gatewayText: sent[2]))
        return try JSONDecoder().decode(WireHandshakeRequest.self, from: bytes)
    }

    @Test func memberRequiresExplicitSealedAcknowledgement() async throws {
        let authenticated = #"{"type":"authenticated","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone"}"#
        for target in ["mac", "different", "legacy"] {
            let ack = #"{"type":"mobile_opened","machine":"\#(target)","instance":"member-instance"}"#
            let socket = try await script(authenticated, mobile: target == "legacy" ? nil : ack)
            var route = try await session(socket, key: pin)
            _ = try await route.authenticate(deviceID: "d", key: Data(repeating: 3, count: 32))
            do {
                let instance = try await route.startMobile(member: "mac")
                #expect(target == "mac" && instance == "member-instance")
            } catch let error as RemoteError {
                #expect(target != "mac")
                #expect(error == (target == "legacy" ? .incompatibleProtocol : .hostIdentityChanged))
            }
        }
    }

    @Test func pairAndSignAfterCredentialRoundTrip() async throws {
        let first = try await script(#"{"type":"paired","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone","key_registered":true}"#)
        var pairing = try await session(first, key: pin)
        let qr = WirePairingPayload(protocolVersion: 1, address: "localhost:1234", gatewayID: "gw",
                                    credential: "one-use", alternates: ["other:1234", "localhost:1234", "third:1234", "third:1234"],
                                    sealedKey: pin, relay: "rustcode-relay://relay.example:17880")
        let stored = try await pairing.register(qr: qr, address: HostAddress.parse("other:1234"), name: "phone", installID: nil)
        let saved = try JSONDecoder().decode(StoredCredential.self, from: JSONEncoder().encode(stored))
        #expect(saved.sealedKey == pin && saved.deviceToken.isEmpty)
        #expect(saved.host.address.host == "other")
        #expect(saved.alternates?.map(\.host) == ["localhost", "third"])
        let second = try await script(#"{"type":"authenticated","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone"}"#)
        #expect(saved.relay == "rustcode-relay://relay.example:17880")
        let direct = (0..<3).map { _ in ScriptedTransport(connectError: URLError(.cannotConnectToHost)) }
        let sockets = TransportQueue(direct + [second])
        let client = LiveRemoteClient(
            protected: true, codec: WireCodec(), transport: { sockets.next() },
            fetchChallenge: { [challenge] url in
                #expect(url.absoluteString == "http://relay.example:17880/v1/challenge")
                return Data(#"{"relay_id":"hub","challenge":"\#(challenge)"}"#.utf8)
            },
            ephemeral: { try! .init(rawRepresentation: Data(repeating: 2, count: 32)) }
        )
        let identity = try await client.connect(using: saved)
        #expect(identity.gatewayID == "gw")
        #expect(await client.activeRoute == .relay)
        for socket in direct {
            #expect(await socket.isClosed)
            #expect(await socket.sent.isEmpty)
        }
        let connected = await second.connectedURL
        let dial = try #require(connected)
        #expect(dial.scheme == "ws" && dial.host == "relay.example" && dial.port == 17880 && dial.path == "/v1/dial")
        #expect(await second.connectedHeaders == ["Origin": "rustcode-mobile://app"])
        let items = try #require(URLComponents(url: dial, resolvingAgainstBaseURL: false)?.queryItems)
        let query = Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
        #expect(query.count == 4 && query["machine"] == "gw" && query["challenge"] == challenge)
        await client.disconnect()
        guard case .pair(let pair) = try await request(first),
              case .authenticate(let auth) = try await request(second) else { Issue.record("Wrong handshake"); return }
        #expect(pair.secret == "one-use" && auth.token == nil)
        let key = try Curve25519.Signing.PublicKey(rawRepresentation: Data(gatewayText: #require(pair.publicKey)))
        #expect(query["key"] == pair.publicKey)
        let proof = try Data(gatewayText: #require(query["signature"]))
        let relayMessage = Data("rustcode-relay-v1\0client\0hub\0\(challenge)\0gw\0".utf8)
        #expect(key.isValidSignature(proof, for: relayMessage))
        let signature = try Data(gatewayText: #require(auth.signature))
        let message = Data("rustcode-remote-auth-v1\0gw\0\(challenge)\0d\0".utf8)
        #expect(key.isValidSignature(signature, for: message))
    }

    @Test func connectPairsLoopbackHostAndReconnectsWithThePhoneKey() async throws {
        let machine = String(repeating: "a", count: 32)
        let invite = Curve25519.Signing.PrivateKey()
        let first = try await script(#"{"type":"paired","protocol_version":1,"gateway_id":"\#(machine)","instance_id":"i","device_id":"d","device_name":"phone","key_registered":true}"#, gateway: machine)
        let second = try await script(#"{"type":"authenticated","protocol_version":1,"gateway_id":"\#(machine)","instance_id":"i","device_id":"d","device_name":"phone","routes":[{"kind":"relay","address":"\#(ConnectDial.route)"}]}"#, gateway: machine)
        let sockets = TransportQueue([first, second])
        let ephemeral = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: Data(repeating: 2, count: 32))
        let client = LiveRemoteClient(
            protected: true, codec: WireCodec(),
            transport: { Issue.record("Never dial the phone's own loopback"); return ScriptedTransport(connectError: URLError(.badURL)) },
            connectTransport: { _ in sockets.next() }, ephemeral: { ephemeral }
        )
        let qr = #"{"protocol_version":1,"gateway_id":"\#(machine)","address":"127.0.0.1:17879","sealed_key":"\#(pin)","credential":"one-use","relay":"\#(ConnectDial.route)","connect_invite":"\#(invite.rawRepresentation.gatewayText)"}"#
        let stored = try await client.pair(.scanned(qr), deviceName: "phone")
        #expect(await first.connectedURL?.absoluteString == "wss://connect.rustcode.download/v1/\(machine)/client")
        #expect(await first.connectedHeaders == ["X-RustCode-Key": invite.publicKey.rawRepresentation.gatewayText])
        #expect(stored.relay == ConnectDial.route)
        #expect(stored.signingKey != invite.rawRepresentation)
        let encoded = try JSONEncoder().encode(stored)
        #expect(!String(decoding: encoded, as: UTF8.self).contains(invite.rawRepresentation.gatewayText))
        let identity = try await client.connect(using: JSONDecoder().decode(StoredCredential.self, from: encoded))
        #expect(identity.offersConnect && identity.gatewayID == machine)
        #expect(await client.activeRoute == .relay)
        guard case .pair(let pair) = try await request(first) else { Issue.record("Missing registration"); return }
        let publicKey = try #require(pair.publicKey)
        #expect(await second.connectedHeaders == ["X-RustCode-Key": publicKey])
        await client.disconnect()
    }

    @Test func connectRestrictsDestinationsAndSignsOnlyRelayChallenges() throws {
        let machine = String(repeating: "b", count: 32)
        let signer = Curve25519.Signing.PrivateKey()
        let dial = try ConnectDial(machine: machine, key: signer.rawRepresentation)
        let challenge = "00000000-0000-4000-8000-000000000001"
        let proof = try dial.proof(.string(#"{"type":"challenge","relay_id":"hub","challenge":"\#(challenge)"}"#))
        let reply = try JSONDecoder().decode([String: String].self, from: Data(proof.utf8))
        let signature = try Data(gatewayText: #require(reply["signature"]))
        let bytes = Data("rustcode-relay-v1\0client\0hub\0\(challenge)\0\(machine)\0".utf8)
        #expect(reply["type"] == "prove" && signer.publicKey.isValidSignature(signature, for: bytes))
        #expect(throws: RemoteError.self) { try dial.proof(.string(#"{"type":"challenge","relay_id":"hub","challenge":"wrong"}"#)) }
        #expect(throws: RemoteError.self) { try ConnectDial(machine: "../client", key: signer.rawRepresentation) }
        #expect(RelayDial.validAddress(ConnectDial.route + ".example") == nil)
        #expect(RelayDial.validAddress(ConnectDial.route + "/") == nil)
    }

    @Test func connectChunksStayBoundedAndPreserveMessageBoundaries() throws {
        let text = String(repeating: "a", count: 65535) + "b"
        let frames = try ConnectFrames.encode(text)
        var decoder = ConnectFrames()
        #expect(frames.map(\.count) == [65536, 2])
        #expect(try decoder.receive(.data(frames[0])) == nil)
        #expect(try decoder.receive(.data(frames[1])) == text)
        #expect(throws: RemoteError.self) { try decoder.receive(.data(Data([2, 1]))) }
        #expect(throws: RemoteError.self) { try decoder.receive(.string("unsealed")) }
        #expect(throws: RemoteError.self) { try decoder.receive(.data(Data(count: 65537))) }
        #expect(throws: RemoteError.self) { try ConnectFrames.encode(String(repeating: "x", count: 1024 * 1024 + 1)) }
    }

    @Test func rejectsWrongPinAndIdentityBeforeRegistration() async throws {
        for wrongPin in [false, true] {
            let socket = try await script("", gateway: wrongPin ? "gw" : "other")
            await #expect(throws: RemoteError.hostIdentityChanged) {
                try await session(socket, key: wrongPin ? Data(repeating: 7, count: 32).gatewayText : pin)
            }
            #expect(await socket.sent.count == (wrongPin ? 1 : 2))
        }
    }

    @Test func sealedWebSocketSurvivesPairAndReconnect() async throws {
        let first = try await script(#"{"type":"paired","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone","key_registered":true}"#)
        let second = try await script(#"{"type":"authenticated","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone"}"#)
        let sockets = TransportQueue([first, second])
        let client = LiveRemoteClient(protected: true, codec: WireCodec(), transport: { sockets.next() },
                                      ephemeral: { try! .init(rawRepresentation: Data(repeating: 2, count: 32)) })
        let qr = #"{"protocol_version":1,"address":"wss://edge.example/ws","gateway_id":"gw","credential":"one-use","sealed_key":"\#(pin)","alternates":["edge.example:443","https://other.example:8443/ws"]}"#
        let paired = try await client.pair(.scanned(qr), deviceName: "phone")
        let saved = try JSONDecoder().decode(StoredCredential.self, from: JSONEncoder().encode(paired))
        #expect(saved.sealedKey == pin && saved.hasCompleteAuthentication)
        #expect(saved.alternates?.map(\.description) == ["edge.example:443", "wss://other.example:8443/ws"])
        #expect(await first.connectedURL?.absoluteString == "wss://edge.example:443/ws")
        try await client.connect(using: saved)
        #expect(await second.connectedURL?.absoluteString == "wss://edge.example:443/ws")
        #expect(await second.sent.count == 3)
        await client.disconnect()
    }

    @Test func secureAddressValidationAndLegacyDecoding() throws {
        let direct = try JSONDecoder().decode(HostAddress.self, from: Data(#"{"host":"mac.local","port":17879}"#.utf8))
        #expect(try WireCodec().endpoint(for: direct).url.absoluteString == "ws://mac.local:17879/")
        let secure = try HostAddress.parse("https://example.com")
        #expect(secure.protection == .tls)
        #expect(try WireCodec().endpoint(for: secure).url.absoluteString == "wss://example.com:443/")
        for invalid in ["wss://a:0/ws", "wss://a:65536/ws", "wss://a/private", "wss://u@a/ws",
                        "wss://a/ws?token=hidden", "https://a/ws#fragment"] {
            #expect(throws: HostAddress.ParseError.self) { try HostAddress.parse(invalid) }
        }
    }

    @Test func reconnectPrefersLastAuthenticatedDirectAddress() async throws {
        #expect(LiveRemoteClient.openBudget(hasFallback: true, timeout: .seconds(20)) == .seconds(3))
        #expect(LiveRemoteClient.openBudget(hasFallback: true, timeout: .seconds(1)) == .seconds(1))
        #expect(LiveRemoteClient.openBudget(hasFallback: false, timeout: .seconds(20)) == .seconds(20))
        let first = try await script(#"{"type":"paired","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone","key_registered":true}"#)
        var pairing = try await session(first, key: pin)
        let qr = WirePairingPayload(protocolVersion: 1, address: "other:1234", gatewayID: "gw",
                                    credential: "one-use", alternates: ["localhost:1234"], sealedKey: pin)
        let saved = try await pairing.register(qr: qr, address: HostAddress.parse(qr.address), name: "phone", installID: nil)
        let reply = #"{"type":"authenticated","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone"}"#
        let fallback = try await script(reply)
        let next = try await script(reply)
        let sockets = TransportQueue([ScriptedTransport(connectError: URLError(.timedOut)), fallback, next])
        let client = LiveRemoteClient(protected: true, codec: WireCodec(), transport: { sockets.next() },
                                      ephemeral: { try! .init(rawRepresentation: Data(repeating: 2, count: 32)) })
        try await client.connect(using: saved)
        #expect(await fallback.connectedURL?.host == "localhost")
        await client.disconnect()
        try await client.connect(using: saved)
        #expect(await next.connectedURL?.host == "localhost")
        await client.disconnect()
    }

    @Test func relayRequiresReachabilityFailureAndValidChallenge() async throws {
        let first = try await script(#"{"type":"paired","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone","key_registered":true}"#)
        var pairing = try await session(first, key: pin)
        let qr = WirePairingPayload(protocolVersion: 1, address: "localhost:1234", gatewayID: "gw",
                                    credential: "one-use", sealedKey: pin, relay: "rustcode-relay://relay.example:17880")
        let saved = try await pairing.register(qr: qr, address: HostAddress.parse(qr.address), name: "phone", installID: nil)
        let impostor = ScriptedTransport { _ in ["{}"] }
        let client = LiveRemoteClient(protected: true, codec: WireCodec(), transport: { impostor }, fetchChallenge: { _ in
            Issue.record("Unexpected relay after identity failure")
            return Data()
        })
        await #expect(throws: RemoteError.hostIdentityChanged) { try await client.connect(using: saved) }
        #expect(await impostor.sent.count == 1)

        let relay = ScriptedTransport()
        let sockets = TransportQueue([ScriptedTransport(connectError: URLError(.timedOut)), relay])
        let refused = LiveRemoteClient(protected: true, codec: WireCodec(), transport: { sockets.next() },
                                       fetchChallenge: { _ in Data(#"{"relay_id":"hub","challenge":"!"}"#.utf8) })
        await #expect(throws: RemoteError.transport("Could not obtain a relay challenge.")) {
            try await refused.connect(using: saved)
        }
        #expect(await relay.connectedURL == nil)
        #expect(await relay.sent.isEmpty)
        #expect(await relay.isClosed)
    }

    @Test func relayAuthorityOnly() {
        for address in ["ws://host:80", "rustcode-relay://a@b:80", "rustcode-relay://host:80/path",
                        "rustcode-relay://host:80?key=x", "rustcode-relay://host:65536"] {
            #expect(RelayDial.validAddress(address) == nil)
        }
        let ipv6 = "rustcode-relay://[2001:db8::1]:17880"
        #expect(RelayDial.validAddress(ipv6) == ipv6)
    }

    @Test func noPlaintextFallback() async throws {
        let socket = ScriptedTransport { _ in [#"{"type":"error","code":"invalid_frame"}"#] }
        let client = LiveRemoteClient(protected: true, codec: WireCodec(), transport: { socket })
        let qr = #"{"protocol_version":1,"address":"localhost:1234","gateway_id":"gw","credential":"one-use","sealed_key":"\#(pin)"}"#
        await #expect(throws: RemoteError.hostIdentityChanged) {
            try await client.pair(.scanned(qr), deviceName: "phone")
        }
        let frames = await socket.sent
        #expect(frames.count == 1 && !frames.joined().contains("one-use"))
        #expect(await socket.isClosed)
        await #expect(throws: (any Error).self) {
            try await LiveRemoteClient().pair(.manual(address: .init(host: "localhost", port: 1), code: "code"), deviceName: "phone")
        }
    }
}
