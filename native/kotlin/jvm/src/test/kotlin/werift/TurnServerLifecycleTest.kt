package werift

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import werift.ffi.TurnServerEvent

private fun env(name: String, default: Long) = System.getenv(name)?.toLong() ?: default

/**
 * Any order of calls on a [TurnServer], from several threads and from its event
 * collector. Replay with `WERIFT_NATIVE_LIFECYCLE_SEED=N
 * WERIFT_NATIVE_LIFECYCLE_SEEDS=1`.
 */
class TurnServerLifecycleTest {
    /** close は何度呼んでも例外にならず block の戻り値も失われない */
    @Test
    fun closedServerAcceptsFurtherCalls() = runBlocking {
        // Arrange
        lateinit var closed: TurnServer
        // Act: block の中で閉じ、withTurnServer がもう一度閉じる
        val result = withTurnServer(testConfig, loopback) { server ->
            closed = server
            server.networkChanged()
            server.close()
            42
        }
        // Assert: 戻り値が返り、閉じた後の呼び出しも例外にならない
        assertEquals(42, result)
        closed.close()
        closed.stop()
        closed.networkChanged()
        assertEquals(1uL, closed.stats().networkChanges)
    }

    /** collector がその場で停止を待ってもデッドロックしない */
    @Test
    fun collectorMayBlockOnStop() = runBlocking {
        // Arrange: Stopped を待つまで、collector の thread を塞いで停止する
        val server = TurnServer.start(testConfig, loopback)
        val finished = CountDownLatch(1)
        val collector = launch(Dispatchers.Unconfined, CoroutineStart.UNDISPATCHED) {
            server.events.collect {
                runBlocking { server.stop() }
                finished.countDown()
            }
        }
        // Act: 別の thread から止め、最後のイベントで collector も停止を呼ぶ
        thread(isDaemon = true) { server.close() }
        // Assert: どちらも戻り、Flow が終わる
        assertTrue(finished.await(20, TimeUnit.SECONDS), "stop did not return")
        withTimeout(20_000) { collector.join() }
    }

    /** どの順で呼んでも全ての呼び出しが戻り Stopped は 1 回で最後に届く */
    @Test
    fun anyOrderOfCallsEndsTheServerOnce() = runBlocking {
        val first = env("WERIFT_NATIVE_LIFECYCLE_SEED", 1)
        for (seed in first until first + env("WERIFT_NATIVE_LIFECYCLE_SEEDS", 64)) {
            interleaving(seed)
        }
    }

    private suspend fun interleaving(seed: Long) {
        val what = "seed $seed (replay: WERIFT_NATIVE_LIFECYCLE_SEED=$seed WERIFT_NATIVE_LIFECYCLE_SEEDS=1)"
        val random = Random(seed)
        // Arrange: collector は native の thread の上で、seed で決めた操作をする
        val server = TurnServer.start(testConfig, loopback)
        val events = mutableListOf<TurnServerEvent>()
        val failure = AtomicReference<Throwable?>()
        val reaction = random.nextInt(4)
        fun call(operation: Int) = runCatching {
            when (operation) {
                0 -> server.close()
                1 -> runBlocking { server.stop() }
                2 -> server.networkChanged()
                3 -> server.stats()
                else -> Thread.yield()
            }
        }.onFailure { failure.compareAndSet(null, it) }
        kotlinx.coroutines.coroutineScope {
            val collector = launch(Dispatchers.Unconfined, CoroutineStart.UNDISPATCHED) {
                server.events.collect {
                    events += it
                    call(reaction)
                }
            }
            // Act: 複数の thread がランダムな順で呼ぶ
            val plans = List(1 + random.nextInt(4)) { List(random.nextInt(6)) { random.nextInt(5) } }
            val start = CountDownLatch(1)
            val workers = plans.map { plan ->
                thread(isDaemon = true) {
                    start.await()
                    plan.forEach { call(it) }
                }
            }
            start.countDown()
            workers.forEach { it.join(TimeUnit.SECONDS.toMillis(20)) }
            assertTrue(workers.none { it.isAlive }, "$what: a call did not return")
            call(0)
            withTimeout(20_000) { collector.join() }
        }
        // Assert: 例外はなく、Stopped はちょうど 1 回で最後に届く
        assertNull(failure.get(), "$what: ${failure.get()}")
        assertEquals(listOf(events.last()), events.filterIsInstance<TurnServerEvent.Stopped>(), what)
    }
}
