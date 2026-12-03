package online.luchik.helm.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.togetherWith
import androidx.compose.animation.core.Easing
import androidx.compose.animation.core.FastOutLinearInEasing
import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.SpringSpec
import androidx.compose.animation.core.VisibilityThreshold
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.ui.draw.drawBehind
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp

/**
 * The motion vocabulary. Four springs, used everywhere — nothing animates with
 * an ad-hoc curve, which is what makes the whole surface feel like one machine.
 * Converted from the web client's motion.ts (stiffness/damping/mass triples)
 * to Compose's mass-1 (dampingRatio, stiffness) form.
 *
 *   SNAP  — entrances and small state flips; quick, no overshoot
 *   POP   — badges, chips, decisions; a touch of overshoot so it's *felt*
 *   GLIDE — height/reflow; soft, settles without bounce
 *   SLIDE — sheets and docks; heavy panel, critically damped
 */
object Motion {
    const val SNAP_RATIO = 1f
    const val SNAP_STIFF = 747f
    const val POP_RATIO = 0.71f
    const val POP_STIFF = 1067f
    const val GLIDE_RATIO = 0.98f
    const val GLIDE_STIFF = 300f
    const val SLIDE_RATIO = 1f
    const val SLIDE_STIFF = 467f

    /**
     * One pond event, one clock. The tier-0 rings ([Modifier.splash]) and the
     * tier-1 refraction ([RippleReveal]) are the same splash seen at two
     * scales, so they share a duration and cannot drift: they used to run 550ms
     * and 1100ms off the same nonce, which read as two things happening.
     */
    const val RIPPLE_MS = 620

    /**
     * Reduce-motion master switch (WCAG 2.2.2/2.3.3): system preference OR the
     * settings toggle. When set, every infinite loop (spin, shimmer, pulse,
     * caret), entrance spring, and shader effect goes still — state changes
     * stay instant and legible. Set at app start; the settings row flips it live.
     */
    var reduced by androidx.compose.runtime.mutableStateOf(false)

    /**
     * Recompute from the settings toggle and the live OS preference.
     *
     * This used to run once, in a `LaunchedEffect(Unit)` that never re-ran, so
     * turning on Android's "Remove animations" while Tiller sat in the
     * background left the app animating until the process restarted — while
     * the settings sheet, which reads the OS value every recomposition,
     * simultaneously displayed "Reduced by Android's accessibility setting"
     * and disabled its own switch. The label and the behaviour disagreed.
     * Call this at launch and on every resume.
     */
    fun refreshReduced() {
        reduced = online.luchik.helm.Storage.get("reduceFx") == "on" || systemReduceMotion()
    }

    val snap: SpringSpec<Float> = spring(SNAP_RATIO, SNAP_STIFF)
    val pop: SpringSpec<Float> = spring(POP_RATIO, POP_STIFF)
    val glide: SpringSpec<Float> = spring(GLIDE_RATIO, GLIDE_STIFF)
    val slide: SpringSpec<Float> = spring(SLIDE_RATIO, SLIDE_STIFF)

    /**
     * The two easings the vocabulary was missing. Every `tween(n)` in the app
     * used to take Compose's default [FastOutSlowInEasing] — the *on-screen
     * movement* curve — including on entrances, where it delays the moment the
     * user is actually watching. M3 pairs an emphasized-decelerate entrance
     * with an emphasized-accelerate exit (MOTION-RESEARCH.md §1); these are
     * Compose's equivalents. Movement between two on-screen positions keeps
     * FastOutSlowIn — pass nothing for that case.
     */
    val enterEasing: Easing = LinearOutSlowInEasing
    val exitEasing: Easing = FastOutLinearInEasing

    /** `tween` for something arriving — decelerates into place. */
    fun <T> enterTween(durationMillis: Int): FiniteAnimationSpec<T> =
        tween(durationMillis, easing = enterEasing)

