package online.luchik.helm.ui

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import online.luchik.helm.state.ToolNarration
import online.luchik.helm.state.GenKind
import online.luchik.helm.state.genKindOf
import online.luchik.helm.ui.fx.GenerationVeil
import online.luchik.helm.state.fallbackNarration
import online.luchik.helm.state.narrationStatus
import online.luchik.helm.state.AppPreferences
import online.luchik.helm.state.asyncQuestionsMarkdown
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.graphics.Color
import androidx.compose.foundation.Canvas
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.layout.Layout
import androidx.compose.foundation.layout.offset
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.Placeholder
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import online.luchik.helm.Haptics
import online.luchik.helm.net.HelmClient
import online.luchik.helm.state.DeliveryStage
import online.luchik.helm.state.ItemState
import online.luchik.helm.state.TranscriptPreferences
import online.luchik.helm.state.contentText
import online.luchik.helm.state.countDiff
import online.luchik.helm.state.duration
import online.luchik.helm.state.formatWorkedTime
import online.luchik.helm.state.labelOf
import online.luchik.helm.state.oneLine
import online.luchik.helm.state.reasoningLabel
import online.luchik.helm.state.reasoningTextOf
import online.luchik.helm.state.shortenPath
import online.luchik.helm.state.long
import online.luchik.helm.state.str
import online.luchik.helm.state.stripShellWrapper

/**
 * A real agent turn: conversation is primary, while compact machinery
 * receipts stay in chronological context after the turn settles.
 */

// ------------------------------------------------------------------ groups

@Immutable
class TurnGroup(
    val key: String,
    val user: ItemState?,
    val items: List<ItemState>,
)

/** Flat transcript → turns: a user message opens a turn, the rest follows it. */
fun groupTurns(items: List<ItemState>): List<TurnGroup> {
    val groups = mutableListOf<TurnGroup>()
    var user: ItemState? = null
    var bucket = mutableListOf<ItemState>()
    fun flush() {
        if (user != null || bucket.isNotEmpty()) {
            val kid = user?.id ?: bucket.firstOrNull()?.id ?: "head"
            groups.add(TurnGroup("turn-$kid", user, bucket))
        }
        user = null
        bucket = mutableListOf()
    }
    items.forEach { item ->
        if (item.type == "userMessage") {
            // Steered messages ride INSIDE the running turn, like Relay's
            // queued asks — they are part of the same strand.
            if (item.steered && (user != null || bucket.isNotEmpty())) {
                bucket.add(item)
            } else {
                flush()
                user = item
            }
        } else {
            bucket.add(item)
        }
    }
    flush()
    return groups
}

enum class TurnPhase { Running, Resolved, Stopped, Failed, Unknown }

fun phaseOf(group: TurnGroup, isTail: Boolean, running: Boolean): TurnPhase = when {
    isTail && running -> TurnPhase.Running
    group.items.any { it.turnStatus == "failed" } -> TurnPhase.Failed
    group.items.any { it.turnStatus == "interrupted" } -> TurnPhase.Stopped
    group.items.any { it.type == "tiller/sys" && it.status == "interrupted" } -> TurnPhase.Stopped
    group.items.any { it.type == "tiller/sys" && it.status == "error" } -> TurnPhase.Failed
    group.items.any { it.turnStatus == "completed" } -> TurnPhase.Resolved
    group.items.isNotEmpty() && group.items.all { it.type in setOf("tiller/term", "tiller/gen") } -> when {
        group.items.any { it.status == "failed" } -> TurnPhase.Failed
        group.items.all { it.status in setOf("completed", "done") } -> TurnPhase.Resolved
        else -> TurnPhase.Running
    }
    else -> TurnPhase.Unknown
}

private val MACHINERY = setOf(
    "reasoning", "commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall",
    "webSearch", "imageView", "imageGeneration", "collabAgentToolCall",
    "subAgentActivity", "tiller/term", "tiller/gen",
)

/** Ids whose entrance already played this process — scrolling back must not
 *  replay springs. Bounded so a long session can't grow it without limit. */
internal object EntranceMemory {
    private const val CAP = 4096
    private val seen = LinkedHashSet<String>()
    fun firstAppearance(id: String): Boolean {
        val fresh = seen.add(id)
        if (seen.size > CAP) seen.remove(seen.first())
        return fresh
    }
}

// ---------------------------------------------------------------- the turn

@Composable
fun TurnView(
    group: TurnGroup,
    phase: TurnPhase,
    title: String,
    activeItemId: String?,
    client: HelmClient,
    onItemMenu: (ItemState) -> Unit,
    context: String = "",
    hasDecision: Boolean = false,
    decision: @Composable () -> Unit = {},
    liveProgress: (@Composable () -> Unit)? = null,
    /** Delivery of the opening user message — the small label under its bubble. */
    stage: DeliveryStage = DeliveryStage.Done,
    /** A failed bubble's tap: replace it and send again. */
    onResend: (ItemState) -> Unit = {},
    /** An undelivered correction's tap: its words go back to the composer as a new message. */
    onEditAgain: (String) -> Unit = {},
    /** The newest turn: its most recent tool step opens fully, output or not. */
    isLatestTurn: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val active = phase == TurnPhase.Running
    var entered by remember(group.key) {
        mutableStateOf(!EntranceMemory.firstAppearance(group.key))
    }
    LaunchedEffect(group.key) { entered = true }

    AnimatedVisibility(
        visible = entered,
        enter = Motion.enterOrNone(
            fadeIn(Motion.enterTween(180)) +
                slideInVertically(Motion.enterTween(260)) { it.coerceAtMost(36) },
        ),
        modifier = modifier,
    ) {
        Column(Modifier.fillMaxWidth()) {
            group.user?.let { user ->
                UserBubble(user, client, onItemMenu, stage, onResend)
                Spacer(Modifier.height(14.dp))
            }
            if (group.items.isNotEmpty() || active || hasDecision) {
              Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                TillerMark(
                    active = false,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(top = 2.dp).size(18.dp),
                )
                Column(
                    Modifier.weight(1f)
                        .padding(vertical = 2.dp),
                ) {
                // One breathing element per region: while text streams the
                // caret is the alive signal — the identity mark holds still.
                val streamingNow = activeItemId != null && group.items.any { it.id == activeItemId }
                TurnIdentity(active = active && !streamingNow, phase = phase, title = title, waiting = hasDecision)
                Spacer(Modifier.height(10.dp))

            // First-800ms contract: past the grace window, say what is truly
            // happening — queued at the actual model — instead of a filler.
            var starving by remember(group.key) { mutableStateOf(false) }
            LaunchedEffect(active, group.items.isEmpty()) {
                starving = false
                if (active && group.items.isEmpty()) {
                    delay(800)
                    starving = true
                }
            }
            if (active && group.items.isEmpty() && !hasDecision && liveProgress == null) {
                RunLocus(if (starving) "Waiting for $title…" else "Starting…")
            }

            val progressAfterId = group.items.lastOrNull { it.id == activeItemId }?.id ?: group.items.lastOrNull()?.id
            // The step running now, or the last one that ran: what the owner is watching.
            val focusId = if (isLatestTurn) group.items.lastOrNull { it.type in FOCUS_TYPES }?.id else null
            // What this turn's imageView rows already show: prose naming the same file adds no second copy.
            val shownMedia = remember(group.items) { turnMediaPaths(group.items) }
            group.items.forEachIndexed { index, item ->
                when {
                    item.type == "agentMessage" ->
                        NarrativeItem(
                            item,
                            streaming = item.id == activeItemId,
                            client = client,
                            onItemMenu = onItemMenu,
                            shownMedia = shownMedia,
                        )

                    item.type == "plan" -> PlanItem(item)

                    item.type == "userMessage" -> SteeredBubble(item, onEditAgain)

                    item.type == "tiller/sys" -> SysItem(item)

                    item.type !in MACHINERY -> StructuredArtifactItem(item, client)

                    item.type in MACHINERY -> key(item.id) {
                        var revealed by remember(item.id) {
                            mutableStateOf(!EntranceMemory.firstAppearance("${group.key}:${item.id}"))
                        }
                        LaunchedEffect(item.id) { revealed = true }
                        AnimatedVisibility(
                            visible = revealed,
                            enter = Motion.enterOrNone(fadeIn(Motion.enterTween(180)) + expandVertically(Motion.enterTween(260))),
                        ) {
                            WeaveItem(
                                item = item,
                                activeItemId = activeItemId,
                                client = client,
                                connectedBefore = group.items.getOrNull(index - 1)?.type in MACHINERY,
                                connectedAfter = group.items.getOrNull(index + 1)?.type in MACHINERY,
                                focus = item.id == focusId,
                            )
                        }
                    }
                }
                if (item.id == progressAfterId) liveProgress?.invoke()
            }
            if (group.items.isEmpty()) liveProgress?.invoke()

            // Between a tool result landing and the next event, the run is hot
            // but nothing moves — hold a live locus so silence reads as
            // deliberation, not a stalled app.
            val liveNow = group.items.any { it.id == activeItemId } ||
                group.items.any { it.status == "inProgress" }
            var showIdleLocus by remember(group.key) { mutableStateOf(false) }
            LaunchedEffect(active, liveNow, group.items.size, hasDecision) {
                if (active && group.items.isNotEmpty() && !liveNow && !hasDecision) {
                    delay(400)
                    showIdleLocus = true
                } else {
                    showIdleLocus = false
                }
            }
            AnimatedVisibility(
                visible = showIdleLocus && liveProgress == null,
                enter = Motion.enterOrNone(fadeIn(Motion.enterTween(180)) + expandVertically(Motion.enterTween(220))),
                exit = Motion.exitOrNone(fadeOut(Motion.exitTween(110)) + shrinkVertically(Motion.exitTween(160))),
            ) {
                RunLocus("Thinking…")
            }

            decision()
            val elapsedMs = group.items.lastOrNull { it.type == "agentMessage" }?.elapsedMs
            val footer = listOfNotNull(
                context.takeIf { it.isNotBlank() }?.let(::modelLabel),
                elapsedMs?.let { "worked ${formatWorkedTime(it)}" },
            ).joinToString("  ·  ")
            if (footer.isNotBlank()) {
                Text(
                    footer,
                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono()),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(top = 12.dp),
                )
            }
                }
              }
            }
        }
    }
}

