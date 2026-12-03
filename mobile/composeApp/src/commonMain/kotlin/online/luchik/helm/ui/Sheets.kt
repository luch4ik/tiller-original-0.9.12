package online.luchik.helm.ui

import androidx.compose.ui.focus.focusRequester
import androidx.compose.foundation.focusable
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.foundation.LocalOverscrollFactory
import androidx.compose.foundation.background
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import online.luchik.helm.ui.HostedTextField as BasicTextField
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import online.luchik.helm.state.PingResult
import online.luchik.helm.Haptics
import online.luchik.helm.digest.DigestScheduler
import online.luchik.helm.digest.digestStatusLine
import online.luchik.helm.digest.localZoneOffsetMinutes
import online.luchik.helm.state.nowMs
import online.luchik.helm.state.AppPreferences
import online.luchik.helm.state.DirEntry
import online.luchik.helm.state.HelmSession
import online.luchik.helm.state.ItemState
import online.luchik.helm.state.MODES
import online.luchik.helm.state.ModelCatalog
import online.luchik.helm.state.ModelChoice
import online.luchik.helm.state.homely

/**
 * How long a sheet takes to slide in and settle (Motion.SLIDE, critically
 * damped at stiffness 467). Work that recomposes the sheet body waits this
 * out so it lands on a settled panel instead of competing with the spring.
 */
internal const val SHEET_SETTLE_MS = 300L

