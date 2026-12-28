import Foundation
import Synchronization

/// `RemoteTransport` on top of `URLSessionWebSocketTask`.
public actor URLSessionWebSocketTransport: RemoteTransport {
    public nonisolated let incoming: AsyncThrowingStream<String, any Error>

    private let continuation: AsyncThrowingStream<String, any Error>.Continuation
    private let delegate: WebSocketDelegate
    private let session: URLSession
    private let maximumMessageSize: Int
    private var task: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?
    private var keepAliveTask: Task<Void, Never>?
    private let keepAliveInterval: Duration
    private let pingTimeout: Duration
    private var closed = false

    /// - Parameter maximumMessageSize: frames above this size fail the connection. The protocol
    ///   bounds every frame, so this is a guard, not a limit the host is expected to reach.
    /// - Parameter keepAliveInterval: how often to ping. The gateway drops a connection it
    ///   has not heard from for 90 seconds, and mobile NATs often drop idle flows sooner.
    /// - Parameter pingTimeout: how long a keepalive ping may wait for a pong before the
    ///   socket is treated as dead and closed.
    public init(
        configuration: URLSessionConfiguration = .ephemeral,
        maximumMessageSize: Int = 4 * 1024 * 1024,
        keepAliveInterval: Duration = .seconds(15),
        pingTimeout: Duration = .seconds(5)
    ) {
        self.keepAliveInterval = keepAliveInterval
        self.pingTimeout = pingTimeout
        configuration.waitsForConnectivity = false
        configuration.timeoutIntervalForRequest = 15
        configuration.urlCredentialStorage = nil
        let delegate = WebSocketDelegate()
        self.delegate = delegate
        self.session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        self.maximumMessageSize = maximumMessageSize
        (incoming, continuation) = AsyncThrowingStream.makeStream(of: String.self)
    }

    public func connect(to url: URL, headers: [String: String]) async throws {
        guard task == nil, !closed else {
            throw RemoteError.transport("This transport has already been used.")
        }
        var request = URLRequest(url: url)
        for (name, value) in headers {
            request.setValue(value, forHTTPHeaderField: name)
        }
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = maximumMessageSize
        self.task = task

        do {
            try await delegate.waitForOpen(
                start: { task.resume() },
                onCancel: { task.cancel(with: .abnormalClosure, reason: nil) }
            )
        } catch {
            closed = true
            task.cancel(with: .abnormalClosure, reason: nil)
            session.invalidateAndCancel()
            continuation.finish(throwing: error)
            throw error
        }

        keepAliveTask = Task { [weak self, task, keepAliveInterval, pingTimeout] in
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: keepAliveInterval)
                } catch {
                    return
                }
                guard !Task.isCancelled else { return }
                do {
                    try await Self.ping(task, timeout: pingTimeout)
                } catch is CancellationError {
                    return
                } catch {
                    await self?.fail(with: error)
                    return
                }
            }
        }

        receiveTask = Task { [continuation] in
            do {
                while !Task.isCancelled {
                    switch try await task.receive() {
                    case .string(let text):
                        continuation.yield(text)
                    case .data:
                        throw RemoteError.invalidFrame("binary frame")
                    @unknown default:
                        throw RemoteError.invalidFrame("unknown frame type")
                    }
                }
                continuation.finish()
            } catch {
                if task.closeCode == .normalClosure || task.closeCode == .goingAway {
                    continuation.finish()
                } else {
                    continuation.finish(throwing: error)
                }
            }
        }
    }

    public func send(_ text: String) async throws {
        guard !closed, let task else { throw RemoteError.notConnected }
        try await task.send(.string(text))
    }

    public func probe(timeout: Duration) async throws {
        guard !closed, let task else { throw RemoteError.notConnected }
        do {
            try await Self.ping(task, timeout: timeout)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            fail(with: error)
            throw error
        }
    }

    public func close() async {
        guard !closed else { return }
        closed = true
        delegate.cancelOpen(with: RemoteError.connectionClosed)
        receiveTask?.cancel()
        keepAliveTask?.cancel()
        task?.cancel(with: .normalClosure, reason: nil)
        session.invalidateAndCancel()
        continuation.finish()
    }

    private func fail(with error: any Error) {
        guard !closed else { return }
        closed = true
        delegate.cancelOpen(with: error)
        receiveTask?.cancel()
        keepAliveTask?.cancel()
        task?.cancel(with: .abnormalClosure, reason: nil)
        session.invalidateAndCancel()
        continuation.finish(throwing: error)
    }

    private static func ping(_ task: URLSessionWebSocketTask, timeout: Duration) async throws {
        let waiter = OneShotWaiter()
        let timer = Task {
            do {
                try await Task.sleep(for: timeout)
            } catch {
                return
            }
            waiter.finish(with: .failure(RemoteError.timeout))
        }
        defer { timer.cancel() }
        try await withTaskCancellationHandler {
            try await waiter.wait {
                task.sendPing { error in
                    if let error {
                        waiter.finish(with: .failure(error))
                    } else {
                        waiter.finish(with: .success(()))
                    }
                }
            }
        } onCancel: {
            waiter.finish(with: .failure(CancellationError()))
        }
    }
}

private final class OneShotWaiter: Sendable {
    private enum State: Sendable {
        case pending
        case waiting(CheckedContinuation<Void, any Error>)
        case finished(Result<Void, any Error>)
    }

    private let state = Mutex<State>(.pending)

    func finish(with result: Result<Void, any Error>) {
        let continuation: CheckedContinuation<Void, any Error>? = state.withLock { current in
            switch current {
            case .pending:
                current = .finished(result)
                return nil
            case .waiting(let pending):
                current = .finished(result)
                return pending
            case .finished:
                return nil
            }
        }
        continuation?.resume(with: result)
    }

    func wait(start: @Sendable () -> Void) async throws {
        try await withCheckedThrowingContinuation { continuation in
            let immediate: Result<Void, any Error>? = state.withLock { current in
                switch current {
                case .pending:
                    if Task.isCancelled {
                        current = .finished(.failure(CancellationError()))
                        return .failure(CancellationError())
                    }
                    current = .waiting(continuation)
                    return nil
                case .waiting:
                    return .failure(RemoteError.connectionClosed)
                case .finished(let result):
                    return result
                }
            }
            if let immediate {
                continuation.resume(with: immediate)
            } else {
                start()
            }
        }
    }
}

private final class WebSocketDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let openWaiter = OneShotWaiter()

    func waitForOpen(
        start: @Sendable () -> Void,
        onCancel: @escaping @Sendable () -> Void
    ) async throws {
        try await withTaskCancellationHandler {
            try await openWaiter.wait(start: start)
        } onCancel: {
            openWaiter.finish(with: .failure(CancellationError()))
            onCancel()
        }
    }

    func cancelOpen(with error: any Error) {
        openWaiter.finish(with: .failure(error))
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        openWaiter.finish(with: .success(()))
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        openWaiter.finish(with: .failure(RemoteError.connectionClosed))
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didCompleteWithError error: (any Error)?
    ) {
        openWaiter.finish(with: .failure(error ?? RemoteError.connectionClosed))
    }
}
