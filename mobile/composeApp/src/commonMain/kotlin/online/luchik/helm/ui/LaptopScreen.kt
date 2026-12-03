package online.luchik.helm.ui

import androidx.compose.runtime.Composable

/**
 * The laptop's screen (the helm's noVNC page, `screen.html`, with a one-use ticket) inside the
 * app. A browser would do on the phone, but not on the head unit: Android Auto's parked display
 * runs Tiller's own activity, and a browser opens back on the phone (owner 2026-11-05: "make sure
 * laptop screen opens inside app itself so it will work on android auto").
 *
 * [link] mints a fresh link per attempt — a ticket admits one connection, so a retry needs its own.
 */
@Composable
expect fun LaptopScreenViewer(link: suspend () -> String, onClose: () -> Unit)
