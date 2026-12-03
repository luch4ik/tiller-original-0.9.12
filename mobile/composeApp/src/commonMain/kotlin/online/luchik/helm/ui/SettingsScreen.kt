package online.luchik.helm.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.focusable
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import online.luchik.helm.AssistantPlatform
import online.luchik.helm.Storage
import online.luchik.helm.appPlatform
import online.luchik.helm.appVersionName
import online.luchik.helm.digest.DigestScheduler
import online.luchik.helm.digest.clockLabel
import online.luchik.helm.state.AccentColor
import online.luchik.helm.state.AppPreferences
import online.luchik.helm.state.EFFORTS
import online.luchik.helm.state.HelmSession
import online.luchik.helm.state.ModelChoice
import online.luchik.helm.state.TranscriptPreferences
import online.luchik.helm.state.compact
import online.luchik.helm.state.modeById
import online.luchik.helm.state.thousands

// ------------------------------------------------------------------- plan

/**
 * The settings sheet's information architecture, top to bottom. The most-used
 * rows (which agent, what it may do) lead; the helm's own plumbing closes.
 * `title` is the English section label; it is shown lowercase in mono and the
 * Maestro flows match the lowercase form.
 */
enum class SettingsSection(val title: String) {
    Agent("Agent"),
    Voice("Voice"),
    Calls("Calls"),
    Appearance("Appearance"),
    Data("Data & privacy"),
    Helm("Helm"),
}

/** Every row the settings sheet shows — each exactly once. One line each (owner pick 2026-09-20). */
enum class SettingsRowId {
    ModelRoute, Permissions, ThinkingEffort, ExpandAgentWork, PlainActivity, ShowLaptopSessions, SessionNaming,
    VoiceModel, SpokenLanguage, ContinueScreenOff, AssistantSetup,
    Transcription, ReflectionPreset, DailyDigest, DigestTime, IncludeSms, RunDigestNow,
    Accent, MotionEffects, Language,
    PersonalData, Automations, Actions,
    HelmHost, ContextUsed, TokenUsage, Updates, ForgetHelm,
}

data class SettingsGroup(val section: SettingsSection, val rows: List<SettingsRowId>)

/** Pure data; `SettingsSheet` renders exactly this, in this order. */
val SettingsPlan: List<SettingsGroup> = listOf(
    SettingsGroup(
        SettingsSection.Agent,
        listOf(
            SettingsRowId.ModelRoute, SettingsRowId.Permissions, SettingsRowId.ThinkingEffort,
            SettingsRowId.ExpandAgentWork, SettingsRowId.PlainActivity, SettingsRowId.ShowLaptopSessions, SettingsRowId.SessionNaming,
        ),
    ),
    SettingsGroup(
        SettingsSection.Voice,
        listOf(
            SettingsRowId.VoiceModel, SettingsRowId.SpokenLanguage, SettingsRowId.ContinueScreenOff,
            SettingsRowId.AssistantSetup,
        ),
    ),
    SettingsGroup(
        SettingsSection.Calls,
        listOf(
            SettingsRowId.Transcription, SettingsRowId.ReflectionPreset,
            SettingsRowId.DailyDigest, SettingsRowId.DigestTime, SettingsRowId.IncludeSms, SettingsRowId.RunDigestNow,
        ),
    ),
    SettingsGroup(
        SettingsSection.Appearance,
        listOf(SettingsRowId.Accent, SettingsRowId.MotionEffects, SettingsRowId.Language),
    ),
    SettingsGroup(
        SettingsSection.Data,
        listOf(SettingsRowId.PersonalData, SettingsRowId.Automations, SettingsRowId.Actions),
    ),
    SettingsGroup(
        SettingsSection.Helm,
        listOf(
            SettingsRowId.HelmHost, SettingsRowId.ContextUsed, SettingsRowId.TokenUsage,
            SettingsRowId.Updates, SettingsRowId.ForgetHelm,
        ),
    ),
)

fun sectionOf(row: SettingsRowId): SettingsSection =
    SettingsPlan.first { row in it.rows }.section

