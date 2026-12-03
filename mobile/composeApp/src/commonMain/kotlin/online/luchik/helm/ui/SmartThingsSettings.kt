package online.luchik.helm.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import online.luchik.helm.ActionPlatform
import online.luchik.helm.net.HelmClient

/**
 * Settings › Actions › SmartThings: the owner's side of linking the helm's ST Schema connector
 * (server smartthings.ts, on only with TILLER_SMARTTHINGS=1). Copy the connector values into the
 * SmartThings Developer Center, paste back the client it issues, then link from the SmartThings app
 * with a one-time code made here. Steps: docs/ops/AUTOMATION-ACTIONS.md.
 */
@Composable
fun SmartThingsSettings(client: HelmClient) {
    var setup by remember { mutableStateOf<JsonObject?>(null) }
    var off by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf<String?>(null) }
    var gates by remember { mutableStateOf(false) }
    val clientId = rememberTextFieldState()
    val clientSecret = rememberTextFieldState()
    val scope = rememberCoroutineScope()
    fun guarded(block: suspend () -> Unit) {
        if (busy) return
        scope.launch {
            busy = true
            try { block() }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (error: Exception) { notice = error.message ?: "SmartThings setup failed." }
            finally { busy = false }
        }
    }
    fun load() {
        if (busy) return
        scope.launch {
            busy = true
            try { setup = client.smartThingsSetup(); off = false }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { off = true }
            finally { busy = false }
        }
    }

    SettingsSectionLabel("SmartThings")
    val current = setup
    if (current == null) {
        SheetRow(title = if (busy) "Checking…" else if (off) "SmartThings connector is off on this helm" else "Set up SmartThings",
            sub = if (off) "The helm runs it with TILLER_SMARTTHINGS=1; then Routines can use “Control SmartThings”." else null) { load() }
        return
    }
    fun text(key: String) = current[key]?.jsonPrimitive?.contentOrNull.orEmpty()
    Column {
        SheetRow(title = "Copy connector values", sub = "Webhook, OAuth URLs, client id and secret for the Developer Center") {
            val values = buildString {
                appendLine("Target URL (webhook): ${text("webhookUrl")}")
                appendLine("Authorization URI: ${text("authorizeUrl")}")
                appendLine("Token URI: ${text("tokenUrl")}")
                appendLine("Client ID: ${text("clientId")}")
                appendLine("Client Secret: ${text("clientSecret")}")
                appendLine("Scope: ${text("scope")}")
                append("Redirect URIs: ${current["redirectUris"]?.jsonArray?.joinToString(", ") { it.jsonPrimitive.content }.orEmpty()}")
            }
            ActionPlatform.copy(values, sensitive = true)
            notice = "Copied. Paste them into the Schema Cloud Connector in the SmartThings Developer Center."
        }
        val configured = current["smartThingsClientConfigured"]?.jsonPrimitive?.booleanOrNull == true
        if (!configured) {
            Text("Then paste the SmartThings client id and secret the Developer Center shows once:", style = MaterialTheme.typography.bodySmall, color = Palette.TextDim)
            Text("SmartThings client ID", style = MaterialTheme.typography.labelMedium, color = Palette.TextFaint)
            Field { HostedTextField(clientId, Modifier.fillMaxWidth(), lineLimits = TextFieldLineLimits.SingleLine, textStyle = fieldStyle(), cursorBrush = SolidColor(Palette.Text)) }
            Text("SmartThings client secret", style = MaterialTheme.typography.labelMedium, color = Palette.TextFaint)
            Field { HostedSecureTextField(clientSecret, Modifier.fillMaxWidth(), textStyle = fieldStyle(), cursorBrush = SolidColor(Palette.Text)) }
            SheetRow(title = "Save SmartThings client") {
                guarded {
                    client.smartThingsClient(clientId.text.toString().trim(), clientSecret.text.toString().trim())
                    clientSecret.edit { replace(0, length, "") }
                    setup = client.smartThingsSetup()
                    notice = "Saved. SmartThings can now receive live state from Tiller."
                }
            }
        } else SettingRow(label = "SmartThings client", value = "saved")
        SettingRow(label = "Let SmartThings open gates", switch = gates, onTap = { gates = !gates })
        SheetRow(title = "Make a link code", sub = "Type it on Tiller’s page when the SmartThings app links the account (10 min, once)") {
            guarded {
                val code = client.smartThingsLinkCode(gates)["code"]?.jsonPrimitive?.contentOrNull ?: error("No code returned.")
                notice = "Link code: $code${if (gates) " (gates allowed)" else ""}"
            }
        }
        current["links"]?.jsonArray?.mapNotNull { it as? JsonObject }?.forEach { link ->
            val id = link["id"]?.jsonPrimitive?.contentOrNull ?: return@forEach
            val withGates = link["gates"]?.jsonPrimitive?.booleanOrNull == true
            val callbacks = link["callbacks"]?.jsonPrimitive?.booleanOrNull == true
            SheetRow(title = "Linked SmartThings account", sub = "${if (withGates) "may open gates" else "no gates"} · live state ${if (callbacks) "on" else "off"} · tap to unlink") {
                guarded { client.smartThingsRevoke(id); setup = client.smartThingsSetup(); notice = "Unlinked. Remove Tiller in the SmartThings app too." }
            }
        }
        notice?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = Palette.TextFaint) }
    }
}

@Composable
private fun Field(content: @Composable () -> Unit) {
    Box(Modifier.fillMaxWidth().padding(vertical = 4.dp).background(Palette.Surface, RoundedCornerShape(10.dp)).padding(12.dp)) { content() }
}

private fun fieldStyle() = TextStyle(color = Palette.Text, fontSize = 13.sp)
