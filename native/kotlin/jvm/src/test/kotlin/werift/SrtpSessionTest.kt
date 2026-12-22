package werift

import java.nio.ByteBuffer
import java.nio.IntBuffer
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/** A session that receives what it sends. Test keys only. */
fun echoSession(profile: SrtpProfile): SrtpSession {
    val key = ByteArray(16) { 1 }
    val salt = ByteArray(if (profile == SrtpProfile.AEAD_AES_128_GCM) 12 else 14) { 2 }
    return SrtpSession(profile, key, salt, key, salt)
}

fun rtpPacket(sequenceNumber: Int, payload: ByteArray): ByteArray =
    ByteBuffer.allocate(12 + payload.size)
        .put(0x80.toByte()).put(96).putShort(sequenceNumber.toShort()).putInt(1).putInt(9).put(payload).array()

/** SRTP through JNI. The bytes are compared with Node.js in `rust/tests/srtp.rs`. */
class SrtpSessionTest {
    /** 複数の packet を 1 回の呼び出しで、同じ buffer の上で処理する */
    @Test
    fun aBatchReportsEachPacket() {
        for (profile in SrtpProfile.entries) echoSession(profile).use { session ->
            // Arrange
            val stride = 128
            val plain = List(3) { rtpPacket(it, ByteArray(50 + it) { 7 }) }
            val packets = ByteBuffer.allocateDirect(plain.size * stride)
            val lengths = SrtpSession.lengths(plain.size)
            plain.forEachIndexed { i, packet ->
                packets.position(i * stride)
                packets.put(packet)
                lengths.put(i, packet.size)
            }
            // Act: 保護し、1 件を壊してから戻す
            assertEquals(3, session.process(SrtpOperation.PROTECT_RTP, packets, stride, lengths, 3))
            packets.put(stride + 20, (packets.get(stride + 20) + 1).toByte())
            val succeeded = session.process(SrtpOperation.UNPROTECT_RTP, packets, stride, lengths, 3)
            // Assert: 壊した packet だけが失敗し、ほかは元に戻る
            assertEquals(2, succeeded)
            assertEquals(SrtpError.FAILED, SrtpError.of(lengths[1]))
            for (i in listOf(0, 2)) {
                val packet = ByteArray(lengths[i])
                packets.position(i * stride)
                packets.get(packet)
                assertContentEquals(plain[i], packet)
            }
        }
    }

    /** 1 件ずつの呼び出しと、再送の拒否 */
    @Test
    fun onePacketAndItsReplay() {
        echoSession(SrtpProfile.AES128_CM_HMAC_SHA1_80).use { session ->
            // Arrange
            val report = byteArrayOf(0x80.toByte(), 201.toByte(), 0, 1, 0, 0, 0, 9)
            // Act: RTCP を暗号化する
            val protected = session.process(SrtpOperation.PROTECT_RTCP, report)
            // Assert: tag の分だけ伸びて復号でき、再送は拒否される
            assertEquals(report.size + 14, protected.size)
            assertContentEquals(report, session.process(SrtpOperation.UNPROTECT_RTCP, protected))
            val replay = assertFailsWith<SrtpException> { session.process(SrtpOperation.UNPROTECT_RTCP, protected) }
            assertEquals(SrtpError.REPLAYED, replay.error)
        }
    }

    /** 不正な使い方は例外になる */
    @Test
    fun misuseThrows() {
        // Arrange
        val key = ByteArray(16)
        val session = echoSession(SrtpProfile.AEAD_AES_128_GCM)
        val packets = ByteBuffer.allocateDirect(64)
        val lengths = SrtpSession.lengths(1)
        // Act / Assert: 別の profile の salt、direct でない buffer、buffer に入らない件数
        assertFailsWith<IllegalArgumentException> {
            SrtpSession(SrtpProfile.AEAD_AES_128_GCM, key, ByteArray(14), key, ByteArray(14))
        }
        assertFailsWith<IllegalArgumentException> {
            session.process(SrtpOperation.PROTECT_RTP, packets, 64, IntBuffer.allocate(1), 1)
        }
        assertFailsWith<NativeException> { session.process(SrtpOperation.PROTECT_RTP, packets, 65, lengths, 1) }
        assertFailsWith<NativeException> { session.process(SrtpOperation.PROTECT_RTP, packets, -1, lengths, 1) }
        // Act / Assert: 別の thread と、閉じた後
        var error: Throwable? = null
        thread { error = runCatching { session.close() }.exceptionOrNull() }.join()
        assertEquals("the session belongs to another thread", error?.message)
        session.close()
        session.close()
        assertFailsWith<IllegalStateException> { session.process(SrtpOperation.PROTECT_RTP, ByteArray(12)) }
    }
}
