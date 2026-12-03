package online.luchik.helm.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import online.luchik.helm.state.HelmSession
import online.luchik.helm.state.SessionNamingSettings

@Composable
internal fun SessionNamingRows(session: HelmSession) {
    var settings by remember(session.client) { mutableStateOf<SessionNamingSettings?>(null) }
    var loading by remember { mutableStateOf(true) }
    var saving by remember { mutableStateOf(false) }
    var choosing by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var saveError by remember { mutableStateOf<String?>(null) }
    var failedUpdate by remember { mutableStateOf<Pair<Boolean, String>?>(null) }
    var reload by remember { mutableIntStateOf(0) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(session.client, saving, reload) {
        if (saving) return@LaunchedEffect
        delay(SHEET_SETTLE_MS)
        while (true) {
            try {
                settings = session.client.sessionNamingSettings()
                error = null
                if (settings == null) { loading = false; return@LaunchedEffect }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                error = tr("Could not load session naming settings.")
            }
            loading = false
            delay(5_000)
        }
    }

    fun save(enabled: Boolean, model: String) {
        if (saving) return
        saving = true
        error = null
        saveError = null
        failedUpdate = null
        scope.launch {
            try {
                settings = session.client.setSessionNaming(enabled, model)
                choosing = false
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (cause: Exception) {
                saveError = cause.message ?: tr("Could not save session naming settings.")
                failedUpdate = enabled to model
            } finally { saving = false }
        }
    }

    if (!loading && settings == null && error == null) return
    val current = settings
    Column {
        SettingRow(label = tr("AI session names"), switch = current?.enabled ?: false,
            enabled = current?.configured == true && !saving) {
            current?.let { save(!it.enabled, it.model) }
        }
        if (current != null) {
            SettingRow(label = tr("Naming model"), value = current.models.firstOrNull { it.id == current.model }?.label,
                disclosure = true, enabled = current.configured && !saving) { choosing = !choosing }
            if (choosing) current.models.forEach { choice ->
                SettingRow(label = choice.label, value = if (choice.id == current.model) "✓" else null, enabled = !saving) {
                    save(current.enabled, choice.id)
                }
            }
        }
        Text(tr(if (loading) "Loading…" else "Names only; running agents keep their models"),
            color = Palette.TextFaint, modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp))
        if ((current?.pending ?: 0) > 0) Text(tr("Naming live sessions…"),
            color = Palette.TextFaint, modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp))
        val failure = saveError ?: error ?: current?.error
        if (failure != null) {
            Text(failure, color = Palette.TextDim, modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp))
            SettingRow(label = tr("Retry"), enabled = !saving) {
                val retry = failedUpdate
                if (retry != null) save(retry.first, retry.second)
                else if (error == null && current != null) save(current.enabled, current.model)
                else reload++
            }
        }
    }
}