/** Device-only workers must not appear as successful no-op controls elsewhere. */
fun settingsPlanFor(platform: String): List<SettingsGroup> {
    val androidOnly = setOf(SettingsRowId.DailyDigest, SettingsRowId.DigestTime,
        SettingsRowId.IncludeSms, SettingsRowId.RunDigestNow, SettingsRowId.ContinueScreenOff)
    return SettingsPlan.map { group ->
        group.copy(rows = group.rows.filter { platform == "android" || it !in androidOnly })
    }.filter { it.rows.isNotEmpty() }
}

/** The next thinking effort after [current] in EFFORTS order (wraps); a tap on the row cycles. */
fun nextEffort(current: String): String {
    val ids = EFFORTS.map { it.first }
    val i = ids.indexOf(current)
    return ids[(i + 1).mod(ids.size)]
}

// ------------------------------------------------------------------ sheet

@Composable
fun SettingsSheet(
    session: HelmSession,
    onDismiss: () -> Unit,
    openSheet: (SheetKind) -> Unit,
    onReflected: () -> Unit = {},
) {
    val model = session.model
    val hermesDefault = session.hermesDefault
    var suggested by remember { mutableStateOf<ModelChoice?>(null) }
    // Keyed on the helm's default: a pin landing or a reset moves `suggested`.
    LaunchedEffect(hermesDefault) {
        // Both calls hit the network — `modelCatalog()` makes the helm join a
        // live ai-proxy /health probe — and both flip state that recomposes
        // this LazyColumn. Firing them at composition lands that recomposition
        // in the middle of the sheet's slide-in, which is why settings-open is
        // the heaviest transition we measure. Let the panel settle first.
        delay(SHEET_SETTLE_MS)
        suggested = session.client.modelCatalog().suggested
        session.loadReflectConfig()
    }
    val route = model ?: suggested

    // Rows that unfold a picker under themselves.
    var digestEditingTime by remember { mutableStateOf(false) }
    var accentOpen by remember { mutableStateOf(false) }

    val body: @Composable () -> Unit = {
        LazyColumn {
            settingsPlanFor(appPlatform()).forEach { group ->
                item(key = "label-" + group.section.name) { SettingsSectionLabel(group.section.title) }
                group.rows.forEach { row ->
                    item(key = row.name) {
                        when (row) {
                            SettingsRowId.ModelRoute -> SettingRow(
                                label = tr("Model"),
                                value = route?.let { routeTitle(it) } ?: tr("Loading…"),
                                disclosure = true,
                                onTap = { openSheet(SheetKind.Models) },
                            )
                            SettingsRowId.Permissions -> {
                                val mode = modeById(session.modeId)
                                SettingRow(
                                    label = tr("Permissions"),
                                    value = permissionTitle(mode.id, mode.label),
                                    // "Bypass" keeps the failure hue as a warning; everything else is greyscale.
                                    valueColor = if (mode.id == "full") Palette.Bad else Palette.TextFaint,
                                    disclosure = true,
                                    onTap = { openSheet(SheetKind.Mode) },
                                )
                            }
                            SettingsRowId.ThinkingEffort -> SettingRow(
                                label = tr("Thinking effort"),
                                value = session.effort.replaceFirstChar(Char::uppercase),
                                disclosure = true,
                                onTap = { session.pickEffort(nextEffort(session.effort)) },
                            )
                            SettingsRowId.ExpandAgentWork -> {
                                val on = TranscriptPreferences.agentWorkExpanded
                                SettingRow(label = tr("Expand agent work"), switch = on) { TranscriptPreferences.updateAgentWorkExpanded(!on) }
                            }
                            SettingsRowId.PlainActivity -> {
                                val on = AppPreferences.plainActivity
                                SettingRow(label = tr("Plain-language activity"), switch = on) { AppPreferences.updatePlainActivity(!on) }
                            }
                            SettingsRowId.ShowLaptopSessions -> {
                                val on = AppPreferences.showLaptopSessions
                                SettingRow(label = tr("Show laptop sessions"), switch = on) { session.setLaptopSessionsEnabled(!on) }
                            }
                            SettingsRowId.SessionNaming -> if (AppPreferences.showLaptopSessions) SessionNamingRows(session)

                            SettingsRowId.VoiceModel -> VoiceModelRow(session)
                            SettingsRowId.SpokenLanguage -> VoiceLanguageRow()
                            SettingsRowId.ContinueScreenOff -> VoiceBackgroundRow()
                            SettingsRowId.AssistantSetup -> SettingRow(label = tr("Assistant setup"), disclosure = true) { AssistantPlatform.openSettings() }

                            SettingsRowId.Transcription -> SettingRow(
                                label = tr("Transcription"),
                                value = session.sttModel.ifBlank { tr("helm default") },
                                mono = session.sttModel.isNotBlank(),
                                disclosure = true,
                                onTap = { session.cycleSttModel() },
                            )
                            SettingsRowId.ReflectionPreset -> SettingRow(
                                label = tr("Reflection preset"),
                                value = session.reflectConfig?.presets
                                    ?.firstOrNull { it.id == session.reflectPreset }?.label
                                    ?: session.reflectPreset,
                                disclosure = true,
                                onTap = { session.cycleReflectPreset() },
                            )
                            SettingsRowId.DailyDigest -> {
                                val on = AppPreferences.dailyDigestEnabled
                                SettingRow(label = tr("Daily digest"), switch = on) { AppPreferences.updateDailyDigest(enabled = !on) }
                            }
                            SettingsRowId.DigestTime -> DigestTimeRow(digestEditingTime) { digestEditingTime = !digestEditingTime }
                            SettingsRowId.IncludeSms -> IncludeSmsRow()
                            SettingsRowId.RunDigestNow -> DigestRunRow(tr("Run digest now"))

                            SettingsRowId.Accent -> AccentRow(accentOpen) { accentOpen = !accentOpen }
                            SettingsRowId.MotionEffects -> MotionEffectsRow()
                            SettingsRowId.Language -> {
                                val ru = AppPreferences.language == "ru"
                                SettingRow(
                                    label = tr("Language"),
                                    value = if (ru) "Русский" else "English",
                                    disclosure = true,
                                    onTap = { AppPreferences.updateLanguage(if (ru) "en" else "ru") },
                                )
                            }

                            SettingsRowId.PersonalData -> PersonalContextSettings(session.client)
                            SettingsRowId.Automations -> AutomationSettings(session.client)
                            SettingsRowId.Actions -> ActionSettings(session.client)

                            SettingsRowId.HelmHost -> SettingRow(
                                label = tr("Host"),
                                value = session.client.baseUrl.removePrefix("https://").removePrefix("http://"),
                                mono = true,
                            )
                            SettingsRowId.ContextUsed -> {
                                val usage = session.chat.usage
                                SettingRow(
                                    label = tr("Context used"),
                                    value = if (usage?.totalTokens != null && usage.contextWindow != null && usage.contextWindow > 0) {
                                        "${(usage.totalTokens * 100 / usage.contextWindow)} % of ${compact(usage.contextWindow)}"
                                    } else "—",
                                    mono = true,
                                )
                            }
                            SettingsRowId.TokenUsage -> {
                                val usage = session.chat.usage
                                SettingRow(
                                    // input · cached · output
                                    label = tr("tokens"),
                                    value = if (usage?.inputTokens != null) {
                                        "${thousands(usage.inputTokens)} · ${thousands(usage.cachedInputTokens ?: 0)} · ${thousands(usage.outputTokens ?: 0)}"
                                    } else "—",
                                    mono = true,
                                )
                            }
                            SettingsRowId.Updates -> SettingRow(
                                label = tr("Check for updates"),
                                value = session.updateStatus?.takeIf { it.isNotBlank() } ?: ("v" + appVersionName()),
                                mono = session.updateStatus.isNullOrBlank(),
                                disclosure = true,
                                onTap = { session.checkUpdates(manual = true) },
                            )
                            SettingsRowId.ForgetHelm -> SettingRow(label = tr("Forget this helm"), disclosure = true) {
                                session.forgetRequested = true
                                onDismiss()
                            }
                        }
                    }
                }
            }
            item(key = "tail") { Spacer(Modifier.height(10.dp)) }
        }
    }
    if (LocalSheetHost.current == SheetHost.Pane) {
        TillerSheet("Settings", onDismiss) { body() }
    } else {
        SettingsPage(onClose = onDismiss) { body() }
    }
}

