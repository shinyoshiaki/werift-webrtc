import Dispatch

/// A TURN / STUN server on UDP. The sockets and the protocol run on a native
/// thread, which servers share when there are more of them than
/// `configureWorkerPool` allows threads. The server ends with `stop` or when it
/// is released.
public final class TurnServer: Sendable {
    private let server: UdpTurnServer

    /// `ip:port` of the socket for clients.
    public let localAddress: String

    /// What happened, for one consumer. It finishes after `.stopped`. When
    /// nobody consumes, the oldest events are dropped.
    public let events: AsyncStream<TurnServerEvent>

    private init(_ server: UdpTurnServer, _ events: AsyncStream<TurnServerEvent>) {
        self.server = server
        self.events = events
        localAddress = server.localAddress()
    }

    /// Opens the socket and starts the server. Cancelling leaves nothing running.
    public static func start(config: TurnServerConfig, addresses: TurnServerAddresses) async throws -> TurnServer {
        try Task.checkCancellation()
        let (events, continuation) = AsyncStream.makeStream(
            of: TurnServerEvent.self, bufferingPolicy: .bufferingNewest(1024)
        )
        let listener = Listener(continuation)
        let native = try await blocking {
            try UdpTurnServer.start(config: config, addresses: addresses, listener: listener)
        }
        let server = TurnServer(native, events)
        if Task.isCancelled {
            await server.stop()
            throw CancellationError()
        }
        return server
    }

    public func stats() -> TurnServerStats { server.stats() }

    /// Tells the native side that the device changed networks.
    public func networkChanged() { server.networkChanged() }

    /// Ends the server and closes its sockets, even when cancelled.
    public func stop() async {
        _ = try? await blocking { [server] in server.stop() }
    }

    /// Asks for the stop without waiting for it.
    fileprivate func requestStop() {
        DispatchQueue.global().async { [server] in server.stop() }
    }
}

/// Runs `body` with a server that stops when the body returns or throws, and at
/// once when the task is cancelled.
public func withTurnServer<T>(
    config: TurnServerConfig,
    addresses: TurnServerAddresses,
    _ body: (TurnServer) async throws -> T
) async throws -> T {
    let server = try await TurnServer.start(config: config, addresses: addresses)
    do {
        let result = try await withTaskCancellationHandler {
            try await body(server)
        } onCancel: {
            server.requestStop()
        }
        await server.stop()
        return result
    } catch {
        await server.stop()
        throw error
    }
}

private final class Listener: TurnServerListener {
    private let continuation: AsyncStream<TurnServerEvent>.Continuation

    init(_ continuation: AsyncStream<TurnServerEvent>.Continuation) { self.continuation = continuation }

    func onEvent(event: TurnServerEvent) {
        continuation.yield(event)
        if case .stopped = event { continuation.finish() }
    }
}

/// Runs a call that blocks for milliseconds outside the threads of Swift concurrency.
private func blocking<T: Sendable>(_ body: @escaping @Sendable () throws -> T) async throws -> T {
    try await withCheckedThrowingContinuation { continuation in
        DispatchQueue.global().async { continuation.resume(with: Result { try body() }) }
    }
}
