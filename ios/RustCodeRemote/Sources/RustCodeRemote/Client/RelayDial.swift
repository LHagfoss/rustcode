import CryptoKit
import Foundation

struct RelayDial: Sendable {
    typealias Fetch = @Sendable (URL) async throws -> Data

    private struct Challenge: Decodable {
        let relay_id: String
        let challenge: String
    }

    let address: String
    let key: Data

    static func validAddress(_ text: String) -> String? {
        if text == ConnectDial.route { return text }
        let prefix = "rustcode-relay://"
        guard text.hasPrefix(prefix),
              let target = try? HostAddress.parse(String(text.dropFirst(prefix.count))),
              prefix + target.description == text,
              target.host.utf8.allSatisfy({ byte in
                  switch byte {
                  case 48...57, 65...90, 97...122, 45, 46, 58: true
                  default: false
                  }
              }), URL(string: text, encodingInvalidCharacters: false) != nil else { return nil }
        return text
    }

    static func fetch(_ url: URL) async throws -> Data {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.waitsForConnectivity = false
        configuration.timeoutIntervalForRequest = 5
        configuration.timeoutIntervalForResource = 8
        configuration.urlCredentialStorage = nil
        let session = URLSession(configuration: configuration)
        return try await withTaskCancellationHandler {
            defer { session.invalidateAndCancel() }
            let (bytes, response) = try await session.bytes(from: url, delegate: RejectRedirects())
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
            var body = Data()
            for try await byte in bytes {
                guard body.count < 4096 else { throw URLError(.dataLengthExceedsMaximum) }
                body.append(byte)
            }
            return body
        } onCancel: {
            session.invalidateAndCancel()
        }
    }

    func endpoint(machine: String, fetch: Fetch) async throws -> ConnectionEndpoint {
        guard address != ConnectDial.route, let address = Self.validAddress(address), var parts = URLComponents(string: address) else {
            throw URLError(.badURL)
        }
        parts.scheme = "http"
        parts.path = "/v1/challenge"
        guard let url = parts.url else { throw URLError(.badURL) }
        let body = try await fetch(url)
        try Task.checkCancellation()
        let reply = try JSONDecoder().decode(Challenge.self, from: body)
        guard !reply.relay_id.isEmpty, !reply.relay_id.contains("\0"),
              try Data(gatewayText: reply.challenge).count == 32 else { throw URLError(.badServerResponse) }
        let signer = try Curve25519.Signing.PrivateKey(rawRepresentation: key)
        let bytes = Data("rustcode-relay-v1\0client\0\(reply.relay_id)\0\(reply.challenge)\0\(machine)\0".utf8)
        let signature = try signer.signature(for: bytes)
        parts.scheme = "ws"
        parts.path = "/v1/dial"
        parts.queryItems = [
            URLQueryItem(name: "machine", value: machine),
            URLQueryItem(name: "key", value: signer.publicKey.rawRepresentation.gatewayText),
            URLQueryItem(name: "challenge", value: reply.challenge),
            URLQueryItem(name: "signature", value: signature.gatewayText)
        ]
        guard let dial = parts.url else { throw URLError(.badURL) }
        return ConnectionEndpoint(url: dial, headers: ["Origin": "rustcode-mobile://app"])
    }
}

final class RejectRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
