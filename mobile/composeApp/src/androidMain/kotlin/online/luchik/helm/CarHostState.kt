package online.luchik.helm

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import online.luchik.helm.voice.VoiceAudio

internal interface CarAudio : VoiceAudio {
    fun capture(rateHz: Int, onPcm: (ByteArray) -> Unit)
}

/** Phone code must not tear down a voice session owned by the visible car host. */
internal object CarHostState {
    private data class Host(val owner: Any, val audio: () -> CarAudio)
    @Volatile private var host: Host? = null
    val active: Boolean get() = host != null
    fun isOwner(owner: Any): Boolean = host?.owner === owner
    fun attach(owner: Any, audio: () -> CarAudio) { host = Host(owner, audio) }
    fun detach(owner: Any): Boolean {
        if (!isOwner(owner)) return false
        host = null
        return true
    }
    /** Drop any host unconditionally — the car service is going away (its process may outlive it). */
    fun clear() { host = null }
    fun createAudio(): CarAudio? = host?.audio?.invoke()
}

/**
 * Which Android surfaces show Tiller right now. The phone activity and the Android Auto host
 * report separately (between their onStart and onStop): each one's HelmSession streams only
 * while its own surface is up, and [VoicePresentation.foreground] is "either of them". The car
 * host used to set foreground on resume and never clear it, so after Android Auto disconnected a
 * backgrounded phone session kept its event stream and 2.5 s terminal poll running for good.
 * Main thread only (lifecycle callbacks).
 */
internal object HostSurfaces {
    private val phoneState = MutableStateFlow(false)
    private val carState = MutableStateFlow(false)
    val phone: StateFlow<Boolean> = phoneState.asStateFlow()
    val car: StateFlow<Boolean> = carState.asStateFlow()

    fun phoneVisible(visible: Boolean) { phoneState.value = visible; publish() }
    fun carVisible(visible: Boolean) { carState.value = visible; publish() }

    private fun publish() { VoicePresentation.foreground.value = phoneState.value || carState.value }
}