    /** `tween` for something leaving — accelerates away. */
    fun <T> exitTween(durationMillis: Int): FiniteAnimationSpec<T> =
        tween(durationMillis, easing = exitEasing)

    val snapOffset: SpringSpec<IntOffset> =
        spring(SNAP_RATIO, SNAP_STIFF, IntOffset.VisibilityThreshold)

    /**
     * SNAP for colour and size. State flips on controls (a switch's track, a key's fill, a glyph's
     * ink) use these: critically damped, so an *effect* never overshoots — only spatial motion may
     * (the M3 rule MOTION-RESEARCH.md adopted).
     */
    val snapColor: SpringSpec<Color> = spring(SNAP_RATIO, SNAP_STIFF)
    val snapDp: SpringSpec<Dp> = spring(SNAP_RATIO, SNAP_STIFF, Dp.VisibilityThreshold)
    val glideOffset: SpringSpec<IntOffset> =
        spring(GLIDE_RATIO, GLIDE_STIFF, IntOffset.VisibilityThreshold)

    /** Press feedback: firm spring, no bounce — release retargets smoothly. */
    val press: SpringSpec<Float> = spring(1f, 900f)

    /** Keep transition call-sites structurally stable while making the
     * reduced-motion setting an immediate, live switch. */
    fun enterOrNone(transition: EnterTransition): EnterTransition =
        if (reduced) EnterTransition.None else transition

    fun exitOrNone(transition: ExitTransition): ExitTransition =
        if (reduced) ExitTransition.None else transition

    fun contentOrNone(transform: ContentTransform): ContentTransform =
        if (reduced) EnterTransition.None togetherWith ExitTransition.None else transform

    fun <T> specOrSnap(spec: FiniteAnimationSpec<T>): FiniteAnimationSpec<T> =
        if (reduced) androidx.compose.animation.core.snap() else spec
}

// ----------------------------------------------------------------- shimmer

/**
 * Solid text with a slow opacity breath — attention states ("thinking",
 * "reconnecting") read as alive without layout motion or gradient tricks
 * (gradient-clipped text rendered dark on Samsung Internet; solid survives
 * everything, and the draw-phase read costs no recomposition).
 */
/** True when the OS asks for reduced motion (a11y setting / animator scale 0). */
expect fun systemReduceMotion(): Boolean

/** Loading silhouettes drawn without recomposing the surrounding screen. */
@Composable
fun LoadingLine(fraction: Float = 1f) {
    val phase = if (Motion.reduced) null else rememberInfiniteTransition(label = "loadingSweep").animateFloat(
        initialValue = -1f, targetValue = 2f,
        animationSpec = infiniteRepeatable(tween(1400, easing = androidx.compose.animation.core.LinearEasing)),
        label = "loadingPosition",
    )
    Canvas(Modifier.fillMaxWidth(fraction).height(8.dp)) {
        drawRoundRect(Palette.High, cornerRadius = androidx.compose.ui.geometry.CornerRadius(4.dp.toPx()))
        phase?.let {
            val x = it.value * size.width
            drawRoundRect(
                brush = androidx.compose.ui.graphics.Brush.horizontalGradient(
                    listOf(androidx.compose.ui.graphics.Color.Transparent, Palette.Text.copy(alpha = 0.09f), androidx.compose.ui.graphics.Color.Transparent),
                    startX = x - size.width * .35f, endX = x + size.width * .35f,
                ),
                cornerRadius = androidx.compose.ui.geometry.CornerRadius(4.dp.toPx()),
            )
        }
    }
}

@Composable
fun Modifier.shimmer(): Modifier {
    if (Motion.reduced) return this
    val alpha by rememberInfiniteTransition(label = "shimmer").animateFloat(
        initialValue = 0.6f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(950), RepeatMode.Reverse),
        label = "shimmerAlpha",
    )
    return graphicsLayer { this.alpha = alpha }
}

