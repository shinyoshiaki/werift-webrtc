package werift

import java.nio.ByteBuffer

private const val ROUNDS = 15
private const val PACKETS = 6400

/** Time per relayed packet (1200 bytes) through JNI, one by one and 32 at a time. */
fun main() = TurnSession(testConfig).use { session ->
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

private fun median(round: () -> Unit): Double {
    // The first rounds run before the JIT compiler is done.
    repeat(ROUNDS) { round() }
    return List(ROUNDS) {
        val start = System.nanoTime()
        round()
        (System.nanoTime() - start) / 1000.0 / PACKETS
    }.sorted()[ROUNDS / 2]
}
