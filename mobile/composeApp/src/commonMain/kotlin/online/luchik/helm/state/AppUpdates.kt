package online.luchik.helm.state

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull

// legacy.example.invalid lapsed 2026-11-17; the helm serves the same /ios/ under example.invalid.
internal const val IOS_UPDATES = "https://tiller.example.invalid/ios/"

/**
 * Android update channels (server/src/nativeFeed.ts, scripts/publish-native.sh).
 * `phone` is the plain build every ordinary install polls; `auto` is the Android
 * Auto build, polled only by Android Auto installs, so a plain build is never
 * offered to them (installing one would drop Android Auto). See
 * docs/ops/ANDROID-AUTO.md.
 */
internal const val CHANNEL_PHONE = "phone"
internal const val CHANNEL_AUTO = "auto"

private fun androidFeedBase(channel: String) = if (channel == CHANNEL_AUTO) "/tiller-native-auto" else "/tiller-native"

internal fun updateManifestUrl(platform: String, baseUrl: String, channel: String = CHANNEL_PHONE): String? = when (platform) {
    "ios" -> IOS_UPDATES + "latest.json"
    "android" -> baseUrl.trimEnd('/') + androidFeedBase(channel) + ".json"
    else -> null
}

internal fun updateInstallUrl(platform: String, baseUrl: String, channel: String = CHANNEL_PHONE): String? = when (platform) {
    // Use an HTTPS landing page: a sidestore:// link fails if SideStore is absent.
    "ios" -> IOS_UPDATES
    "android" -> baseUrl.trimEnd('/') + androidFeedBase(channel) + ".apk"
    else -> null
}

/** The helm path of the channel's APK (the in-app downloader fetches it with the bearer). */
internal fun updateApkPath(channel: String): String = androidFeedBase(channel) + ".apk"

/**
 * A feed manifest belongs to this install only when it names the same channel.
 * The phone feed predates the field, so a missing channel means phone; the auto
 * feed always carries it, so a hand-made manifest without it is never trusted.
 */
internal fun feedChannelMatches(feedChannel: String?, channel: String): Boolean = (feedChannel ?: CHANNEL_PHONE) == channel

/** Upper bound for a published APK; the current builds are ~76 MB. */
internal const val MAX_NATIVE_APK_BYTES = 300L * 1024 * 1024

/** One published Android build, as scripts/publish-native.sh writes it. */
data class NativeUpdate(
    val versionCode: Long,
    val versionName: String,
    val sha256: String,
    val size: Long,
    val channel: String,
)

private val sha256Hex = Regex("[0-9a-f]{64}")

/**
 * Strictly parsed feed entry for [channel]: null when anything a verified
 * install needs (digest, size, channel) is missing or implausible. Only the
 * Android Auto installer requires the digest and size, but checking every
 * channel the same way keeps a malformed feed from being offered at all.
 */
internal fun parseNativeUpdate(manifest: JsonObject, channel: String): NativeUpdate? {
    fun text(key: String) = (manifest[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
    fun number(key: String) = (manifest[key] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull
    val code = number("versionCode")?.takeIf { it > 0 } ?: return null
    val name = text("versionName")?.takeIf { it.isNotBlank() } ?: return null
    val feedChannel = text("channel")
    if (!feedChannelMatches(feedChannel, channel)) return null
    val sha = text("sha256")?.lowercase()?.takeIf { sha256Hex.matches(it) }
    val size = number("size")?.takeIf { it in 1..MAX_NATIVE_APK_BYTES }
    if (channel == CHANNEL_AUTO && (sha == null || size == null)) return null
    return NativeUpdate(code, name, sha.orEmpty(), size ?: 0L, feedChannel ?: CHANNEL_PHONE)
}

/** Google Play — the installer of record Android Auto 17.7+/18 requires for a projection app. */
internal const val PLAY_STORE_PACKAGE = "com.android.vending"

/** The system package installer (One UI ships Google's; AOSP ships its own). */
internal val SYSTEM_INSTALLERS = setOf("com.google.android.packageinstaller", "com.android.packageinstaller")

/**
 * Whether an install record is one Android Auto lists a projection app for. On Android 11+ AA reads
 * the *initiating* package; only when that is the system installer does it then require the
 * *installer of record* to be Google Play (Fermata discussion #846/#847). A genuine Play install
 * (initiating = Play) also passes. docs/ops/ANDROID-AUTO.md.
 */
internal fun androidAutoRecordAccepted(installer: String?, initiating: String?): Boolean =
    initiating == PLAY_STORE_PACKAGE || (initiating in SYSTEM_INSTALLERS && installer == PLAY_STORE_PACKAGE)