// ----------------------------------------------------------------- bubbles

@Composable
private fun UserBubble(
    item: ItemState,
    client: HelmClient,
    onItemMenu: (ItemState) -> Unit,
    stage: DeliveryStage,
    onResend: (ItemState) -> Unit,
) {
    val text = item.text.ifEmpty { contentText(item.raw) }
    val attachments = remember(item.raw, text) { messageAttachments(item.raw, text) }
    if (text.isBlank() && attachments.isEmpty()) return
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        attachments.forEach { attachment ->
            val sourceThreadId = LocalArtifactThreadId.current.takeUnless { attachment.structured }
            if (artifactSpec(attachment.path).kind == ArtifactKind.Image) {
                RemoteImage(
                client, artifactMediaPath(attachment.path, sourceThreadId),
                Modifier
                    .padding(bottom = 6.dp)
                    .widthIn(max = 300.dp)
                    .heightIn(max = 240.dp)
                    .ring(RoundedCornerShape(18.dp), MaterialTheme.colorScheme.outlineVariant),
                zoomable = true,
                )
            } else {
                InlineArtifact(
                    client = client,
                    path = attachment.path,
                    displayName = attachment.name,
                    sourceThreadId = sourceThreadId,
                    modifier = Modifier.fillMaxWidth(0.88f).padding(bottom = 6.dp),
                )
            }
        }
        if (text.isNotBlank()) {
            // A pasted log as a prompt is laid out capped; the long-press menu's
            // "select text" sheet still carries the whole message.
            val shown = remember(text) { capForDisplay(text, USER_BUBBLE_CAP_CHARS, USER_BUBBLE_CAP_LINES) }
            val shape = RoundedCornerShape(18.dp)
            Box(
                Modifier
                    .fillMaxWidth(0.88f)
                    .pressable(scaleTo = 0.99f, onLongClick = {
                        Haptics.tick()
                        onItemMenu(item)
                    }) {},
                contentAlignment = Alignment.CenterEnd,
            ) {
                Box(
                    Modifier
                        .background(Palette.UserBubble, shape),
                ) {
                    Text(
                        inlineMarkdown(shown.text),
                        style = MaterialTheme.typography.bodyLarge.copy(lineHeight = 24.sp),
                        color = MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                    )
                }
            }
            if (shown.capped) {
                Text(
                    tr("Hold the message to read all of it"),
                    color = Palette.TextGhost,
                    fontFamily = Fonts.mono(),
                    fontSize = 10.5.sp,
                    modifier = Modifier.padding(top = 4.dp, end = 4.dp),
                )
            }
        }
        if (text.isNotBlank()) LinkPreviews(client, text, Modifier.fillMaxWidth(0.88f).padding(top = 6.dp), alignEnd = true)
        DeliveryLabel(stage) { onResend(item) }
    }
}

/**
 * The bubble's delivery stage as one small greyscale line: on its way, taken
 * by a turn, or failed — the failed line is the retry. An answered bubble
 * shows nothing; the reply is its receipt.
 */
@Composable
private fun DeliveryLabel(stage: DeliveryStage, onRetry: () -> Unit) {
    val label = when (stage) {
        DeliveryStage.Sending -> tr("sending…")
        DeliveryStage.Sent -> tr("sent")
        DeliveryStage.Failed -> tr("failed · tap to retry")
        DeliveryStage.Done -> return
    }
    val failed = stage == DeliveryStage.Failed
    Text(
        label,
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier
            .padding(top = 2.dp)
            .then(if (failed) Modifier.pressable(scaleTo = 0.96f) { onRetry() } else Modifier)
            .semantics { if (failed) role = Role.Button }
            .padding(horizontal = 4.dp, vertical = 3.dp),
    )
}

private const val USER_BUBBLE_CAP_CHARS = 4_000
private const val USER_BUBBLE_CAP_LINES = 120

/** What the slim correction bubble says about its delivery. */
internal fun steerDeliveryLabel(delivery: String?): String = when (delivery) {
    "sending" -> "sending correction…"
    "failed" -> "not delivered · copy and resend"
    // The run ended before the model read it (`tiller/steerUndelivered`).
    "undelivered" -> "not delivered · edit and send again"
    "accepted" -> "correction accepted · may wait for tools"
    else -> "mid-turn correction"
}

/** Guidance injected mid-turn — a slimmer bubble inside the strand. */
@Composable
private fun SteeredBubble(item: ItemState, onEditAgain: (String) -> Unit) {
    val text = item.text.ifEmpty { contentText(item.raw) }
    if (text.isBlank()) return
    val undelivered = item.steerDelivery == "undelivered"
    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), horizontalArrangement = Arrangement.End) {
        Column(horizontalAlignment = Alignment.End) {
            Text(
                tr(steerDeliveryLabel(item.steerDelivery)),
                style = MaterialTheme.typography.labelSmall,
                color = if (undelivered) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier
                    .then(if (undelivered) Modifier.pressable(scaleTo = 0.96f) { onEditAgain(text.trim()) } else Modifier)
                    .semantics { if (undelivered) role = Role.Button }
                    .padding(bottom = 3.dp, end = 4.dp),
            )
            val shape = RoundedCornerShape(14.dp, 14.dp, 4.dp, 14.dp)
            Box(
                Modifier
                    .widthIn(max = 300.dp)
                    .background(Palette.UserBubble, shape),
            ) {
                SelectionContainer {
                Text(
                    text,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.padding(horizontal = 13.dp, vertical = 9.dp),
                )
                }
            }
        }
    }
}

