import WeriftFFI

/// A data session refused a call.
public struct NativeError: Error, Equatable, CustomStringConvertible {
    public let description: String

    /// The reason of the last failure on this thread.
    static func last() -> NativeError {
        var text = [UInt8](repeating: 0, count: 4096)
        let length = weriftrs_last_error(&text, text.count)
        return NativeError(description: String(decoding: text.prefix(length), as: UTF8.self))
    }
}

/// The TURN / STUN protocol without I/O, for an application that has its own
/// sockets. Pass what arrived with the time, carry out the outputs, and call
/// `step` again at `nextTimeout`.
///
/// A client is known by its transport and address alone: connect at most one
/// listening socket per transport, and use a session of its own for every
/// other one. An address may be written in any form; the outputs use one form
/// without a zone ID (see `Address`). An IPv4-mapped address becomes its IPv4
/// address, except as the peer of an IPv6 client: `sendRelay` then names it
/// `::ffff:a.b.c.d`, which an IPv4-only socket must send to as IPv4.
///
/// A session belongs to the thread that created it: every call from another
/// thread throws. Use a thread of your own, not a task or the main thread,
/// because an internal error of the library stops the thread for good. Call
/// `close` on that thread; a session released elsewhere is leaked.
public final class TurnSession {
    private var session: OpaquePointer?
    private var output = [UInt8](repeating: 0, count: 256 * 1024)

    public init(config: TurnServerConfig) throws {
        let encoded = [UInt8](encodeTurnServerConfig(config: config))
        session = weriftrs_turn_new(encoded, encoded.count)
        if session == nil { throw NativeError.last() }
    }

    deinit { weriftrs_turn_free(session) }

    /// Handles the inputs, then the timer when it is due. `now` is in
    /// milliseconds on a monotonic clock that is never negative: an input
    /// at a negative time throws and is not handled.
    public func step(now: Double, inputs: [TurnInput] = []) throws -> [TurnOutput] {
        let session = try open()
        var writer = WireWriter()
        for input in inputs { input.write(to: &writer) }
        let encoded = writer.output
        var size = try check(weriftrs_turn_step(session, now, encoded, encoded.count, &output, output.count))
        if size > output.count {
            // Nothing was copied; the outputs wait in the session.
            output = [UInt8](repeating: 0, count: size)
            size = try check(weriftrs_turn_take(session, &output, output.count))
        }
        var reader = WireReader(output[..<size])
        var outputs: [TurnOutput] = []
        while !reader.isAtEnd { outputs.append(try TurnOutput(from: &reader)) }
        return outputs
    }

    /// When to call `step` again even without an input, on the clock of `now`.
    public func nextTimeout() throws -> Double? {
        let at = weriftrs_turn_next_timeout(try open())
        if at < 0 { throw NativeError.last() }
        return at.isFinite ? at : nil
    }

    public func close() throws {
        _ = try check(weriftrs_turn_free(session))
        session = nil
    }

    private func open() throws -> OpaquePointer {
        guard let session else { throw NativeError(description: "the session is closed") }
        return session
    }

    private func check(_ result: Int64) throws -> Int {
        if result < 0 { throw NativeError.last() }
        return Int(result)
    }
}
