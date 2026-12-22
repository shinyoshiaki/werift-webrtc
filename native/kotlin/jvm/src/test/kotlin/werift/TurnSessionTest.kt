package werift

import java.net.InetSocketAddress
import java.nio.ByteBuffer
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull

private val clientAddress = Address("192.0.2.10", 50000)
private val peerAddress = InetSocketAddress("198.51.100.20", 40000)

fun fromClient(message: ByteArray) = TurnInput.ClientData(Transport.UDP, clientAddress, ByteBuffer.wrap(message))

private fun ByteBuffer.toArray() = ByteArray(remaining()).also { duplicate().get(it) }

private fun TurnSession.exchange(message: ByteArray): ByteArray =
    assertIs<TurnOutput.SendClient>(step(0.0, fromClient(message)).first()).data.toArray()

/** Allocates with a channel to the peer and returns the relay ID. */
fun TurnSession.allocate(): String {
    val credentials = Credentials(exchange(firstAllocate()))
    val bind = assertIs<TurnOutput.BindRelay>(step(0.0, fromClient(credentials.allocate())).first())
    val bound = TurnInput.RelayBound(bind.allocationId, bind.relayId, Address("203.0.113.1", 49152))
    assertIs<TurnOutput.SendClient>(step(0.0, bound).first())
    exchange(credentials.channelBind(0x4000, peerAddress))
    return bind.relayId
}

/** The protocol through JNI, without sockets. */
class TurnSessionTest {
    /** datagram を渡して出力を受け取る */
    @Test
    fun datagramsInOutputsOut() {
        TurnSession(testConfig).use { session ->
            // Arrange
            assertNull(session.nextTimeoutMs)
            val relayId = session.allocate()
            // Act: 両方向の packet を 1 回で渡す
            val outputs = session.step(
                1.0,
                fromClient(channelData(0x4000, byteArrayOf(1, 2, 3))),
                TurnInput.RelayPacket(relayId, Address("198.51.100.20", 40000), ByteBuffer.wrap(byteArrayOf(4, 5))),
                fromClient(byteArrayOf(9)),
            )
            // Assert
            assertEquals(
                listOf(
                    TurnOutput.SendRelay(relayId, Address("198.51.100.20", 40000), ByteBuffer.wrap(byteArrayOf(1, 2, 3))),
                    TurnOutput.SendClient(Transport.UDP, clientAddress, ByteBuffer.wrap(channelData(0x4000, byteArrayOf(4, 5)))),
                    TurnOutput.Ignored(TurnIgnoreReason.NON_STUN),
                ),
                outputs,
            )
            // Act: 有効期限を過ぎた時刻で、入力なしに呼ぶ
            val expired = session.step(assertNotNull(session.nextTimeoutMs) + 3_600_000)
            // Assert: timer が動いて relay が閉じる
            assertEquals(listOf<TurnOutput>(TurnOutput.CloseRelay(relayId)), expired)
        }
    }

    /** 出力が buffer に入らなければ広げて受け取る */
    @Test
    fun outputsLargerThanTheBuffer() {
        // Arrange
        TurnSession(testConfig, outputCapacity = 16).use { session ->
            // Act
            val outputs = session.step(0.0, *Array(100) { fromClient(bindingRequest()) })
            // Assert
            assertEquals(100, outputs.filterIsInstance<TurnOutput.SendClient>().size)
        }
    }

    /** 不正な使い方は例外になり session は壊れない */
    @Test
    fun misuseThrowsAndKeepsTheSession() {
        // Arrange
        val session = TurnSession(testConfig)
        val broken = ByteBuffer.allocateDirect(1).put(99.toByte())
        // Act / Assert: 壊れた入力と、direct でない buffer
        assertFailsWith<NativeException> { session.step(0.0, broken) }
        assertFailsWith<IllegalArgumentException> { session.step(0.0, ByteBuffer.allocate(1)) }
        // Act / Assert: 別の thread からの呼び出し
        var error: Throwable? = null
        thread { error = runCatching { session.close() }.exceptionOrNull() }.join()
        assertEquals("the session belongs to another thread", error?.message)
        // Act / Assert: 元の thread では使い続けられ、閉じた後は使えない
        assertEquals(1, session.step(0.0, fromClient(bindingRequest())).size)
        session.close()
        session.close()
        assertFailsWith<IllegalStateException> { session.step(0.0, fromClient(bindingRequest())) }
    }
}
