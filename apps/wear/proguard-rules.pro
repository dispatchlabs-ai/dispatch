# The native SDK resolves Java types and callbacks by name.
-keep class org.webrtc.** { *; }
-keep class org.jni_zero.** { @org.jni_zero.CalledByNative <methods>; }
