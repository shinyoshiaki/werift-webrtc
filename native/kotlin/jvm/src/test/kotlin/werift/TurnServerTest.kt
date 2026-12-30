package werift

import java.io.File
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import werift.ffi.PasswordAlgorithm
import werift.ffi.TurnServerEvent
import werift.ffi.WeriftException
import werift.ffi.WorkerPoolConfig

/** The server on real UDP sockets (loopback). */
class TurnServerTest {
    /** Binding と Allocate と中継 */
    @Test
    fun bindingAllocateAndRelay() = runBlocking {
        // Arrange
        val peer = DatagramSocket(0, InetAddress.getByName("127.0.0.1")).apply { soTimeout = 5000 }
        val peerAddress = peer.localSocketAddress as InetSocketAddress
        withTurnServer(testConfig, loopback) { server ->
            UdpClient(server.localAddress).use { client ->
                // Act / Assert: Binding は client の送信元を返す
                assertEquals(client.socket.localSocketAddress, mappedAddress(client.exchange(bindingRequest())))
                // Act / Assert: 認証付きの Allocate で relay が開く
                val (credentials, response) = client.allocate()
                assertEquals(ALLOCATE or SUCCESS, messageType(response))
                val relayed = relayedAddress(response)
                assertEquals("127.0.0.1:${relayed.port}", assertIs<TurnServerEvent.RelayOpened>(server.events.first()).address)
                // Act / Assert: permission の後は両方向に中継する
                assertEquals(CREATE_PERMISSION or SUCCESS, messageType(client.exchange(credentials.createPermission(peerAddress))))
                client.send(sendIndication(peerAddress, "to the peer".toByteArray()))
                val (data, from) = peer.receiveBytes()
                assertEquals("to the peer" to relayed, String(data) to from)
                peer.send(DatagramPacket("back".toByteArray(), 4, relayed))
                assertContentEquals("back".toByteArray(), indicationData(client.socket.receiveBytes().first))
                // Act / Assert: 統計と、回線の変化の通知
                server.networkChanged()
                val stats = server.stats()
                assertEquals(listOf(5uL, 1uL, 1uL, 1uL), listOf(stats.clientPacketsReceived, stats.relayPacketsReceived, stats.openRelays, stats.networkChanges))
                // Act: 停止する
                server.stop()
                // Assert: 停止のイベントで Flow が終わる
                val rest = withTimeout(5000) { server.events.toList() }
                assertEquals(null, assertIs<TurnServerEvent.Stopped>(rest.last()).error)
            }
        }
        peer.close()
    }

    /** 認証の方式を選べる */
    @Test
    fun passwordAlgorithmsAreOffered() = runBlocking {
        // Arrange: 省略、MD5 だけ、機能を使わない設定
        val md5 = byteArrayOf(0, 1, 0, 0)
        val both = byteArrayOf(0, 2, 0, 0) + md5
        for ((algorithms, expected) in listOf(null to both, listOf(PasswordAlgorithm.MD5) to md5, emptyList<PasswordAlgorithm>() to null)) {
            withTurnServer(testConfig.copy(passwordAlgorithms = algorithms), loopback) { server ->
                UdpClient(server.localAddress).use { client ->
                    // Act: 認証なしで Allocate する
                    val challenge = client.exchange(firstAllocate())
                    // Assert: 401 に、選んだ方式だけが示される
                    assertEquals(ALLOCATE or ERROR, messageType(challenge))
                    val offered = attributeOrNull(challenge, PASSWORD_ALGORITHMS)
                    assertEquals(expected?.toList(), offered?.toList())
                }
            }
        }
    }

