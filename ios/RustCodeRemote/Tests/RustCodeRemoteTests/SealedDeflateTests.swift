import CryptoKit
import Foundation
import Testing
@testable import RustCodeRemote

@Suite struct SealedDeflateTests {
    private let pin = "pOCSkrZRwni5dyxWn1-puxPZBrRqtoyd-dwrRAn4ogk"
    private let challenge = Data(repeating: 4, count: 32).gatewayText

    @Test func rawDeflateShrinksLargeFramesAndRejectsOversizedOrCorruptPayloads() throws {
        let large = Data(String(repeating: #"{"role":"assistant","text":"The quick brown fox jumps over the lazy dog."},"#, count: 80).utf8)
        let compressed = SealedFrameCompression.compressIfSmaller(large)
        #expect(compressed.first == SealedFrameCompression.deflateTag)
        #expect(compressed.count * 5 < large.count)
        #expect(try SealedFrameCompression.decompressIfTagged(compressed) == large)

        let small = Data(#"{"ok":true}"#.utf8)
        #expect(SealedFrameCompression.compressIfSmaller(small) == small)
        #expect(try SealedFrameCompression.decompressIfTagged(small) == small)

        #expect(throws: RemoteError.self) {
            _ = try SealedFrameCompression.decompressIfTagged(compressed, maxBytes: 128)
        }
        #expect(throws: RemoteError.self) {
            _ = try SealedFrameCompression.decompressIfTagged(Data([SealedFrameCompression.deflateTag]))
        }
        #expect(throws: RemoteError.self) {
            _ = try SealedFrameCompression.decompressIfTagged(Data([SealedFrameCompression.deflateTag, 0xFF, 0xFF, 0xFF]))
        }
    }

    @Test func sealedCipherCompressesPostAuthPayloadOnlyWhenEnabled() throws {
        let key = SymmetricKey(data: Data(repeating: 7, count: 32))
        var sender = GatewayCipher(key)
        var receiver = GatewayCipher(key)
        let payload = Data(String(repeating: #"{"type":"snapshot","line":"compressible payload text"},"#, count: 60).utf8)

        let plainSealed = try sender.seal(payload)
        #expect(plainSealed.count == payload.count + 16)
        #expect(try receiver.open(plainSealed) == payload)

        sender.compress = true
        receiver.compress = true
        let deflatedSealed = try sender.seal(payload)
        #expect(deflatedSealed.count * 5 < plainSealed.count)
        #expect(try receiver.open(deflatedSealed) == payload)
    }

    @Test func gatewaySessionNegotiatesSealedDeflateAndOmitsWireNames() async throws {
        let socket = ScriptedTransport()
        try await socket.connect(to: WireCodec().endpoint(for: .init(host: "localhost", port: 1234)).url, headers: [:])
        await socket.push(#"{"type":"sealed","message":"Xf7dO2vUf2-ijuFdlp1bsOpTd01Ii9r53xxuASSz7yKYbvLAF7SOElxKLK7G2ozc"}"#)
        var serverSend = GatewayCipher(SymmetricKey(data: try Data(gatewayText: "78HMXGgA2_OtIkvZv36BNbnRqZRWSIgTQ12wnmbFT18")))
        let describe = #"{"type":"described","protocol_version":1,"gateway_id":"gw","instance_id":"i","sealed_key":"\#(pin)","challenge":"\#(challenge)","capabilities":["key_auth","sealed","sealed_deflate"]}"#
        let auth = #"{"type":"authenticated","protocol_version":1,"gateway_id":"gw","instance_id":"i","device_id":"d","device_name":"phone"}"#
        await socket.push(try serverSend.seal(Data(describe.utf8)).gatewayText)
        await socket.push(try serverSend.seal(Data(auth.utf8)).gatewayText)

        var session = try await GatewaySession.establish(
            socket: socket,
            gatewayID: "gw",
            pin: pin,
            ephemeral: .init(rawRepresentation: Data(repeating: 2, count: 32))
        )
        #expect(session.supportsDeflate)
        #expect(!session.outbound.compress)
        #expect(!session.inbound.compress)

        _ = try await session.authenticate(deviceID: "d", key: Data(repeating: 3, count: 32))
        #expect(session.outbound.compress)
        #expect(session.inbound.compress)

        var serverReceive = GatewayCipher(SymmetricKey(data: try Data(gatewayText: "tEa2US4UabLw-vTmwvb2hjVJK2ggSjTMHF08s9-6kB0")))
        let sent = await socket.sent
        try #require(sent.count == 3)
        _ = try serverReceive.open(Data(gatewayText: sent[1]))
        let authRequest = try JSONDecoder().decode(WireHandshakeRequest.self, from: try serverReceive.open(Data(gatewayText: sent[2])))
        guard case .authenticate(let payload) = authRequest else {
            Issue.record("Expected authenticate request")
            return
        }
        #expect(payload.wireNames == nil)
        #expect(payload.capabilities == ["sealed_deflate"])
    }
}
