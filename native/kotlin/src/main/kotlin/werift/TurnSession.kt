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
 * A client is known by its transport and address alone: connect at most one
 * listening socket per transport, and use a session of its own for every other
 * one. An address may be written in any form, that of `getHostAddress()`
 * included; the outputs use one form without a zone ID (see [Address]).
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
     * comes from a monotonic clock that is never negative: an input at a
     * negative time throws and is not handled. `System.nanoTime()` may be negative, so pass
     * the time since a start value: `(System.nanoTime() - start) / 1e6`.
     */
    fun step(nowMs: Double, inputs: ByteBuffer): ByteBuffer {
        require(inputs.isDirect) { "inputs must be a direct buffer" }
        return outputs(NativeData.turnStep(open(), nowMs, inputs, inputs.position(), out))
    }

    /**
     * [step] for a few inputs, encoded here. The `data` of the outputs is a view
     * of a buffer the next call overwrites: copy it to keep it longer.
     */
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
        NativeData.check(NativeData.turnFree(session))
        session = 0
    }

    private fun open(): Long {
        check(session != 0L) { "the session is closed" }
        return session
    }

    private fun outputs(result: Long): ByteBuffer {
        var size = NativeData.check(result)
        if (size > out.capacity()) {
            // Nothing was copied; the outputs wait in the session.
            out = ByteBuffer.allocateDirect(Math.toIntExact(size))
            size = NativeData.check(NativeData.turnTake(open(), out))
        }
        return out.duplicate().apply {
            clear()
            limit(size.toInt())
        }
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
