import WeriftFFI

public enum SrtpProfile: UInt32, Sendable, CaseIterable {
    case aes128CmHmacSha1_80 = 1
    case aeadAes128Gcm = 7

    var saltLength: Int { self == .aes128CmHmacSha1_80 ? 14 : 12 }
}

public enum SrtpOperation: UInt32, Sendable {
    case protectRtp = 0
    case unprotectRtp = 1
    case protectRtcp = 2
    case unprotectRtcp = 3
}

/// Why one packet was refused. The session stays usable. The raw value stands
/// in place of the length of the packet.
public enum SrtpError: Int32, Error {
    /// Malformed, not authentic, or received beyond the last rollover counter.
    case failed = -1
    /// Received before, or older than the replay window.
    case replayed = -2
    /// The rollover counter or the SRTCP index is used up; the session needs
    /// new keys. Only protecting reports it.
    case keyExhausted = -3
    /// The packet has no room behind it for the authentication tag.
    case noRoom = -4
}

/// SRTP / SRTCP of one DTLS-SRTP association, both directions. The thread rules
/// of `TurnSession` apply here too.
public final class SrtpSession {
    /// Room a packet needs behind it to be protected.
    public static let maxOverhead = Int(WERIFTRS_SRTP_MAX_OVERHEAD)

    private var session: OpaquePointer?

    /// A key is 16 bytes; a salt is 14 (AES-CM) or 12 (GCM).
    public init(
        profile: SrtpProfile, localKey: [UInt8], localSalt: [UInt8], remoteKey: [UInt8], remoteSalt: [UInt8]
    ) throws {
        guard localKey.count == 16, remoteKey.count == 16,
            localSalt.count == profile.saltLength, remoteSalt.count == profile.saltLength
        else { throw NativeError(description: "invalid key or salt length") }
        var keys = localKey + localSalt + remoteKey + remoteSalt
        session = weriftrs_srtp_new(profile.rawValue, keys, keys.count)
        for i in keys.indices { keys[i] = 0 }
        if session == nil { throw NativeError.last() }
    }

    deinit { weriftrs_srtp_free(session) }

    /// Runs `operation` on many packets in place, one after another. Packet `i`
    /// starts at `i * stride` and has `lengths[i]` bytes; protecting needs
    /// `maxOverhead` more in its stride. Each length becomes the new one, or the
    /// raw value of an `SrtpError` for a refused packet, whose bytes must not be
    /// used. Returns how many succeeded.
    @discardableResult
    public func process(
        _ operation: SrtpOperation, packets: UnsafeMutableBufferPointer<UInt8>, stride: Int, lengths: inout [Int32]
    ) throws -> Int {
        guard let session else { throw NativeError(description: "the session is closed") }
        let result = weriftrs_srtp_process(
            session, operation.rawValue, packets.baseAddress, packets.count, max(stride, 0), &lengths, lengths.count
        )
        if result < 0 { throw NativeError.last() }
        return Int(result)
    }

    /// `process` for one packet, copied. Throws an `SrtpError` when it is refused.
    public func process(_ operation: SrtpOperation, packet: [UInt8]) throws -> [UInt8] {
        var buffer = packet + [UInt8](repeating: 0, count: Self.maxOverhead)
        var lengths = [Int32(packet.count)]
        try buffer.withUnsafeMutableBufferPointer {
            _ = try process(operation, packets: $0, stride: $0.count, lengths: &lengths)
        }
        if let error = SrtpError(rawValue: lengths[0]) { throw error }
        return Array(buffer[..<Int(lengths[0])])
    }

    public func close() throws {
        if weriftrs_srtp_free(session) < 0 { throw NativeError.last() }
        session = nil
    }
}
