package online.luchik.helm.state

import kotlinx.coroutines.flow.MutableStateFlow

/**
 * Requests that arrive from outside the Compose tree — a notification tap
 * naming a thread. The platform activity posts here; App.kt consumes and
 * clears it once a session exists to open the thread in.
 */
object DeepLink {
    val pendingAssistant = MutableStateFlow<String?>(null)
    fun assistantUrl(url: String) {
        when (url.lowercase().trimEnd('/')) {
            "tiller://voice" -> pendingAssistant.value = "voice"
            "tiller://music" -> pendingAssistant.value = "music"
            "tiller://assistant" -> pendingAssistant.value = "assistant"
            "tiller://home" -> pendingAssistant.value = "home"
            "tiller://gate" -> pendingAssistant.value = "gate"
            "tiller://curtains" -> pendingAssistant.value = "curtains"
            "tiller://ac" -> pendingAssistant.value = "ac"
        }
    }
    val pendingThread = MutableStateFlow<String?>(null)

    /**
     * A screen the assistant asked the app to open (its `open_ui` tool, relayed by
     * the helm as `tiller/uiOpen`). The id makes a repeat request of the same
     * screen observable again — a plain value comparison would swallow it.
     */
    data class UiRequest(val surface: String, val action: String, val id: Long)

    val pendingUi = MutableStateFlow<UiRequest?>(null)

    private var uiCounter = 0L

    /** Called from the session's event loop, consumed by the Compose tree. */
    fun requestUi(surface: String, action: String) {
        uiCounter += 1
        pendingUi.value = UiRequest(surface, action, uiCounter)
    }
}
