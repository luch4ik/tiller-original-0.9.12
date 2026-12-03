package online.luchik.helm.state

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** A model pick inside a Hermes chat opened a blank chat and wiped the half-typed message. */
class ThreadDraftsTest {
    @Test fun aDraftStaysWithTheConversationItWasTypedIn() {
        val drafts = ThreadDrafts()
        // Typing in a chat, then opening another: that one starts empty…
        assertEquals("", drafts.switch("hermes-a", "hermes-b", "half a thought"))
        assertTrue(drafts.has("hermes-a"))
        // …and coming back finds the words where they were left.
        assertEquals("half a thought", drafts.switch("hermes-b", "hermes-a", ""))
        assertEquals(0, drafts.size, "a restored draft lives in the composer again, not twice")
        // A fresh chat keeps its own draft under the empty key; blank text is no draft.
        assertEquals("", drafts.switch(null, "hermes-a", "new chat words"))
        assertEquals("new chat words", drafts.switch("hermes-a", null, "   "))
        assertFalse(drafts.has("hermes-a"))
    }

    @Test fun theOldestDraftGoesFirstPastTheCap() {
        val drafts = ThreadDrafts(cap = 3)
        listOf("hermes-1", "hermes-2", "hermes-3", "hermes-4").forEach { drafts.switch(it, "hermes-x", "draft $it") }
        assertEquals(3, drafts.size)
        assertFalse(drafts.has("hermes-1"))
        assertEquals("draft hermes-4", drafts.switch("hermes-x", "hermes-4", ""))
    }
}