/**
 * The one overlay. Rises from the bottom — the reachable edge — capped so the
 * transcript stays visible behind it. All rows are ≥44dp touch targets.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TillerSheet(
    title: String,
    onDismiss: () -> Unit,
    content: @Composable () -> Unit,
) {
    val host = LocalSheetHost.current
    if (host == SheetHost.Pane || host == SheetHost.Car) {
        // Inline in the desktop context pane or the Android Auto window: same
        // body, a title row with a close glyph instead of the grip, no scrim.
        // The car host cannot open dialog windows at all (window type 2030 vs
        // LayoutParams 2), so ModalBottomSheet would throw there; the Car host
        // paints an opaque page because it covers the whole car display.
        Column(
            Modifier.fillMaxSize().then(
                if (host == SheetHost.Car) Modifier.background(Palette.Canvas) else Modifier,
            ),
        ) {
            // In the car the header is the one way out of a page while driving: a head-unit-sized
            // title and a close target near the 76 dp Design for Driving minimum.
            val car = host == SheetHost.Car
            Row(
                Modifier.fillMaxWidth().padding(start = if (car) 20.dp else 12.dp, end = 4.dp, top = 6.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    tr(title).replaceFirstChar(Char::uppercase),
                    color = Palette.Text,
                    fontFamily = Fonts.sans(),
                    fontSize = if (car) 22.sp else 15.sp,
                    fontWeight = if (car) FontWeight.Medium else FontWeight.Normal,
                    modifier = Modifier.weight(1f).semantics { heading() },
                )
                Box(
                    Modifier.size(if (car) 64.dp else 36.dp).semantics { contentDescription = "Close" }.pressable { onDismiss() },
                    contentAlignment = Alignment.Center,
                ) { StrokeIcon(Glyph.Close, Palette.TextFaint, if (car) 20.dp else 13.dp) }
            }
            Box(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 4.dp)) { content() }
        }
        return
    }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        // NOTE: a half-expanded detent was tried and reverted 2026-09-03.
        // Without it a 200px drag dismisses the sheet outright (measured), which
        // is why sheets feel hair-trigger. But opening at the detent halves the
        // viewport and `scrollUntilVisible` at 100% visibility can then never
        // satisfy itself — it broke 02-home-sheet, 05-model-routes and
        // 10-turn-menu. Forcing expand() after show does not stick; the sheet
        // settles onto its own anchor and wins the race. Fixing this properly
        // means adjusting those three flows or a custom sheet.
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        // Solid black glass. The handle and body used to paint the window's shader field per frame
        // (backdropFill: an onGloballyPositioned state write + a shader draw on every drag frame);
        // that plus the LazyColumn's stretch overscroll made a drag stutter (owner 2026-09-20:
        // "settings swipe down … jittery"). The container paints once and clips to the shape.
        containerColor = Color.Black,
        scrimColor = Color.Black.copy(alpha = 0.42f),
        shape = RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp),
        dragHandle = {
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                Box(
                    Modifier
                        .padding(top = 8.dp)
                        .size(width = 34.dp, height = 4.dp)
                        .background(Palette.Edge, RoundedCornerShape(99.dp)),
                )
                Text(
                    tr(title).replaceFirstChar(Char::uppercase),
                    color = Palette.Text,
                    fontFamily = Fonts.sans(),
                    fontSize = 16.sp,
                    fontWeight = FontWeight.Normal,
                    letterSpacing = 0.sp,
                    modifier = Modifier
                        .fillMaxWidth()
                        .semantics { heading() }
                        .padding(horizontal = 16.dp, vertical = 8.dp),
                )
            }
        },
    ) {
        FixSheetSystemBars()
        // Desktop: Escape closes the sheet (keymap §6.6); the sheet takes focus once when it opens so the
        // key reaches it, and any field inside still wins focus when clicked.
        val escapeFocus = remember { androidx.compose.ui.focus.FocusRequester() }
        LaunchedEffect(Unit) { runCatching { escapeFocus.requestFocus() } }
        Box(
            Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 12.dp).heightIn(max = 640.dp)
                .focusRequester(escapeFocus)
                .focusable()
                .onPreviewKeyEvent { event ->
                    if (event.type == KeyEventType.KeyDown && event.key == Key.Escape) { onDismiss(); true } else false
                },
        ) {
            // No stretch overscroll inside a sheet: at the top of the list the leftover drag goes to the
            // sheet (nested scroll) while the list's overscroll stretched the same content — two
            // motions for one finger. The sheet's own drag is the only overscroll a sheet needs.
            CompositionLocalProvider(LocalOverscrollFactory provides null) {
                content()
            }
        }
    }
}

// -------------------------------------------------------------- sheet rows

@Composable
fun SheetRow(
    title: String,
    sub: String? = null,
    current: Boolean = false,
    dry: Boolean = false,
    disclosure: Boolean = false,
    haptic: Boolean = true,
    toggleState: Boolean? = null,
    glyph: (@Composable () -> Unit)? = null,
    trail: (@Composable () -> Unit)? = null,
    onTap: (() -> Unit)? = null,
) {
    val shape = RoundedCornerShape(7.dp)
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .let { base ->
                if (toggleState != null) {
                    base.semantics(mergeDescendants = true) {
                        role = Role.Switch
                        stateDescription = if (toggleState) "On" else "Off"
                    }
                } else base
            }
            // pressable before the paint — see Motion.pressable. Otherwise the
            // row's wash stays put while only its text compresses.
            .let { base ->
                if (onTap != null) {
                    base.pressable(scaleTo = 0.988f, haptic = haptic) { onTap() }
                } else base
            }
            .background(if (current) Palette.LiveWash else Color.Transparent, shape)
            .padding(horizontal = 12.dp, vertical = 8.dp)
            .let { if (dry) it.graphicsAlpha(0.55f) else it },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        glyph?.let {
            it()
            Spacer(Modifier.width(12.dp))
        }
        Column(Modifier.weight(1f)) {
            Text(
                title,
                color = if (current) Palette.Mauve else Palette.Text,
                fontFamily = Fonts.sans(),
                fontSize = 14.sp,
                lineHeight = 20.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (!sub.isNullOrBlank()) {
                Text(
                    sub,
                    color = Palette.TextFaint,
                    fontFamily = Fonts.sans(),
                    fontSize = 12.sp,
                    lineHeight = 16.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        trail?.let {
            Spacer(Modifier.width(8.dp))
            it()
        }
        if (current) {
            Spacer(Modifier.width(8.dp))
            StrokeIcon(Glyph.Check, Palette.Mauve, 13.dp)
        } else if (disclosure || (onTap != null && trail == null && toggleState == null)) {
            Spacer(Modifier.width(8.dp))
            StrokeIcon(Glyph.ChevronRight, Palette.TextFaint, 13.dp)
        }
    }
}

private fun Modifier.graphicsAlpha(value: Float): Modifier =
    this.then(Modifier.alpha(value))

// ------------------------------------------------------------------ models

private val glm53Re = Regex("(?i)glm[- ]?5\\.3")

private fun routeModelName(label: String): String =
    modelLabel(label.substringAfterLast('/').replace(glm53Re, "GLM-5.3"))

private val claudeModelPattern =
    Regex("(?i)(?:claude[-_ ]*)?(opus|sonnet)[-_ ]*(\\d+(?:\\.\\d+)?)")

private fun claudeRouteTitle(label: String): String {
    val trimmed = label.trim()
    if (trimmed.startsWith("Claude ·", ignoreCase = true)) return trimmed
    val match = claudeModelPattern.find(trimmed) ?: return "Claude Code"
    val family = match.groupValues[1].lowercase().replaceFirstChar(Char::uppercase)
    return "Claude · $family ${match.groupValues[2]}"
}

internal fun routeTitle(model: ModelChoice): String = when (model.provider) {
    "hermes" -> {
        val name = routeModelName(model.label)
        if (name.startsWith("Hermes", ignoreCase = true)) name else "Hermes · $name"
    }
    "claude" -> claudeRouteTitle(model.label)
    null -> if (model.label.startsWith("Codex", ignoreCase = true)) model.label else "Codex · ${model.label}"
    else -> model.label
}

internal fun routeSubtitle(model: ModelChoice): String = when (model.provider) {
    // The server already prefixes hermes upstreams with "Hermes gateway"; do not
    // print it twice ("Hermes gateway · skills · Hermes gateway · exact model").
    "hermes" -> tr("Chat, tools and memory")
    "claude" -> tr("Claude Code · OAuth · interrupt & steer")
    null -> tr("Codex engine · native account")
    else -> model.upstream?.let { "AI proxy · $it" } ?: "AI proxy · exact model route"
}

internal fun sameRoute(a: ModelChoice?, b: ModelChoice?): Boolean =
    a != null && b != null && a.id == b.id && a.provider == b.provider

private fun routeAccent(model: ModelChoice): Color = when (model.provider) {
    "hermes" -> Palette.Mauve
    "claude" -> Palette.Lavender
    null -> Palette.Link
    else -> Palette.TextFaint
}

/** Every row glyph in a sheet list shares this gutter width, so titles line up
 * whether the glyph is a stroke icon, a mono letter or a single character. */
