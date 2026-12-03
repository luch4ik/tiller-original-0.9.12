package online.luchik.helm.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Fill
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * The web client's 16-unit stroke icons, redrawn in Canvas — strokeWidth 1.5,
 * round caps, tinted by the caller. Geometry copied from web Icons.tsx.
 */

enum class Glyph {
    ChevronRight, ArrowUp, ArrowDown, Stop, Steer, Queue, Terminal, Shield, Plus, Threads,
    Folder, Check, Up, Gear, Fork, Search, Camera, Mic, Waveform, Play, Close, Menu, Home,
    Bulb, Curtain, Screen, Speaker, Flake, Plug, Sensor, Scene, Phone, Keyboard,
    Gate, ChevronDown, Minus, Power, Refresh, Alert, Pause, Mute, Input,
}

@Composable
fun StrokeIcon(
    glyph: Glyph,
    tint: Color,
    size: Dp = 14.dp,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier.size(size)) {
        val u = this.size.width / 16f
        val stroke = Stroke(width = 1.5f * u, cap = StrokeCap.Round, join = StrokeJoin.Round)

        fun path(build: Path.() -> Unit) = drawPath(Path().apply(build), tint, style = stroke)
        fun line(x1: Float, y1: Float, x2: Float, y2: Float) =
            drawLine(tint, Offset(x1 * u, y1 * u), Offset(x2 * u, y2 * u), 1.5f * u, StrokeCap.Round)
        fun Path.mv(x: Float, y: Float) = moveTo(x * u, y * u)
        fun Path.ln(x: Float, y: Float) = lineTo(x * u, y * u)
        fun circle(cx: Float, cy: Float, r: Float, fill: Boolean = false) =
            drawCircle(tint, r * u, Offset(cx * u, cy * u), style = if (fill) Fill else stroke)

        when (glyph) {
            Glyph.ChevronRight -> path { mv(6f, 3.5f); ln(10.5f, 8f); ln(6f, 12.5f) }
            Glyph.ArrowUp -> {
                line(8f, 13f, 8f, 3.5f)
                path { mv(3.5f, 8f); ln(8f, 3.5f); ln(12.5f, 8f) }
            }
            Glyph.ArrowDown -> {
                line(8f, 3f, 8f, 12.5f)
                path { mv(3.5f, 8f); ln(8f, 12.5f); ln(12.5f, 8f) }
            }
            Glyph.Stop -> drawRoundRect(
                tint,
                topLeft = Offset(4f * u, 4f * u),
                size = androidx.compose.ui.geometry.Size(8f * u, 8f * u),
                cornerRadius = androidx.compose.ui.geometry.CornerRadius(1.5f * u),
            )
            Glyph.Steer -> {
                // an arrow bending mid-flight — inject guidance without stopping
                path {
                    mv(3f, 12.5f)
                    cubicTo(7.5f * u, 12.5f * u, 7f * u, 5.5f * u, 12f * u, 5.5f * u)
                }
                path { mv(9f, 3.5f); ln(12.5f, 5.5f); ln(10.5f, 9f) }
            }
            Glyph.Queue -> {
                circle(8f, 8f, 5.2f)
                line(8f, 4.7f, 8f, 8f)
                line(8f, 8f, 10.6f, 9.6f)
            }
            Glyph.Terminal -> {
                path { mv(3.2f, 4f); ln(6.3f, 8f); ln(3.2f, 12f) }
                line(8.2f, 12f, 13f, 12f)
            }
            Glyph.Shield -> path {
                mv(8f, 1.8f); ln(13f, 3.6f); ln(13f, 7.7f)
                cubicTo(13f * u, 10.7f * u, 10.9f * u, 12.9f * u, 8f * u, 14.2f * u)
                cubicTo(5.1f * u, 12.9f * u, 3f * u, 10.7f * u, 3f * u, 7.7f * u)
                ln(3f, 3.6f); close()
            }
            Glyph.Plus -> {
                line(8f, 3.5f, 8f, 12.5f)
                line(3.5f, 8f, 12.5f, 8f)
            }
            Glyph.Threads -> {
                line(3f, 4.5f, 13f, 4.5f)
                line(3f, 8f, 13f, 8f)
                line(3f, 11.5f, 9.5f, 11.5f)
            }
            Glyph.Folder -> path {
                mv(2.5f, 5.5f)
                cubicTo(2.5f * u, 4.9f * u, 2.9f * u, 4.5f * u, 3.5f * u, 4.5f * u)
                ln(6.5f, 4.5f); ln(8f, 6.2f); ln(12.5f, 6.2f)
                cubicTo(13.1f * u, 6.2f * u, 13.5f * u, 6.6f * u, 13.5f * u, 7.2f * u)
                ln(13.5f, 11.5f)
                cubicTo(13.5f * u, 12.1f * u, 13.1f * u, 12.5f * u, 12.5f * u, 12.5f * u)
                ln(3.5f, 12.5f)
                cubicTo(2.9f * u, 12.5f * u, 2.5f * u, 12.1f * u, 2.5f * u, 11.5f * u)
                close()
            }
            Glyph.Check -> path { mv(3f, 8.5f); ln(6.5f, 12f); ln(13f, 4.5f) }
            Glyph.Up -> {
                line(8f, 12.5f, 8f, 3.5f)
                path { mv(4f, 7f); ln(8f, 3.5f); ln(12f, 7f) }
            }
            Glyph.Bulb -> {
                circle(8f, 6.2f, 3.6f)
                path { mv(6.6f, 9.6f); ln(6.6f, 11.4f); ln(9.4f, 11.4f); ln(9.4f, 9.6f) }
                line(6.9f, 13.2f, 9.1f, 13.2f)
            }
            Glyph.Curtain -> {
                line(2.5f, 3f, 13.5f, 3f)
                path { mv(5f, 3f); ln(5f, 13f) }
                path { mv(11f, 3f); ln(11f, 13f) }
                line(3.4f, 8.4f, 6.6f, 8.4f)
                line(9.4f, 8.4f, 12.6f, 8.4f)
            }
            Glyph.Screen -> {
                path { mv(2.6f, 4.4f); ln(13.4f, 4.4f); ln(13.4f, 11.2f); ln(2.6f, 11.2f); close() }
                line(8f, 11.2f, 8f, 13f)
                line(5.6f, 13.2f, 10.4f, 13.2f)
            }
            Glyph.Speaker -> {
                path { mv(5f, 3.4f); ln(11f, 3.4f); ln(11f, 12.6f); ln(5f, 12.6f); close() }
                circle(8f, 9.4f, 1.8f)
                circle(8f, 5.6f, 0.8f)
            }
            Glyph.Flake -> {
                line(8f, 2.4f, 8f, 13.6f)
                line(3.2f, 5.2f, 12.8f, 10.8f)
                line(12.8f, 5.2f, 3.2f, 10.8f)
            }
            Glyph.Plug -> {
                line(6f, 2.6f, 6f, 5f)
                line(10f, 2.6f, 10f, 5f)
                path {
                    mv(4.6f, 5f); ln(11.4f, 5f); ln(11.4f, 7.6f)
                    cubicTo(11.4f * u, 10.4f * u, 4.6f * u, 10.4f * u, 4.6f * u, 7.6f * u)
                    close()
                }
                line(8f, 10.4f, 8f, 13.4f)
            }
            Glyph.Sensor -> {
                circle(8f, 8f, 1.4f)
                circle(8f, 8f, 4.8f)
            }
            Glyph.Scene -> {
                // a spark — one-shot scene fire
                line(8f, 2.4f, 8f, 5.2f)
                line(8f, 10.8f, 8f, 13.6f)
                line(2.4f, 8f, 5.2f, 8f)
                line(10.8f, 8f, 13.6f, 8f)
                line(4.2f, 4.2f, 6.1f, 6.1f)
                line(9.9f, 9.9f, 11.8f, 11.8f)
                line(11.8f, 4.2f, 9.9f, 6.1f)
                line(6.1f, 9.9f, 4.2f, 11.8f)
            }
            Glyph.Home -> {
                // roofline + walls + door, same hand as the folder glyph
                path { mv(2.5f, 7.5f); ln(8f, 2.5f); ln(13.5f, 7.5f) }
                path { mv(4f, 7f); ln(4f, 13f); ln(12f, 13f); ln(12f, 7f) }
                path { mv(6.8f, 13f); ln(6.8f, 9.8f); ln(9.2f, 9.8f); ln(9.2f, 13f) }
            }
            Glyph.Gear -> {
                circle(8f, 8f, 2.2f)
                path {
                    mv(6.6f, 1.8f); ln(9.4f, 1.8f); ln(9.8f, 3.5f)
                    ln(11.2f, 4.3f); ln(12.8f, 3.8f); ln(14.2f, 6.2f)
                    ln(13f, 7.4f); ln(13f, 8.6f); ln(14.2f, 9.8f)
                    ln(12.8f, 12.2f); ln(11.2f, 11.7f); ln(9.8f, 12.5f)
                    ln(9.4f, 14.2f); ln(6.6f, 14.2f); ln(6.2f, 12.5f)
                    ln(4.8f, 11.7f); ln(3.2f, 12.2f); ln(1.8f, 9.8f)
                    ln(3f, 8.6f); ln(3f, 7.4f); ln(1.8f, 6.2f)
                    ln(3.2f, 3.8f); ln(4.8f, 4.3f); ln(6.2f, 3.5f); close()
                }
            }
            Glyph.Fork -> {
                circle(4.5f, 3.5f, 1.6f)
                circle(11.5f, 3.5f, 1.6f)
                circle(8f, 12.5f, 1.6f)
                path {
                    mv(4.5f, 5.1f); ln(4.5f, 6.3f)
                    cubicTo(4.5f * u, 8.3f * u, 8f * u, 8.3f * u, 8f * u, 10.3f * u)
                    ln(8f, 10.9f)
                }
                path {
                    mv(11.5f, 5.1f); ln(11.5f, 6.3f)
                    cubicTo(11.5f * u, 8.3f * u, 8f * u, 8.3f * u, 8f * u, 10.3f * u)
                }
            }
            Glyph.Search -> {
                circle(7f, 7f, 3.8f)
                line(9.9f, 9.9f, 13.2f, 13.2f)
            }
            Glyph.Camera -> {
                path {
                    mv(5.1f, 4.5f); ln(6.1f, 3f); ln(9.9f, 3f); ln(10.9f, 4.5f); ln(12.5f, 4.5f)
                    cubicTo(13.1f * u, 4.5f * u, 13.5f * u, 4.9f * u, 13.5f * u, 5.5f * u)
                    ln(13.5f, 11.5f)
                    cubicTo(13.5f * u, 12.1f * u, 13.1f * u, 12.5f * u, 12.5f * u, 12.5f * u)
                    ln(3.5f, 12.5f)
                    cubicTo(2.9f * u, 12.5f * u, 2.5f * u, 12.1f * u, 2.5f * u, 11.5f * u)
                    ln(2.5f, 5.5f)
                    cubicTo(2.5f * u, 4.9f * u, 2.9f * u, 4.5f * u, 3.5f * u, 4.5f * u)
                    close()
                }
                circle(8f, 8.3f, 2.1f)
            }
            // Live voice: three sound bars (the composer's call button; the glow, not an orb, shows the call).
            Glyph.Waveform -> { line(4f, 6.5f, 4f, 9.5f); line(8f, 3.5f, 8f, 12.5f); line(12f, 5.5f, 12f, 10.5f) }
            Glyph.Mic -> {
                drawRoundRect(
                    tint,
                    topLeft = Offset(6f * u, 2f * u),
                    size = androidx.compose.ui.geometry.Size(4f * u, 7f * u),
                    cornerRadius = androidx.compose.ui.geometry.CornerRadius(2f * u),
                    style = stroke,
                )
                drawArc(
                    tint,
                    startAngle = 180f,
                    sweepAngle = -180f,
                    useCenter = false,
                    topLeft = Offset(3.8f * u, 4f * u),
                    size = androidx.compose.ui.geometry.Size(8.4f * u, 8.4f * u),
                    style = stroke,
                )
                line(8f, 12.4f, 8f, 14.2f)
            }
            Glyph.Play -> path { mv(6f, 4.2f); ln(12f, 8f); ln(6f, 11.8f); close() }
            Glyph.Close -> {
                line(4.2f, 4.2f, 11.8f, 11.8f)
                line(11.8f, 4.2f, 4.2f, 11.8f)
            }
            Glyph.Menu -> {
                line(3f, 5f, 13f, 5f)
                line(3f, 8f, 13f, 8f)
                line(3f, 11f, 13f, 11f)
            }
            Glyph.Phone -> {
                // a handset, earpiece top-left to mouthpiece bottom-right — the drawer's Calls glyph,
                // same 1.5 stroke as its neighbours (the old ✆ text glyph sat heavier than them)
                path {
                    mv(13.7f, 10.8f); ln(13.7f, 12.5f)
                    cubicTo(13.7f * u, 13.1f * u, 13.05f * u, 13.6f * u, 12.45f * u, 13.6f * u)
                    cubicTo(7.0f * u, 13.3f * u, 2.7f * u, 9.0f * u, 2.4f * u, 3.6f * u)
                    cubicTo(2.4f * u, 2.9f * u, 2.95f * u, 2.35f * u, 3.55f * u, 2.35f * u)
                    ln(5.25f, 2.35f)
                    cubicTo(5.85f * u, 2.35f * u, 6.3f * u, 2.8f * u, 6.35f * u, 3.3f * u)
                    ln(6.75f, 4.9f)
                    cubicTo(6.9f * u, 5.35f * u, 6.75f * u, 5.8f * u, 6.5f * u, 6.1f * u)
                    ln(5.8f, 6.8f)
                    cubicTo(7.2f * u, 7.65f * u, 8.35f * u, 8.8f * u, 9.2f * u, 10.2f * u)
                    ln(9.9f, 9.5f)
                    cubicTo(10.2f * u, 9.25f * u, 10.65f * u, 9.1f * u, 11.1f * u, 9.25f * u)
                    ln(12.7f, 9.65f)
                    cubicTo(13.25f * u, 9.75f * u, 13.7f * u, 10.2f * u, 13.7f * u, 10.8f * u)
                    close()
                }
            }
            Glyph.Keyboard -> {
                // a key grid: outline, two dot rows and a space bar — the
                // laptop-screen keyboard toggle
                drawRoundRect(
                    tint,
                    topLeft = Offset(1.8f * u, 4.2f * u),
                    size = androidx.compose.ui.geometry.Size(12.4f * u, 7.6f * u),
                    cornerRadius = androidx.compose.ui.geometry.CornerRadius(1.4f * u),
                    style = stroke,
                )
                listOf(4.2f, 6.5f, 8.8f, 11.1f).forEach { x -> circle(x, 6.6f, 0.42f, fill = true) }
                listOf(4.2f, 6.5f, 8.8f).forEach { x -> circle(x, 8.4f, 0.42f, fill = true) }
                line(6.2f, 10.3f, 9.8f, 10.3f)
            }
            Glyph.Gate -> {
                // two posts, two rails, two pickets — the PalGate row's mark
                line(2.8f, 3.2f, 2.8f, 13.2f)
                line(13.2f, 3.2f, 13.2f, 13.2f)
                line(2.8f, 6f, 13.2f, 6f)
                line(2.8f, 10.4f, 13.2f, 10.4f)
                line(6.3f, 6f, 6.3f, 10.4f)
                line(9.7f, 6f, 9.7f, 10.4f)
            }
            Glyph.ChevronDown -> path { mv(3.5f, 6f); ln(8f, 10.5f); ln(12.5f, 6f) }
            Glyph.Minus -> line(3.5f, 8f, 12.5f, 8f)
            Glyph.Power -> {
                line(8f, 2.4f, 8f, 7.6f)
                drawArc(
                    tint, startAngle = -58f, sweepAngle = 296f, useCenter = false,
                    topLeft = Offset(2.9f * u, 3.6f * u),
                    size = androidx.compose.ui.geometry.Size(10.2f * u, 10.2f * u),
                    style = stroke,
                )
            }
            Glyph.Refresh -> {
                drawArc(
                    tint, startAngle = -40f, sweepAngle = 300f, useCenter = false,
                    topLeft = Offset(3f * u, 3.2f * u),
                    size = androidx.compose.ui.geometry.Size(10f * u, 10f * u),
                    style = stroke,
                )
                path { mv(12.9f, 2.6f); ln(12.1f, 5.4f); ln(9.3f, 4.7f) }
            }
            Glyph.Alert -> {
                path { mv(8f, 2.4f); ln(14f, 13f); ln(2f, 13f); close() }
                line(8f, 6.4f, 8f, 9.2f)
                circle(8f, 11.1f, 0.55f, fill = true)
            }
            Glyph.Pause -> {
                line(5.8f, 4f, 5.8f, 12f)
                line(10.2f, 4f, 10.2f, 12f)
            }
            Glyph.Mute -> {
                path { mv(2.4f, 6.2f); ln(4.9f, 6.2f); ln(8.2f, 3.4f); ln(8.2f, 12.6f); ln(4.9f, 9.8f); ln(2.4f, 9.8f); close() }
                line(10.6f, 6.2f, 14f, 9.8f)
                line(14f, 6.2f, 10.6f, 9.8f)
            }
            Glyph.Input -> {
                path { mv(6.5f, 3.5f); ln(13f, 3.5f); ln(13f, 12.5f); ln(6.5f, 12.5f) }
                line(2.5f, 8f, 9.6f, 8f)
                path { mv(7f, 5.4f); ln(9.6f, 8f); ln(7f, 10.6f) }
            }
        }
    }
}
