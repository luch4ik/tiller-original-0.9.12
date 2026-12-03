package online.luchik.helm

import kotlin.test.*

class AssistantConversationTest {
    @Test fun scopeAndModelChangesDoNotReuseThread() {
        val context = AssistantConversation("owner", "credential", "model", "hermes-voice")
        assertTrue(context.matches("owner", "credential", "model"))
        assertFalse(context.matches("gf", "credential", "model"))
        assertFalse(context.matches("owner", "new-credential", "model"))
        assertFalse(context.matches("owner", "credential", "new-model"))
        assertFalse(context.copy(thread = "claude-x").matches("owner", "credential", "model"))
    }
}
