import CryptoKit
import Foundation

extension Data {
    var gatewayText: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    init(gatewayText text: String) throws {
        let padded = text.replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/") + String(repeating: "=", count: (4 - text.utf8.count % 4) % 4)
        guard let bytes = Data(base64Encoded: padded), bytes.gatewayText == text else {
            throw RemoteError.invalidFrame("base64url")
        }
        self = bytes
    }
}

struct GatewayCipher: Sendable {
    let key: SymmetricKey
    private var counter: UInt64 = 0

    init(_ key: SymmetricKey) { self.key = key }

    private mutating func next() throws -> ChaChaPoly.Nonce {
        guard counter < UInt64.max else { throw RemoteError.connectionClosed }
        defer { counter += 1 }
        return try ChaChaPoly.Nonce(data: Data(count: 4) + withUnsafeBytes(of: counter.littleEndian) { Data($0) })
    }

    mutating func seal(_ bytes: Data, aad: Data = Data()) throws -> Data {
        let nonce = try next()
        let box = try ChaChaPoly.seal(bytes, using: key, nonce: nonce, authenticating: aad)
        return box.ciphertext + box.tag
    }

    mutating func open(_ bytes: Data, aad: Data = Data()) throws -> Data {
        guard bytes.count >= 16 else { throw RemoteError.invalidFrame("sealed message") }
        let box = try ChaChaPoly.SealedBox(nonce: next(), ciphertext: bytes.dropLast(16), tag: bytes.suffix(16))
        return try ChaChaPoly.open(box, using: key, authenticating: aad)
    }
}

struct GatewayNoise {
    static let name = "Noise_NK_25519_ChaChaPoly_SHA256"
    private var hash = Data(name.utf8)
    private var chain = SymmetricKey(data: Data(name.utf8))
    private let ephemeral: Curve25519.KeyAgreement.PrivateKey
    private(set) var first = Data()

    init(pin: Data, ephemeral: Curve25519.KeyAgreement.PrivateKey = .init(),
         prologue: Data = Data("rustcode-remote-sealed-v1".utf8), payload: Data = Data()) throws {
        self.ephemeral = ephemeral
        mix(prologue)
        mix(pin)
        let publicKey = ephemeral.publicKey.rawRepresentation
        mix(publicKey)
        var cipher = try agreement(pin)
        let encrypted = try cipher.seal(payload, aad: hash)
        mix(encrypted)
        first = publicKey + encrypted
    }

    mutating func finish(_ message: Data) throws -> (payload: Data, send: GatewayCipher, receive: GatewayCipher) {
        guard message.count >= 48 else { throw RemoteError.hostIdentityChanged }
        let peer = message.prefix(32)
        mix(peer)
        var cipher = try agreement(peer)
        let payload = try cipher.open(message.dropFirst(32), aad: hash)
        let keys = derive(Data())
        return (payload, GatewayCipher(keys.0), GatewayCipher(keys.1))
    }

    private mutating func mix(_ bytes: Data) {
        hash = Data(SHA256.hash(data: hash + bytes))
    }

    private mutating func agreement(_ bytes: Data) throws -> GatewayCipher {
        let peer = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: bytes)
        let secret = try ephemeral.sharedSecretFromKeyAgreement(with: peer)
        guard secret.withUnsafeBytes({ $0.contains(where: { $0 != 0 }) }) else { throw RemoteError.hostIdentityChanged }
        let keys = secret.withUnsafeBytes { derive(Data($0)) }
        chain = keys.0
        return GatewayCipher(keys.1)
    }

    private func derive(_ input: Data) -> (SymmetricKey, SymmetricKey) {
        let output = chain.withUnsafeBytes {
            HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: input), salt: Data($0),
                                   info: Data(), outputByteCount: 64)
        }
        return output.withUnsafeBytes {
            (SymmetricKey(data: Data($0.prefix(32))), SymmetricKey(data: Data($0.suffix(32))))
        }
    }
}
