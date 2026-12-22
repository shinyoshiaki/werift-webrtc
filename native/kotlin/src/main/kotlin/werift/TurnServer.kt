package werift

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.withContext
import werift.ffi.TurnServerAddresses
import werift.ffi.TurnServerConfig
import werift.ffi.TurnServerEvent
import werift.ffi.TurnServerListener
import werift.ffi.TurnServerStats
import werift.ffi.UdpTurnServer

/** A TURN / STUN server on UDP. The sockets and the protocol run on a native thread. */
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

    fun stats(): TurnServerStats = server.stats()

    /** Tells the native side that the device changed networks. */
    fun networkChanged() = server.networkChanged()

    /** Ends the native thread and closes its sockets, even when cancelled. */
    suspend fun stop() = withContext(NonCancellable + Dispatchers.IO) { server.stop() }

    /** [stop] for callers that may block shortly; also frees the native object. */
    override fun close() {
        server.stop()
        server.close()
    }

    companion object {
        private const val EVENT_CAPACITY = 1024

        /** Opens the socket and starts the server. Cancelling leaves nothing running. */
        suspend fun start(config: TurnServerConfig, addresses: TurnServerAddresses): TurnServer {
            val channel = Channel<TurnServerEvent>(EVENT_CAPACITY, BufferOverflow.DROP_OLDEST)
            val listener = object : TurnServerListener {
                override fun onEvent(event: TurnServerEvent) {
                    channel.trySend(event)
                    if (event is TurnServerEvent.Stopped) channel.close()
                }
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
                throw error
            }
        }
    }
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
