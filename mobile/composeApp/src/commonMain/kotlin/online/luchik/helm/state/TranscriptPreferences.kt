package online.luchik.helm.state

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import online.luchik.helm.Storage

private const val AGENT_WORK_KEY = "agentWorkExpanded"
private const val EXPANDED = "expanded"

/** Missing and unrecognised values deliberately keep the quieter default. */
internal fun agentWorkExpandedFromStorage(value: String?): Boolean = value == EXPANDED

/**
 * Device-persisted transcript presentation. Per-block disclosure remains local;
 * this value is only the default applied when a block first appears (or when
 * the user deliberately changes the global setting).
 */
object TranscriptPreferences {
    var agentWorkExpanded by mutableStateOf(
        agentWorkExpandedFromStorage(Storage.get(AGENT_WORK_KEY)),
    )
        private set

    fun updateAgentWorkExpanded(expanded: Boolean) {
        agentWorkExpanded = expanded
        Storage.put(AGENT_WORK_KEY, if (expanded) EXPANDED else "collapsed")
    }
}
