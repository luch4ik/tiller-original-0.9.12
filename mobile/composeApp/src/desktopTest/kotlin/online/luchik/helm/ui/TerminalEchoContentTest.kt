package online.luchik.helm.ui

import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import online.luchik.helm.state.terminalEchoContent
import kotlin.test.Test
import kotlin.test.assertEquals

/** The optimistic terminal echo shows attached images at once (owner 2026-09-20: files to live sessions). */
class TerminalEchoContentTest {
    @Test
    fun textOnlyIsOnePart() {
        val parts = terminalEchoContent("hello", emptyList())
        assertEquals(1, parts.size)
        assertEquals("text", parts[0].jsonObject["type"]!!.jsonPrimitive.content)
    }

    @Test
    fun imagesFollowTheTextAsLocalImageParts() {
        val parts = terminalEchoContent("look", listOf("/u/a.jpg", "/u/b.png"))
        assertEquals(3, parts.size)
        assertEquals("localImage", parts[1].jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals("/u/b.png", parts[2].jsonObject["path"]!!.jsonPrimitive.content)
    }
}