internal val SheetGlyphWidth = 22.dp

@Composable
internal fun SheetGlyphSlot(content: @Composable () -> Unit) {
    Box(Modifier.width(SheetGlyphWidth), contentAlignment = Alignment.Center) { content() }
}

@Composable
internal fun RouteMark(model: ModelChoice) {
    val mark = when (model.provider) {
        "hermes" -> "H"
        "claude" -> "C"
        null -> "CX"
        else -> "API"
    }
    SheetGlyphSlot {
        Text(
            mark,
            color = routeAccent(model),
            fontFamily = Fonts.mono(),
            fontSize = 10.sp,
            fontWeight = FontWeight.Medium,
            letterSpacing = 0.sp,
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ModelSheet(session: HelmSession, onDismiss: () -> Unit) {
    var catalog by remember { mutableStateOf<ModelCatalog?>(null) }
    val filter = rememberTextFieldState()
    var browsingCodex by remember { mutableStateOf(false) }
    var showSessions by remember { mutableStateOf(false) }
    var modelLimit by remember { mutableIntStateOf(60) }
    var browsingDirect by remember { mutableStateOf(false) }
    val batchScope = rememberCoroutineScope()
    var batchRunning by remember { mutableStateOf(false) }
    var batchStop by remember { mutableStateOf(false) }
    var batchTotal by remember { mutableIntStateOf(0) }
    var batchResults by remember { mutableStateOf<Map<String, PingResult>>(emptyMap()) }
    LaunchedEffect(Unit) { catalog = session.client.modelCatalog() }

    TillerSheet("model", onDismiss) {
        val models = catalog?.models ?: emptyList()
        val needle = filter.text.toString().trim().lowercase()
        fun matches(model: ModelChoice): Boolean = needle.isEmpty() || listOfNotNull(
            model.label,
            model.id,
            model.upstream,
        ).any { it.lowercase().contains(needle) }
        val agentRoutes = models.filter { it.provider == "claude" }
        val codexRoutes = models.filter { it.provider == null }
        val allDirect = models.filter {
            it.provider == "hermes" && it.id != "hermes-agent"
        }
        val matchingDirect = allDirect.filter(::matches).sortedBy { it.dry }
        val directMatches = matchingDirect.take(modelLimit)
        val effective = session.model?.let { selected -> models.firstOrNull { sameRoute(it, selected) } ?: selected } ?: catalog?.suggested
        val suggested = catalog?.suggested
        val alternateAgents = agentRoutes
        val alternateCodex = codexRoutes

        LazyColumn(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            effective?.let { route ->
                item { SheetLabel("selected model") }
                item {
                    val shape = RoundedCornerShape(10.dp)
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .background(Palette.Surface, shape),
                    ) {
                        SheetRow(
                            title = routeTitle(route),
                            sub = routeSubtitle(route),
                            current = true,
                            glyph = { RouteMark(route) },
                            trail = {
                                Text(
                                    tr(if (sameRoute(route, suggested)) "Default" else "Active"),
                                    color = Palette.TextGhost,
                                    fontFamily = Fonts.sans(),
                                    fontSize = 10.sp,
                                    fontWeight = FontWeight.Normal,
                                    letterSpacing = 0.sp,
                                )
                            },
                        )
                    }
                }
            }

            if (catalog == null) {
                item { Text(tr("loading models…"), color = Palette.TextGhost, fontFamily = Fonts.sans(), fontSize = 12.sp, modifier = Modifier.padding(12.dp).shimmer()) }
            }

            fun pickRow(model: ModelChoice) = @Composable {
                Column {
                SheetRow(
                    title = routeTitle(model),
                    sub = routeSubtitle(model) + if (model.dry) " · no live keys" else "",
                    current = session.model?.id == model.id && session.model?.provider == model.provider,
                    dry = model.dry,
                    glyph = { RouteMark(model) },
                    trail = {
                        if (model.dry) {
                            Text(
                                tr("Unavailable"),
                                color = Palette.Warn.copy(alpha = 0.75f),
                                fontFamily = Fonts.sans(),
                                fontSize = 9.5.sp,
                                fontWeight = FontWeight.Normal,
                                letterSpacing = 0.sp,
                                modifier = Modifier
                                    .background(Palette.Warn.copy(alpha = 0.07f), RoundedCornerShape(4.dp))
                                    .padding(horizontal = 6.dp, vertical = 1.dp),
                            )
                        }
                    },
                ) {
                    // pickModel() decides whether the route change needs a fresh
                    // thread (routeNeedsFreshThread); re-picking the active route
                    // changes nothing and must not touch the transcript.
                    val same = session.model?.id == model.id && session.model?.provider == model.provider
                    if (!same) session.pickModel(model)
                    onDismiss()
                }
                ModelProbe(session, model, batchResults[model.id], batchRunning)
                }
            }

            if (suggested?.provider == "hermes" && effective != null && !sameRoute(suggested, effective)) {
                item { SheetLabel("helm default") }
                item {
                    SheetRow(
                        title = routeTitle(suggested),
                        sub = tr("Use the recommended model for new chats"),
                        glyph = { RouteMark(suggested) },
                    ) {
                        session.pickModel(suggested)
                        onDismiss()
                    }
                }
            }

            item { SheetRow(title = tr("Coding agents"), sub = "Claude Code / Codex · separate sessions", disclosure = true) { showSessions = !showSessions } }
            if (showSessions && alternateAgents.isNotEmpty()) {
                item { SheetLabel(tr("Start new session")) }
                items(alternateAgents.size, key = { "agent-${alternateAgents[it].provider}-${alternateAgents[it].id}" }) { i ->
                    pickRow(alternateAgents[i])()
                }
            }

            if (showSessions && alternateCodex.isNotEmpty()) {
                item { SheetLabel(tr("Start new session") + " · Codex") }
                item {
                    SheetRow(
                        title = tr(if (browsingCodex) "Hide Codex models" else "Choose a Codex model"),
                        sub = "${alternateCodex.size} native-account routes",
                        disclosure = !browsingCodex,
                    ) { browsingCodex = !browsingCodex }
                }
                if (browsingCodex) {
                    items(alternateCodex.size, key = { "codex-${alternateCodex[it].id}" }) { i ->
                        pickRow(alternateCodex[i])()
                    }
                }
            }

            if (allDirect.isNotEmpty()) {
                item {
                    SheetRow(
                        title = tr(if (browsingDirect) "Hide advanced models" else "Advanced models"),
                        sub = tr("Optional alternatives · availability varies"),
                        disclosure = !browsingDirect,
                    ) { browsingDirect = !browsingDirect }
                }
                if (browsingDirect) {
                    item {
                        Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                            androidx.compose.material3.TextButton(enabled = !batchRunning, onClick = {
                                val snapshot = allDirect.distinctBy { it.id }.toList()
                                batchRunning = true
                                batchStop = false
                                batchTotal = snapshot.size
                                batchResults = emptyMap()
                                batchScope.launch {
                                    try {
                                        for (model in snapshot) {
                                            currentCoroutineContext().ensureActive()
                                            if (batchStop) break
                                            val result = try { session.client.pingModel(model.id, model.provider) }
                                            catch (cancelled: CancellationException) { throw cancelled }
                                            catch (_: Exception) { PingResult(false, null, error = "Check failed") }
                                            currentCoroutineContext().ensureActive()
                                            batchResults = batchResults + (model.id to result)
                                        }
                                    } finally { batchRunning = false }
                                }
                            }) { Text(tr("Ping all models") + " · " + allDirect.size) }
                            Text(
                                tr("Tests the full advanced catalogue, including hidden search results. Uses provider quota. One at a time; closing this sheet stops new checks."),
                                color = Palette.TextFaint, fontSize = 12.sp,
                            )
                            if (batchRunning) {
                                androidx.compose.material3.TextButton(enabled = !batchStop, onClick = { batchStop = true }) {
                                    Text(tr(if (batchStop) "Finishing current check…" else "Stop checks"))
                                }
                            }
                            if (batchTotal > 0) {
                                val passed = batchResults.values.count { it.ok == true }
                                Text(
                                    "${batchResults.size}/$batchTotal · $passed passed · ${batchResults.size - passed} failed or unverified" +
                                        if (!batchRunning && batchResults.size < batchTotal) " · stopped" else "",
                                    color = Palette.TextFaint, fontSize = 12.sp,
                                )
                            }
                        }
                    }
                    catalog?.proxy?.let { proxy ->
                        item {
                            Row(
                                Modifier.padding(start = 12.dp, top = 2.dp, bottom = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Box(
                                    Modifier.size(5.dp).background(
                                        if (proxy.reachable) Palette.Ok else Palette.Bad, CircleShape,
                                    ),
                                )
                                Spacer(Modifier.width(7.dp))
                                Text(
                                    if (proxy.reachable) {
                                        tr("Proxy reachable") + " · " + tr("Model checks required")
                                    } else tr("proxy unavailable"),
                                    color = Palette.TextGhost,
                                    fontFamily = Fonts.mono(),
                                    fontSize = 10.5.sp,
                                )
                            }
                        }
                    }
                    item {
                        val shape = RoundedCornerShape(10.dp)
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .padding(bottom = 6.dp)
                                .background(Palette.Surface, shape)
                                .gloss(shape),
                        ) {
                            BasicTextField(
                                state = filter,
                                modifier = Modifier.semantics { contentDescription = tr("Search model or provider") },
                                lineLimits = TextFieldLineLimits.SingleLine,
                                textStyle = TextStyle(color = Palette.Text, fontFamily = Fonts.sans(), fontSize = 12.5.sp),
                                cursorBrush = SolidColor(Palette.Mauve),
                                decorator = { inner ->
                                    Box(Modifier.padding(horizontal = 12.dp, vertical = 11.dp)) {
                                        if (filter.text.isEmpty()) {
                                            Text(
                                                tr("Search model or provider"),
                                                color = Palette.TextGhost,
                                                fontFamily = Fonts.sans(),
                                                fontSize = 12.5.sp,
                                            )
                                        }
                                        inner()
                                    }
                                },
                            )
                        }
                    }
                    if (directMatches.isEmpty()) {
                        item {
                            Text(
                                "No proxy routes match this search",
                                color = Palette.TextGhost,
                                fontFamily = Fonts.sans(),
                                fontSize = 11.5.sp,
                                modifier = Modifier.padding(12.dp),
                            )
                        }
                    } else {
                        items(directMatches.size, key = { "proxy-${directMatches[it].provider}-${directMatches[it].id}" }) { i ->
                            pickRow(directMatches[i])()
                        }
                    }
                    if (matchingDirect.size > directMatches.size) {
                        item { SheetRow(title = tr("Show more")) { modelLimit += 60 } }
                        item {
                            Text(
                                "${directMatches.size} of ${matchingDirect.size} matches · refine the search",
                                color = Palette.TextGhost,
                                fontFamily = Fonts.mono(),
                                fontSize = 11.sp,
                                modifier = Modifier.padding(12.dp),
                            )
                        }
                    }
                }
            }

            if (catalog != null) {
                item {
                    Text(
                        "Runtime changes may open a fresh thread; existing live terminals keep their engine.",
                        color = Palette.TextGhost,
                        fontFamily = Fonts.sans(),
                        fontSize = 11.5.sp,
                        lineHeight = 17.sp,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                    )
                }
            }
        }
    }
}

@Composable
internal fun SheetLabel(text: String) {
    Text(
        tr(text).replaceFirstChar(Char::uppercase),
        color = Palette.TextFaint,
        fontFamily = Fonts.sans(),
        fontSize = 11.5.sp,
        fontWeight = FontWeight.Normal,
        letterSpacing = 0.sp,
        modifier = Modifier.padding(start = 12.dp, top = 20.dp, bottom = 7.dp)
            .semantics { heading() },
    )
}

@Composable
private fun ModelProbe(session: HelmSession, model: ModelChoice, batchResult: PingResult? = null, batchRunning: Boolean = false) {
    val scope = rememberCoroutineScope()
    var busy by remember(model.id) { mutableStateOf(false) }
    var localResult by remember(model.id, batchResult) { mutableStateOf<PingResult?>(null) }
    val result = localResult ?: batchResult
    Column(Modifier.padding(start = 46.dp, end = 12.dp, bottom = 8.dp)) {
        androidx.compose.material3.TextButton(enabled = !busy && !batchRunning, onClick = {
            busy = true
            scope.launch {
                try { localResult = session.client.pingModel(model.id, model.provider) }
                finally { busy = false }
            }
        }) {
            Text(if (busy) tr("Checking…") else if (result?.ok == true) result?.ms.toString() + " ms · " + tr("Recheck") else tr("Check response"),
                color = Palette.TextFaint, fontSize = 12.sp)
        }
        result?.error?.let { Text(it, color = Palette.Bad, fontSize = 11.sp) }
        result?.note?.let { Text(tr(it), color = Palette.TextFaint, fontSize = 11.sp) }
    }
}

internal fun permissionTitle(id: String, fallback: String): String = when (id) {
    "read" -> tr("Read only")
    "workspace" -> tr("Workspace only")
    "auto" -> tr("Ask outside workspace")
    "full" -> tr("Bypass permissions")
    else -> fallback
}

// -------------------------------------------------------------------- mode

@Composable
fun ModeSheet(session: HelmSession, onDismiss: () -> Unit) {
    TillerSheet("permissions", onDismiss) {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            MODES.forEach { mode ->
                val selected = session.modeId == mode.id
                val shape = RoundedCornerShape(7.dp)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 56.dp)
                        // pressable before the paint — see Motion.pressable.
                        .pressable(scaleTo = 0.988f) {
                            session.setMode(mode.id)
                            onDismiss()
                        }
                        .background(
                            when {
                                selected && mode.danger -> Palette.Bad.copy(alpha = 0.10f)
                                selected -> Palette.LiveWash
                                else -> Color.Transparent
                            },
                            shape,
                        )
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        Modifier
                            .size(30.dp)
                            .background(Palette.Surface, RoundedCornerShape(7.dp)),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            mode.glyph,
                            color = when (mode.id) {
                                "read" -> Palette.Link
                                "auto" -> Palette.Mauve
                                "full" -> Palette.Bad
                                else -> Palette.TextFaint
                            },
                            fontFamily = Fonts.mono(),
                            fontSize = 13.sp,
                        )
                    }
                    Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f)) {
                        Text(
                            permissionTitle(mode.id, mode.label),
                            color = when {
                                selected && mode.danger -> Palette.Bad
                                mode.danger -> Palette.Bad.copy(alpha = 0.8f)
                                selected -> Palette.Mauve
                                else -> Palette.TextDim
                            },
                            fontFamily = Fonts.sans(),
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.Normal,
                        )
                        Text(
                            mode.blurb,
                            color = Palette.TextGhost,
                            fontFamily = Fonts.sans(),
                            fontSize = 11.5.sp,
                        )
                    }
                    if (selected) {
                        Spacer(Modifier.width(8.dp))
                        StrokeIcon(Glyph.Check, if (mode.danger) Palette.Bad else Palette.Mauve, 14.dp)
                    }
                }
            }
            Text(
                tr("applies from the next message"),
                color = Palette.TextGhost,
                fontFamily = Fonts.sans(),
                fontSize = 10.5.sp,
                modifier = Modifier.padding(12.dp),
            )
        }
    }
}

