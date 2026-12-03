package online.luchik.helm

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ActionsTest {
    private val android = "http://schemas.android.com/apk/res/android"

    @Test
    fun catalogRowsParseAndBadIdsAreDropped() {
        val body = Json.parseToJsonElement("""
            {"actions":[
              {"id":"gate.btzet","label":"Main gate","kind":"gate","group":"Gates","icon":"gate","needsConfirm":true,"available":true,"reason":null,"permitted":true},
              {"id":"light.kitchen.off","label":"Kitchen light off","kind":"light","group":"Lights","icon":"light-off","needsConfirm":false,"available":false,"reason":"Device offline","permitted":true},
              {"id":"../etc","label":"bad"},
              {"label":"no id"}
            ]}
        """.trimIndent()).jsonObject
        val rows = parseActions(body)
        assertEquals(listOf("gate.btzet", "light.kitchen.off"), rows.map { it.id })
        assertTrue(rows[0].needsConfirm && rows[0].available && rows[0].permitted)
        assertFalse(rows[1].available)
        assertEquals("Device offline", rows[1].reason)
        assertEquals(emptyList(), parseActions(Json.parseToJsonElement("{}").jsonObject))
    }

    @Test
    fun fixedRoutineShortcutsFitTheLauncherLimitWithRoomForExtras() {
        val ids = ROUTINE_SHORTCUTS.map { it.first }
        assertEquals(ids.toSet().size, ids.size, "unique")
        ids.forEach { assertTrue(ACTION_ID.matches(it), it) }
        assertEquals(listOf("gate.btzet", "gate.shlomi", "lights.all.off", "lights.outside.on", "lights.outside.off",
            "curtains.all.open", "curtains.all.close", "ac.off", "tv.off"), ids)
        // Android allows 15 per launcher activity: 4 assistant surfaces + these + 2 owner extras.
        assertEquals(15, 4 + ids.size + 2)
        ROUTINE_SHORTCUTS.forEach { (_, label) -> assertTrue(label.length <= 25, label) }
    }

    @Test
    fun snippetsAskForConfirmOnlyWhenTheActionNeedsIt() {
        val gate = taskerSnippet("online.luchik.helm", "gate.btzet", needsConfirm = true)
        assertTrue("Action: $TASKER_ACTION" in gate && "Extra: id:gate.btzet" in gate && "confirm:true" in gate)
        assertFalse("confirm" in taskerSnippet("online.luchik.helm", "lights.all.off", needsConfirm = false))
        val http = httpSnippet("https://helm.example/", "lights.all.off", needsConfirm = false)
        assertTrue(http.startsWith("POST https://helm.example/api/actions/lights.all.off/run"))
        assertFalse("confirm" in http)
    }
}
