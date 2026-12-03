# R8 rules for the Tiller release build.
#
# The app parses the wire as loose `JsonObject` (see state/Protocol.kt) rather
# than @Serializable data classes, and uses no reflection, so the usual
# serialization keep-set is not needed. What is left is the network stack and
# the entry point.

# ---------------------------------------------------------------- entry point
-keep class online.luchik.helm.MainActivity { *; }

# The private car host is instantiated by Android Auto through its SDK bridge.
-keep class online.luchik.helm.car.** { *; }
-keep class com.google.android.apps.auto.sdk.** { *; }
-keep class com.google.android.gms.car.** { *; }

# ------------------------------------------------------------ ktor / coroutines
# Ktor mutates these through atomic field updaters; renaming breaks them.
-keepclassmembers class io.ktor.** { volatile <fields>; }
-keep class io.ktor.client.engine.okhttp.OkHttpEngineContainer { *; }
-dontwarn io.ktor.**
-dontwarn kotlinx.coroutines.**
-dontwarn org.slf4j.**

# ------------------------------------------------------------------- okhttp
# OkHttp names this class in a string and loads its resource by name.
-keepnames class okhttp3.internal.publicsuffix.PublicSuffixDatabase
-dontwarn okhttp3.**
-dontwarn okio.**
# Optional TLS providers OkHttp probes for and tolerates missing.
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**

# ------------------------------------------------------------------- compose
# AGSL shader sources are plain strings, and RuntimeShader is resolved by the
# platform, so no shader-specific keeps are required. Compose ships its own
# consumer rules; nothing extra belongs here.

# WebRTC (io.github.webrtc-sdk): libjingle_peerconnection_so resolves org.webrtc
# classes and methods by name over JNI. Renaming or stripping any of them aborts
# the process the moment a voice call starts (SIGABRT "java_class == null",
# 2026-09-19, release 29830103). Keep the whole package as shipped.
-keep class org.webrtc.** { *; }
-keepclassmembers class org.webrtc.** { *; }
-dontwarn org.webrtc.**
# WebRTC 150 bootstraps its JNI through Chromium's jni_zero helpers (org.jni_zero.JniInit
# and friends), resolved by name from JNI_OnLoad. Stripping them is the actual cause of
# the "java_class == null in GetStaticMethodID" abort on the first voice call.
-keep class org.jni_zero.** { *; }
-keepclassmembers class org.jni_zero.** { *; }
-dontwarn org.jni_zero.**
