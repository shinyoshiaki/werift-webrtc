package werift

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.IntBuffer

enum class SrtpProfile(internal val number: Int, internal val saltLength: Int) {
    AES128_CM_HMAC_SHA1_80(1, 14),
    AEAD_AES_128_GCM(7, 12),
}

enum class SrtpOperation {
    PROTECT_RTP,
    UNPROTECT_RTP,
    PROTECT_RTCP,
    UNPROTECT_RTCP,
}

/** Why one packet was refused. The session stays usable. */
enum class SrtpError {
    /** Malformed, not authentic, or received beyond the last rollover counter. */
    FAILED,

    /** Received before, or older than the replay window. */
    REPLAYED,

    /** The rollover counter or the SRTCP index is used up; the session needs new keys. Only protecting reports it. */
    KEY_EXHAUSTED,

    /** The packet has no room behind it for the authentication tag. */
    NO_ROOM,
    ;

    companion object {
        /** The reason behind a negative length. */
        fun of(length: Int): SrtpError? = entries.getOrNull(-1 - length)
    }
}

/** [SrtpSession.process] refused its packet. */
class SrtpException(val error: SrtpError) : RuntimeException("SRTP: $error")

/**
 * SRTP / SRTCP of one DTLS-SRTP association, both directions. A key is 16
 * bytes; a salt is 14 (AES-CM) or 12 (GCM). The arrays stay the caller's to
 * wipe.
 *
 * The thread rules of [TurnSession] apply here too.
 */
class SrtpSession(
    profile: SrtpProfile,
    localKey: ByteArray,
    localSalt: ByteArray,
    remoteKey: ByteArray,
    remoteSalt: ByteArray,
) : AutoCloseable {
    private var session: Long
    private val lengths = lengths(1)
    private var packet: ByteBuffer = ByteBuffer.allocateDirect(2048)

    init {
        NativeData.load()
        val parts = listOf(localKey, localSalt, remoteKey, remoteSalt)
        for ((i, part) in parts.withIndex()) {
            require(part.size == if (i % 2 == 0) 16 else profile.saltLength) { "invalid key or salt length" }
        }
        val keys = ByteBuffer.allocateDirect(parts.sumOf { it.size })
        parts.forEach(keys::put)
        session = NativeData.srtpNew(profile.number, keys, keys.capacity())
        keys.clear()
        while (keys.hasRemaining()) keys.put(0)
        if (session == 0L) throw NativeException(NativeData.lastErrorMessage())
    }

    /**
     * Runs [operation] on [count] packets in place, one after another. Packet
     * `i` starts at `i * stride` in [packets], a direct buffer, and has
     * `lengths[i]` bytes; protecting needs [MAX_OVERHEAD] more in its stride.
     * Each length, in a buffer of [lengths], becomes the new one, or negative
     * for a refused packet ([SrtpError.of]), whose bytes must not be used.
     * Returns how many succeeded. Positions and limits are ignored.
     */
    fun process(operation: SrtpOperation, packets: ByteBuffer, stride: Int, lengths: IntBuffer, count: Int): Int {
        require(packets.isDirect && !packets.isReadOnly) { "packets must be a writable direct buffer" }
        require(lengths.isDirect && !lengths.isReadOnly && lengths.order() == ByteOrder.nativeOrder()) {
            "lengths must come from SrtpSession.lengths"
        }
        require(count in 0..lengths.capacity()) { "count is larger than lengths" }
        return NativeData.check(
            NativeData.srtpProcess(open(), operation.ordinal, packets, stride, lengths, count),
        ).toInt()
    }

    /** [process] for one packet, copied. */
    fun process(operation: SrtpOperation, data: ByteArray): ByteArray {
        if (packet.capacity() < data.size + MAX_OVERHEAD) {
            packet = ByteBuffer.allocateDirect(data.size + MAX_OVERHEAD)
        }
        packet.clear()
        packet.put(data)
        lengths.put(0, data.size)
        process(operation, packet, packet.capacity(), lengths, 1)
        SrtpError.of(lengths[0])?.let { throw SrtpException(it) }
        packet.clear()
        return ByteArray(lengths[0]).also { packet.get(it) }
    }

    override fun close() {
        if (session == 0L) return
        NativeData.check(NativeData.srtpFree(session))
        session = 0
    }

    private fun open(): Long {
        check(session != 0L) { "the session is closed" }
        return session
    }

    companion object {
        const val MAX_OVERHEAD = 20

        /** A buffer for the lengths of [count] packets. */
        fun lengths(count: Int): IntBuffer =
            ByteBuffer.allocateDirect(count * Int.SIZE_BYTES).order(ByteOrder.nativeOrder()).asIntBuffer()
    }
}
