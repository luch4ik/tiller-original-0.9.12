package online.luchik.helm.state

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import online.luchik.helm.Storage
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Picking another model inside a Hermes chat silently opened a blank chat and wiped the half-typed
 * message: the helm answered `thread/model/set` with "does not support", and the phone bumped the
 * conversation on every model change.
 */
class HermesRepinTest {
    private val qwen = ModelChoice("tiller-proxy::dashscope/qwen-3.8-flash", "Qwen 3.8 Flash", "hermes")

    private inline fun <T> withCleanPrefs(block: () -> T): T {
        val saved = listOf("threadId", "model", MODEL_CHOSEN_KEY).associateWith { Storage.get(it) }
        Storage.put("model", "")
        try {
            return block()
        } finally {
            saved.forEach { (key, value) -> Storage.put(key, value.orEmpty()) }
        }
    }

    @Test fun onlyAnotherEngineOrProviderLeavesTheConversation() {
        assertTrue(canRepinThread("hermes-1", qwen))
        assertTrue(canRepinThread("hermes-1", null))
        assertFalse(canRepinThread("hermes-1", ModelChoice("claude-code", "Claude", "claude")))
        assertFalse(canRepinThread("codex-1", qwen))
        assertFalse(canRepinThread(null, qwen))
    }

    @Test fun anotherHermesModelIsPinnedInPlaceAndTheConversationStays() = runBlocking {
        LoopbackHelm { _, method, _ ->
            when (method) {
                "thread/model/set" -> 200 to """{"result":{"threadId":"hermes-chat","model":"${qwen.id}","modelPinned":true,"provider":"hermes","routeLabel":"Hermes · qwen-3.8-flash"}}"""
                else -> 200 to """{"result":{}}"""
            }
        }.use { helm ->
            withCleanPrefs {
                val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
                try {
                    val session = HelmSession(helm.client, scope)
                    session.chat.resetTo("hermes-chat", null)
                    val before = session.conversation
                    session.pickModel(qwen)
                    assertEquals(before, session.conversation, "same conversation: the draft and scroll stay")
                    assertEquals("hermes-chat", session.chat.threadId)
                    assertEquals(qwen, session.model)
                    repeat(300) { if (session.chat.routeLabel != "Hermes · qwen-3.8-flash") delay(10) }
                    assertEquals("Hermes · qwen-3.8-flash", session.chat.routeLabel)
                    val call = helm.calls("thread/model/set").single()
                    assertEquals("hermes-chat", call.params.str("threadId"))
                    assertEquals(qwen.id, call.params.str("model"))
                    // Back to the helm default: the alias unpins (null), still in place.
                    session.pickModel(ModelChoice("hermes-agent", "Hermes", "hermes"))
                    repeat(300) { if (helm.calls("thread/model/set").size < 2) delay(10) }
                    assertNull(helm.calls("thread/model/set")[1].params.str("model"))
                    assertEquals(before, session.conversation)
                } finally {
                    scope.cancel()
                }
            }
        }
    }

    @Test fun anOlderHelmStillGetsAFreshChatForTheRouteItCannotRepin() = runBlocking {
        LoopbackHelm { _, method, _ ->
            when (method) {
                "thread/model/set" -> 400 to """{"error":"The hermes engine does not support thread/model/set.","code":"unsupported","retryable":false}"""
                else -> 200 to """{"result":{}}"""
            }
        }.use { helm ->
            withCleanPrefs {
                val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
                try {
                    val session = HelmSession(helm.client, scope)
                    session.chat.resetTo("hermes-chat", null)
                    val before = session.conversation
                    session.pickModel(qwen)
                    repeat(300) { if (session.conversation == before) delay(10) }
                    assertEquals(before + 1, session.conversation)
                    assertNull(session.chat.threadId)
                    assertEquals(qwen, session.model)
                } finally {
                    scope.cancel()
                }
            }
        }
    }

    @Test fun aRefusedPinKeepsTheOldRouteAndSaysWhy() = runBlocking {
        LoopbackHelm { _, method, _ ->
            when (method) {
                "thread/model/set" -> 400 to """{"error":"Invalid Hermes model","code":"invalid","retryable":false}"""
                else -> 200 to """{"result":{}}"""
            }
        }.use { helm ->
            withCleanPrefs {
                val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
                try {
                    val session = HelmSession(helm.client, scope)
                    session.chat.resetTo("hermes-chat", null)
                    val before = session.conversation
                    session.pickModel(qwen)
                    repeat(300) { if (session.chat.notice == null) delay(10) }
                    assertNotNull(session.chat.notice)
                    assertNull(session.model, "the picker follows the helm, which kept the old route")
                    assertEquals(before, session.conversation)
                    assertEquals("hermes-chat", session.chat.threadId)
                } finally {
                    scope.cancel()
                }
            }
        }
    }

    @Test fun aModelTheThreadTakesPerTurnChangesNothingElse() = withCleanPrefs {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val session = HelmSession(online.luchik.helm.net.HelmClient(io.ktor.client.HttpClient(io.ktor.client.engine.okhttp.OkHttp), "http://127.0.0.1:9", "test"), scope)
            session.pickModel(ModelChoice("gpt-5.6", "GPT-5.6", null))
            session.chat.resetTo("codex-thread-1", "/work")
            val before = session.conversation
            session.pickModel(ModelChoice("gpt-5.5", "GPT-5.5", null))
            assertEquals(before, session.conversation, "a per-turn model is no new conversation: the draft stays")
            assertEquals("codex-thread-1", session.chat.threadId)
            // Another engine does leave it.
            session.pickModel(ModelChoice("claude-code", "Claude", "claude"))
            assertEquals(before + 1, session.conversation)
            assertNull(session.chat.threadId)
        } finally {
            scope.cancel()
        }
    }
}
