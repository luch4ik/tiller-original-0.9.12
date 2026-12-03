package online.luchik.helm.ui

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.togetherWith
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import online.luchik.helm.ui.fx.auroraBrush

/**
 * Size tokens for the house controls. The phone keeps Tiller's rhythm (rows ≥ 60 dp, keys 48 dp);
 * the Android Auto host gets thumb-sized, glanceable controls from the same components.
 */
@Immutable
data class ControlMetrics(
    val car: Boolean,
    val rowMinHeight: Dp,
    val keyHeight: Dp,
    val nameSize: TextUnit,
    val stateSize: TextUnit,
    val keyText: TextUnit,
    val glyph: Dp,
    val gutter: Dp,
    val switchWidth: Dp,
    val switchHeight: Dp,
    val roundKey: Dp,
    val corner: Dp,
)

internal val PhoneControls = ControlMetrics(
    car = false, rowMinHeight = 60.dp, keyHeight = 48.dp, nameSize = 15.sp, stateSize = 12.5.sp,
    keyText = 13.5.sp, glyph = 18.dp, gutter = 32.dp, switchWidth = 46.dp, switchHeight = 28.dp,
    roundKey = 52.dp, corner = 12.dp,
)

/**
 * Google's Design for Driving: touch targets ≥ 76 × 76 dp, ≥ 23 dp apart, legible in a 2-second
 * glance (developers.google.com/cars/design/design-foundations/visual-principles).
 */
internal val CarControls = ControlMetrics(
    car = true, rowMinHeight = 88.dp, keyHeight = 76.dp, nameSize = 22.sp, stateSize = 17.sp,
    keyText = 18.sp, glyph = 28.dp, gutter = 44.dp, switchWidth = 64.dp, switchHeight = 38.dp,
    roundKey = 76.dp, corner = 18.dp,
)

/** Space between car targets (the driving guideline asks ≥ 23 dp). */
internal val CarGap = 24.dp

/** The car display gets the car metrics; everything else the phone's. */
@Composable
internal fun controlMetrics(): ControlMetrics =
    if (LocalSheetHost.current == SheetHost.Car) CarControls else PhoneControls

// ------------------------------------------------------------------ switch

/**
 * The one on/off switch (settings rows and house devices). The thumb travels on SNAP and the
 * aurora track fades in under it — both read in the draw phase, so a flip never recomposes the row.
 * [busy] rings the thumb with a stepped spinner while a command is unconfirmed.
 */
@Composable
internal fun ToggleSwitch(
    checked: Boolean,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    busy: Boolean = false,
    width: Dp = 34.dp,
    height: Dp = 20.dp,
) {
    val position by animateFloatAsState(
        if (checked) 1f else 0f, Motion.specOrSnap(Motion.snap), label = "switchThumb",
    )
    val lit by animateFloatAsState(
        if (checked && enabled) 1f else 0f, Motion.specOrSnap(Motion.snap), label = "switchLit",
    )
    val step = remember { mutableIntStateOf(0) }
    LaunchedEffect(busy, Motion.reduced) {
        if (busy && !Motion.reduced) while (true) { kotlinx.coroutines.delay(84); step.intValue = (step.intValue + 1) % 12 }
    }
    val offThumb = if (enabled) Color(0xFF7A7A7A) else Palette.Hint
    Box(
        modifier.size(width, height).drawBehind {
            val r = size.height / 2f
            val corner = CornerRadius(r, r)
            drawRoundRect(if (enabled) Color.White.copy(alpha = 0.09f) else Palette.Highest, cornerRadius = corner)
            if (lit > 0.002f) drawRoundRect(auroraBrush(size.width, 0.95f * lit), cornerRadius = corner)
            val inset = size.height * 0.1f
            val d = size.height - inset * 2f
            val center = Offset(inset + d / 2f + position * (size.width - size.height), size.height / 2f)
            if (lit > 0.002f) {
                drawCircle(
                    Brush.radialGradient(listOf(Palette.Accent.copy(alpha = 0.38f * lit), Color.Transparent), center, d),
                    radius = d, center = center,
                )
            }
            drawCircle(lerp(offThumb, Palette.Accent, lit), d / 2f, center)
            if (busy) {
                val ring = d * 0.32f
                drawArc(
                    color = Palette.Canvas.copy(alpha = 0.85f),
                    startAngle = -90f + step.intValue * 30f, sweepAngle = 250f, useCenter = false,
                    topLeft = Offset(center.x - ring, center.y - ring), size = Size(ring * 2, ring * 2),
                    style = Stroke(width = d * 0.13f, cap = StrokeCap.Round),
                )
            }
        },
    )
}

