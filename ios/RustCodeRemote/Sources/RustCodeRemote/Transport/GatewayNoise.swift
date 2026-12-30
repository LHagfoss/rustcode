import Compression
import CryptoKit
import Foundation

enum SealedFrameCompression {
    static let deflateTag: UInt8 = 0x01
    static let threshold = 256
    static let maxInflatedBytes = 4 * 1024 * 1024

    static func compressIfSmaller(_ data: Data) -> Data {
        guard data.count >= threshold else { return data }
        let capacity = data.count
        var output = Data(count: capacity + 1)
        output[0] = deflateTag
        let written: Int = data.withUnsafeBytes { source in
            guard let srcPtr = source.bindMemory(to: UInt8.self).baseAddress else { return 0 }
            return output.withUnsafeMutableBytes { dest in
                guard let dstPtr = dest.bindMemory(to: UInt8.self).baseAddress else { return 0 }
                return compression_encode_buffer(
                    dstPtr.advanced(by: 1),
                    capacity,
                    srcPtr,
                    data.count,
                    nil,
                    COMPRESSION_ZLIB
                )
            }
        }
        guard written > 0, written + 1 < data.count else { return data }
        output.count = written + 1
        return output
    }

    static func decompressIfTagged(_ data: Data, maxBytes: Int = maxInflatedBytes) throws -> Data {
        guard let first = data.first, first == deflateTag else { return data }
        let payload = data.dropFirst()
        guard !payload.isEmpty else { throw RemoteError.invalidFrame("empty compressed frame") }
        let dummy = UnsafeMutablePointer<UInt8>.allocate(capacity: 1)
        defer { dummy.deallocate() }
        var stream = compression_stream(dst_ptr: dummy, dst_size: 0, src_ptr: UnsafePointer(dummy), src_size: 0, state: nil)
        guard compression_stream_init(&stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else {
            throw RemoteError.invalidFrame("decompressor init")
        }
        defer { compression_stream_destroy(&stream) }

        var result = Data()
        result.reserveCapacity(min(payload.count * 4, maxBytes))
        let chunkSize = 16 * 1024
        var buffer = [UInt8](repeating: 0, count: chunkSize)

        return try payload.withUnsafeBytes { rawSource in
            guard let base = rawSource.bindMemory(to: UInt8.self).baseAddress else {
                throw RemoteError.invalidFrame("compressed payload")
            }
            stream.src_ptr = base
            stream.src_size = payload.count

            while true {
                var produced = 0
                let status: compression_status = buffer.withUnsafeMutableBufferPointer { dst in
                    stream.dst_ptr = dst.baseAddress!
                    stream.dst_size = chunkSize
                    let code = compression_stream_process(&stream, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
                    produced = chunkSize - stream.dst_size
                    if produced > 0 {
                        result.append(dst.baseAddress!, count: produced)
                    }
                    return code
                }
                if result.count > maxBytes {
                    throw RemoteError.invalidFrame("compressed frame exceeded limit")
                }
                switch status {
                case COMPRESSION_STATUS_OK:
                    if produced == 0 && stream.src_size == 0 {
                        throw RemoteError.invalidFrame("truncated compressed frame")
                    }
                case COMPRESSION_STATUS_END:
                    return result
                default:
                    throw RemoteError.invalidFrame("invalid compressed frame")
                }
            }
        }
    }
}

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
    var compress = false

    init(_ key: SymmetricKey) { self.key = key }

    private mutating func next() throws -> ChaChaPoly.Nonce {
        guard counter < UInt64.max else { throw RemoteError.connectionClosed }
        defer { counter += 1 }
        return try ChaChaPoly.Nonce(data: Data(count: 4) + withUnsafeBytes(of: counter.littleEndian) { Data($0) })
    }

    mutating func seal(_ bytes: Data, aad: Data = Data()) throws -> Data {
        let payload = (compress && aad.isEmpty) ? SealedFrameCompression.compressIfSmaller(bytes) : bytes
        let nonce = try next()
        let box = try ChaChaPoly.seal(payload, using: key, nonce: nonce, authenticating: aad)
        return box.ciphertext + box.tag
    }

    mutating func open(_ bytes: Data, aad: Data = Data()) throws -> Data {
        guard bytes.count >= 16 else { throw RemoteError.invalidFrame("sealed message") }
        let box = try ChaChaPoly.SealedBox(nonce: next(), ciphertext: bytes.dropLast(16), tag: bytes.suffix(16))
        let plain = try ChaChaPoly.open(box, using: key, authenticating: aad)
        if compress && aad.isEmpty {
            return try SealedFrameCompression.decompressIfTagged(plain)
        }
        return plain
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