/**
 * An alpha that breathes between [low] and [high] over one full [periodMs] cycle (a triangle, exactly what
 * `tween + RepeatMode.Reverse` gave), read in the draw phase — but quantised to [steps] levels and written
 * only when the level changes. An infinite transition invalidates its layer on every vsync for as long as
 * it lives: the live caret and the running-marker pulse alone kept a 120 Hz phone drawing ~1100 frames
 * per 9 s of a turn (2026-09-20 review). Sixteen steps over a second is ~32 updates a second; the eye
 * cannot tell them from the tween, and the frames in between are not drawn at all.
 */
@Composable
fun Modifier.steppedPulse(low: Float, high: Float, periodMs: Int, steps: Int = 16): Modifier {
    if (Motion.reduced) return this
    var level by remember { androidx.compose.runtime.mutableIntStateOf(steps) }
    LaunchedEffect(periodMs, steps) {
        val started = kotlin.time.TimeSource.Monotonic.markNow()
        while (true) {
            val phase = (started.elapsedNow().inWholeMilliseconds % periodMs).toFloat() / periodMs
            val tri = if (phase < 0.5f) phase * 2 else 2 - phase * 2
            level = (tri * steps).toInt().coerceIn(0, steps)
            kotlinx.coroutines.delay((periodMs.toLong() / (steps * 2)).coerceAtLeast(84))
        }
    }
    return graphicsLayer { this.alpha = low + (high - low) * (level / steps.toFloat()) }
}

/** The glyph pulse — running markers breathe at 1.5s, opacity 1↔0.35. */
@Composable
fun Modifier.glyphPulse(enabled: Boolean = true): Modifier {
    if (!enabled || Motion.reduced) return this
    return steppedPulse(low = 0.35f, high = 1f, periodMs = 1500)
}

// ------------------------------------------------------------ press + tap

/**
 * Every control compresses under the thumb and carries one restrained,
 * bounded Material ripple. The scale is the shared physical response; the
 * ripple answers where the finger landed. Hero refraction remains reserved
 * for consequential transitions (connect/send), so the two tiers do not
 * compete. Both are silent under reduce motion.
 *
 * ## Chain order matters — put this BEFORE anything that paints
 *
 * This returns a `graphicsLayer`, and a graphicsLayer sits *inside* every draw
 * modifier that precedes it. So `Modifier.background(x).pressable {}` scales
 * only the content, and the background it is painted on stays rigid.
 *
 * That was the shipped behaviour at eleven call sites until 2026-09-04.
 * Measured on device (S23+, v0.8.1, the composer action circle at
 * `scaleTo = 0.9`, injected DOWN → screencap → CANCEL so no click fired):
 *
 *     mauve disc   124 x 124 px  ->  124 x 124 px    scale 1.000
 *     arrow glyph   35 x  33 px  ->   31 x  29 px    scale 0.886
 *
 * The disc was pixel-identical; only the 35px glyph moved. The correct order
 * is `.size(...).pressable { }.background(...)` — constraints, then press,
 * then paint. The touch target is unaffected either way, because padding that
 * follows the click node is already part of it.
 */
@Composable
fun Modifier.pressable(
    scaleTo: Float = 0.97f,
    enabled: Boolean = true,
    haptic: Boolean = true,
    onLongClick: (() -> Unit)? = null,
    onClick: () -> Unit,
): Modifier {
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    // A pointer resting on a control brightens it one step — the desktop's
    // only hover treatment: a High tint, no outline, no scale.
    val hovered by source.collectIsHoveredAsState()
    val indication = LocalIndication.current
    val scale by animateFloatAsState(
        targetValue = if (pressed && enabled) scaleTo else 1f,
        animationSpec = Motion.specOrSnap(Motion.press),
        label = "press",
    )
    return graphicsLayer { scaleX = scale; scaleY = scale }
        .drawBehind {
            if (hovered && enabled && !pressed) {
                val r = 7.dp.toPx()
                drawRoundRect(Palette.High.copy(alpha = 0.68f), cornerRadius = androidx.compose.ui.geometry.CornerRadius(r, r))
            }
        }
        .hoverable(source, enabled)
        .combinedClickable(
            interactionSource = source,
            indication = if (Motion.reduced) null else indication,
            enabled = enabled,
            onLongClick = onLongClick,
            // Every press in the app answers the finger — the tap must feel
            // like it moved something physical.
            onClick = {
                if (haptic) online.luchik.helm.Haptics.tick()
                onClick()
            },
        )
}

