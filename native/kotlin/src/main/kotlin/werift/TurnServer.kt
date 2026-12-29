package werift

import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import werift.ffi.TurnServerAddresses
import werift.ffi.TurnServerConfig
import werift.ffi.TurnServerEvent
import werift.ffi.TurnServerListener
import werift.ffi.TurnServerStats
import werift.ffi.UdpTurnServer
import werift.ffi.WeriftException
import werift.ffi.WorkerPoolConfig
import werift.ffi.WorkerPoolStats

/**
 * A TURN / STUN server on UDP. The sockets and the protocol run on a native
 * thread, which servers share when there are more of them than
 * [configureWorkerPool] allows threads. Every member may be called from any
 * thread, also after [close].
 */
class TurnServer private constructor(
    private val server: UdpTurnServer,
    private val channel: Channel<TurnServerEvent>,
) : AutoCloseable {
    /** `ip:port` of the socket for clients. */
    val localAddress: String = server.localAddress()

    /**
     * What happened, for one collector. It completes after
     * [TurnServerEvent.Stopped]. When nobody collects, the oldest events are
     * dropped.
     */
    val events: Flow<TurnServerEvent> = channel.receiveAsFlow()

    private val released = AtomicBoolean()

    /** The counters at [close], for [stats] after it. */
    @Volatile
    private var lastStats: TurnServerStats? = null

    /** The counters since the start; after [close], those at that time. */
    fun stats(): TurnServerStats = unlessReleased { it.stats() } ?: checkNotNull(lastStats)

    /** Tells the native side that the device changed networks. Ignored after [close]. */
    fun networkChanged() {
        unlessReleased { it.networkChanged() }
    }

    /** Ends the server and closes its sockets, even when cancelled. */
    suspend fun stop(): Unit = withContext(NonCancellable + Dispatchers.IO) {
        unlessReleased { it.stop() }
    }

    /**
     * [stop] for callers that may block shortly; also frees the native object.
     * Further calls do nothing.
     */
    override fun close() {
        unlessReleased { it.stop() }
        unlessReleased { it.stats() }?.let { lastStats = it }
        if (released.compareAndSet(false, true)) server.close()
    }

    /** `null` when the native object has been freed, which refuses every call. */
    private fun <T> unlessReleased(call: (UdpTurnServer) -> T): T? =
        try {
            if (released.get()) null else call(server)
        } catch (error: IllegalStateException) {
            // Another thread freed it between the check and the call.
            if (released.get()) null else throw error
        }

    companion object {
        private const val EVENT_CAPACITY = 1024

        private fun eventChannel() = Channel<TurnServerEvent>(EVENT_CAPACITY, BufferOverflow.DROP_OLDEST)

        /** Opens the socket and starts the server. Cancelling leaves nothing running. */
        suspend fun start(config: TurnServerConfig, addresses: TurnServerAddresses): TurnServer {
            val incoming = eventChannel()
            val channel = eventChannel()
            val listener = object : TurnServerListener {
                override fun onEvent(event: TurnServerEvent) {
                    incoming.trySend(event)
                    if (event is TurnServerEvent.Stopped) incoming.close()
                }
            }
            // A collector may run where an event is sent (Dispatchers.Unconfined).
            // Send from here, so that it never runs on the native thread, which
            // it could stall or make wait for its own end.
            CoroutineScope(Dispatchers.Default).launch {
                for (event in incoming) channel.trySend(event)
                channel.close()
            }
            var started: UdpTurnServer? = null
            try {
                // A cancelled withContext drops its result, so keep it here.
                withContext(Dispatchers.IO) {
                    NativeData.load()
                    started = UdpTurnServer.start(config, addresses, listener)
                }
                return TurnServer(started!!, channel)
            } catch (error: Throwable) {
                withContext(NonCancellable + Dispatchers.IO) { started?.close() }
                incoming.close()
                throw error
            }
        }
    }
}

/**
 * Sets how many native threads the servers of this process share. Possible once,
 * before the first server starts and before [workerPoolStats]; later it throws
 * [WeriftException.InvalidConfig]. By default there are as many as the device has
 * CPUs. The threads start on demand and stay until the process ends.
 */
fun configureWorkerPool(config: WorkerPoolConfig) {
    NativeData.load()
    werift.ffi.configureWorkerPool(config)
}

/** The native threads and how many servers they run. */
fun workerPoolStats(): WorkerPoolStats {
    NativeData.load()
    return werift.ffi.workerPoolStats()
}

/** Runs [block] with a server that stops when the block returns, fails or is cancelled. */
suspend fun <T> withTurnServer(
    config: TurnServerConfig,
    addresses: TurnServerAddresses,
    block: suspend (TurnServer) -> T,
): T {
    val server = TurnServer.start(config, addresses)
    try {
        return block(server)
    } finally {
        withContext(NonCancellable + Dispatchers.IO) { server.close() }
    }
}
