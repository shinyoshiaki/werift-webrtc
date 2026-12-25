package werift

import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.nio.ByteBuffer
import kotlin.concurrent.thread
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull

private val clientAddress = Address("192.0.2.10", 50000)
private val peerAddress = InetSocketAddress("198.51.100.20", 40000)

fun fromClient(message: ByteArray, client: Address = clientAddress) =
    TurnInput.ClientData(Transport.UDP, client, ByteBuffer.wrap(message))

private fun ByteBuffer.toArray() = ByteArray(remaining()).also { duplicate().get(it) }

private fun TurnSession.exchange(message: ByteArray, client: Address = clientAddress): ByteArray =
    assertIs<TurnOutput.SendClient>(step(0.0, fromClient(message, client)).first()).data.toArray()

/** Allocates with a channel to the peer and returns the relay ID. */
fun TurnSession.allocate(client: Address = clientAddress, peer: InetSocketAddress = peerAddress): String {
    val credentials = Credentials(exchange(firstAllocate(), client))
    val bind = assertIs<TurnOutput.BindRelay>(step(0.0, fromClient(credentials.allocate(), client)).first())
    val bound = TurnInput.RelayBound(bind.allocationId, bind.relayId, Address("203.0.113.1", 49152))
    assertIs<TurnOutput.SendClient>(step(0.0, bound).first())
    exchange(credentials.channelBind(0x4000, peer), client)
    return bind.relayId
}

private const val ALLOCATE_INPUT = 1

/** A client (port) and what it sends: a Binding, an Allocate or a byte to ignore. */
private typealias Step = Pair<Int, Int>

private fun message(step: Step, credentials: Credentials) = TurnInput.ClientData(
    Transport.UDP,
    Address("192.0.2.10", 1000 + step.first),
    ByteBuffer.wrap(
        when (step.second) {
            0 -> bindingRequest()
            ALLOCATE_INPUT -> credentials.allocate()
            else -> byteArrayOf(9)
        },
    ),
)

/** Without what differs between two sessions: nonces, signatures and IDs. */
private fun normalize(output: TurnOutput) = when (output) {
    is TurnOutput.SendClient -> "send ${output.address.port} ${messageType(output.data.toArray())}"
    is TurnOutput.BindRelay -> "BindRelay"
    else -> output.toString()
}

/** `null` is a byte that is no input: the batch fails there. */
private fun TurnSession.runBatches(batches: List<List<Step?>>): List<String> {
    val credentials = Credentials(exchange(firstAllocate()))
    val inputs = ByteBuffer.allocateDirect(1 shl 16)
    val outputs = mutableListOf<String>()
    fun drain(encoded: ByteBuffer) {
        outputs += generateSequence { TurnOutput.read(encoded) }.map(::normalize)
    }
    for (batch in batches) {
        inputs.clear()
        for (step in batch) if (step == null) inputs.put(99.toByte()) else message(step, credentials).write(inputs)
        runCatching { drain(step(0.0, inputs)) }
    }
    // The outputs before a failure wait for the next call.
    drain(step(0.0, ByteBuffer.allocateDirect(0)))
    return outputs
}

