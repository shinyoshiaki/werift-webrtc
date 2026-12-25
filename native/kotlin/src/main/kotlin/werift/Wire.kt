// Primitives of the byte encoding in native/schema.json. A new ByteBuffer is
// big-endian, which is the byte order of the encoding.
package werift

import java.nio.BufferOverflowException
import java.nio.BufferUnderflowException
import java.nio.ByteBuffer

/** An encoding that does not match the schema of this library. */
class WireException(message: String) : RuntimeException(message)

internal fun ByteBuffer.u8(): Int = get().toInt() and 0xff

internal fun ByteBuffer.u16(): Int = getShort().toInt() and 0xffff

internal fun ByteBuffer.length(): Int {
    val length = getInt()
    if (length < 0 || length > remaining()) throw BufferUnderflowException()
    return length
}

internal fun ByteBuffer.string(): String {
    val bytes = ByteArray(length())
    get(bytes)
    return String(bytes, Charsets.UTF_8)
}

/** A view of the bytes, not a copy. */
internal fun ByteBuffer.bytes(): ByteBuffer {
    val length = length()
    val view = slice()
    view.limit(length)
    position(position() + length)
    return view
}

internal fun ByteBuffer.u8(value: Int) {
    put(value.toByte())
}

internal fun ByteBuffer.u16(value: Int) {
    require(value in 0..0xffff) { "$value is not a 16-bit value" }
    putShort(value.toShort())
}

internal fun ByteBuffer.string(value: String) {
    val bytes = value.toByteArray(Charsets.UTF_8)
    putInt(bytes.size)
    put(bytes)
}

internal fun ByteBuffer.bytes(value: ByteBuffer) {
    if (remaining() < Int.SIZE_BYTES + value.remaining()) throw BufferOverflowException()
    putInt(value.remaining())
    put(value.duplicate())
}