// ----------------------------------------------------------------- workdir

@Composable
fun WorkdirSheet(session: HelmSession, onDismiss: () -> Unit) {
    var path by remember {
        mutableStateOf(session.chat.cwd ?: session.workdir ?: "/home")
    }
    var entries by remember { mutableStateOf<List<DirEntry>?>(null) }
    var failed by remember { mutableStateOf(false) }

    LaunchedEffect(path) {
        entries = null
        failed = false
        runCatching { session.client.readDirectory(path) }
            .onSuccess { list ->
                entries = list
                    .filter { it.isDirectory && !it.fileName.startsWith(".") }
                    .sortedBy { it.fileName.lowercase() }
            }
            .onFailure { failed = true }
    }

    TillerSheet("working directory", onDismiss) {
        LazyColumn(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            item {
                val shape = RoundedCornerShape(10.dp)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(bottom = 2.dp)
                        .background(Palette.Surface, shape)
                        .gloss(shape)
                        .padding(start = 12.dp, top = 6.dp, bottom = 6.dp, end = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    StrokeIcon(Glyph.Folder, Palette.TextFaint, 13.dp)
                    Spacer(Modifier.width(8.dp))
                    Text(
                        homely(path, 3),
                        color = Palette.Text,
                        fontFamily = Fonts.mono(),
                        fontSize = 12.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        "use",
                        color = Palette.Mauve,
                        fontFamily = Fonts.mono(),
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier
                            .background(Palette.Mauve.copy(alpha = 0.14f), RoundedCornerShape(7.dp))
                            .pressable {
                                session.pickWorkdir(path)
                                onDismiss()
                            }
                            .padding(horizontal = 14.dp, vertical = 8.dp),
                    )
                }
            }
            item {
                Text(
                    "new threads start here; an open thread moves from its next message",
                    color = Palette.TextGhost,
                    fontFamily = Fonts.sans(),
                    fontSize = 10.5.sp,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                )
            }
            if (path != "/") {
                item {
                    SheetRow(title = "..", glyph = { StrokeIcon(Glyph.Up, Palette.TextFaint, 13.dp) }) {
                        path = path.trimEnd('/').substringBeforeLast('/').ifEmpty { "/" }
                    }
                }
            }
            when {
                failed -> item { Text("can't read this directory", color = Palette.TextGhost, fontFamily = Fonts.mono(), fontSize = 12.sp, modifier = Modifier.padding(12.dp)) }
                entries == null -> item { Text("reading…", color = Palette.TextGhost, fontFamily = Fonts.mono(), fontSize = 12.sp, modifier = Modifier.padding(12.dp).shimmer()) }
                entries!!.isEmpty() -> item { Text("no subdirectories", color = Palette.TextGhost, fontFamily = Fonts.mono(), fontSize = 12.sp, modifier = Modifier.padding(12.dp)) }
                else -> items(entries!!.size, key = { entries!![it].fileName }) { i ->
                    val entry = entries!![i]
                    SheetRow(
                        title = entry.fileName,
                        glyph = { StrokeIcon(Glyph.Folder, Palette.TextFaint, 13.dp) },
                    ) {
                        path = "${path.trimEnd('/')}/${entry.fileName}"
                    }
                }
            }
            val recents = session.recentDirs().filter { it != path }
            if (recents.isNotEmpty()) {
                item { SheetLabel("recent") }
                items(recents.size, key = { "recent-" + recents[it] }) { i ->
                    SheetRow(title = homely(recents[i], 3)) { path = recents[i] }
                }
            }
        }
    }
}