@Composable
private fun TurnIdentity(active: Boolean, phase: TurnPhase, title: String, waiting: Boolean) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(
            title,
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.onSurface,
        )
        Spacer(Modifier.width(8.dp))
        AnimatedContent(
            targetState = phase,
            transitionSpec = {
                Motion.contentOrNone(
                    (fadeIn(Motion.enterTween(150)) + scaleIn(Motion.enterTween(170), initialScale = 0.8f))
                        .togetherWith(fadeOut(Motion.exitTween(90)) + scaleOut(Motion.exitTween(110), targetScale = 0.8f)),
                )
            },
            label = "turn-state",
        ) { value ->
            Text(
                if (waiting) "· waiting for you" else when (value) {
                    TurnPhase.Running -> "working"
                    TurnPhase.Resolved -> "resolved"
                    TurnPhase.Failed -> "needs attention"
                    TurnPhase.Stopped -> "stopped"
                    TurnPhase.Unknown -> "outcome unavailable"
                },
                style = MaterialTheme.typography.labelMedium,
                color = when (value) {
                    TurnPhase.Running, TurnPhase.Resolved -> MaterialTheme.colorScheme.onSurfaceVariant
                    TurnPhase.Failed -> MaterialTheme.colorScheme.error
                    TurnPhase.Stopped -> MaterialTheme.colorScheme.onSurfaceVariant
                    TurnPhase.Unknown -> MaterialTheme.colorScheme.onSurfaceVariant
                },
            )
        }
    }
}

@Composable
private fun NarrativeItem(
    item: ItemState,
    streaming: Boolean,
    client: HelmClient,
    onItemMenu: (ItemState) -> Unit,
    shownMedia: Set<String> = emptySet(),
) {
    if (item.text.isBlank() && !streaming) return
    Column(Modifier.fillMaxWidth()) {
        NarrativeBody(item, streaming, client, onItemMenu, shownMedia)
    }
}

@Composable
private fun NarrativeBody(
    item: ItemState,
    streaming: Boolean,
    client: HelmClient,
    onItemMenu: (ItemState) -> Unit,
    shownMedia: Set<String> = emptySet(),
) {
    val artifacts = remember(item.text, shownMedia) { extractArtifactPathsFromText(item.text).filterNot { it in shownMedia } }
    val receipt = remember(item.text) { backgroundReceipt(item.text) }
    val questions = remember(item.raw) { asyncQuestionsMarkdown(item.raw) }
    if (receipt != null) {
        BackgroundReceiptCard(receipt, artifacts, client)
        return
    }
    Column(Modifier.fillMaxWidth()) {
        Row(
            verticalAlignment = Alignment.Bottom,
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 5.dp, bottom = 7.dp)
                .pressable(scaleTo = 0.995f, onLongClick = {
                    Haptics.tick()
                    onItemMenu(item)
                }) {},
        ) {
            Box(Modifier.weight(1f)) {
                MarkdownProse(if (questions.isEmpty()) item.text else item.text.trimEnd() + "\n\n" + questions)
            }
            AnimatedVisibility(
                visible = streaming,
                enter = Motion.enterOrNone(fadeIn(Motion.enterTween(120))),
                exit = Motion.exitOrNone(fadeOut(Motion.exitTween(90))),
            ) {
                LiveCaret(Modifier.padding(start = 5.dp, bottom = 3.dp))
            }
        }
        artifacts.forEach { path ->
            InlineArtifact(
                client = client,
                path = path,
                modifier = Modifier.fillMaxWidth().padding(top = 5.dp),
            )
        }
        // Previews wait for the text to settle: a streaming URL is still being written.
        if (!streaming) LinkPreviews(client, item.text, Modifier.padding(top = 6.dp))
    }
}

/** Paths a turn's imageView rows show, and the files they came from. */
internal fun turnMediaPaths(items: List<ItemState>): Set<String> = buildSet {
    items.forEach { item ->
        if (item.type != "imageView") return@forEach
        listOf(item.raw?.str("path"), item.raw?.str("sourcePath")).forEach { value -> normalizeArtifactPath(value)?.let(::add) }
    }
}

@Composable
private fun PlanItem(item: ItemState) {
    if (item.text.isBlank()) return
    Column(Modifier.fillMaxWidth().padding(top = 5.dp, bottom = 7.dp)) {
        Text(
            tr("Plan"),
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(bottom = 3.dp),
        )
        MarkdownProse(item.text, color = Palette.TextDim, fontSize = 14.sp, lineHeight = 21.sp)
    }
}

@Composable
private fun SysItem(item: ItemState) {
    // Rows this client makes carry their kind in `status`; rows the helm sends
    // (`{type:"tiller/sys", kind, text}`) carry it in `kind`.
    if ((item.status ?: item.raw?.str("kind")) == "note") {
        NoteItem(item)
        return
    }
    val (label, tone) = when (item.status ?: item.raw?.str("kind")) {
        "interrupted" -> "Run stopped" to MaterialTheme.colorScheme.onSurfaceVariant
        "error" -> (item.text.ifBlank { "Run failed" }) to MaterialTheme.colorScheme.error
        "compacted" -> "Context compacted" to MaterialTheme.colorScheme.onSurfaceVariant
        "elided" -> "Earlier history not shown" to MaterialTheme.colorScheme.onSurfaceVariant
        // Claude Code's informational / model-refusal notes.
        "notice" -> (item.text.ifBlank { return }) to MaterialTheme.colorScheme.onSurfaceVariant
        else -> return
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 4.dp),
    ) {
        Box(Modifier.size(7.dp).background(tone.copy(alpha = 0.8f), CircleShape))
        Spacer(Modifier.width(9.dp))
        Text(label, style = MaterialTheme.typography.bodySmall, color = tone, maxLines = 2)
    }
}