// --------------------------------------------------------------- busy state

/**
 * The one busy indicator, and the only one that answers reduce-motion.
 *
 * Material's `CircularProgressIndicator` drives itself from an
 * `InfiniteTransition` the app cannot reach, so [Motion.reduced] could never
 * silence it — which meant the reduce-motion switch did not actually stop the
 * render pipeline. Measured on device (S23+, v0.8.1, 2026-09-04) on a chat
 * screen parked on a queued turn with nothing on screen changing:
 *
 *     motion ON   324 frames / 3.4s   p50 20ms   100% over the 8.3ms budget
 *     motion OFF  319 frames / 3.4s   p50 24ms   100% over the 8.3ms budget
 *     screen covered by the drawer     p50  8ms
 *     transcript fling                 p50  7ms
 *
 * A static screen was the most expensive frame in the app, and the switch that
 * is supposed to stop that did nothing, because four bare spinners sat outside
 * the system. WCAG 2.2.2 wants the same thing: a queued run can spin for
 * minutes, so it needs a way to stop.
 *
 * Reduced draws the same arc, same weight, same footprint — just still.
 */
@Composable
fun RunSpinner(
    size: Dp = 18.dp,
    color: androidx.compose.ui.graphics.Color = Palette.Mauve,
    strokeWidth: Dp = 2.dp,
) {
    val reduced = Motion.reduced
    val step = remember { androidx.compose.runtime.mutableIntStateOf(0) }
    LaunchedEffect(reduced) {
        if (!reduced) while (true) { kotlinx.coroutines.delay(84); step.intValue = (step.intValue + 1) % 12 }
    }
    Canvas(Modifier.size(size)) {
        drawArc(color = color, startAngle = -90f + step.intValue * 30f, sweepAngle = 260f,
            useCenter = false, style = androidx.compose.ui.graphics.drawscope.Stroke(
                width = strokeWidth.toPx(), cap = androidx.compose.ui.graphics.StrokeCap.Round))
    }

}

// ------------------------------------------------------- pond punctuation

/**
 * One-shot expanding ring over the element — the pond ripple as event
 * punctuation (send, steer, decide). Fire by bumping [nonce]; [Motion.RIPPLE_MS]
 * and gone, draw-phase only, silent under reduce-motion.
 */
@Composable
fun Modifier.splash(
    nonce: Int,
    color: androidx.compose.ui.graphics.Color = Palette.Accent,
): Modifier = this // Off (owner, 2026-09-19 20:1x): the send splash read as decoration.

/**
 * Sonar rings while [active] — the mic's "I'm listening". Two staggered rings
 * expanding from the element edge, killed instantly by reduce-motion.
 */
@Composable
fun Modifier.sonar(
    active: Boolean,
    color: androidx.compose.ui.graphics.Color = Palette.Accent,
): Modifier {
    if (!active || Motion.reduced) return this
    val transition = rememberInfiniteTransition(label = "sonar")
    val rings = List(2) { index ->
        transition.animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                tween(1400, delayMillis = index * 700, easing = androidx.compose.animation.core.LinearEasing),
                RepeatMode.Restart,
            ),
            label = "sonar-$index",
        )
    }
    return this.then(
        Modifier.drawWithContent {
            drawContent()
            rings.forEach { ring ->
                val p = ring.value
                if (p <= 0.02f) return@forEach
                drawCircle(
                    color = color.copy(alpha = (1f - p) * 0.24f),
                    radius = (size.minDimension / 2f) * (0.8f + p * 0.9f),
                    style = androidx.compose.ui.graphics.drawscope.Stroke(width = 1.5.dp.toPx()),
                )
            }
        },
    )
}

