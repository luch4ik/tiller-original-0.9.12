package online.luchik.helm.assistant

import android.app.KeyguardManager
import android.content.Context
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import online.luchik.helm.*
import online.luchik.helm.net.HelmClient
import online.luchik.helm.state.str
import java.util.UUID

internal object WakeRequest {
    private var conversation: AssistantConversation? = null
    fun clearConversation() { conversation = null }
    suspend fun run(context: Context, update: (String) -> Unit) {
        fun locked() = context.getSystemService(KeyguardManager::class.java).isDeviceLocked
        val base = Storage.get("url"); val token = Storage.get("token")
        // The pairing, not the bearer: a daily session renewal is not a workspace change.
        val pairing = online.luchik.helm.state.Pairing.id()
        if (base == null || token == null) {
            AssistantPlatform.speak("Open Tiller and connect your workspace first.", "en"); return
        }
        val http = HttpClient(OkHttp)
        try {
            val client = HelmClient(http, base, token)
            fun currentWorkspace() = Storage.get("url") == base && online.luchik.helm.state.Pairing.id() == pairing
            AssistantPlatform.speak("Yes?", "en")
            check(!locked() && currentWorkspace())
            update("Listening for request · sent after a pause")
            val pcm = WakeAudio.capture(15_000, endpoint = true)
            if (pcm.isEmpty() || locked() || !currentWorkspace()) { pcm.fill(0); return }
            val wav = WakeAudio.wav(pcm); pcm.fill(0)
            val text = try { client.transcribe(wav, "assistant.wav", language = Storage.get("voice.language")?.takeUnless { it == "auto" }) } finally { wav.fill(0) }
            check(!locked() && currentWorkspace())
            if (text.isBlank()) return
            update("Workspace answering · open chat for approvals")
            val reply = answer(client, text, base, token) { !locked() && currentWorkspace() }
            // Acoustic matching is not authentication. Never speak private output while locked.
            if (!locked() && currentWorkspace()) coroutineScope {
                val speaking = launch { AssistantPlatform.speak(reply, speechLanguage(reply, Storage.get("voice.language") ?: "auto")) }
                try {
                    while (speaking.isActive) {
                        if (locked() || !currentWorkspace()) { speaking.cancel(); AssistantPlatform.stopSpeaking(); break }
                        delay(100)
                    }
                } finally { speaking.cancelAndJoin() }
            }
        } finally { http.close() }
    }
    private suspend fun answer(client: HelmClient, text: String, base: String, token: String, unlocked: () -> Boolean): String {
        val model = runCatching { Json.parseToJsonElement(Storage.get("model") ?: "{}").jsonObject }.getOrNull()
        val selected = if (model?.str("provider") == "hermes") model.str("id") ?: "hermes-agent" else "hermes-agent"
        val existing = conversation?.takeIf { it.matches(base, token, selected) }
        val threadId = existing?.thread ?: (client.startThread(buildJsonObject {
            put("engine", "hermes")
            if (selected != "hermes-agent") put("model", selected)
        }) ?: error("No workspace thread")).id.also {
            client.renameThread(it, "Voice assistant")
            conversation = AssistantConversation(base, token, selected, it)
        }
        val before = client.resumeThread(threadId) ?: error("Voice conversation unavailable. Restart listening to create another.")
        val previousTurns = (before["turns"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonObject)?.str("id") }.toSet()
        check((before["turns"] as? JsonArray).orEmpty().none { (it as? JsonObject)?.str("status") in listOf("inProgress", "running") }) { "Voice conversation is still answering. Check Tiller." }
        check(unlocked())
        client.startTurn(threadId, UUID.randomUUID().toString(), buildJsonArray {
            add(buildJsonObject { put("type", "text"); put("text", text) })
        }, buildJsonObject {})
        return withTimeout(120_000) {
            var reply: String? = null
            while (reply == null) {
                delay(1200)
                if (client.pendingApprovals().any { it.toString().contains(threadId) } || client.pendingClarifies().any { it.str("threadId") == threadId })
                    return@withTimeout "Open Tiller to answer the clarification or approval request."
                val turns = client.resumeThread(threadId)?.get("turns") as? JsonArray ?: continue
                val turn = turns.lastOrNull() as? JsonObject ?: continue
                if (turn.str("id") in previousTurns) continue // never replay the previous answer
                if (turn.str("status") in listOf("failed", "interrupted")) error("Workspace request failed")
                if (turn.str("status") == "completed") {
                    reply = (turn["items"] as? JsonArray)?.mapNotNull { it as? JsonObject }
                        ?.lastOrNull { it.str("type") == "agentMessage" }?.str("text") ?: "Check the conversation in Tiller."
                }
            }
            reply
        }
    }
}
