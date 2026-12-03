package online.luchik.helm

import online.luchik.helm.net.HelmClient
import online.luchik.helm.state.NativeUpdate

/**
 * Installs [update] for an Android Auto build: download from the helm with the
 * bearer, verify digest, package, signer and channel, then hand the verified APK
 * to the system installer in a way that keeps the install record Android Auto
 * requires (docs/ops/ANDROID-AUTO.md). [report] receives short status lines for
 * the update banner, always on the main thread and in order; the last one stays up.
 * Throws with a user-facing message when it cannot proceed.
 * Only Android implements it; the plain channel never calls it.
 */
expect suspend fun installAndroidAutoUpdate(client: HelmClient, update: NativeUpdate, report: (String) -> Unit)

/**
 * The installed package's install record as Android Auto sees it, for the
 * settings row and the car diagnostics: null when the platform has no such
 * record (desktop, iOS) or this is not an Android Auto build.
 */
expect fun androidAutoInstallRecord(): AndroidAutoInstallRecord?

/** `installingPackageName` / `initiatingPackageName` and whether Android Auto accepts them. */
data class AndroidAutoInstallRecord(val installer: String?, val initiating: String?, val accepted: Boolean)
