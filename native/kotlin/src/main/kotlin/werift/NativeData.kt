package werift

import java.io.File
import java.nio.ByteBuffer
import java.nio.IntBuffer
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import werift.ffi.uniffiEnsureInitialized

/** JNI functions of `native/rust/ffi/src/jni.rs`. Every buffer is direct. */
internal object NativeData {
    init {
        loadLibrary()
    }

    /** Runs the initializer: loads the library for these functions and for UniFFI. */
    fun load() = Unit

    @JvmStatic external fun lastError(out: ByteBuffer): Int

    @JvmStatic external fun turnNew(config: ByteBuffer, configLength: Int): Long

    @JvmStatic
    external fun turnStep(session: Long, nowMs: Double, inputs: ByteBuffer, inputsLength: Int, out: ByteBuffer): Long

    @JvmStatic external fun turnTake(session: Long, out: ByteBuffer): Long

    @JvmStatic external fun turnNextTimeout(session: Long): Double

    @JvmStatic external fun turnFree(session: Long): Long

    @JvmStatic external fun srtpNew(profile: Int, keys: ByteBuffer, keysLength: Int): Long

    @JvmStatic
    external fun srtpProcess(
        session: Long,
        operation: Int,
        packets: ByteBuffer,
        stride: Int,
        lengths: IntBuffer,
        count: Int,
    ): Long

    @JvmStatic external fun srtpFree(session: Long): Long

    /** The result of a call, or its failure as an exception. */
    fun check(result: Long): Long {
        if (result < 0) throw NativeException(lastErrorMessage())
        return result
    }

    fun lastErrorMessage(): String {
        val out = ByteBuffer.allocateDirect(4096)
        out.limit(minOf(lastError(out), out.capacity()))
        return Charsets.UTF_8.decode(out).toString()
    }
}

/** A data session refused a call. */
class NativeException(message: String) : RuntimeException(message)

private const val LIBRARY = "werift_ffi"

private fun loadLibrary() {
    if (System.getProperty("java.vm.name") == "Dalvik") {
        System.loadLibrary(LIBRARY)
        return
    }
    val platform = com.sun.jna.Platform.RESOURCE_PREFIX
    val name = System.mapLibraryName(LIBRARY)
    val resource = checkNotNull(NativeData::class.java.getResourceAsStream("/$platform/$name")) {
        "this jar has no native library for $platform"
    }
    val file: File = File.createTempFile("werift", name)
    try {
        resource.use { Files.copy(it, file.toPath(), StandardCopyOption.REPLACE_EXISTING) }
        System.load(file.path)
        // The same file, so that UniFFI does not load a second copy.
        System.setProperty("uniffi.component.$LIBRARY.libraryOverride", file.path)
        uniffiEnsureInitialized()
    } finally {
        file.delete()
    }
}