/** A message from another session or channel (server sessions.ts metaNote): shown, never as the owner's bubble. */
@Composable
private fun NoteItem(item: ItemState) {
    val text = item.text.ifBlank { item.raw?.str("text") ?: "" }
    if (text.isBlank()) return
    Row(Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 4.dp)) {
        Box(Modifier.width(2.dp).heightIn(min = 36.dp).background(Palette.Outline))
        Column(Modifier.padding(start = 10.dp)) {
            Text(
                item.raw?.str("label") ?: "Note",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                inlineMarkdown(capForDisplay(text, 2_000, 12).text),
                style = MaterialTheme.typography.bodySmall,
                color = Palette.TextFaint,
                maxLines = 8,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
fun RunLocus(label: String) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.padding(start = 1.dp, top = 7.dp, bottom = 9.dp),
    ) {
        RunSpinner(size = 15.dp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Spacer(Modifier.width(10.dp))
        Text(
            label,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun LiveCaret(modifier: Modifier = Modifier) {
    if (Motion.reduced) {
        Box(
            modifier
                .size(width = 3.dp, height = 18.dp)
                .background(MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.8f), CircleShape),
        )
        return
    }
    // A stepped breath (Motion.steppedPulse): the same 0.22↔1 triangle over 1.04 s the infinite tween drew,
    // but the layer is touched ~30 times a second instead of every vsync — the tween kept the phone at
    // 120 fps for the whole turn (2026-09-20 review). Read in the draw phase, no recomposition.
    Box(
        modifier
            .size(width = 3.dp, height = 18.dp)
            .steppedPulse(low = 0.22f, high = 1f, periodMs = 1040)
            .background(MaterialTheme.colorScheme.onSurfaceVariant, CircleShape),
    )
}

// ---------------------------------------------------------- machinery rows

@Composable
private fun WeaveItem(
    item: ItemState,
    activeItemId: String?,
    client: HelmClient,
    connectedBefore: Boolean,
    connectedAfter: Boolean,
    focus: Boolean = false,
) {
    val running = item.completedAtMs == null && (item.status == "inProgress" || item.status == "running" || item.id == activeItemId)
    // The rail follows actual chronological receipts; it never fabricates
    // reasoning steps or marks an unknown result as completed.
    val nodeColor = when {
        receiptFailed(item) -> Palette.Bad
        running -> Palette.Accent
        else -> Palette.TextGhost
    }
    if (item.type == "reasoning" && !running && (item.summary + item.content).all { it.isBlank() }) return
    val failed = receiptFailed(item)
    Layout(modifier = Modifier.fillMaxWidth(), content = {
    Column(
        Modifier
            .fillMaxWidth()
            // One visual tab nests both the rail and details beneath replies.
            .padding(start = 6.dp)
            .drawBehind {
                // The track, with a gap where the node sits — the node itself is the composable below,
                // so a running step's spinner IS the dot, not a second glyph beside the text.
                val x = 5.dp.toPx()
                val y = 20.dp.toPx().coerceAtMost(size.height / 2f)
                val gap = 7.dp.toPx()
                if (connectedBefore) drawLine(Palette.Outline, Offset(x, 0f), Offset(x, (y - gap).coerceAtLeast(0f)), 1.dp.toPx())
                if (connectedAfter) drawLine(Palette.Outline, Offset(x, (y + gap).coerceAtMost(size.height)), Offset(x, size.height), 1.dp.toPx())
            }
            .padding(start = 16.dp, top = 1.dp, bottom = 1.dp),
    ) {
        when (item.type) {
            "reasoning" -> ReasoningKnot(item, streaming = item.id == activeItemId)
            "commandExecution" -> {
                if (AppPreferences.plainActivity) ActivityKnot(item, running, client, focus) { CommandKnot(item, running, focus) } else CommandKnot(item, running, focus)
                // "Saved screenshot to /tmp/shot.png": the picture, not just the line.
                if (!running) CommandMedia(item, client)
            }
            "tiller/term" -> CommandKnot(item, running, focus)
            "fileChange" -> if (AppPreferences.plainActivity) ActivityKnot(item, running, client) { EditKnot(item) } else EditKnot(item)
            "mcpToolCall", "dynamicToolCall" -> {
                // Plain rows fold the raw knot away; what the tool produced stays in view below it.
                if (AppPreferences.plainActivity) {
                    ActivityKnot(item, running, client, focus) { ToolKnot(item, running, client, inlineDetails = true, showMedia = false, focus = focus) }
                    ToolMedia(item, client)
                } else ToolKnot(item, running, client, focus = focus)
                // A media generation in flight gets its veil — the slot the result will land in.
                if (running) genKindOf(item.raw?.str("tool") ?: item.raw?.str("name"), item.raw?.get("arguments")?.toString())?.let { kind ->
                    GenerationVeil(kind, Modifier.padding(top = 6.dp, end = 4.dp), contentDescription = "Generating ${kind.id}")
                }
            }
            "webSearch" -> SimpleKnot(
                running = running,
                title = if (running) "Searching the web" else "Searched the web",
                detail = item.raw?.str("query") ?: "",
            )
            "imageView" -> MediaKnot(item, client)
            "imageGeneration" -> GeneratedImageKnot(item, running, client)
            "collabAgentToolCall", "subAgentActivity" -> SimpleKnot(
                running = running,
                title = "Subagent",
                detail = labelOf(item.raw?.get("tool")) ?: labelOf(item.raw?.get("kind")) ?: "working in parallel",
            )
            "tiller/gen" -> GenKnot(item, client)
        }
        // Plain-language rows carry their age inline; a second line under every step doubled the rail's height.
        if (item.type != "reasoning" && !(AppPreferences.plainActivity && item.type in PLAIN_TOOL_TYPES)) ToolAge(item, running)
    }
    RailNode(running = running, failed = failed, restColor = nodeColor)
    }) { measurables, constraints ->
        val content = measurables[0].measure(constraints.copy(minHeight = 0))
        val node = measurables[1].measure(constraints.copy(minWidth = 0, minHeight = 0))
        layout(content.width, content.height) {
            content.placeRelative(0, 0)
            node.placeRelative(4.dp.roundToPx(), minOf(20.dp.roundToPx(), content.height / 2) - 7.dp.roundToPx())
        }
    }
}

/**
 * The rail node: a resting dot, a spinner while the step runs, a cross when it
 * failed — one thing changing state in place. Each change expands the new
 * state out of the old one and contracts the old away (a start, an end, a
 * status flip all read as the same gesture).
 */
@Composable
private fun RailNode(running: Boolean, failed: Boolean, restColor: Color, modifier: Modifier = Modifier) {
    // Plain: the node changes state in place with no choreography (owner: the animated version read as buggy).
    Box(modifier.size(14.dp), contentAlignment = Alignment.Center) {
        when {
            running -> RunSpinner(size = 12.dp, color = Palette.Accent, strokeWidth = 1.5.dp)
            failed -> StrokeIcon(Glyph.Close, Palette.Bad, 10.dp)
            else -> Canvas(Modifier.size(6.dp)) { drawCircle(restColor) }
        }
    }
}

internal fun relativeToolAge(at: Long?, now: Long): String? {
    if (at == null || at <= 0) return null
    val seconds = ((now - at).coerceAtLeast(0) / 1000)
    return when {
        seconds < 10 -> "just now"
        seconds < 60 -> "${seconds}s ago"
        seconds < 3600 -> "${seconds / 60}m ago"
        seconds < 86400 -> "${seconds / 3600}h ago"
        else -> "${seconds / 86400}d ago"
    }
}

private val PLAIN_TOOL_TYPES = setOf("commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall")
/** Steps the latest turn keeps open while they run and after they finish. */
private val FOCUS_TYPES = setOf("commandExecution", "tiller/term", "mcpToolCall", "dynamicToolCall")

internal val LocalToolClock = androidx.compose.runtime.compositionLocalOf<androidx.compose.runtime.State<Long>> {
    androidx.compose.runtime.mutableStateOf(online.luchik.helm.state.nowMs())
}

@Composable
private fun ToolAge(item: ItemState, running: Boolean) {
    val at = if (running) item.updatedAtMs else item.completedAtMs
    if (at == null) return
    val now = LocalToolClock.current.value
    val label = if (running) "Last updated" else if (receiptFailed(item)) "Failed" else if (item.status == "declined") "Declined" else "Finished"
    Text("$label ${relativeToolAge(at, now)}", style = MaterialTheme.typography.labelSmall, color = Palette.TextGhost)
}

@Composable
private fun StateGlyph(running: Boolean, failed: Boolean) {
    if (!running && !failed) return
    AnimatedContent(
        targetState = running to failed,
        transitionSpec = {
            Motion.contentOrNone(
                (fadeIn(Motion.enterTween(150)) + scaleIn(spring(), initialScale = 0.65f))
                    .togetherWith(fadeOut(Motion.exitTween(90)) + scaleOut(Motion.exitTween(110), targetScale = 0.65f)),
            )
        },
        label = "knot-state",
    ) { (busy, bad) ->
        when {
            busy -> RunSpinner(color = MaterialTheme.colorScheme.onSurfaceVariant)
            bad -> StrokeIcon(Glyph.Close, MaterialTheme.colorScheme.error, 16.dp)
            else -> Box(Modifier.size(16.dp))
        }
    }
}

private fun exitOf(item: ItemState): Int? =
    (item.raw?.get("exitCode") as? JsonPrimitive)?.content?.toIntOrNull()

internal fun toolErrorText(raw: JsonObject?): String? = raw?.get("error")
    ?.takeUnless { it == kotlinx.serialization.json.JsonNull || it == JsonPrimitive(false) }
    ?.let(::toolEvidenceText)?.takeIf { it.isNotBlank() }

internal fun receiptFailed(item: ItemState): Boolean {
    if (item.status == "failed" || item.status == "declined") return true
    return when (item.type) {
        "commandExecution", "tiller/term" -> exitOf(item)?.let { it != 0 } == true
        "mcpToolCall", "dynamicToolCall" -> toolErrorText(item.raw) != null || item.raw?.get("success") == JsonPrimitive(false)
        "tiller/gen" -> item.raw?.str("status") == "failed"
        else -> false
    }
}

/** While reasoning streams, only this many trailing lines are laid out. */
/** A live step shows its newest thinking in a window this tall: it visibly builds
 *  up, and the answer below it moves by at most these few lines when the step
 *  folds — the 40-line tail it replaced filled most of the screen and then
 *  snapped shut when the model started to answer. */
private const val REASONING_LIVE_LINES = 4

@Composable
private fun ReasoningKnot(item: ItemState, streaming: Boolean) {
    val expandByDefault = TranscriptPreferences.agentWorkExpanded
    var expanded by rememberSaveable(item.id, "reasoning", expandByDefault) {
        mutableStateOf(expandByDefault)
    }
    // The streamed thinking; a row an older helm closed with the reply relayed as
    // its summary would otherwise show that text twice.
    val text = reasoningTextOf(item)
    val live = streaming || (item.status == "inProgress" && item.completedAtMs == null)
    if (text.isBlank() && !live) return
    Row(
        verticalAlignment = Alignment.Top,
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 44.dp)
            .expandableSemantics(expanded)
            .pressable(scaleTo = 0.995f) { expanded = !expanded }
            .padding(vertical = 6.dp),
    ) {
        Column(
            // Always animated: growth is bounded to the live window, so the one
            // real size change — the window folding when the step ends — glides.
            Modifier.weight(1f).animateContentSize(Motion.specOrSnap(tween(190))),
        ) {
            Text(
                reasoningLabel(item, live),
                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Normal),
                color = Palette.TextDim,
            )
            val body = when {
                expanded -> text
                live -> tailLines(text, REASONING_LIVE_LINES)
                else -> null
            }
            if (!body.isNullOrBlank()) {
                Text(
                    body,
                    style = MaterialTheme.typography.bodySmall.copy(lineHeight = 19.sp),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = if (expanded) Int.MAX_VALUE else REASONING_LIVE_LINES,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        ExpandChevron(expanded)
    }
}

@Composable
private fun ExpandChevron(expanded: Boolean) {
    // Held as State and read inside graphicsLayer, not `by` + Modifier.rotate:
    // Modifier.rotate(v) takes its argument in composition, so every frame of
    // the 170ms turn recomposed the chevron.
    val rotation = animateFloatAsState(
        targetValue = if (expanded) 270f else 90f,
        animationSpec = Motion.specOrSnap(tween(170)),
        label = "expand-chevron",
    )
    StrokeIcon(
        Glyph.ChevronRight,
        MaterialTheme.colorScheme.onSurfaceVariant,
        16.dp,
        Modifier.graphicsLayer { rotationZ = rotation.value },
    )
}

internal fun Modifier.expandableSemantics(expanded: Boolean): Modifier =
    semantics(mergeDescendants = true) {
        role = Role.Button
        stateDescription = if (expanded) "Expanded" else "Collapsed"
    }

@Composable
private fun CommandKnot(item: ItemState, running: Boolean, focus: Boolean = false) {
    val command = remember(item.raw) { stripShellWrapper(item.raw?.str("command") ?: "") }
    val exit = exitOf(item)
    val declined = item.status == "declined"
    val failed = receiptFailed(item)
    val expandByDefault = TranscriptPreferences.agentWorkExpanded
    var chosen by rememberSaveable(item.id, "cmd") { mutableStateOf<Boolean?>(null) }
    val expanded = chosen ?: (focus || expandByDefault)
    val hasDetails = command.isNotBlank() || item.output.isNotBlank() || focus
    val durationMs = (item.raw?.get("durationMs") as? JsonPrimitive)?.content?.toDoubleOrNull()?.toLong()

    Column(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 2.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 44.dp)
                .then(if (hasDetails) Modifier.expandableSemantics(expanded) else Modifier)
                .pressable(scaleTo = 0.995f, enabled = hasDetails) { chosen = !expanded },
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    oneLine(command, 120).ifBlank { "Terminal" },
                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = Fonts.mono()),
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        when {
                            declined -> "Declined"
                            failed -> "Failed"
                            running -> "Running"
                            item.status == "completed" || exit == 0 -> "Completed"
                            else -> "Status unknown"
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    val trail = listOfNotNull(
                        durationMs?.let(::duration),
                        exit?.let { "exit $it" },
                    ).joinToString(" · ")
                    if (trail.isNotEmpty()) {
                        Text(
                            "  ·  $trail",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
            if (hasDetails) ExpandChevron(expanded)
        }
        EvidenceBox(visible = expanded && hasDetails, capHeight = !focus) {
            Column {
                EvidenceText("Command", command)
                EvidenceText("Output", item.output.trimEnd().ifBlank { if (focus) noOutput(running) else "" })
            }
        }
    }
}

@Composable
private fun EditKnot(item: ItemState) {
    val changes = remember(item.raw) {
        (item.raw?.get("changes") as? JsonArray)?.mapNotNull { it as? JsonObject } ?: emptyList()
    }
    if (changes.isEmpty()) return
    val declined = item.status == "declined"
    val expandByDefault = TranscriptPreferences.agentWorkExpanded
    var open by rememberSaveable(item.id, "edit", expandByDefault) {
        mutableStateOf(expandByDefault)
    }
    val totals = remember(changes) {
        changes.map(::changeStats).fold(0 to 0) { (added, removed), (nextAdded, nextRemoved, _) ->
            (added + nextAdded) to (removed + nextRemoved)
        }
    }
    val summary = buildList {
        add("View changes")
        add("${changes.size} file${if (changes.size == 1) "" else "s"}")
        val diff = buildList {
            if (totals.first > 0) add("+${totals.first}")
            if (totals.second > 0) add("−${totals.second}")
        }.joinToString(" ")
        if (diff.isNotEmpty()) add(diff)
        if (declined) add("declined")
    }.joinToString("  ·  ")

    Column(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 44.dp)
                .expandableSemantics(open)
                .pressable(scaleTo = 0.995f) { open = !open },
        ) {
            Text(
                summary,
                style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Normal),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            ExpandChevron(open)
        }
        EvidenceBox(visible = open) {
            Column {
                changes.forEachIndexed { index, change ->
                    val diff = change.str("unifiedDiff") ?: change.str("diff") ?: ""
                    val kind = labelOf(change["kind"])
                    val forceKind = when (kind) { "add" -> "add"; "delete" -> "del"; else -> null }
                    if (index > 0) Spacer(Modifier.height(8.dp))
                    Text(
                        change.str("path") ?: "file",
                        style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono()),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (diff.isNotEmpty()) {
                        Spacer(Modifier.height(3.dp))
                        DiffView(diff, forceKind, cascadeKey = "${'$'}{item.id}#${'$'}index")
                    }
                }
            }
        }
    }
}

private fun changeStats(change: JsonObject): Triple<Int, Int, String> {
    val diff = change.str("unifiedDiff") ?: change.str("diff") ?: ""
    val kind = labelOf(change["kind"])
    val name = shortenPath(change.str("path") ?: "file").second
    return when (kind) {
        "add" -> Triple(diff.trimEnd('\n').split('\n').count { diff.isNotEmpty() }, 0, name)
        "delete" -> Triple(0, diff.trimEnd('\n').split('\n').count { diff.isNotEmpty() }, name)
        else -> {
            val (a, r) = countDiff(diff)
            Triple(a, r, name)
        }
    }
}

private val evidenceJson = kotlinx.serialization.json.Json { prettyPrint = true }

private fun parsedToolValue(value: JsonElement): JsonElement {
    if (value !is JsonPrimitive || !value.isString) return value
    val text = value.content.trim()
    if (!text.startsWith("{") && !text.startsWith("[")) return value
    return runCatching { evidenceJson.parseToJsonElement(text) }.getOrDefault(value)
}

internal fun toolArgumentsText(value: JsonElement): String = when (val data = parsedToolValue(value)) {
    kotlinx.serialization.json.JsonNull -> ""
    is JsonPrimitive -> hideEmbeddedData(data.content)
    else -> hideEmbeddedData(evidenceJson.encodeToString(JsonElement.serializer(), data))
}

internal fun toolEvidenceText(value: JsonElement): String = toolEvidenceText(value, 0)

private fun toolEvidenceText(value: JsonElement, depth: Int): String {
    truncatedVisionSummary(value)?.let { return it }
    if (depth >= 12) return toolArgumentsText(value)
    return when (val data = parsedToolValue(value)) {
        is JsonArray -> data.joinToString("\n\n") { toolEvidenceText(it, depth + 1) }
        is JsonObject -> {
            val text = data["text"] as? JsonPrimitive
            val output = data["output"] as? JsonPrimitive
            when {
                data["_multimodal"] == JsonPrimitive(true) ->
                    "Image supplied to the model"
                data.str("type") in listOf("image_url", "image") -> "Image supplied to the model"
                text != null -> toolEvidenceText(text, depth + 1)
                output != null -> {
                    // Keep exit/error and other metadata visible while unwrapping
                    // the JSON-encoded text content returned by Hermes tools.
                    val metadata = data.entries.filter { it.key != "output" && it.value != kotlinx.serialization.json.JsonNull }
                        .joinToString("\n") { it.key + ": " + toolArgumentsText(it.value) }
                    listOf(toolEvidenceText(output, depth + 1), metadata).filter { it.isNotBlank() }.joinToString("\n\n")
                }
                else -> toolArgumentsText(data)
            }
        }
        else -> toolArgumentsText(data)
    }
}

private val WHITESPACE_RUN = Regex("\\s+")

internal fun toolInputPreview(value: JsonElement?): String {
    val args = value?.let(::parsedToolValue) as? JsonObject ?: return ""
    for (key in listOf("command", "cmd", "path", "file_path", "query", "url", "description")) {
        val text = (args[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
        if (!text.isNullOrBlank()) return text.replace(WHITESPACE_RUN, " ").trim()
    }
    return ""
}

@Composable
private fun ToolKnot(item: ItemState, running: Boolean, client: HelmClient, inlineDetails: Boolean = false, showMedia: Boolean = true, focus: Boolean = false) {
    val raw = item.raw
    val name = raw?.str("tool")?.takeIf { it.isNotBlank() } ?: "Tool"
    val namespace = raw?.str("server") ?: raw?.str("namespace")
    val error = toolErrorText(raw)
    val failed = receiptFailed(item)
    val durationMs = (raw?.get("durationMs") as? JsonPrimitive)?.content?.toDoubleOrNull()?.toLong()
    val vision = name == "vision_analyze"
    val expandByDefault = TranscriptPreferences.agentWorkExpanded
    var chosen by rememberSaveable(item.id, "tool") { mutableStateOf<Boolean?>(null) }
    val expanded = chosen ?: (inlineDetails || focus || (expandByDefault && !vision))
    val args = remember(raw) { raw?.get("arguments")?.let(::toolArgumentsText) }
    val images = remember(raw) { toolImages(raw?.get("result") ?: raw?.get("contentItems")) }
    var showFullResult by rememberSaveable(item.id, "full-result") { mutableStateOf(false) }
    val preview = remember(raw) { toolInputPreview(raw?.get("arguments")) }
    val result = remember(raw) {
        ((raw?.get("result") as? JsonObject)?.get("content") ?: raw?.get("contentItems") ?: raw?.get("result"))
            ?.let(::toolEvidenceText)
    }
    val artifacts = remember(raw) {
        val paths = LinkedHashSet<String>()
        // Inputs may merely mention nonexistent or remote-host paths; only
        // outputs are artifacts to preview. This also avoids duplicate cards.
        paths += extractStructuredArtifactPaths(raw?.get("result"))
        paths += extractStructuredArtifactPaths(raw?.get("contentItems"))
        paths.take(6)
    }
    val hasDetails = !args.isNullOrBlank() || !result.isNullOrBlank() || error != null || focus

    Column(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 2.dp),
    ) {
        if (inlineDetails) Text(
            listOfNotNull(name, durationMs?.let(::duration)).joinToString(" · "),
            style = MaterialTheme.typography.labelSmall,
            color = Palette.TextGhost,
            maxLines = 2, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.fillMaxWidth().padding(top = 2.dp, bottom = 4.dp),
        )
        if (!inlineDetails) Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 44.dp)
                .then(if (hasDetails) Modifier.expandableSemantics(expanded) else Modifier)
                .pressable(scaleTo = 0.995f, enabled = hasDetails) { chosen = !expanded },
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    name,
                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = Fonts.mono(), fontWeight = FontWeight.Normal),
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    listOfNotNull(when {
                        item.status == "declined" -> "Declined"
                        failed -> "Failed"
                        running -> "Running"
                        item.status == "completed" -> "Completed"
                        else -> "Status unknown"
                    }, namespace, durationMs?.let(::duration)).joinToString(" · "),
                    style = MaterialTheme.typography.labelSmall,
                    color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (hasDetails) ExpandChevron(expanded)
        }
        if (preview.isNotBlank() && !expanded && !vision) {
            Text(
                preview,
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = Fonts.mono()),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.fillMaxWidth().padding(bottom = 4.dp),
            )
        }
        if (showMedia) images.forEach { data ->
            ToolImagePreview(data, Modifier.fillMaxWidth().padding(vertical = 6.dp))
        }
        // Each section has its own bounded viewport, so a long input cannot
        // bury the result or error. No new disclosure animation.
        if (expanded && hasDetails) {
            // One cap and one toggle for all three sections: a 4 MB tool input
            // or error is laid out no more eagerly than a result ever was.
            val evidence = remember(raw, showFullResult) {
                listOf(error, args, result).map { evidenceCap(it, showFullResult) }
            }
            ToolEvidenceSection("Error", evidence[0], failed = true, capHeight = !focus)
            ToolEvidenceSection("Input", evidence[1], capHeight = !focus)
            ToolEvidenceSection("Result", evidence[2]?.ifBlank { null } ?: if (focus && error == null) noOutput(running) else null, capHeight = !focus)
            if (listOf(error, args, result).any { (it?.length ?: 0) > TOOL_EVIDENCE_CAP_CHARS }) {
                Text(
                    tr(if (showFullResult) "Show less output" else "Show full output"),
                    color = MaterialTheme.colorScheme.onSurface,
                    style = MaterialTheme.typography.labelLarge,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp)
                        .pressable { showFullResult = !showFullResult }.padding(vertical = 12.dp),
                )
            }
        }
        if (showMedia) artifacts.forEach { path ->
            InlineArtifact(
                client = client,
                path = path,
                modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
            )
        }
    }
}

