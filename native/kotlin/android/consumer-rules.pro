# Found by name from native code: the JNI functions, and JNA with its UniFFI users.
-keep class werift.NativeData { *; }
-keep class werift.ffi.** { *; }
-keep class com.sun.jna.** { *; }
-dontwarn java.awt.**
