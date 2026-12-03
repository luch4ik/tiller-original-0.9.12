package online.luchik.helm.ui

import androidx.compose.foundation.border
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.text.selection.LocalTextSelectionColors
import androidx.compose.foundation.text.selection.TextSelectionColors
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawOutline
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import online.luchik.helm.resources.Res
import online.luchik.helm.resources.geist_medium
import online.luchik.helm.resources.geist_regular
import online.luchik.helm.resources.geist_semibold
import online.luchik.helm.resources.jbmono_italic
import online.luchik.helm.resources.jbmono_medium
import online.luchik.helm.resources.jbmono_regular
import online.luchik.helm.resources.jbmono_semibold
import org.jetbrains.compose.resources.Font
import online.luchik.helm.state.AppPreferences

/**
 * Tiller's AMOLED surfaces stay black; all decorative and interactive accents
 * follow the installation's selection. Warning and failure retain their hues.
 *
 * The legacy colour names remain as compatibility aliases while the existing
 * screens migrate to semantic names. Getters keep aliases and washes reactive.
 */
object Palette {
    val Canvas = Color(0xFF000000)
    val Surface = Color(0xFF0B0B0B)
    val Raised = Color(0xFF111111)
    val High = Color(0xFF181818)
    val Highest = Color(0xFF222222)
    val Outline = Color(0xFF292929)
    val OutlineVariant = Color(0xFF1C1C1C)
    val Edge = Color(0xFF353535)
    val Hint = Color(0xFF46464F)
    val UserBubble = Color(0xFF111111)

    val Accent get() = Color(AppPreferences.accent.argb)
    val Mauve get() = Accent
    val MauveDeep get() = lerp(Canvas, Accent, 0.20f)
    val Lavender = Color(0xFFC2C2CA)
    val Mint = Color(0xFFEDEDF0)
    val Ok get() = Accent
    val Warn = Color(0xFFC6B797)
    val Bad = Color(0xFFD0A29C)
    // Owner's rule: sage marks live/selected state only — never links. Links
    // read as a light neutral; the underline is drawn where links are built.
    val Link = Color(0xFFD6D6D6)

    val Text = Color(0xFFE6E6E6)
    val TextDim = Color(0xFFC3C3C3)
    val TextFaint = Color(0xFFA1A1A1)
    val TextGhost = Color(0xFF929292)
    val Strong = Color(0xFFD9D9DE)

    val LiveWash get() = Mauve.copy(alpha = 0.10f)
    val AddWash get() = Ok.copy(alpha = 0.08f)
    val DelWash = Bad.copy(alpha = 0.07f)
    val WarnWash = Warn.copy(alpha = 0.07f)
}

internal fun tillerColorScheme() = darkColorScheme(
    primary = Palette.Mauve,
    onPrimary = Palette.Canvas,
    primaryContainer = Palette.MauveDeep,
    onPrimaryContainer = Palette.Text,
    secondary = Palette.Accent,
    onSecondary = Color(0xFF0A0A0C),
    secondaryContainer = Palette.High,
    onSecondaryContainer = Palette.Strong,
    tertiary = Palette.Accent,
    surfaceTint = Palette.Accent,
    onTertiary = Color(0xFF0A0A0C),
    background = Palette.Canvas,
    onBackground = Palette.Text,
    surface = Palette.Canvas,
    onSurface = Palette.Text,
    surfaceVariant = Palette.Raised,
    onSurfaceVariant = Palette.TextGhost,
    surfaceContainerLowest = Palette.Canvas,
    surfaceContainerLow = Palette.Surface,
    surfaceContainer = Palette.Raised,
    surfaceContainerHigh = Palette.High,
    surfaceContainerHighest = Palette.Highest,
    outline = Palette.Outline,
    outlineVariant = Palette.OutlineVariant,
    error = Palette.Bad,
    onError = Palette.Canvas,
    errorContainer = Palette.Raised,
    onErrorContainer = Palette.Text,
)

/**
 * Geist carries the interface (Relay's sans scale, letter for letter);
 * JetBrains Mono is reserved for what a machine actually said: commands,
 * code, paths, diffs.
 */
object Fonts {
    internal var monoFamily: FontFamily = FontFamily.Monospace
    internal var sansFamily: FontFamily = FontFamily.SansSerif

    fun mono(): FontFamily = monoFamily
    fun sans(): FontFamily = sansFamily
}