@Composable
internal fun HairlineDivider() {
    Box(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp)
            .heightIn(min = 1.dp)
            .background(Palette.Outline.copy(alpha = 0.45f)),
    )
}

/** Plain pressable "run now" plus the faint outcome line; shared by Settings and Calls. */
@Composable
internal fun DigestRunRow(title: String) {
    if (online.luchik.helm.appPlatform() != "android") return
    val statusKey = AppPreferences.lastDigestStatus to AppPreferences.lastDigestAt
    // "queued" stands until the worker records a new outcome.
    var queuedFor by remember { mutableStateOf<Pair<String?, Long?>?>(null) }
    val now = nowMs()
    SettingRow(
        label = title,
        value = if (queuedFor == statusKey) tr("queued")
        else digestStatusLine(now, AppPreferences.lastDigestAt, AppPreferences.lastDigestStatus, localZoneOffsetMinutes(now), ::tr),
        disclosure = true,
        onTap = {
            DigestScheduler.runNow()
            queuedFor = statusKey
        },
    )
}

// ------------------------------------------------------------ message menu

@Composable
fun MessageMenuSheet(
    session: HelmSession,
    item: ItemState,
    onDismiss: () -> Unit,
    onEditResend: (String) -> Unit,
) {
    val text = itemText(item)
    val scope = rememberCoroutineScope()
    val clipboard = androidx.compose.ui.platform.LocalClipboardManager.current
    var selecting by remember { mutableStateOf(false) }

    if (selecting) {
        // Native selection, handles and all — pick a fragment by hand.
        TillerSheet("select text", onDismiss) {
            val shape = RoundedCornerShape(10.dp)
            androidx.compose.foundation.text.selection.SelectionContainer {
                Text(
                    text.ifBlank { "(no text)" },
                    color = Palette.Text,
                    fontFamily = Fonts.sans(),
                    fontSize = 13.sp,
                    lineHeight = 20.sp,
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(Palette.Surface, shape)
                        .gloss(shape)
                        .heightIn(max = 480.dp)
                        .verticalScroll(rememberScrollState())
                        .padding(12.dp),
                )
            }
        }
        return
    }

    TillerSheet("message", onDismiss) {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            if (text.isNotBlank()) {
                val shape = RoundedCornerShape(10.dp)
                Text(
                    text.take(200),
                    color = Palette.TextFaint,
                    fontFamily = Fonts.sans(),
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                    maxLines = 4,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(Palette.Surface, shape)
                        .gloss(shape)
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                )
                Spacer(Modifier.heightIn(min = 6.dp))
            }
            SheetRow(title = tr("Copy text")) {
                clipboard.setText(androidx.compose.ui.text.AnnotatedString(text))
                onDismiss()
            }
            if (text.isNotBlank()) {
                SheetRow(title = tr("Select text"), sub = "native selection, pick a fragment") {
                    selecting = true
                }
            }
            if (item.turnId != null && session.chat.threadId != null) {
                SheetRow(
                    title = tr("Fork from here"),
                    sub = "new thread, history up to this turn",
                    glyph = { StrokeIcon(Glyph.Fork, Palette.TextFaint, 13.dp) },
                ) {
                    session.forkFrom(item)
                    onDismiss()
                }
            }
            if (item.type == "userMessage") {
                SheetRow(title = tr("Edit & resend")) {
                    onEditResend(text)
                    onDismiss()
                }
                SheetRow(title = tr("Resend now"), haptic = false) {
                    Haptics.send()
                    // A failed message is replaced, an answered one repeated.
                    session.resend(item)
                    onDismiss()
                }
            }
        }
    }
}
