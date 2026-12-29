import CryptoKit
import Foundation

struct ConnectDial: Sendable {
    static let route = "rustcode-connect://connect.rustcode.download"
    let machine: String
    let signer: Curve25519.Signing.PrivateKey
    let endpoint: ConnectionEndpoint

    init(machine: String, key: Data) throws {
        guard machine.utf8.count == 32, machine.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              let url = URL(string: "wss://connect.rustcode.download/v1/\(machine)/client")
        else { throw RemoteError.hostIdentityChanged }
        self.machine = machine
        signer = try Curve25519.Signing.PrivateKey(rawRepresentation: key)
        endpoint = ConnectionEndpoint(url: url, headers: ["X-RustCode-Key": signer.publicKey.rawRepresentation.gatewayText])
    }

    static func invite(_ qr: WirePairingPayload) throws -> RelayDial? {
        guard qr.relay == route, let invite = qr.connectInvite else { return nil }
        guard let key = try? Data(gatewayText: invite), key.count == 32 else {
            throw RemoteError.pairingFailed("Scan a fresh Connect QR code.")
        }
        return RelayDial(address: route, key: key)
    }

    private struct Reply: Decodable {
        let type: String
        let relay_id: String?
        let challenge: String?
    }

    private func read(_ message: URLSessionWebSocketTask.Message, type: String) throws -> Reply {
        guard case .string(let text) = message, text.utf8.count <= 4096,
              let reply = try? JSONDecoder().decode(Reply.self, from: Data(text.utf8)), reply.type == type
        else { throw RemoteError.invalidFrame("Connect handshake") }
        return reply
    }

    func proof(_ message: URLSessionWebSocketTask.Message) throws -> String {
        let reply = try read(message, type: "challenge")
        guard let relay = reply.relay_id, !relay.isEmpty, !relay.contains("\0"),
              let challenge = reply.challenge, UUID(uuidString: challenge) != nil
        else { throw RemoteError.invalidFrame("Connect challenge") }
        let bytes = Data("rustcode-relay-v1\0client\0\(relay)\0\(challenge)\0\(machine)\0".utf8)
        return try WireCodec.text(["type": "prove", "signature": signer.signature(for: bytes).gatewayText])
    }

    func start(_ socket: URLSessionWebSocketTask) async throws {
        let signature = try await proof(socket.receive())
        try await socket.send(.string(signature))
        _ = try await read(socket.receive(), type: "connected")
        try await socket.send(.data(Data("rustcode-mobile-v1".utf8)))
    }
}

struct ConnectFrames {
    static let chunk = 65536
    private var bytes = Data()

    mutating func receive(_ message: URLSessionWebSocketTask.Message) throws -> String? {
        guard case .data(let data) = message, (2...Self.chunk).contains(data.count),
              let last = data.first, last <= 1, bytes.count + data.count - 1 <= 4 * 1024 * 1024
        else { throw RemoteError.invalidFrame("Connect chunk") }
        bytes.append(data.dropFirst())
        guard last == 1 else { return nil }
        guard let text = String(data: bytes, encoding: .utf8) else { throw RemoteError.invalidFrame("Connect text") }
        bytes.removeAll(keepingCapacity: true)
        return text
    }

    static func encode(_ text: String) throws -> [Data] {
        let data = Data(text.utf8)
        guard !data.isEmpty, data.count <= WireCodec.maximumOutgoingFrameBytes else {
            throw RemoteError.invalidFrame("Connect message size")
        }
        return stride(from: 0, to: data.count, by: chunk - 1).map { offset in
            let end = min(offset + chunk - 1, data.count)
            var frame = Data([end == data.count ? 1 : 0])
            frame.append(data[offset..<end])
            return frame
        }
    }
}

actor ConnectTransport: RemoteTransport {
    nonisolated let incoming: AsyncThrowingStream<String, any Error>
    private let continuation: AsyncThrowingStream<String, any Error>.Continuation
    private let dial: ConnectDial
    private let session: URLSession
    private var socket: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?
    private var keepAlive: Task<Void, Never>?
    private var lastSend: Task<Void, any Error>?
    private var closed = false

    init(_ dial: ConnectDial) {
        self.dial = dial
        (incoming, continuation) = AsyncThrowingStream.makeStream(of: String.self)
        let config = URLSessionConfiguration.ephemeral
        config.urlCredentialStorage = nil
        config.httpShouldSetCookies = false
        config.waitsForConnectivity = false
        session = URLSession(configuration: config, delegate: RejectRedirects(), delegateQueue: nil)
    }

    func connect(to url: URL, headers: [String: String]) async throws {
        guard !closed, socket == nil, dial.endpoint == ConnectionEndpoint(url: url, headers: headers)
        else { throw RemoteError.connectionClosed }
        var request = URLRequest(url: url)
        request.allHTTPHeaderFields = headers
        let deadline = ContinuousClock.now + .seconds(6)
        while true {
            try Task.checkCancellation()
            guard !closed else { throw RemoteError.connectionClosed }
            let task = session.webSocketTask(with: request)
            task.maximumMessageSize = ConnectFrames.chunk
            socket = task
            task.resume()
            do {
                try await dial.start(task)
            } catch {
                task.cancel()
                guard !closed, (task.response as? HTTPURLResponse)?.statusCode == 403,
                      ContinuousClock.now < deadline else { throw error }
                try await Task.sleep(for: .milliseconds(500))
                continue
            }
            guard !closed else { throw RemoteError.connectionClosed }
            keepAlive = Task {
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(25)) } catch { return }
                    task.sendPing { error in
                        if error != nil { task.cancel() }
                    }
                }
            }
            receiveTask = Task { [continuation] in
                var frames = ConnectFrames()
                do {
                    while !Task.isCancelled {
                        if let text = try await frames.receive(task.receive()) { continuation.yield(text) }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            return
        }
    }

    func send(_ text: String) async throws {
        guard !closed, let socket else { throw RemoteError.notConnected }
        let send = Task { [lastSend] in
            try await lastSend?.value
            for data in try ConnectFrames.encode(text) { try await socket.send(.data(data)) }
        }
        lastSend = send
        try await send.value
    }

    func close() async {
        closed = true
        keepAlive?.cancel()
        receiveTask?.cancel()
        lastSend?.cancel()
        socket?.cancel(with: .normalClosure, reason: nil)
        session.invalidateAndCancel()
        continuation.finish()
    }
}
