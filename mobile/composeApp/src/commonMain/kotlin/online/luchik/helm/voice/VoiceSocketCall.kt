package online.luchik.helm.voice

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import online.luchik.helm.VoicePresentation
import online.luchik.helm.net.HelmClient

/**
 * The bridge lanes' entry point, next to `RealtimeVoice`'s WebRTC one.
 *
 * It lives in commonMain rather than behind an `expect` because nothing about it
 * is platform-specific: the socket, the protocol, the tool loop and the captions
 * are all shared, and only [VoiceAudio] is per-platform. That is also why it is
 * a plain object and not part of `RealtimeVoice` — that one is an `expect object`,
 * and a singleton expect cannot hold a `HelmClient`, which this needs for the
 * workspace round trip and the receipts.
 */
object VoiceSocketCall {
    /**
     * Ending a call has to outlive the screen that started it: the thread's
     * spoken parts are handed back over HTTP after teardown, and the caller's own
     * scope is routinely cancelled by then.
     */
    private val lifetime = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var session: VoiceSocketSession? = null

    fun start(client: HelmClient, link: String, model: String, language: String, threadId: String?, callScope: CoroutineScope) {
        val ticket = parseRealtimeLink(link).ticket
        if (ticket == null) {
            // A missing ticket is not an empty one: the helm reads that as a
            // refusal, so say what actually happened instead of failing to connect.
            VoicePresentation.end("Voice link was incomplete. Open voice again.")
            return
        }
        end()
        lateinit var created: VoiceSocketSession
        created = VoiceSocketSession(client, createVoiceAudio(), ownsPresentation = { session === created })
        session = created
        callScope.launch(Dispatchers.Main.immediate) {
            if (session !== created) return@launch
            try {
                created.start(ticket, model, language, threadId, this)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (session === created) {
                    session = null
                    VoicePresentation.end("Voice could not start. Check microphone access and try again.")
                }
            }
        }
    }

    fun end() {
        val current = session ?: return
        // Stop native capture synchronously, before a replacement call starts.
        // Only the bounded network receipt is allowed to finish in the background.
        lifetime.launch(start = CoroutineStart.UNDISPATCHED) { current.end() }
        if (session === current) session = null
    }

    fun toggleMute() { session?.toggleMute() }

    fun interrupt() { session?.interrupt() }
}
