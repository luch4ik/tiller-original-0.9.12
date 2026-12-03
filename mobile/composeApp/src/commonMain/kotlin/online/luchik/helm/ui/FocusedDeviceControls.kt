package online.luchik.helm.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import online.luchik.helm.state.HelmSession

/** Launcher routes only open controls. Device movement always needs a later tap. */
@Composable
fun FocusedDeviceControls(session: HelmSession, surface: String, onDismiss: () -> Unit) {
    val home = session.home
    LaunchedEffect(session, surface) {
        if (surface == "ac") launch {
            while (true) { home.infrared.refresh(); delay(30_000) }
        }
        while (true) {
            if (surface == "ac") home.airConditioner.refresh()
            else home.open()
            delay(30_000)
        }
    }
    TillerSheet(if (surface == "ac") "AC controls" else "Curtain controls", onDismiss) {
        if (surface == "ac") {
            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                AirConditionerControls(home.airConditioner)
                InfraredSection(home.infrared, kind = "ac")
            }
        } else {
            Column(Modifier.fillMaxWidth()) {
                Text(
                    tr("Choose a curtain, then open, stop or close it. Opening this screen sends no command."),
                    color = Palette.TextFaint,
                    fontSize = if (controlMetrics().car) 15.sp else 12.5.sp,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                )
                HouseControls(session, onDismiss, include = home::isCurtain, extras = false)
            }
        }
    }
}
