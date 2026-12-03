package online.luchik.helm

/** Installed build identity, for the self-update check. */
expect fun appVersionCode(): Long
expect fun appVersionName(): String
expect fun appPlatform(): String

/**
 * The update channel this build belongs to (state/AppUpdates.kt): `auto` for an
 * Android Auto build (`-PtillerAndroidAuto=true`, which also carries the manifest
 * marker scripts/publish-native.sh reads), `phone` for everything else.
 */
expect fun appChannel(): String

/** Hand a URL to the system (browser / package installer). */
expect fun openUrl(url: String)
