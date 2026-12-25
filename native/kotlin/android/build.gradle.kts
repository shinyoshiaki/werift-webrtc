plugins {
    id("com.android.library")
    kotlin("android")
}

val nativeBuild = rootDir.resolve("../build")

android {
    namespace = "werift"
    compileSdk = 36
    ndkVersion = "27.1.12297006"
    defaultConfig {
        minSdk = 29
        consumerProguardFiles("consumer-rules.pro")
    }
    sourceSets["main"].apply {
        kotlin.srcDirs("../src/main/kotlin", nativeBuild.resolve("uniffi/kotlin"))
        // arm64-v8a/libwerift_ffi.so, stripped when it is packaged.
        jniLibs.srcDir(nativeBuild.resolve("jni/android"))
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin { jvmToolchain(17) }

base { archivesName = "werift-android" }

dependencies {
    api("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    implementation("net.java.dev.jna:jna:5.19.1@aar")
}
