package online.luchik.helm.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import online.luchik.helm.AssistantPlatform
import online.luchik.helm.state.HelmSession

@Composable
fun AssistantLauncher(onAction: (String) -> Unit, onDismiss: () -> Unit) {
    TillerSheet("Your assistant", onDismiss) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("What do you need?", style = MaterialTheme.typography.headlineMedium, color = Palette.Text)
            Text("Talk, control your home, or find that song.", style = MaterialTheme.typography.bodyMedium, color = Palette.TextFaint)
            listOf(
                Triple("voice", "Talk to Tiller", "Live conversation · visible microphone controls"),
                Triple("home", "Device controls", "Lights, AC and infrared remotes"),
                Triple("gate", "Gate controls", "Choose a gate, then confirm opening"),
                Triple("curtains", "Curtain controls", "Choose open, stop or close"),
                Triple("ac", "AC controls", "Temperature, mode and fan · remembered settings"),
                Triple("music", "Recognize music", "A ten-second clip · matched with Shazam"),
            ).forEach { (action, title, detail) ->
                Surface(onClick = { onAction(action) }, color = Palette.Raised, shape = RoundedCornerShape(20.dp), modifier = Modifier.fillMaxWidth()) {
                    Row(Modifier.heightIn(min = 84.dp).padding(18.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                        StrokeIcon(when (action) { "voice" -> Glyph.Mic; "home" -> Glyph.Home; "gate" -> Glyph.Shield; "curtains" -> Glyph.Curtain; "ac" -> Glyph.Flake; else -> Glyph.Waveform }, Palette.Accent, 22.dp)
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(title, style = MaterialTheme.typography.titleMedium, color = Palette.Text)
                            Text(detail, style = MaterialTheme.typography.bodySmall, color = Palette.TextFaint)
                        }
                        StrokeIcon(Glyph.ChevronRight, Palette.TextFaint, 18.dp)
                    }
                }
            }
            TextButton(onClick = AssistantPlatform::openSettings, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                Text("Digital assistant & listening setup")
            }
        }
    }
}

/**
 * The launcher's gate page. Every gate is its own hold row (`GateControl.kt`): the hold is the
 * confirmation, so there is no dialog — the old page asked "Open main gate?" over a tap, which on
 * the car display had to be faked as an in-window page.
 */
@Composable
fun AssistantGateControls(session: HelmSession, onDismiss: () -> Unit) {
    TillerSheet("Gate controls", onDismiss) {
        // Scrolls: three gate rows and the footnote overflow a 480 dp car display.
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 8.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text(
                tr("Hold a gate until the bar fills, then let go."),
                style = MaterialTheme.typography.titleMedium,
                color = Palette.Text,
                modifier = Modifier.padding(horizontal = 4.dp),
            )
            GateHoldList(session)
            GateFootnote(Modifier.padding(horizontal = 4.dp))
        }
    }
}