// ------------------------------------------------------------ rollback shake

/**
 * One short horizontal shake — "that did not happen" — for a control whose optimistic change was
 * rolled back. Keyed on the failure's wall-clock time, not a counter: a lazy row that scrolls away
 * and back recomposes with the same failure, and must not shake again for an old one. Translation
 * only (layer, no relayout); nothing under reduce motion — the words beside it still say it.
 */
@Composable
fun Modifier.shake(failedAtMs: Long, amplitude: Dp = 6.dp): Modifier {
    val offset = remember { Animatable(0f) }
    LaunchedEffect(failedAtMs) {
        if (failedAtMs <= 0L || Motion.reduced) return@LaunchedEffect
        if (online.luchik.helm.state.nowMs() - failedAtMs > 600) return@LaunchedEffect
        offset.snapTo(0f)
        offset.animateTo(0f, androidx.compose.animation.core.keyframes {
            durationMillis = 320
            1f at 40
            -1f at 100
            0.66f at 160
            -0.66f at 220
            0.33f at 270
        })
    }
    return graphicsLayer { translationX = offset.value * amplitude.toPx() }
}

// --------------------------------------------------------------- skeletons

/**
 * One sweep phase for every skeleton block under it. Six rows of placeholders used to mean six
 * infinite transitions sweeping out of step; a list now breathes as one thing (one moving element
 * per region, MOTION-RESEARCH.md P1). Null under reduce motion: blocks stay still.
 */
internal val LocalSkeletonPhase = androidx.compose.runtime.staticCompositionLocalOf<androidx.compose.runtime.State<Float>?> { null }

@Composable
fun SkeletonGroup(content: @Composable () -> Unit) {
    val phase = if (Motion.reduced) null else rememberInfiniteTransition(label = "skeleton").animateFloat(
        initialValue = -1f, targetValue = 2f,
        animationSpec = infiniteRepeatable(tween(1400, easing = androidx.compose.animation.core.LinearEasing)),
        label = "skeletonPhase",
    )
    androidx.compose.runtime.CompositionLocalProvider(LocalSkeletonPhase provides phase, content = content)
}

/**
 * A placeholder surface in the shape of what is coming: High grey, with the group's sweep read in
 * the draw phase (no recomposition per frame). Size it with ordinary layout modifiers first.
 */
@Composable
fun Modifier.skeleton(radius: Dp = 6.dp): Modifier {
    val phase = LocalSkeletonPhase.current
    return drawBehind {
        val r = androidx.compose.ui.geometry.CornerRadius(radius.toPx())
        drawRoundRect(Palette.High, cornerRadius = r)
        val p = phase?.value ?: return@drawBehind
        val x = p * size.width
        drawRoundRect(
            brush = androidx.compose.ui.graphics.Brush.horizontalGradient(
                listOf(Color.Transparent, Palette.Text.copy(alpha = 0.07f), Color.Transparent),
                startX = x - size.width * .45f, endX = x + size.width * .45f,
            ),
            cornerRadius = r,
        )
    }
}

// ------------------------------------------------------------ list placement

/**
 * Keyed lazy rows glide to their new place when a list re-sorts (a device the helm re-ranks, a live
 * session that turns busy and moves up) instead of jumping — GLIDE, no bounce. [fade] adds the
 * insert/remove fades for lists whose rows have no entrance of their own. Nothing when reduced.
 */
fun androidx.compose.foundation.lazy.LazyItemScope.listPlacement(fade: Boolean = true): Modifier =
    if (Motion.reduced) Modifier else Modifier.animateItem(
        fadeInSpec = if (fade) Motion.enterTween(180) else null,
        placementSpec = Motion.glideOffset,
        fadeOutSpec = if (fade) Motion.exitTween(120) else null,
    )
