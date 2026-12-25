plugins {
    kotlin("jvm")
    `java-library`
}

val nativeBuild = rootDir.resolve("../build")

kotlin {
    jvmToolchain(17)
    sourceSets["main"].kotlin.srcDirs("../src/main/kotlin", nativeBuild.resolve("uniffi/kotlin"))
}
// linux-x86-64/libwerift_ffi.so, the resource path JNA searches as well.
sourceSets["main"].resources.srcDir(nativeBuild.resolve("jni/jvm"))

dependencies {
    api("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.11.0")
    implementation("net.java.dev.jna:jna:5.19.1")
    testImplementation(kotlin("test"))
}

tasks.jar { archiveBaseName = "werift-jvm" }

tasks.test {
    useJUnitPlatform()
    // The native library is an input Gradle does not see change otherwise.
    outputs.upToDateWhen { false }
    testLogging {
        events("passed", "failed", "skipped")
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
    }
}

tasks.register<JavaExec>("bench") {
    description = "Prints the time per relayed packet through JNI."
    classpath = sourceSets["test"].runtimeClasspath
    mainClass = "werift.BenchKt"
}