    /** 起動の失敗は理由つきの例外になる */
    @Test
    fun failedStartReportsWhy() = runBlocking {
        // Arrange: 使用中の port
        val used = DatagramSocket(0, InetAddress.getByName("127.0.0.1"))
        val busy = loopback.copy(listen = "127.0.0.1:${used.localPort}")
        // Act / Assert: 使用中の port・不正なアドレス・client から届かない relay は、理由の違う例外になる
        assertFailsWith<WeriftException.Io> { TurnServer.start(testConfig, busy) }
        assertFailsWith<WeriftException.InvalidAddress> { TurnServer.start(testConfig, loopback.copy(relayIp = "x")) }
        assertFailsWith<WeriftException.InvalidConfig> { TurnServer.start(testConfig, loopback.copy(relayIp = "0.0.0.0")) }
        used.close()
    }

    /** 上限を超える数の server は thread を分け合う */
    @Test
    fun serversShareTheConfiguredThreads() = runBlocking {
        // Arrange: 上限を超える数の server を動かす
        val servers = List(5) { TurnServer.start(testConfig, loopback) }
        // Act / Assert: thread は上限までで、どの server も応答する
        assertEquals(MAX_WORKERS, workerPoolStats().live)
        for (server in servers) {
            UdpClient(server.localAddress).use { assertEquals(BINDING or SUCCESS, messageType(it.exchange(bindingRequest()))) }
        }
        // Act / Assert: 使い始めた後の設定は、設定のエラーになる
        assertFailsWith<WeriftException.InvalidConfig> { configureWorkerPool(WorkerPoolConfig(1u, 0u)) }
        servers.forEach { it.close() }
        assertEquals(0u, workerPoolStats().sessions)
    }

    /** 開始と停止とキャンセルを繰り返しても server と socket が残らず thread は上限以下になる */
    @Test
    fun repeatedStartStopAndCancelLeaveNothing() = runBlocking {
        // Arrange: 1 回動かして、JVM と coroutine の thread を作り終える
        withTurnServer(testConfig, loopback) { UdpClient(it.localAddress).use { client -> client.allocate() } }
        fun nativeThreads() = File("/proc/self/task").listFiles()!!.count { task ->
            runCatching { File(task, "comm").readText().startsWith("werift") }.getOrDefault(false)
        }
        fun descriptors(kind: String) = File("/proc/self/fd").listFiles()!!.count { fd ->
            runCatching { fd.toPath().let(java.nio.file.Files::readSymbolicLink).toString() }
                .getOrDefault("").contains(kind)
        }
        // Each thread keeps one epoll descriptor.
        fun otherPolls() = descriptors("eventpoll") - nativeThreads()
        val sockets = descriptors("socket:")
        val polls = otherPolls()
        repeat(100) { round ->
            when (round % 4) {
                // Act: close で止める
                0 -> TurnServer.start(testConfig, loopback).use { UdpClient(it.localAddress).use { c -> c.allocate() } }
                // Act: relay を開いたまま、動いている block をキャンセルする
                1 -> {
                    val job = launch(Dispatchers.Default) {
                        withTurnServer(testConfig, loopback) { server ->
                            UdpClient(server.localAddress).use { it.allocate() }
                            awaitCancellation()
                        }
                    }
                    delay(5)
                    job.cancelAndJoin()
                }
                // Act: 開始の途中でキャンセルする
                2 -> {
                    val job = launch(Dispatchers.Default, CoroutineStart.UNDISPATCHED) {
                        TurnServer.start(testConfig, loopback).close()
                    }
                    repeat(round % 7) { yield() }
                    job.cancelAndJoin()
                }
                // Act: block が例外で終わる
                else -> assertFailsWith<IllegalStateException> {
                    withTurnServer(testConfig, loopback) { error("block") }
                }
            }
        }
        // Assert: server と socket は残らず、thread は上限以下で使い回されている
        val stats = workerPoolStats()
        assertEquals(0u, stats.sessions)
        assertTrue(stats.created <= MAX_WORKERS, "$stats")
        assertEquals(stats.live.toInt(), nativeThreads())
        assertTrue(descriptors("socket:") <= sockets, "${descriptors("socket:")} sockets, $sockets before")
        assertTrue(otherPolls() <= polls, "${otherPolls()} polls, $polls before")
    }
}