// --------------------------------------------------------------------- key

/**
 * The house's key: a filled near-black surface (no outline) that compresses under the thumb.
 * [lit] fills it with the accent wash and inks the label — the state is the fill, so a key is
 * labelled with what it is ("kitchen", "cool", "Volume up"), never with a state word.
 * [dot] adds a lit/hollow state dot for keys that are switches.
 */
@Composable
internal fun HouseKey(
    label: String?,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    glyph: Glyph? = null,
    lit: Boolean = false,
    enabled: Boolean = true,
    busy: Boolean = false,
    dot: Boolean = false,
    description: String? = null,
    state: String? = null,
    role: Role = Role.Button,
    metrics: ControlMetrics = controlMetrics(),
    height: Dp = metrics.keyHeight,
    shape: Shape = RoundedCornerShape(metrics.corner),
    onLongClick: (() -> Unit)? = null,
    glyphRotation: Float = 0f,
    haptic: Boolean = true,
    /** No surface of its own (a header glyph key); still compresses and ripples. */
    quiet: Boolean = false,
    /** One step brighter surface, for keys that sit on a tile. */
    raised: Boolean = false,
) {
    val fill by animateFloatAsState(if (lit) 1f else 0f, Motion.specOrSnap(Motion.snap), label = "keyFill")
    val ink by animateColorAsState(
        when {
            !enabled -> Palette.TextGhost
            lit -> Palette.Accent
            else -> Palette.TextDim
        },
        Motion.specOrSnap(Motion.snapColor), label = "keyInk",
    )
    Row(
        modifier
            .heightIn(min = height)
            // Clip first so the ripple keeps the key's shape; pressable before the paint — see
            // Motion.pressable — so the fill compresses with the label.
            .clip(shape)
            .pressable(scaleTo = 0.96f, enabled = enabled && !busy, haptic = haptic, onLongClick = onLongClick, onClick = onClick)
            .drawBehind {
                if (!quiet) drawRect(if (raised) Palette.High else Palette.Surface)
                if (fill > 0.002f) drawRect(Palette.Accent.copy(alpha = 0.17f * fill))
            }
            .semantics {
                this.role = role
                description?.let { contentDescription = it }
                state?.let { stateDescription = it }
                if (role == Role.RadioButton || role == Role.Tab) selected = lit
                // A switch key reports checked/unchecked (TalkBack "on/off", Maestro `checked:`).
                if (role == Role.Switch) toggleableState = ToggleableState(lit)
            }
            .padding(horizontal = if (metrics.car) 16.dp else 12.dp)
            .alpha(if (enabled) 1f else 0.55f),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
    ) {
        // One leading mark: the spinner while a command is out, else the state dot, else the glyph.
        val spinner = if (metrics.car) 18.dp else 13.dp
        when {
            busy -> RunSpinner(size = spinner, color = Palette.Accent, strokeWidth = 1.6.dp)
            dot -> StateDot(lit = lit, size = if (metrics.car) 10.dp else 7.dp)
            glyph != null -> StrokeIcon(
                glyph, ink, if (metrics.car) 22.dp else 15.dp,
                modifier = if (glyphRotation != 0f) Modifier.rotate(glyphRotation) else Modifier,
            )
        }
        if ((busy || dot || glyph != null) && label != null) Spacer(Modifier.width(8.dp))
        label?.let {
            Text(
                it,
                color = ink,
                fontFamily = Fonts.sans(),
                fontSize = metrics.keyText,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/** A state dot: lit = filled accent, off = a hollow grey ring. Animated with the key's fill. */
@Composable
internal fun StateDot(lit: Boolean, size: Dp = 7.dp, color: Color = Palette.Accent) {
    val fill by animateFloatAsState(if (lit) 1f else 0f, Motion.specOrSnap(Motion.snap), label = "dot")
    Box(
        Modifier.size(size).drawBehind {
            val r = this.size.minDimension / 2f
            if (fill < 0.999f) {
                drawCircle(Palette.TextGhost.copy(alpha = 1f - fill), r - 0.6.dp.toPx(), style = Stroke(1.2.dp.toPx()))
            }
            if (fill > 0.002f) drawCircle(color.copy(alpha = fill), r)
        },
    )
}

/** A row of mutually exclusive keys (AC mode, fan): the selected one is lit. */
@Composable
internal fun <T> SegmentedKeys(
    options: List<T>,
    selected: T?,
    label: (T) -> String,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    groupLabel: String? = null,
) {
    Row(
        modifier.fillMaxWidth().semantics { groupLabel?.let { contentDescription = it } },
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        options.forEach { option ->
            val text = label(option)
            HouseKey(
                label = text,
                lit = option == selected,
                enabled = enabled,
                role = Role.RadioButton,
                description = listOfNotNull(groupLabel, text).joinToString(" "),
                modifier = Modifier.weight(1f),
                onClick = { if (option != selected) onSelect(option) },
            )
        }
    }
}

/** A round key for steppers and power: a glyph in a filled circle. */
@Composable
internal fun RoundKey(
    glyph: Glyph,
    description: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    lit: Boolean = false,
    metrics: ControlMetrics = controlMetrics(),
) {
    HouseKey(
        label = null,
        glyph = glyph,
        lit = lit,
        enabled = enabled,
        description = description,
        onClick = onClick,
        metrics = metrics,
        height = metrics.roundKey,
        shape = CircleShape,
        modifier = modifier.width(metrics.roundKey),
    )
}

// ------------------------------------------------------------------ words

/**
 * A state line whose words cross-fade with a 4 dp rise when they change ("turning on…" → "on"),
 * so a confirmation reads as an event, not a flicker. Single line, ellipsized.
 */
@Composable
internal fun StateLine(
    text: String,
    color: Color = Palette.TextFaint,
    size: TextUnit = 12.5.sp,
    modifier: Modifier = Modifier,
    mono: Boolean = false,
) {
    AnimatedContent(
        targetState = text,
        transitionSpec = {
            Motion.contentOrNone(
                (fadeIn(Motion.enterTween(140)) + slideInVertically(Motion.enterTween(140)) { it / 5 }) togetherWith
                    fadeOut(Motion.exitTween(90)),
            ) using SizeTransform(clip = false)
        },
        label = "stateLine",
        modifier = modifier,
    ) { words ->
        val tint by animateColorAsState(color, Motion.specOrSnap(Motion.snapColor), label = "stateInk")
        Text(
            words,
            color = tint,
            fontFamily = if (mono) Fonts.mono() else Fonts.sans(),
            fontSize = size,
            lineHeight = size * 1.35f,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** Group word above a room or section: lowercase mono ghost, the drawer's and settings' hand. */
@Composable
internal fun RoomLabel(text: String, modifier: Modifier = Modifier, trailing: String? = null) {
    val metrics = controlMetrics()
    Row(
        modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = if (metrics.car) 0.dp else 18.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            tr(text).lowercase(),
            color = Palette.TextGhost,
            fontFamily = Fonts.mono(),
            fontSize = if (metrics.car) 13.sp else 11.sp,
            lineHeight = 15.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f).semantics { heading() },
        )
        trailing?.let {
            Text(it, color = Palette.TextGhost, fontFamily = Fonts.mono(), fontSize = if (metrics.car) 13.sp else 11.sp)
        }
    }
}

/** How loud a [StatusNote] is: grey information, amber needs-you, red failed. */
enum class NoteTone { Quiet, Attention, Failed }

/**
 * The one empty/error/offline pattern: glyph, sentence, optional detail, optional action key.
 * Attention and Failed sit on their semantic wash; Quiet sits on black.
 */
@Composable
internal fun StatusNote(
    title: String,
    modifier: Modifier = Modifier,
    detail: String? = null,
    tone: NoteTone = NoteTone.Quiet,
    glyph: Glyph = if (tone == NoteTone.Quiet) Glyph.Sensor else Glyph.Alert,
    action: String? = null,
    actionBusy: Boolean = false,
    onAction: (() -> Unit)? = null,
) {
    val metrics = controlMetrics()
    val ink = when (tone) {
        NoteTone.Quiet -> Palette.TextFaint
        NoteTone.Attention -> Palette.Warn
        NoteTone.Failed -> Palette.Bad
    }
    val wash = when (tone) {
        NoteTone.Quiet -> Color.Transparent
        NoteTone.Attention -> Palette.WarnWash
        NoteTone.Failed -> Palette.DelWash
    }
    Row(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(metrics.corner))
            .drawBehind { drawRect(wash) }
            .semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        StrokeIcon(glyph, ink, metrics.glyph)
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                title,
                color = if (tone == NoteTone.Quiet) Palette.TextDim else Palette.Text,
                fontFamily = Fonts.sans(),
                fontSize = if (metrics.car) 16.sp else 13.5.sp,
                lineHeight = if (metrics.car) 21.sp else 18.sp,
            )
            detail?.let {
                Text(
                    it,
                    color = Palette.TextFaint,
                    fontFamily = Fonts.sans(),
                    fontSize = if (metrics.car) 14.sp else 12.sp,
                    lineHeight = if (metrics.car) 19.sp else 16.sp,
                )
            }
        }
        if (action != null && onAction != null) {
            Spacer(Modifier.width(10.dp))
            HouseKey(
                label = action,
                busy = actionBusy,
                onClick = onAction,
                modifier = Modifier.widthIn(min = 72.dp),
            )
        }
    }
}

/** A labelled control line ("mode", "fan", "timer") — mono ghost word, then the keys under it. */
@Composable
internal fun ControlLine(label: String, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val metrics = controlMetrics()
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            tr(label).lowercase(),
            color = Palette.TextGhost,
            fontFamily = Fonts.mono(),
            fontSize = if (metrics.car) 13.sp else 11.sp,
        )
        content()
    }
}

