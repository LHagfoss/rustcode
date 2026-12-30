import CryptoKit
import Foundation

struct GatewaySession: Sendable {
    private struct Hello: Decodable {
        let type: String
        let message: String
    }

    let socket: any RemoteTransport
    var outbound: GatewayCipher
    var inbound: GatewayCipher
    let gatewayID: String
    let pin: String
    var supportsFleet = false
    var supportsDeflate = false
    var watchingFleet = false
    var challenge = ""
    var instanceID = ""

    static func establish(socket: any RemoteTransport, gatewayID: String, pin: String,
                          ephemeral: Curve25519.KeyAgreement.PrivateKey = .init()) async throws -> Self {
        guard !gatewayID.isEmpty, !gatewayID.contains("\0") else { throw RemoteError.hostIdentityChanged }
        do {
            var noise = try GatewayNoise(pin: Data(gatewayText: pin), ephemeral: ephemeral)
            try await socket.send(WireCodec.text([
                "type": "seal", "protocol": GatewayNoise.name, "message": noise.first.gatewayText
            ]))
            let response = try await next(socket)
            let hello = try JSONDecoder().decode(Hello.self, from: Data(response.utf8))
            guard hello.type == "sealed" else { throw RemoteError.hostIdentityChanged }
            let keys = try noise.finish(Data(gatewayText: hello.message))
            guard keys.payload.isEmpty else { throw RemoteError.hostIdentityChanged }
            var session = Self(socket: socket, outbound: keys.send, inbound: keys.receive, gatewayID: gatewayID, pin: pin)
            let frame = try await session.exchange(.describe(.init(protocolVersion: remoteProtocolVersion)))
            guard case .described(let host) = frame, host.gatewayID == gatewayID, host.sealedKey == pin,
                  host.protocolVersion == remoteProtocolVersion, !host.instanceID.isEmpty,
                  host.capabilities?.contains("key_auth") == true, host.capabilities?.contains("sealed") == true,
                  let challenge = host.challenge, try Data(gatewayText: challenge).count == 32 else {
                throw RemoteError.hostIdentityChanged
            }
            session.supportsFleet = host.capabilities?.contains("mobile_fleet") == true
            session.supportsDeflate = host.capabilities?.contains("sealed_deflate") == true
            session.challenge = challenge
            session.instanceID = host.instanceID
            return session
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as RemoteError {
            switch error {
            case .connectionClosed, .timeout, .transport, .notConnected,
                 .hostIdentityChanged, .unauthorized, .incompatibleProtocol, .linkExpired, .rateLimited:
                throw error
            default:
                throw RemoteError.hostIdentityChanged
            }
        } catch let error as URLError {
            throw RemoteError.transport(ConnectionFailure.describe(error))
        } catch {
            throw RemoteError.hostIdentityChanged
        }
    }

    private static func next(_ socket: any RemoteTransport) async throws -> String {
        var iterator = socket.incoming.makeAsyncIterator()
        guard let frame = try await iterator.next() else { throw RemoteError.connectionClosed }
        return frame
    }

    private mutating func exchange(_ request: WireHandshakeRequest) async throws -> WireGatewayFrame {
        let bytes = Data(try WireCodec.text(request).utf8)
        guard bytes.count <= WireCodec.maximumHandshakeFrameBytes else { throw RemoteError.invalidFrame("handshake size") }
        try await socket.send(outbound.seal(bytes).gatewayText)
        let text = try await Self.next(socket)
        let reply = try inbound.open(Data(gatewayText: text))
        guard let frame = try? JSONDecoder().decode(WireGatewayFrame.self, from: reply) else {
            throw RemoteError.invalidFrame("handshake response")
        }
        if case .error(var failure) = frame {
            failure.message = "handshake rejected"
            throw WireCodec.gatewayFailure(failure).error
        }
        return frame
    }

    mutating func register(qr: WirePairingPayload, address: HostAddress, name: String, installID: String?) async throws -> StoredCredential {
        let key = Curve25519.Signing.PrivateKey()
        let frame = try await exchange(.pair(.init(
            protocolVersion: remoteProtocolVersion, method: WireOpen(.credential), secret: qr.credential,
            deviceName: name, installID: installID, platform: "ios", publicKey: key.publicKey.rawRepresentation.gatewayText
        )))
        guard case .paired(let grant) = frame, grant.keyRegistered == true,
              grant.protocolVersion == remoteProtocolVersion, grant.gatewayID == gatewayID, grant.instanceID == instanceID,
              !grant.deviceID.isEmpty, !grant.deviceID.contains("\0") else { throw RemoteError.hostIdentityChanged }
        let host = PairedHost(
            gatewayID: gatewayID, name: grant.hostName ?? qr.hostName ?? address.host, address: address,
            device: .init(id: grant.deviceID, name: grant.deviceName), pairedAt: Date(),
            expiresAt: WireCodec.linkExpiry(grant.expiresAt)
        )
        var credential = StoredCredential(host: host, deviceToken: "")
        credential.sealedKey = pin
        credential.relay = qr.relay.flatMap(RelayDial.validAddress)
        var seen: Set<HostAddress> = [address]
        credential.alternates = ([qr.address] + Array((qr.alternates ?? []).prefix(4)))
            .compactMap { try? HostAddress.parse($0) }
            .filter { seen.insert($0).inserted }
        credential.signingKey = key.rawRepresentation
        return credential
    }

    mutating func authenticate(deviceID: String, key: Data) async throws -> WireGatewayFrame.Authenticated {
        guard !deviceID.isEmpty, !deviceID.contains("\0") else { throw RemoteError.unauthorized }
        let privateKey = try Curve25519.Signing.PrivateKey(rawRepresentation: key)
        let message = Data("rustcode-remote-auth-v1\0\(gatewayID)\0\(challenge)\0\(deviceID)\0".utf8)
        let signature = try privateKey.signature(for: message)
        let capabilities = supportsDeflate ? ["sealed_deflate"] : nil
        let frame = try await exchange(.authenticate(.init(
            protocolVersion: remoteProtocolVersion, deviceID: deviceID, token: nil, wireNames: nil,
            signature: signature.gatewayText, capabilities: capabilities
        )))
        guard case .authenticated(let reply) = frame, reply.deviceID == deviceID, reply.gatewayID == gatewayID,
              reply.instanceID == instanceID, reply.protocolVersion == remoteProtocolVersion else {
            throw RemoteError.hostIdentityChanged
        }
        if supportsDeflate {
            outbound.compress = true
            inbound.compress = true
        }
        return reply
    }
}

extension GatewaySession {
    mutating func startMobile(member: String?) async throws -> String? {
        guard supportsFleet else {
            if member != nil { throw RemoteError.incompatibleProtocol }
            return nil
        }
        let request = member.map { ["type": "mobile_open", "machine": $0] } ?? ["type": "mobile_watch"]
        try await socket.send(outbound.seal(Data(try WireCodec.text(request).utf8)).gatewayText)
        guard let member else { watchingFleet = true; return nil }
        let frame = try await Self.next(socket)
        let bytes = try inbound.open(Data(gatewayText: frame))
        let reply = try JSONSerialization.jsonObject(with: bytes) as? [String: Any]
        guard reply?["type"] as? String == "mobile_opened" else {
            throw RemoteError.transport("Couldn’t open this machine. Check the entry connection, TLS pin and phone permissions.")
        }
        guard reply?["machine"] as? String == member, let instance = reply?["instance"] as? String,
              !instance.isEmpty else { throw RemoteError.hostIdentityChanged }
        return instance
    }
}