/**
 * Settings as a page in the room, not a bottom sheet (owner 2026-09-20 19:4x): a back glyph and the
 * title on top, the rows below, and NO background of its own — the root glow that was animating
 * behind the composer keeps animating behind these rows. The back glyph keeps the "Close sheet"
 * content-desc the motion probe relies on.
 */
@Composable
private fun SettingsPage(onClose: () -> Unit, body: @Composable () -> Unit) {
    val escapeFocus = remember { androidx.compose.ui.focus.FocusRequester() }
    LaunchedEffect(Unit) { runCatching { escapeFocus.requestFocus() } }
    Column(
        Modifier
            .fillMaxSize()
            .statusBarsPadding()
            .navigationBarsPadding()
            .focusRequester(escapeFocus)
            .focusable()
            .onPreviewKeyEvent { event ->
                if (event.type == KeyEventType.KeyDown && event.key == Key.Escape) { onClose(); true } else false
            },
    ) {
        Row(
            Modifier.fillMaxWidth().padding(start = 8.dp, end = 8.dp, top = 4.dp, bottom = 4.dp).heightIn(min = 52.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                Modifier
                    .size(44.dp)
                    .semantics { contentDescription = "Close sheet" }
                    .pressable { onClose() },
                contentAlignment = Alignment.Center,
            ) {
                // The chevron, mirrored: back.
                StrokeIcon(Glyph.ChevronRight, Palette.TextDim, 15.dp, modifier = Modifier.graphicsLayer { scaleX = -1f })
            }
            Text(
                tr("Settings"),
                color = Palette.Text,
                fontFamily = Fonts.sans(),
                fontSize = 17.sp,
                lineHeight = 22.sp,
                modifier = Modifier.weight(1f).padding(start = 4.dp).semantics { heading() },
            )
        }
        Box(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 12.dp)) { body() }
    }
}