/** Big readout between two round keys (AC temperature, TV volume). */
@Composable
internal fun Stepper(
    value: String,
    unitHint: String?,
    minusDescription: String,
    plusDescription: String,
    onMinus: () -> Unit,
    onPlus: () -> Unit,
    modifier: Modifier = Modifier,
    minusEnabled: Boolean = true,
    plusEnabled: Boolean = true,
    pending: Boolean = false,
    level: Float? = null,
) {
    val metrics = controlMetrics()
    Row(modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        RoundKey(Glyph.Minus, minusDescription, onMinus, enabled = minusEnabled)
        Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
            Text(
                value,
                color = if (pending) Palette.Accent else Palette.Text,
                fontFamily = Fonts.sans(),
                fontWeight = FontWeight.Normal,
                fontSize = if (metrics.car) 44.sp else 36.sp,
                lineHeight = if (metrics.car) 48.sp else 40.sp,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            )
            unitHint?.let {
                Text(it, color = Palette.TextFaint, fontFamily = Fonts.sans(), fontSize = if (metrics.car) 14.sp else 12.sp)
            }
            level?.let { fraction ->
                Spacer(Modifier.height(6.dp))
                LevelBar(fraction, Modifier.width(if (metrics.car) 180.dp else 132.dp))
            }
        }
        RoundKey(Glyph.Plus, plusDescription, onPlus, enabled = plusEnabled)
    }
}

/** A thin level bar (TV volume): accent fill over a High track, animated with SNAP. */
@Composable
internal fun LevelBar(fraction: Float, modifier: Modifier = Modifier) {
    val shown by animateFloatAsState(fraction.coerceIn(0f, 1f), Motion.specOrSnap(Motion.snap), label = "level")
    Box(
        modifier.height(4.dp).drawBehind {
            val r = CornerRadius(size.height / 2f)
            drawRoundRect(Palette.High, cornerRadius = r)
            drawRoundRect(Palette.Accent, size = Size(size.width * shown, size.height), cornerRadius = r)
        },
    )
}
