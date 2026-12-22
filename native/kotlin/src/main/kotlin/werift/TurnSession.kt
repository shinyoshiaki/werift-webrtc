package werift

import java.nio.BufferOverflowException
import java.nio.ByteBuffer
import werift.ffi.TurnServerConfig
import werift.ffi.encodeTurnServerConfig

/**
 * The TURN / STUN protocol without I/O, for an application that has its own
 * sockets. Pass what arrived with the time, carry out the outputs, and call
 * [step] again at [nextTimeoutMs].
 *
 * A session belongs to the thread that created it: every call from another
 * thread throws, [close] included. Use a thread of your own, not a coroutine
 * dispatcher or the UI thread, because an internal error of the library stops
 * the thread for good.
 */
class TurnSession(config: TurnServerConfig, outputCapacity: Int = 256 * 1024) : AutoCloseable {
    private var out: ByteBuffer = ByteBuffer.allocateDirect(outputCapacity)
    private var session: Long

    init {
        NativeData.load()
        val encoded = direct(encodeTurnServerConfig(config))
        session = NativeData.turnNew(encoded, encoded.capacity())
        if (session == 0L) throw NativeException(NativeData.lastErrorMessage())
    }

    /**
     * Handles the [TurnInput]s encoded in [inputs], which must be a direct
     * buffer, from index 0 to its position; then the timer when it is due.
     * Returns the encoded [TurnOutput]s, valid until the next call. [nowMs]
     * comes from any monotonic clock.
     */
    fun step(nowMs: Double, inputs: ByteBuffer): ByteBuffer {
        require(inputs.isDirect) { "inputs must be a direct buffer" }
        return outputs(NativeData.turnStep(open(), nowMs, inputs, inputs.position(), out))
    }

    /** [step] for a few inputs, encoded here. */
    fun step(nowMs: Double, vararg inputs: TurnInput): List<TurnOutput> {
        val outputs = step(nowMs, encode(inputs))
        return generateSequence { TurnOutput.read(outputs) }.toList()
    }

    /** When to call [step] again even without an input, on the clock of `nowMs`. */
    val nextTimeoutMs: Double?
        get() {
            val at = NativeData.turnNextTimeout(open())
            if (at < 0) throw NativeException(NativeData.lastErrorMessage())
            return at.takeIf { it.isFinite() }
        }

    override fun close() {
        if (session == 0L) return
        check(NativeData.turnFree(session))
        session = 0
    }

    private fun open(): Long {
        check(session != 0L) { "the session is closed" }
        return session
    }

    private fun outputs(result: Long): ByteBuffer {
        var size = check(result)
        if (size > out.capacity()) {
            // Nothing was copied; the outputs wait in the session.
            out = ByteBuffer.allocateDirect(Math.toIntExact(size))
            size = check(NativeData.turnTake(open(), out))
        }
        return out.duplicate().apply {
            clear()
            limit(size.toInt())
        }
    }

    private fun check(result: Long): Long {
        if (result < 0) throw NativeException(NativeData.lastErrorMessage())
        return result
    }
}

private fun direct(bytes: ByteArray): ByteBuffer = ByteBuffer.allocateDirect(bytes.size).put(bytes)

private fun encode(inputs: Array<out TurnInput>): ByteBuffer {
    var buffer = ByteBuffer.allocateDirect(4096)
    while (true) {
        try {
            inputs.forEach { it.write(buffer) }
            return buffer
        } catch (_: BufferOverflowException) {
            buffer = ByteBuffer.allocateDirect(buffer.capacity() * 2)
        }
    }
}