/** A tool's pictures and media files, for rows that fold the tool's own knot away. */
@Composable
private fun ToolMedia(item: ItemState, client: HelmClient) {
    val raw = item.raw
    val images = remember(raw) { toolImages(raw?.get("result") ?: raw?.get("contentItems")) }
    val artifacts = remember(raw) {
        (extractStructuredArtifactPaths(raw?.get("result")) + extractStructuredArtifactPaths(raw?.get("contentItems"))).distinct().take(6)
    }
    images.forEach { data -> ToolImagePreview(data, Modifier.fillMaxWidth().padding(vertical = 6.dp)) }
    artifacts.forEach { path ->
        InlineArtifact(client = client, path = path, modifier = Modifier.fillMaxWidth().padding(top = 6.dp))
    }
}

/** Media a finished command says it saved. */
@Composable
private fun CommandMedia(item: ItemState, client: HelmClient) {
    val media = remember(item.output) { commandOutputMedia(item.output) }
    media.forEach { path ->
        InlineArtifact(client = client, path = path, modifier = Modifier.fillMaxWidth().padding(top = 6.dp))
    }
}

@Composable
private fun StructuredArtifactItem(item: ItemState, client: HelmClient) {
    val paths = remember(item.raw) { extractStructuredArtifactPaths(item.raw) }
    if (paths.isEmpty()) {
        GenericItemRow(item)
        return
    }
    Column(Modifier.fillMaxWidth().padding(vertical = 5.dp)) {
        paths.forEach { path ->
            InlineArtifact(
                client = client,
                path = path,
                modifier = Modifier.fillMaxWidth().padding(bottom = 6.dp),
            )
        }
    }
}