// ------------------------------------------------------------ daily digest

@Composable
private fun DigestTimeRow(editing: Boolean, onToggleEditing: () -> Unit) {
    val prefs = AppPreferences
    Column(Modifier.fillMaxWidth()) {
        SettingRow(
            label = tr("Digest time"),
            value = clockLabel(prefs.dailyDigestHour, prefs.dailyDigestMinute),
            mono = true,
            disclosure = true,
            onTap = onToggleEditing,
        )
        if (editing) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                TimeStepper(
                    Modifier.weight(1f), tr("hour"), prefs.dailyDigestHour,
                    onMinus = { prefs.updateDailyDigest(hour = (prefs.dailyDigestHour + 23) % 24) },
                    onPlus = { prefs.updateDailyDigest(hour = (prefs.dailyDigestHour + 1) % 24) },
                )
                TimeStepper(
                    Modifier.weight(1f), tr("minute"), prefs.dailyDigestMinute,
                    onMinus = { prefs.updateDailyDigest(minute = (prefs.dailyDigestMinute + 55) % 60) },
                    onPlus = { prefs.updateDailyDigest(minute = (prefs.dailyDigestMinute + 5) % 60) },
                )
            }
        }
    }
}

@Composable
private fun IncludeSmsRow() {
    val prefs = AppPreferences
    val sms = prefs.dailyDigestIncludeSms
    var declined by remember { mutableStateOf(false) }
    SettingRow(
        label = tr("Include SMS"),
        value = if (declined) tr("access declined") else null,
        switch = sms,
    ) {
        if (sms) {
            prefs.updateDigestIncludeSms(false)
            declined = false
        } else {
            // On first so the switch answers the tap; the system dialog decides whether it stays on.
            prefs.updateDigestIncludeSms(true)
            DigestScheduler.requestSmsAccess { granted ->
                if (granted) {
                    declined = false
                } else {
                    prefs.updateDigestIncludeSms(false)
                    declined = true
                }
            }
        }
    }
}