private fun relayTypography(sans: FontFamily) = Typography(
    displaySmall = TextStyle(
        fontFamily = sans, fontWeight = FontWeight.SemiBold,
        fontSize = 28.sp, lineHeight = 34.sp, letterSpacing = (-0.6).sp,
    ),
    headlineSmall = TextStyle(
        fontFamily = sans, fontWeight = FontWeight.Normal,
        fontSize = 22.sp, lineHeight = 28.sp, letterSpacing = (-0.3).sp,
    ),
    titleLarge = TextStyle(
        fontFamily = sans, fontWeight = FontWeight.Normal,
        fontSize = 19.sp, lineHeight = 25.sp,
    ),
    titleMedium = TextStyle(
        fontFamily = sans, fontWeight = FontWeight.Normal,
        fontSize = 15.sp, lineHeight = 21.sp,
    ),
    titleSmall = TextStyle(
        fontFamily = sans, fontWeight = FontWeight.Normal,
        fontSize = 15.sp, lineHeight = 21.sp,
    ),
    bodyLarge = TextStyle(
        fontFamily = sans, fontSize = 15.sp, lineHeight = 23.sp, letterSpacing = 0.sp,
    ),
    bodyMedium = TextStyle(
        fontFamily = sans, fontSize = 14.sp, lineHeight = 20.sp,
    ),
    bodySmall = TextStyle(
        fontFamily = sans, fontSize = 12.sp, lineHeight = 18.sp,
    ),
    labelLarge = TextStyle(
        fontFamily = sans, fontWeight = FontWeight.Normal,
        fontSize = 14.sp, lineHeight = 20.sp,
    ),
    labelMedium = TextStyle(
        fontFamily = sans, fontWeight = FontWeight.Medium,
        fontSize = 12.sp, lineHeight = 16.sp, letterSpacing = 0.2.sp,
    ),
    labelSmall = TextStyle(
        fontFamily = sans, fontWeight = FontWeight.Medium,
        fontSize = 11.sp, lineHeight = 15.sp, letterSpacing = 0.2.sp,
    ),
)

@Composable
fun TillerTheme(content: @Composable () -> Unit) {
    isSystemInDarkTheme() // dark by decree; the call keeps lint honest
    Fonts.monoFamily = FontFamily(
        Font(Res.font.jbmono_regular, FontWeight.Normal),
        Font(Res.font.jbmono_medium, FontWeight.Medium),
        Font(Res.font.jbmono_semibold, FontWeight.SemiBold),
        Font(Res.font.jbmono_italic, FontWeight.Normal, FontStyle.Italic),
    )
    Fonts.sansFamily = FontFamily(
        Font(Res.font.geist_regular, FontWeight.Normal),
        Font(Res.font.geist_medium, FontWeight.Medium),
        Font(Res.font.geist_semibold, FontWeight.SemiBold),
    )
    MaterialTheme(
        colorScheme = tillerColorScheme(),
        typography = relayTypography(Fonts.sans()),
    ) {
        CompositionLocalProvider(
            LocalIndication provides ripple(color = Palette.Accent),
            LocalTextSelectionColors provides TextSelectionColors(
                handleColor = Palette.Accent,
                backgroundColor = Palette.Accent.copy(alpha = 0.35f),
            ),
            content = content,
        )
    }
}

// ------------------------------------------------------------------ depth

/**
 * Depth on true black comes from light, not shade: raised surfaces carry a
 * brighter top edge and a darker bottom edge. Used sparingly — Relay leans
 * on 1dp outline borders for definition.
 */
fun Modifier.bevel(shape: Shape): Modifier = clip(shape).drawWithContent {
    drawContent()
    val stroke = 1.dp.toPx()
    drawLine(
        color = Color(0xFFF4F4F5).copy(alpha = 0.075f),
        start = Offset(0f, stroke / 2),
        end = Offset(size.width, stroke / 2),
        strokeWidth = stroke,
    )
    drawLine(
        color = Color.Black.copy(alpha = 0.55f),
        start = Offset(0f, size.height - stroke / 2),
        end = Offset(size.width, size.height - stroke / 2),
        strokeWidth = stroke,
    )
}

fun Modifier.gloss(shape: Shape): Modifier = clip(shape).drawWithContent {
    drawContent()
    val stroke = 1.dp.toPx()
    drawLine(
        color = Color(0xFFF4F4F5).copy(alpha = 0.055f),
        start = Offset(0f, stroke / 2),
        end = Offset(size.width, stroke / 2),
        strokeWidth = stroke,
    )
}

/** 1dp ring — Relay's definition line for bubbles and docks. */
fun Modifier.ring(shape: Shape, color: Color): Modifier = border(1.dp, color, shape)

/**
 * [ring] for a colour that animates. The lambda is read in the draw phase, so
 * the ring can tween without recomposing whatever it is drawn around —
 * `Modifier.border(1.dp, animatedColor, shape)` takes its colour in
 * composition, which put the composer's 180ms accent tween on the
 * recomposition path.
 */
fun Modifier.ring(shape: Shape, color: () -> Color): Modifier = drawWithContent {
    drawContent()
    val stroke = 1.dp.toPx()
    drawOutline(
        outline = shape.createOutline(size, layoutDirection, this),
        color = color(),
        style = Stroke(width = stroke),
    )
}
