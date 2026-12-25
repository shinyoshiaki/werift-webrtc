package werift

import java.nio.ByteBuffer

private const val ROUNDS = 15
private const val PACKETS = 6400

/** Time per packet (1200 bytes of payload) through JNI, one by one and 32 at a time. */
fun main() {
    benchTurn()
    benchSrtp()
}

private fun benchTurn() = TurnSession(testConfig).use { session ->
    val relayId = session.allocate()
    val payload = ByteArray(1200) { 7 }
    val cases = listOf(
        "Binding" to fromClient(bindingRequest()),
        "client -> peer" to fromClient(channelData(0x4000, payload)),
        "peer -> client" to TurnInput.RelayPacket(relayId, Address("198.51.100.20", 40000), ByteBuffer.wrap(payload)),
    )
    println("us per packet          JNI, 1 each   JNI, 32 each   with Kotlin objects, 32 each")
    for ((name, input) in cases) {
        val columns = listOf(1 to false, 32 to false, 32 to true).map { (batch, objects) ->
            val inputs = ByteBuffer.allocateDirect(64 * 1024)
            repeat(batch) { input.write(inputs) }
            median {
                repeat(PACKETS / batch) {
                    if (objects) {
                        inputs.clear()
                        repeat(batch) { input.write(inputs) }
                    }
                    val outputs = session.step(1.0, inputs)
                    while (objects) TurnOutput.read(outputs) ?: break
                }
            }
        }
        println("%-20s %13.2f %14.2f %30.2f".format(name, *columns.toTypedArray()))
    }
}

/** Protects packets and unprotects the result, so that both see valid ones. */
private fun benchSrtp() {
    println("us per packet                      JNI, 1 each   JNI, 32 each")
    val stride = 1280
    val payload = ByteArray(1200) { 7 }
    for (profile in SrtpProfile.entries) echoSession(profile).use { session ->
        var sequenceNumber = 0
        val columns = listOf(1, 32).map { batch ->
            val packets = ByteBuffer.allocateDirect(batch * stride)
            val lengths = SrtpSession.lengths(batch)
            val times = List(2 * ROUNDS) {
                val nanos = LongArray(2)
                repeat(PACKETS / batch) {
                    for (i in 0 until batch) {
                        packets.position(i * stride)
                        packets.put(rtpPacket(sequenceNumber++, payload))
                        lengths.put(i, 12 + payload.size)
                    }
                    for (operation in listOf(SrtpOperation.PROTECT_RTP, SrtpOperation.UNPROTECT_RTP)) {
                        val start = System.nanoTime()
                        check(session.process(operation, packets, stride, lengths, batch) == batch)
                        nanos[operation.ordinal] += System.nanoTime() - start
                    }
                }
                nanos
            }.drop(ROUNDS)
            List(2) { way -> times.map { it[way] / 1000.0 / PACKETS }.sorted()[ROUNDS / 2] }
        }
        for ((way, name) in listOf("protect", "unprotect").withIndex()) {
            println("%-32s %13.2f %14.2f".format("$profile $name", columns[0][way], columns[1][way]))
        }
    }
}

private fun median(round: () -> Unit): Double {
    // The first rounds run before the JIT compiler is done.
    repeat(ROUNDS) { round() }
    return List(ROUNDS) {
        val start = System.nanoTime()
        round()
        (System.nanoTime() - start) / 1000.0 / PACKETS
    }.sorted()[ROUNDS / 2]
}