/** "−  21  +" — bare glyph buttons around a mono value, no container. */
@Composable
private fun TimeStepper(modifier: Modifier, label: String, value: Int, onMinus: () -> Unit, onPlus: () -> Unit) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        StepButton("−", onMinus)
        Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
            Text(
                if (value < 10) "0$value" else value.toString(),
                color = Palette.Text, fontFamily = Fonts.mono(), fontSize = 15.sp,
            )
            Text(label, color = Palette.TextGhost, fontFamily = Fonts.mono(), fontSize = 11.sp)
        }
        StepButton("+", onPlus)
    }
}

@Composable
private fun StepButton(glyph: String, onTap: () -> Unit) {
    Box(
        Modifier
            .size(44.dp)
            .semantics { role = Role.Button }
            .pressable { onTap() },
        contentAlignment = Alignment.Center,
    ) {
        Text(glyph, color = Palette.TextDim, fontFamily = Fonts.sans(), fontSize = 18.sp)
    }
}

// ------------------------------------------------------------- appearance

/**
 * One line — "Accent · Lavender ›" — that unfolds the six swatches under itself. The selected
 * swatch wears a ring in its own colour (the live accent) and a brighter label. Labels stay
 * visible: 16-accent taps them by name and reads `checked` off the cell.
 */
@Composable
private fun AccentRow(open: Boolean, onToggle: () -> Unit) {
    val current = AppPreferences.accent
    Column(Modifier.fillMaxWidth()) {
        SettingRow(label = tr("Accent"), value = tr(current.label), disclosure = true, onTap = onToggle)
        if (open) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp).padding(bottom = 6.dp)) {
                AccentColor.entries.forEach { accent ->
                    val isSelected = current == accent
                    Column(
                        Modifier
                            .weight(1f)
                            .heightIn(min = 56.dp)
                            .semantics(mergeDescendants = true) {
                                role = Role.RadioButton
                                selected = isSelected
                            }
                            .pressable { AppPreferences.updateAccent(accent) }
                            .padding(vertical = 4.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Box(
                            Modifier
                                .size(32.dp)
                                .then(if (isSelected) Modifier.border(1.5.dp, Palette.Accent, CircleShape) else Modifier),
                            contentAlignment = Alignment.Center,
                        ) {
                            Box(Modifier.size(24.dp).background(Color(accent.argb), CircleShape))
                        }
                        Text(
                            tr(accent.label),
                            color = if (isSelected) Palette.Text else Palette.TextFaint,
                            fontFamily = Fonts.sans(),
                            fontSize = 11.5.sp,
                            lineHeight = 14.sp,
                            textAlign = TextAlign.Center,
                            maxLines = 2,
                            modifier = Modifier.padding(top = 3.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MotionEffectsRow() {
    var effectsOn by remember { mutableStateOf(Storage.get("reduceFx") != "on") }
    var effectsPreview by remember { mutableIntStateOf(0) }
    // remember, not a bare call: on Android this is a Settings.Global.getFloat
    // — a ContentResolver round-trip — and it sat on the recomposition path of
    // a LazyColumn item. MainActivity.onResume keeps the value honest.
    val systemReduced = remember { systemReduceMotion() }
    RippleReveal(
        trigger = effectsPreview,
        modifier = Modifier.fillMaxWidth(),
        origin = Offset(0.86f, 0.5f),
        spec = RippleSpec.Row,
    ) {
        SettingRow(
            label = tr("Motion & effects"),
            value = if (systemReduced) tr("reduced by Android") else null,
            switch = effectsOn && !systemReduced,
            enabled = !systemReduced,
        ) {
            effectsOn = !effectsOn
            Storage.put("reduceFx", if (effectsOn) "" else "on")
            Motion.reduced = !effectsOn || systemReduced
            if (effectsOn && !systemReduced) effectsPreview++
        }
    }
}