/**
 * An item type with no view of its own — codex adds them between releases
 * (`functionCallOutput` in 0.163) — gets one quiet line instead of vanishing,
 * the way the web transcript labels them.
 */
@Composable
private fun GenericItemRow(item: ItemState) {
    val label = when (item.type) {
        "contextCompaction" -> "Context compacted"
        "enteredReviewMode" -> "Review started"
        "exitedReviewMode" -> "Review finished"
        "sleep" -> "Waiting"
        "hookPrompt" -> "Hook prompt"
        "functionCallOutput" -> listOfNotNull("Tool output", item.raw?.str("name")?.takeIf { it.isNotBlank() }).joinToString(" · ")
        else -> item.type
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.fillMaxWidth().padding(top = 4.dp, bottom = 4.dp),
    ) {
        Box(Modifier.size(5.dp).background(MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f), CircleShape))
        Spacer(Modifier.width(9.dp))
        Text(
            label,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun GeneratedImageKnot(item: ItemState, running: Boolean, client: HelmClient) {
    val path = item.raw?.str("savedPath") ?: item.raw?.str("path")
    SimpleKnot(running, if (running) "Generating an image" else "Generated an image", shortenPath(path ?: "").second)
    if (running && path == null) {
        GenerationVeil(GenKind.Image, Modifier.padding(top = 5.dp, end = 4.dp), contentDescription = "Generating an image")
    }
    if (path != null) {
        InlineArtifact(
            client = client,
            path = path,
            kindHint = "image",
            revealOnLoad = true,
            modifier = Modifier.fillMaxWidth().padding(top = 5.dp),
        )
    }
}

@Composable
/**
 * A tool step as one plain-language line, the way ChatGPT and Claude show
 * "Searching the web…": what it is doing while live, what came of it after.
 * Tap for the raw knot; the payload itself is untouched.
 */
private fun ActivityKnot(item: ItemState, running: Boolean, client: HelmClient, focus: Boolean = false, raw: @Composable () -> Unit) {
    // A tap is the owner's word for this step; until then the focused step stays open.
    var chosen by remember(item.id) { mutableStateOf<Boolean?>(null) }
    val expanded = chosen ?: focus
    val input = remember(item.id, item.status, item.output.length, item.raw) { online.luchik.helm.state.narrationInput(item) }
    val narration = ToolNarration.narrationFor(client, input)
    val fallback = remember(input) { fallbackNarration(item, input) }
    val failed = narrationStatus(item) == "failed"
    val line = if (failed || item.status == "declined") fallback.done
        else if (running) narration?.doing?.ifBlank { null } ?: fallback.doing
        else narration?.done?.ifBlank { null } ?: fallback.done.ifBlank { null } ?: narration?.doing?.ifBlank { null } ?: fallback.doing
    Column(Modifier.fillMaxWidth()) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth().heightIn(min = 40.dp).expandableSemantics(expanded)
                .semantics { contentDescription = line }.pressable { chosen = !expanded }.padding(vertical = 6.dp),
        ) {
            // The age and the chevron follow the sentence itself — a column of ages and arrows pinned
            // to the right edge read as a table, which the owner rejected ("too uniform, too lined up").
            val age = if (running) null else item.completedAtMs?.let { relativeToolAge(it, LocalToolClock.current.value) }
            val labelSize = MaterialTheme.typography.labelSmall.fontSize
            Text(
                buildAnnotatedString {
                    append(line)
                    if (age != null) {
                        append("  ")
                        withStyle(SpanStyle(color = Palette.TextGhost, fontSize = labelSize)) { append(age) }
                    }
                    append(" ")
                    appendInlineContent("chevron", "›")
                },
                inlineContent = mapOf(
                    "chevron" to InlineTextContent(Placeholder(14.sp, 12.sp, PlaceholderVerticalAlign.TextCenter)) {
                        StrokeIcon(Glyph.ChevronRight, Palette.TextGhost, 12.dp, Modifier.graphicsLayer { rotationZ = if (expanded) 90f else 0f })
                    },
                ),
                style = MaterialTheme.typography.bodySmall.copy(textDirection = TextDirection.Content),
                color = if (running) Palette.TextDim else Palette.TextFaint,
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
            )
        }
        if (expanded) raw()
    }
}

