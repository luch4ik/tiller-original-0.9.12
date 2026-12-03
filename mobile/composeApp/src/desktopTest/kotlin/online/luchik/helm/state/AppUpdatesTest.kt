package online.luchik.helm.state

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.*

class AppUpdatesTest {
    @Test fun iosNeverUsesAndroidArtifactsOrPrivateHelm() {
        assertEquals(IOS_UPDATES + "latest.json", updateManifestUrl("ios", "https://gf.legacy.example.invalid"))
        assertEquals(IOS_UPDATES, updateInstallUrl("ios", "https://gf.legacy.example.invalid"))
        assertFalse(updateInstallUrl("ios", "https://gf.legacy.example.invalid")!!.endsWith(".apk"))
        assertEquals(IOS_UPDATES + "latest.json", updateManifestUrl("ios", "https://gf.legacy.example.invalid", CHANNEL_AUTO))
    }
    @Test fun androidKeepsItsOwnHelm() {
        assertEquals("https://example.com/tiller-native.json", updateManifestUrl("android", "https://example.com/"))
        assertEquals("https://example.com/tiller-native.apk", updateInstallUrl("android", "https://example.com/"))
    }
    @Test fun desktopDoesNotOfferMobilePackages() {
        assertNull(updateManifestUrl("desktop", "https://example.com"))
        assertNull(updateInstallUrl("desktop", "https://example.com"))
    }

    @Test fun androidAutoBuildsPollOnlyTheirOwnFeed() {
        assertEquals("https://example.com/tiller-native-auto.json", updateManifestUrl("android", "https://example.com/", CHANNEL_AUTO))
        assertEquals("https://example.com/tiller-native-auto.apk", updateInstallUrl("android", "https://example.com", CHANNEL_AUTO))
        assertEquals("/tiller-native-auto.apk", updateApkPath(CHANNEL_AUTO))
        assertEquals("/tiller-native.apk", updateApkPath(CHANNEL_PHONE))
        assertEquals("https://example.com/tiller-native.json", updateManifestUrl("android", "https://example.com", CHANNEL_PHONE))
    }

    @Test fun aFeedOnlyServesItsOwnChannel() {
        assertTrue(feedChannelMatches(null, CHANNEL_PHONE), "the phone feed predates the field")
        assertTrue(feedChannelMatches(CHANNEL_PHONE, CHANNEL_PHONE))
        assertTrue(feedChannelMatches(CHANNEL_AUTO, CHANNEL_AUTO))
        assertFalse(feedChannelMatches(null, CHANNEL_AUTO), "an auto install never trusts a feed without the field")
        assertFalse(feedChannelMatches(CHANNEL_PHONE, CHANNEL_AUTO), "a plain build would drop Android Auto")
        assertFalse(feedChannelMatches(CHANNEL_AUTO, CHANNEL_PHONE), "ordinary phones never get the projection SDK")
    }

    private val digest = "ab".repeat(32)
    private fun feed(vararg pairs: Pair<String, Any>) = JsonObject(pairs.associate { (key, value) ->
        key to when (value) { is Number -> JsonPrimitive(value); else -> JsonPrimitive(value.toString()) }
    })

    @Test fun autoFeedEntriesCarryEverythingAVerifiedInstallNeeds() {
        val good = feed("versionCode" to 29_935_000, "versionName" to "0.9.12", "sha256" to digest.uppercase(), "size" to 79_000_000, "channel" to "auto")
        assertEquals(NativeUpdate(29_935_000, "0.9.12", digest, 79_000_000, CHANNEL_AUTO), parseNativeUpdate(good, CHANNEL_AUTO))
        assertNull(parseNativeUpdate(good, CHANNEL_PHONE), "an auto entry is never offered to a phone build")
        assertNull(parseNativeUpdate(feed("versionCode" to 2, "versionName" to "0.9.12", "size" to 5, "channel" to "auto"), CHANNEL_AUTO), "no digest")
        assertNull(parseNativeUpdate(feed("versionCode" to 2, "versionName" to "0.9.12", "sha256" to "abc", "size" to 5, "channel" to "auto"), CHANNEL_AUTO), "bad digest")
        assertNull(parseNativeUpdate(feed("versionCode" to 2, "versionName" to "0.9.12", "sha256" to digest, "channel" to "auto"), CHANNEL_AUTO), "no size")
        assertNull(parseNativeUpdate(feed("versionCode" to 2, "versionName" to "0.9.12", "sha256" to digest, "size" to MAX_NATIVE_APK_BYTES + 1, "channel" to "auto"), CHANNEL_AUTO), "implausible size")
        assertNull(parseNativeUpdate(feed("versionCode" to "2", "versionName" to "0.9.12", "sha256" to digest, "size" to 5, "channel" to "auto"), CHANNEL_AUTO), "a string versionCode is not a number")
        assertNull(parseNativeUpdate(feed("versionCode" to 0, "versionName" to "0.9.12", "sha256" to digest, "size" to 5, "channel" to "auto"), CHANNEL_AUTO))
    }

    @Test fun androidAutoAcceptsOnlyAPlayInstallerOfRecord() {
        val pi = SYSTEM_INSTALLERS.first()
        // The record KingInstaller classic produces, and the one AA lists Tiller for.
        assertTrue(androidAutoRecordAccepted(PLAY_STORE_PACKAGE, pi))
        // A real Play install (AA reads the initiating package first).
        assertTrue(androidAutoRecordAccepted(PLAY_STORE_PACKAGE, PLAY_STORE_PACKAGE))
        // The broken records seen on 2026-11-27: a direct install, or pm install-create -i vending.
        assertFalse(androidAutoRecordAccepted(pi, pi), "packageinstaller/packageinstaller is not listed")
        assertFalse(androidAutoRecordAccepted("online.luchik.helm", pi), "self-recorded installer is not listed")
        assertFalse(androidAutoRecordAccepted(PLAY_STORE_PACKAGE, "com.android.shell"), "pm install-create -i (initiating=shell) is not listed")
        assertFalse(androidAutoRecordAccepted(null, null))
    }

    @Test fun thePublishedPhoneFeedStillParses() {
        // Exactly what the live feed served on 2026-11-28 (no channel field yet).
        val live = feed("versionCode" to 29_902_240, "versionName" to "0.9.5", "sha256" to "5460be264bd95c23c9ac0bdef525a9376c9438967d1c4d78b0de2d46bb7c58b9", "size" to 75_758_798)
        val parsed = assertNotNull(parseNativeUpdate(live, CHANNEL_PHONE))
        assertEquals(29_902_240, parsed.versionCode)
        assertEquals(CHANNEL_PHONE, parsed.channel)
        assertNull(parseNativeUpdate(live, CHANNEL_AUTO), "the plain 0.9.5 must never replace an Android Auto build")
        // An older phone feed with only the two fields keeps working for phones.
        assertNotNull(parseNativeUpdate(feed("versionCode" to 5, "versionName" to "0.9.2"), CHANNEL_PHONE))
    }
}