private fun TurnSession.runOneByOne(batches: List<List<Step?>>): List<String> {
    val credentials = Credentials(exchange(firstAllocate()))
    return batches.flatMap { batch ->
        batch.takeWhile { it != null }.flatMap { step(0.0, message(it!!, credentials)).map(::normalize) }
    }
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
            // Assert: 2 方向の中継と、無視の理由が順に返る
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

    /** JVM の hostAddress は IPv6 を縮めずに書くが そのまま渡せる */
    @Test
    fun ipv6AddressesOfTheJvmAreFound() {
        val loopback = InetAddress.getByName("::1")
        DatagramSocket(0, loopback).use { relay ->
            DatagramSocket(0, loopback).use { peer ->
                TurnSession(testConfig).use { session ->
                    // Arrange: IPv6 の client が、実際の socket の peer に channel を作る
                    val client = Address(loopback.hostAddress, 50000)
                    val relayId = session.allocate(client, InetSocketAddress(loopback, peer.localPort))
                    peer.send(DatagramPacket(byteArrayOf(4, 5), 2, relay.localSocketAddress))
                    relay.soTimeout = 5000
                    val packet = DatagramPacket(ByteArray(100), 100)
                    relay.receive(packet)
                    // Act: 受け取った packet を、送信元の hostAddress のまま渡す
                    val from = Address(packet.address.hostAddress, packet.port)
                    val data = ByteBuffer.wrap(packet.data, 0, packet.length)
                    val outputs = session.step(1.0, TurnInput.RelayPacket(relayId, from, data))
                    // Assert: channel に合って client に届き、宛先は縮めた表記になる
                    assertEquals("0:0:0:0:0:0:0:1", from.ip)
                    val expected = ByteBuffer.wrap(channelData(0x4000, byteArrayOf(4, 5)))
                    assertEquals(
                        listOf<TurnOutput>(TurnOutput.SendClient(Transport.UDP, Address("::1", 50000), expected)),
                        outputs,
                    )
                }
            }
        }
    }

    /** interface 名の zone は どの文字を含んでいても無視する */
    @Test
    fun anyZoneIsIgnored() {
        TurnSession(testConfig).use { session ->
            // Arrange: Android の interface 名が付いた IPv6 の client が Allocate を要求する
            val client = Address("2001:db8::2%rmnet_data0", 50000)
            val credentials = Credentials(session.exchange(firstAllocate(), client))
            val requested = session.step(0.0, fromClient(credentials.allocate(), client))
            val bind = assertIs<TurnOutput.BindRelay>(requested.single())
            // Act: relay のアドレスも zone を付けたまま知らせる
            val relay = Address("2001:db8::1%rmnet_data0", 49152)
            val outputs = session.step(0.0, TurnInput.RelayBound(bind.allocationId, bind.relayId, relay))
            // Assert: Allocate の成功の応答（0x0103）が、zone のない client のアドレスに返る
            val response = assertIs<TurnOutput.SendClient>(outputs.single())
            assertEquals(Address("2001:db8::2", 50000), response.address)
            assertEquals(0x0103, messageType(response.data.toArray()))
        }
    }

    /** 出力が buffer に入らなければ広げて受け取る */
    @Test
    fun outputsLargerThanTheBuffer() {
        // Arrange
        TurnSession(testConfig, outputCapacity = 16).use { session ->
            // Act: 出力が buffer を超える件数を 1 回で渡す
            val outputs = session.step(0.0, *Array(100) { fromClient(bindingRequest()) })
            // Assert: 全件の応答が返る
            assertEquals(100, outputs.filterIsInstance<TurnOutput.SendClient>().size)
        }
    }

    /** 壊れた入力を含む batch でも失敗の前の出力は 1 件ずつ渡した場合と同じ */
    @Test
    fun batchesGiveWhatSingleInputsGive() {
        val first = System.getenv("WERIFT_NATIVE_BATCH_SEED")?.toLong() ?: 1L
        val seeds = System.getenv("WERIFT_NATIVE_BATCH_SEEDS")?.toLong() ?: 100L
        for (seed in first until first + seeds) {
            val what = "seed $seed (replay: WERIFT_NATIVE_BATCH_SEED=$seed WERIFT_NATIVE_BATCH_SEEDS=1)"
            // Arrange: 有効な入力と壊れた入力(null)を混ぜて、ランダムな位置で区切る
            val random = Random(seed)
            val batches = List(1 + random.nextInt(4)) {
                List(random.nextInt(8)) { if (random.nextInt(6) == 0) null else random.nextInt(3) to random.nextInt(3) }
            }
            // Act: 同じ入力を、まとめた場合と 1 件ずつの場合で渡す
            val together = TurnSession(testConfig).use { session -> session.runBatches(batches) }
            val single = TurnSession(testConfig).use { session -> session.runOneByOne(batches) }
            // Assert: 失敗の前の出力が失われず、bindRelay は client ごとに 1 回だけ届く
            assertEquals(single, together, what)
            val allocated = batches.flatMap { batch -> batch.takeWhile { it != null }.filterNotNull() }
                .filter { it.second == ALLOCATE_INPUT }.map { it.first }.toSet()
            assertEquals(allocated.size, together.count { it == "BindRelay" }, what)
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
        // Act / Assert: 負の時刻の入力（System.nanoTime() は負にもなる）
        assertFailsWith<NativeException> { session.step(-1.0, fromClient(bindingRequest())) }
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