@Composable
private fun SimpleKnot(running: Boolean, title: String, detail: String, failed: Boolean = false) {
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().padding(vertical = 7.dp)) {
        Column(Modifier.weight(1f)) {
            Text(
                title,
                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Normal),
                color = MaterialTheme.colorScheme.onSurface,
            )
            if (detail.isNotBlank()) {
                Text(
                    detail,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun MediaKnot(item: ItemState, client: HelmClient) {
    // Codex names some files as `file:///…` URLs; the media route wants the path.
    val rawPath = item.raw?.str("path") ?: item.raw?.str("savedPath") ?: return
    val path = remember(rawPath) { normalizeArtifactPath(rawPath) ?: rawPath }
    val source = item.raw?.str("sourcePath")
    val spec = remember(path) { artifactSpec(path) }
    Column(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
        SimpleKnot(
            running = false,
            // An imageView is what the agent looked at (view_image, a Read of a screenshot).
            title = when (spec.kind) {
                ArtifactKind.Image -> "Viewed an image"
                ArtifactKind.Video -> "Viewed a video"
                ArtifactKind.Audio -> "Listened to audio"
                ArtifactKind.Model3d -> "Viewed a 3D model"
                ArtifactKind.Text, ArtifactKind.File -> "Opened a file"
            },
            detail = shortenPath(source ?: path).second,
        )
        val width = item.raw?.long("width") ?: 0L
        val height = item.raw?.long("height") ?: 0L
        // A heavy original (a 4 MB PNG capture) comes with the light copy the model saw: draw that.
        val preview = remember(item.raw) { normalizeArtifactPath(item.raw?.str("preview")) }
        InlineArtifact(
            client = client,
            path = preview ?: path,
            modifier = Modifier
                .padding(top = 2.dp, end = 4.dp)
                .fillMaxWidth()
                .heightIn(max = if (spec.kind == ArtifactKind.Image) 360.dp else 2000.dp),
            displayName = shortenPath(source ?: path).second,
            aspectRatio = if (width > 0 && height > 0) width.toFloat() / height else null,
        )
    }
}

@Composable
private fun GenKnot(item: ItemState, client: HelmClient) {
    val raw = item.raw
    val kind = raw?.str("kind") ?: "image"
    val status = raw?.str("status") ?: "working"
    val path = raw?.str("path")
    val working = status == "working"

    Column(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
        SimpleKnot(
            running = working,
            title = when {
                working -> "Generating ${if (kind == "speech") "speech" else kind}"
                status == "failed" -> "Generation failed"
                else -> "Generated ${if (kind == "speech") "speech" else kind}"
            },
            detail = if (status == "failed") raw?.str("error") ?: "failed"
            else oneLine(raw?.str("prompt") ?: "", 70),
            failed = status == "failed",
        )
        if (working) {
            GenerationVeil(
                GenKind.fromId(kind) ?: GenKind.Image,
                Modifier.padding(top = 2.dp, end = 4.dp),
                contentDescription = "Generating $kind",
            )
        }
        if (path != null && !working && status != "failed") {
            InlineArtifact(
                client = client,
                path = path,
                kindHint = kind,
                revealOnLoad = true,
                modifier = Modifier
                    .padding(top = 2.dp, end = 4.dp)
                    .fillMaxWidth()
                    .heightIn(max = if (kind == "image") 360.dp else 2000.dp),
            )
        }
    }
}

// --------------------------------------------------------------- evidence

private const val TOOL_EVIDENCE_CAP_CHARS = 8_000

/** Collapsed: head+tail within the section cap. "Show full": still bounded by the hard ceiling. */
private fun evidenceCap(text: String?, full: Boolean): String? = text?.let {
    if (full) capForDisplay(it, EVIDENCE_HARD_CAP_CHARS, Int.MAX_VALUE).text
    else capForDisplay(it, TOOL_EVIDENCE_CAP_CHARS).text
}

@Composable
private fun ToolEvidenceSection(label: String, text: String?, failed: Boolean = false, capHeight: Boolean = true) {
    if (text.isNullOrBlank()) return
    Column(
        Modifier.fillMaxWidth().padding(top = 6.dp, end = 4.dp)
            .background(Palette.Surface, RoundedCornerShape(8.dp))
            .padding(horizontal = 11.dp, vertical = 9.dp),
    ) {
        Text(
            tr(label),
            style = MaterialTheme.typography.labelMedium,
            color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
        )
        SelectionContainer {
            Text(
                text,
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = Fonts.mono(), lineHeight = 20.sp),
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.padding(top = 6.dp).fillMaxWidth()
                    .then(if (capHeight) Modifier.heightIn(max = 240.dp).verticalScroll(rememberScrollState()) else Modifier),
            )
        }
    }
}

@Composable
private fun EvidenceBox(visible: Boolean, capHeight: Boolean = true, content: @Composable () -> Unit) {
    AnimatedVisibility(
        visible = visible,
        enter = Motion.enterOrNone(fadeIn(Motion.enterTween(150)) + expandVertically(Motion.enterTween(210))),
        exit = Motion.exitOrNone(fadeOut(Motion.exitTween(100)) + shrinkVertically(Motion.exitTween(170))),
    ) {
        Box(
            Modifier
                .padding(top = 8.dp, end = 4.dp)
                .fillMaxWidth()
                .background(
                    Palette.Surface,
                    RoundedCornerShape(8.dp),
                ),
        ) {
            Box(
                Modifier
                    // The focused step grows with its output; the text caps still bound it.
                    .then(if (capHeight) Modifier.heightIn(max = 220.dp).verticalScroll(rememberScrollState()) else Modifier)
                    .padding(horizontal = 11.dp, vertical = 9.dp),
            ) {
                content()
            }
        }
    }
}

private fun noOutput(running: Boolean) = if (running) "No output yet" else "No output"

@Composable
private fun EvidenceText(label: String, text: String?) {
    if (text.isNullOrBlank()) return
    // Wrapped, never horizontally scrolled: one unbroken 4.5 MB output line in a
    // horizontalScroll is what held the main thread for >10 s. Head+tail by
    // default; "Show all" widens to the hard ceiling and stays wrapped.
    var showAll by rememberSaveable(label) { mutableStateOf(false) }
    val shown = remember(text, showAll) {
        if (showAll) capForDisplay(text, EVIDENCE_HARD_CAP_CHARS, Int.MAX_VALUE) else capForDisplay(text)
    }
    Column {
        Text(
            label,
            style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.sans(), fontWeight = FontWeight.Normal, letterSpacing = 0.sp),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        SelectionContainer { Text(
            shown.text,
            style = MaterialTheme.typography.bodySmall.copy(
                fontFamily = Fonts.mono(),
                lineHeight = 18.sp,
            ),
            color = MaterialTheme.colorScheme.onSurface,
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 3.dp, bottom = if (shown.capped) 0.dp else 9.dp),
        ) }
        if (shown.capped) {
            Text(
                if (showAll) tr("The rest is on the desktop") else tr("Show all"),
                color = Palette.TextGhost,
                fontFamily = Fonts.mono(),
                fontSize = 10.5.sp,
                modifier = Modifier
                    .then(if (showAll) Modifier else Modifier.pressable { showAll = true })
                    .padding(vertical = 6.dp),
            )
        }
    }
}

// -------------------------------------------------------------- proof line

/** Dashboard count-up: numbers tick to their value, effects-spring, no overshoot. */
@Composable
private fun tickUp(target: Int): Int {
    if (Motion.reduced) return target
    // Born at the value we first saw, not at zero. A finished turn scrolling
    // back into view is not a new event — starting from 0 made every old proof
    // line replay its count-up on every scroll pass. Only a change that happens
    // while this line is on screen is worth ticking.
    val value = remember { androidx.compose.animation.core.Animatable(target.toFloat()) }
    LaunchedEffect(target) {
        value.animateTo(target.toFloat(), androidx.compose.animation.core.spring(1f, 300f))
    }
    return value.value.toInt()
}

@Composable
private fun ProofLine(
    machinery: List<ItemState>,
    phase: TurnPhase,
) {
    val commands = tickUp(machinery.count { it.type == "commandExecution" || it.type == "tiller/term" })
    val edits = tickUp(machinery.count { it.type == "fileChange" })
    val tools = tickUp(machinery.count { it.type == "mcpToolCall" || it.type == "dynamicToolCall" })
    val searches = tickUp(machinery.count { it.type == "webSearch" })
    val failed = machinery.count(::receiptFailed)
    val activity = buildList {
        if (commands > 0) add("$commands command${if (commands == 1) "" else "s"}")
        if (edits > 0) add("$edits edit${if (edits == 1) "" else "s"}")
        if (tools > 0) add("$tools tool${if (tools == 1) "" else "s"}")
        if (searches > 0) add("$searches search${if (searches == 1) "" else "es"}")
    }
    val outcome = when {
        failed > 0 || phase == TurnPhase.Failed -> "Needs attention"
        phase == TurnPhase.Stopped -> "Stopped"
        phase == TurnPhase.Resolved -> "Completed"
        else -> "Working"
    }
    val label = (listOf(outcome) + activity).joinToString("  ·  ")
    val proven = phase == TurnPhase.Resolved && failed == 0

    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .padding(horizontal = 4.dp, vertical = 8.dp),
    ) {
        Box(
            Modifier.size(7.dp).background(
                when {
                    failed > 0 || phase == TurnPhase.Failed -> MaterialTheme.colorScheme.error
                    proven -> Palette.Ok
                    else -> MaterialTheme.colorScheme.onSurfaceVariant
                },
                CircleShape,
            ),
        )
        Spacer(Modifier.width(9.dp))
        Text(
            label,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.weight(1f),
        )
    }
}
