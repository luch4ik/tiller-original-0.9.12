package online.luchik.helm.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import online.luchik.helm.ui.HostedTextField as BasicTextField
import online.luchik.helm.ui.HostedSecureTextField as BasicSecureTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.foundation.layout.size
import io.ktor.client.HttpClient
import kotlinx.coroutines.launch
import online.luchik.helm.Storage
import online.luchik.helm.net.HelmClient
import online.luchik.helm.ui.fx.backdropFill

/** First run: helm URL + token, checked live before they're kept. */
@Composable
fun GateScreen(http: HttpClient, initialError: String? = null, onUnlocked: (HelmClient) -> Unit) {
    online.luchik.helm.ui.fx.BackdropAnimated()
    val url = rememberTextFieldState(Storage.get("url") ?: "https://tiller.example.invalid")
    val token = rememberTextFieldState()
    var error by remember { mutableStateOf(initialError) }
    var busy by remember { mutableStateOf(false) }
    // Retain a successful exchange in memory until persistence succeeds. A
    // Keychain/network failure must not submit the consumed enrollment again.
    var pendingPairing by remember { mutableStateOf<Triple<String, String, String>?>(null) }
    val scope = rememberCoroutineScope()

    Column(
        modifier = Modifier.fillMaxSize().backdropFill()
            .safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(28.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Column(Modifier.widthIn(max = 280.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            TillerMark(active = false, tint = Palette.TextDim, modifier = Modifier.size(48.dp))
                Text(
                    "Tiller",
                    color = Palette.Text,
                    fontFamily = Fonts.sans(),
                    fontSize = 34.sp,
                    fontWeight = FontWeight.Normal,
                )
            Text(
                "Your conversations, tools and home. Connected through your helm.",
                color = Palette.TextFaint,
                fontFamily = Fonts.sans(),
                fontSize = 13.sp,
                lineHeight = 20.sp,
            )

            Spacer(Modifier.height(8.dp))
            GateField(url, "Helm URL", KeyboardType.Uri)
            GateField(token, "token", KeyboardType.Password)

            error?.let {
                Text(it, color = Palette.Bad, fontFamily = Fonts.sans(), fontSize = 12.sp)
            }

            val ready = !busy && url.text.isNotBlank() && token.text.isNotBlank()
            Box(
                Modifier
                    .fillMaxWidth()
                    .semantics { contentDescription = tr("Connect") }
                    // pressable before the paint — see Motion.pressable. The
                    // mauve pill used to sit rigid while only the word
                    // "Connect" compressed.
                    .pressable(scaleTo = 0.96f, enabled = ready) {
                        busy = true
                        error = null
                        scope.launch {
                            try {
                                val base = url.text.toString().trim()
                                val enrollment = token.text.toString().trim()
                                val pending = pendingPairing?.takeIf { it.first == base && it.second == enrollment }
                                val credential = pending?.third ?: run {
                                    // Probe credential storage before consuming a one-use code.
                                    // Preserve any saved session; never use plaintext as a fallback.
                                    val saved = Storage.get("token")
                                    Storage.put("token", saved ?: "tiller-storage-preflight")
                                    check(Storage.get("token") == (saved ?: "tiller-storage-preflight")) {
                                        "Could not verify secure session storage."
                                    }
                                    if (saved == null) Storage.put("token", "")
                                    HelmClient(http, base, enrollment).resolvePairingCredential().also {
                                        pendingPairing = Triple(base, enrollment, it)
                                    }
                                }
                                val candidate = HelmClient(http, base, credential)
                                check(candidate.checkAuth()) { "The helm did not accept the new session." }
                                Storage.put("url", base)
                                Storage.put("token", credential)
                                // A new pairing: what was bound to the previous one lapses, and
                                // the fresh 30-day bearer needs no renewal today.
                                online.luchik.helm.state.Pairing.begin(credential)
                                Storage.put(online.luchik.helm.state.SESSION_RENEWED_AT_KEY, online.luchik.helm.state.nowMs().toString())
                                pendingPairing = null
                                onUnlocked(candidate)
                            } catch (err: Exception) {
                                if (err is kotlinx.coroutines.CancellationException) throw err
                                error = err.message ?: "Connection failed."
                            }
                            busy = false
                        }
                    }
                    .background(
                        if (ready || busy) Palette.LiveWash else Palette.Surface,
                        RoundedCornerShape(24.dp),
                    )
                    .heightIn(min = 48.dp)
                    .padding(horizontal = 22.dp, vertical = 11.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    if (busy) "checking…" else "Connect",
                    color = if (ready || busy) Palette.Text else Palette.TextGhost,
                    fontFamily = Fonts.sans(),
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Normal,
                    modifier = if (busy) Modifier.shimmer() else Modifier,
                )
            }
            Text("Your one-time token is exchanged with this helm for a session encrypted on this device.",
                color = Palette.TextFaint, fontFamily = Fonts.sans(), fontSize = 12.sp, lineHeight = 18.sp)
        }
    }
}

@Composable
private fun GateField(state: TextFieldState, label: String, type: KeyboardType) {
    val shape = RoundedCornerShape(10.dp)
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            label.replaceFirstChar(Char::uppercase),
            color = Palette.TextGhost,
            fontFamily = Fonts.sans(),
            fontSize = 11.5.sp,
            letterSpacing = 0.sp,
        )
        Box(
            Modifier
                .fillMaxWidth()
                .background(Palette.Surface, shape)
                .ring(shape, Palette.OutlineVariant),
        ) {
            if (type == KeyboardType.Password) BasicSecureTextField(
                state = state,
                textStyle = TextStyle(color = Palette.Text, fontFamily = Fonts.sans(), fontSize = 13.sp),
                cursorBrush = SolidColor(Palette.Text),
                modifier = Modifier.fillMaxWidth().padding(12.dp).semantics { contentDescription = label },
            ) else BasicTextField(
                state = state,
                lineLimits = TextFieldLineLimits.SingleLine,
                keyboardOptions = KeyboardOptions(keyboardType = type),
                textStyle = TextStyle(
                    color = Palette.Text,
                    fontFamily = Fonts.mono(),
                    fontSize = 13.sp,
                ),
                cursorBrush = SolidColor(Palette.Mauve),
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 12.dp).semantics { contentDescription = label },
            )
        }
    }
}
