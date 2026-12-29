// A minimal STUN / TURN client for the tests and the benchmark (SHA-256
// long-term credentials). The sockets are IPv4; peers may be IPv6.
package werift

import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.nio.ByteBuffer
import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import werift.ffi.TurnCredential
import werift.ffi.TurnServerAddresses
import werift.ffi.TurnServerConfig
import werift.ffi.WorkerPoolConfig

const val BINDING = 0x0001
const val ALLOCATE = 0x0003
const val REFRESH = 0x0004
const val CREATE_PERMISSION = 0x0008
const val CHANNEL_BIND = 0x0009
const val SUCCESS = 0x0100
const val ERROR = 0x0110
const val DATA_INDICATION = 0x0017
private const val SEND_INDICATION = 0x0016
private const val COOKIE = 0x2112a442

private const val USERNAME = 0x0006
private const val CHANNEL_NUMBER = 0x000c
private const val XOR_PEER_ADDRESS = 0x0012
private const val DATA = 0x0013
private const val REALM = 0x0014
private const val NONCE = 0x0015
private const val XOR_RELAYED_ADDRESS = 0x0016
private const val REQUESTED_TRANSPORT = 0x0019
private const val MESSAGE_INTEGRITY_SHA256 = 0x001c
private const val PASSWORD_ALGORITHM = 0x001d
private const val XOR_MAPPED_ADDRESS = 0x0020
const val PASSWORD_ALGORITHMS = 0x8002

val testConfig = TurnServerConfig("werift", listOf(TurnCredential("user", "password")))

/** Native threads for the servers of all tests. */
const val MAX_WORKERS = 2u

/** Used by every test that starts a server, so the limit is set before the first one. */
val loopback: TurnServerAddresses = run {
    configureWorkerPool(WorkerPoolConfig(maxWorkers = MAX_WORKERS, maxReplacements = 0u))
    TurnServerAddresses(listen = "127.0.0.1:0", relayIp = "127.0.0.1")
}

fun parseAddress(text: String): InetSocketAddress =
    InetSocketAddress(InetAddress.getByName(text.substringBeforeLast(':')), text.substringAfterLast(':').toInt())

fun messageType(message: ByteArray): Int = ByteBuffer.wrap(message).short.toInt() and 0xffff

fun attribute(message: ByteArray, wanted: Int): ByteArray =
    attributeOrNull(message, wanted) ?: error("attribute 0x${wanted.toString(16)} not found")

fun attributeOrNull(message: ByteArray, wanted: Int): ByteArray? {
    val rest = ByteBuffer.wrap(message, 20, message.size - 20)
    while (rest.remaining() >= 4) {
        val type = rest.short.toInt() and 0xffff
        val value = ByteArray(rest.short.toInt() and 0xffff)
        rest.get(value)
        if (type == wanted) return value
        rest.position(rest.position() + (-value.size and 3))
    }
    return null
}

private val transactionId = ByteArray(12) { 7 }

private fun xorAddress(address: InetSocketAddress): ByteArray {
    val ip = address.address.address
    val mask = ByteBuffer.allocate(16).putInt(COOKIE).put(transactionId).array()
    return ByteBuffer.allocate(4 + ip.size)
        .putShort(if (ip.size == 4) 1 else 2)
        .putShort((address.port xor (COOKIE ushr 16)).toShort())
        .put(ByteArray(ip.size) { (ip[it].toInt() xor mask[it].toInt()).toByte() })
        .array()
}

private fun readXorAddress(value: ByteArray): InetSocketAddress {
    val input = ByteBuffer.wrap(value, 2, 6)
    val port = (input.short.toInt() and 0xffff) xor (COOKIE ushr 16)
    val ip = ByteBuffer.allocate(4).putInt(input.int xor COOKIE).array()
    return InetSocketAddress(InetAddress.getByAddress(ip), port)
}

fun mappedAddress(message: ByteArray) = readXorAddress(attribute(message, XOR_MAPPED_ADDRESS))

