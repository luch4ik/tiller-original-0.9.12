package online.luchik.helm

import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/** The phone-side rules that keep another app from turning an action shortcut into a gate. */
class ActionSecurityTest {
    private fun hmac(secret: String): (ByteArray) -> ByteArray = { data ->
        Mac.getInstance("HmacSHA256").run { init(SecretKeySpec(secret.toByteArray(), "HmacSHA256")); doFinal(data) }
    }

    @Test
    fun aShortcutProofRunsOnlyTheActionItWasMadeFor() {
        val install = hmac("install-secret-of-this-phone")
        val lightsOff = ShortcutProof.of(install, "lights.all.off")
        assertEquals(ShortcutProof.LENGTH, lightsOff.length)
        assertTrue(Regex("^[0-9a-f]+$").matches(lightsOff))
        assertTrue(ShortcutProof.matches(install, "lights.all.off", lightsOff))
        // The attack: a "lights off" pick handed to Tasker (or any app that asked the picker) re-aimed at the gate.
        assertFalse(ShortcutProof.matches(install, "gate.btzet", lightsOff))
        assertNotEquals(lightsOff, ShortcutProof.of(install, "gate.btzet"))
        // Another install's proof, a truncated or padded proof, and invalid ids are all refused.
        assertFalse(ShortcutProof.matches(hmac("another-phone"), "lights.all.off", lightsOff))
        assertFalse(ShortcutProof.matches(install, "lights.all.off", lightsOff.dropLast(1)))
        assertFalse(ShortcutProof.matches(install, "lights.all.off", lightsOff + "0"))
        assertFalse(ShortcutProof.matches(install, "lights.all.off", null))
        assertFalse(ShortcutProof.matches(install, null, lightsOff))
        assertFalse(ShortcutProof.matches(install, "../gate", ShortcutProof.of(install, "../gate")))
        // Stable for the same secret and id: published shortcuts keep working across launches.
        assertEquals(lightsOff, ShortcutProof.of(hmac("install-secret-of-this-phone"), "lights.all.off"))
    }

    @Test
    fun runsFromOutsideTheAppAlwaysReportAnUnattendedSource() {
        // Same list as the helm's UNATTENDED_SOURCES (server/src/actions.ts): only these get the unattended near-home rule.
        assertEquals(setOf("shortcut", "routine", "tile", "broadcast", "tasker", "macrodroid", "automation"), UNATTENDED_SOURCES)
        assertEquals("shortcut", unattendedSource("app", "shortcut"), "an intent claiming an in-app tap is not believed")
        assertEquals("broadcast", unattendedSource("App ", "broadcast"))
        assertEquals("tasker", unattendedSource(" Tasker", "broadcast"))
        assertEquals("routine", unattendedSource("routine", "shortcut"))
        assertEquals("tile", unattendedSource(null, "tile"))
        assertEquals("shortcut", unattendedSource("../x", "shortcut"))
        kotlin.test.assertFailsWith<IllegalArgumentException> { unattendedSource("tasker", "app") }
    }

    @Test
    fun theLegacyPickerThatAnyAppMayLaunchNeverOffersAGate() {
        val all = ROUTINE_SHORTCUTS.map { (id, label) ->
            ActionInfo(id, label, kind = "", group = "", icon = "", needsConfirm = true, available = true, reason = null, permitted = true)
        } + ActionInfo("gate.auto", "Gate by time", "gate", "Gates", "gate", true, true, null, true)
        val offered = legacyPickerChoices(all).map { it.id }
        assertTrue(offered.none { it.startsWith("gate.") })
        assertEquals(ROUTINE_SHORTCUTS.map { it.first }.filterNot { it.startsWith("gate.") }, offered, "everything else stays, in order")
    }
}
