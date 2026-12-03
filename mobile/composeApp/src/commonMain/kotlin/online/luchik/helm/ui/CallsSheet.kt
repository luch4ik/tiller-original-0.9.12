package online.luchik.helm.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import androidx.compose.runtime.rememberCoroutineScope
import online.luchik.helm.state.HelmSession
import online.luchik.helm.state.ago
import online.luchik.helm.state.long
import online.luchik.helm.state.nowMs
import online.luchik.helm.state.str
import online.luchik.helm.ui.fx.backdropFill

/**
 * Calls: every recording the phone holds (auto-listed, contact parsed from
 * the filename) and the helm's memory of past analyses. Tapping a recording
 * runs the whole chain: transcribe → contact + prior-call memory → pinned
 * proxy thread. Tapping a history row reopens its thread.
 */
@Composable
fun CallsScreen(session: HelmSession, onOpened: () -> Unit, onMenu: () -> Unit) {
    val scope = rememberCoroutineScope()
    var filter by remember { mutableStateOf("All") }
    LaunchedEffect(Unit) { session.loadCalls() }

    Column(Modifier.fillMaxSize().backdropFill().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().statusBarsPadding().padding(horizontal = 8.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            TopBarButton(Glyph.Menu, "Open threads", onMenu)
            Text(tr("Calls"), Modifier.weight(1f).padding(start = 8.dp), color = Palette.Text, fontFamily = Fonts.sans(), fontSize = 18.sp, fontWeight = FontWeight.Normal)
            TopBarButton(Glyph.Plus, "Import call recording") {
                online.luchik.helm.Media.pickAudio { file -> if (file != null) session.reflectCall(file, onOpened = onOpened) }
            }
        }
        Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(
                onClick = { session.reflectAllRecordings() },
                enabled = session.recordings != null && session.callError == null &&
                    session.reflecting == null && session.pendingCallRecordings().isNotEmpty(),
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                shape = RoundedCornerShape(14.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = Palette.Text, contentColor = Palette.Canvas,
                    disabledContainerColor = Palette.High, disabledContentColor = Palette.TextFaint,
                ),
            ) {
                Text(tr("Analyze all existing calls"), fontSize = 14.sp, fontWeight = FontWeight.Medium)
            }
            Text(session.reflectionBatchSummary ?: session.reflecting ?: when {
                session.recordings == null -> "Reading phone recordings…"
                session.callError != null -> "Load call history before initialization"
                session.recordings.orEmpty().isEmpty() -> "Grant audio access or import recordings with +"
                session.pendingCallRecordings().isEmpty() -> "All visible recordings already have a reflection"
                else -> "${session.pendingCallRecordings().size} pending · review before uploading"
            },
                color = Palette.TextFaint, fontSize = 12.sp, lineHeight = 17.sp,
                modifier = Modifier.padding(horizontal = 4.dp))
        }
        // Today's recordings + SMS to the helm as one digest, off the main
        // thread and without the per-call consent flow: the schedule's worker.
        Column(Modifier.fillMaxWidth().padding(horizontal = 8.dp)) { DigestRunRow("Digest today now") }
        Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp)
            .background(Palette.Surface, RoundedCornerShape(24.dp)).padding(3.dp)) {
            listOf("All", "Reflections", "Pending").forEach { label ->
                Column(Modifier.weight(1f).semantics { selected = filter == label; role = Role.Tab }
                    .pressable { filter = label }
                    .background(if (filter == label) Palette.LiveWash else androidx.compose.ui.graphics.Color.Transparent, RoundedCornerShape(22.dp))
                    .heightIn(min = 44.dp).padding(vertical = 12.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(tr(label), color = if (filter == label) Palette.Text else Palette.TextFaint, fontSize = 13.sp)
                }
            }
        }
        LazyColumn(Modifier.fillMaxWidth().weight(1f).padding(horizontal = 12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            session.callError?.let { message -> item {
                Text(message, color = Palette.Text, fontSize = 13.sp, modifier = Modifier.padding(12.dp))
                SheetRow("Retry loading calls") { session.loadCalls() }
            } }
            item {
                val stt = session.sttModel.ifBlank { "default" }
                val preset = session.reflectConfig?.presets
                    ?.firstOrNull { it.id == session.reflectPreset }?.label
                    ?: session.reflectPreset
                Text(
                    session.reflecting ?: "$preset · $stt · Change in settings",
                    color = Palette.TextGhost,
                    fontSize = 11.5.sp,
                    lineHeight = 17.sp,
                    fontFamily = Fonts.sans(),
                    modifier = Modifier
                        .padding(horizontal = 12.dp, vertical = 4.dp)
                        .let { if (session.reflecting != null) it.shimmer() else it },
                )
            }

            if (filter != "Reflections") {
            item { SheetLabel("recordings") }
            item {
                val recs = if (filter == "Pending" && session.recordings != null) session.pendingCallRecordings() else session.recordings
                when {
                    recs == null -> Text(
                        "reading the phone…",
                        color = Palette.TextGhost, fontSize = 12.sp,
                        modifier = Modifier.padding(12.dp).shimmer(),
                    )
                    recs.isEmpty() -> Column(Modifier.padding(horizontal = 12.dp)) {
                        Text(
                            if (filter == "Pending") "No recordings without a reflection thread." else "No recordings visible. Import a file using +, or grant audio access and reopen.",
                            color = Palette.TextGhost, fontSize = 12.sp,
                        )
                        Spacer(Modifier.size(6.dp))
                        SheetRow(
                            title = tr("pick a file instead"),
                            sub = tr("system picker fallback"),
                        ) {
                            if (session.reflecting == null) {
                                online.luchik.helm.Media.pickAudio { picked ->
                                    if (picked != null) session.reflectCall(picked) { onOpened() }
                                }
                            }
                        }
                    }
                    else -> Column(
                        Modifier.fillMaxWidth(),
                    ) {
                        recs.forEachIndexed { index, rec ->
                            if (index > 0) HairlineDivider()
                            val minutes = rec.durationMs / 60000
                            val seconds = rec.durationMs % 60000 / 1000
                            SheetRow(
                                title = rec.contact,
                                sub = "${ago(rec.addedAt, nowMs())} · ${minutes}m${seconds.toString().padStart(2, '0')}s",
                                trail = {
                                    Text(
                                        "Analyze ›",
                                        modifier = Modifier.background(Palette.High, RoundedCornerShape(8.dp))
                                            .padding(horizontal = 10.dp, vertical = 7.dp),
                                        color = Palette.Text,
                                        fontSize = 12.sp,
                                        fontFamily = Fonts.sans(),
                                        fontWeight = FontWeight.Normal,
                                    )
                                },
                            ) {
                                if (session.reflecting == null) {
                                    session.reflectRecording(rec) { onOpened() }
                                }
                            }
                        }
                    }
                }
            }
            }

            if (filter != "Pending") {
            item { SheetLabel("reflections") }
            if (session.callRows.isEmpty()) {
                item {
                    Text(
                        "no reflections saved yet",
                        color = Palette.TextGhost, fontSize = 12.sp,
                        modifier = Modifier.padding(12.dp),
                    )
                }
            } else {
                items(session.callRows.size, key = { session.callRows[it].str("id") ?: it }) { index ->
                    if (index > 0) HairlineDivider()
                    val row = session.callRows[index]
                    val threadId = row.str("threadId")
                    SheetRow(
                        title = row.str("contact") ?: "unknown",
                        sub = "${ago((row.long("ts") ?: 0L) / 1000, nowMs())} · ${row.str("preset") ?: "full"}" +
                            if (threadId != null) "" else " · no thread",
                    ) {
                        if (threadId != null) {
                            scope.launch { session.openThread(threadId) }
                            onOpened()
                        }
                    }
                }
            }
            }
            item { Spacer(Modifier.heightIn(min = 16.dp).size(16.dp)) }
        }
    }
}

/** Consent belongs to the shared session so every import entry point uses it. */
@Composable
fun CallConsentSheet(session: HelmSession) {
    val label = session.callConsentLabel ?: return
    TillerSheet(tr("Call reflection"), session::cancelCallConsent) {
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(label, color = Palette.Text, fontSize = 18.sp, fontWeight = FontWeight.Normal)
            Text(tr("The audio will be sent to your helm and its selected transcription service. The transcript will be sent to the configured reflection model."), color = Palette.TextFaint, fontSize = 13.sp)
            Text(tr("A transcript excerpt is saved in call history and may be used as context for future reflections with this contact."), color = Palette.TextFaint, fontSize = 13.sp)
            Button(onClick = { session.confirmCallConsent() },
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                colors = ButtonDefaults.buttonColors(containerColor = Palette.Text, contentColor = Palette.Canvas)) {
                Text(tr("I have permission · Analyze"))
            }
            SheetRow(tr("Cancel"), sub = tr("No audio will be uploaded")) { session.cancelCallConsent() }
        }
    }
}