fun relayedAddress(message: ByteArray) = readXorAddress(attribute(message, XOR_RELAYED_ADDRESS))

fun indicationData(message: ByteArray) = attribute(message, DATA)

private class Builder(type: Int) {
    private val out = ByteBuffer.allocate(2048).putShort(type.toShort()).putShort(0).putInt(COOKIE).put(transactionId)

    fun put(type: Int, value: ByteArray): Builder {
        out.putShort(type.toShort()).putShort(value.size.toShort()).put(value).put(ByteArray(-value.size and 3))
        return this
    }

    fun bytes(extraLength: Int = 0): ByteArray {
        out.putShort(2, (out.position() - 20 + extraLength).toShort())
        return out.array().copyOf(out.position())
    }

    fun signed(key: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(key, "HmacSHA256")) }
        return put(MESSAGE_INTEGRITY_SHA256, mac.doFinal(bytes(4 + 32))).bytes()
    }
}

fun bindingRequest(): ByteArray = Builder(BINDING).bytes()

fun firstAllocate(): ByteArray = Builder(ALLOCATE).put(REQUESTED_TRANSPORT, byteArrayOf(17, 0, 0, 0)).bytes()

fun sendIndication(peer: InetSocketAddress, data: ByteArray): ByteArray =
    Builder(SEND_INDICATION).put(XOR_PEER_ADDRESS, xorAddress(peer)).put(DATA, data).bytes()

fun channelData(channel: Int, data: ByteArray): ByteArray =
    ByteBuffer.allocate(4 + data.size).putShort(channel.toShort()).putShort(data.size.toShort()).put(data).array()

/** Builds authenticated requests from the 401 response of the first Allocate. */
class Credentials(challenge: ByteArray) {
    private val nonce = attribute(challenge, NONCE)
    private val algorithms = attribute(challenge, PASSWORD_ALGORITHMS)
    private val key = MessageDigest.getInstance("SHA-256").digest("user:werift:password".toByteArray())

    private fun request(method: Int, vararg attributes: Pair<Int, ByteArray>): ByteArray {
        val builder = Builder(method)
        for ((type, value) in attributes) builder.put(type, value)
        return builder
            .put(USERNAME, "user".toByteArray())
            .put(REALM, "werift".toByteArray())
            .put(NONCE, nonce)
            .put(PASSWORD_ALGORITHMS, algorithms)
            .put(PASSWORD_ALGORITHM, byteArrayOf(0, 2, 0, 0))
            .signed(key)
    }

    fun allocate() = request(ALLOCATE, REQUESTED_TRANSPORT to byteArrayOf(17, 0, 0, 0))

    fun createPermission(peer: InetSocketAddress) = request(CREATE_PERMISSION, XOR_PEER_ADDRESS to xorAddress(peer))

    fun channelBind(channel: Int, peer: InetSocketAddress) = request(
        CHANNEL_BIND,
        CHANNEL_NUMBER to ByteBuffer.allocate(4).putShort(channel.toShort()).array(),
        XOR_PEER_ADDRESS to xorAddress(peer),
    )
}

/** A client on a real UDP socket. */
class UdpClient(serverAddress: String) : AutoCloseable {
    private val server = parseAddress(serverAddress)
    val socket = DatagramSocket(0, InetAddress.getByName("127.0.0.1")).apply { soTimeout = 5000 }

    fun send(message: ByteArray) = socket.send(DatagramPacket(message, message.size, server))

    fun exchange(message: ByteArray): ByteArray {
        send(message)
        return socket.receiveBytes().first
    }

    fun allocate(): Pair<Credentials, ByteArray> {
        val credentials = Credentials(exchange(firstAllocate()))
        return credentials to exchange(credentials.allocate())
    }

    override fun close() = socket.close()
}

fun DatagramSocket.receiveBytes(): Pair<ByteArray, InetSocketAddress> {
    val packet = DatagramPacket(ByteArray(2048), 2048)
    receive(packet)
    return packet.data.copyOf(packet.length) to packet.socketAddress as InetSocketAddress
}
