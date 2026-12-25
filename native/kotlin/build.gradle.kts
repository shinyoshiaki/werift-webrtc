// The sources in src/main/kotlin and the UniFFI output are shared by both
// projects; `tools/native/bindings.mjs` builds the native libraries first.
plugins {
    kotlin("jvm") version "2.4.21" apply false
    kotlin("android") version "2.4.21" apply false
    id("com.android.library") version "8.13.2" apply false
}

allprojects {
    group = "werift"
    version = "0.0.0"
    // Inside native/build, which is not committed.
    layout.buildDirectory = rootDir.resolve("../build/kotlin/${project.name}")
}
