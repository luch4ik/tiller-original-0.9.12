package online.luchik.helm.ui

import androidx.compose.runtime.*
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import kotlinx.coroutines.launch
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.*
import online.luchik.helm.*
import online.luchik.helm.net.HelmClient

@Composable
fun PersonalContextSettings(client: HelmClient) {
    var expanded by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var confirmDelete by remember { mutableStateOf(false) }
    var revision by remember { mutableStateOf(0) }
    var observations by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var nextCursor by remember { mutableStateOf<String?>(null) }
    var deleteObservation by remember { mutableStateOf<String?>(null) }
    val scope=rememberCoroutineScope()
    fun action(block: suspend () -> Unit) { if(!busy) scope.launch {
        busy=true; message=null
        try { block(); revision++ } catch(e: CancellationException) { throw e }
        catch(_: Exception) { message="Unable to update personal data. Refresh and try again." } finally { busy=false }
    } }
    SettingRow(label = tr("Personal data & diagnostics"), disclosure = true, onTap = {
        expanded=!expanded
        if(expanded) action { PersonalContext.refresh(client) }
    })
    if(expanded) Column {
        Text("Opt-in per device. Sync does not grant OS permissions. Health and notification content are not collected. With AI access enabled, send /context in Hermes chat to share up to 30 recent observations. Shared evidence follows chat/provider retention, separate from context deletion.", color=Palette.TextDim)
        val status=PersonalContext.status
        SheetRow(title="Refresh collection status", sub=PersonalContext.error ?: (PersonalContext.queued.toString()+" encrypted observations queued")) {
            action { PersonalContext.refresh(client) }
        }
        if(status!=null) {
            if(appPlatform()=="android") {
                val background=remember(revision) { Storage.get("context.background")=="true" }
                SheetRow(title=if(background) "Disable background catch-up" else "Enable background catch-up", sub="Android schedules permitted sources roughly every 15 minutes; may delay. Location requires the separate option below.") {
                    action { ContextPlatform.request("background") }
                }
                val backgroundLocation=remember(revision) { Storage.get("context.background.location")=="true" }
                SheetRow(title=if(backgroundLocation) "Disable background location" else "Allow background location catch-up",
                    sub="Requires location sync, this device's location switch, background catch-up and OS permission. Reads fixes at most 5 minutes old; does not turn on GPS.") {
                    action { Storage.put("context.background.location",(!backgroundLocation).toString()) }
                }
                if(backgroundLocation)SheetRow(title="Background location permission",sub=ContextPlatform.capability("background-location")) {
                    action { ContextPlatform.request("background-location") }
                }
            }
            val paused=status["paused"]?.jsonPrimitive?.boolean==true
            SheetRow(title=if(paused) "Resume permitted collection" else "Pause all collection") {
                action { PersonalContext.configure(client,buildJsonObject { put("paused",!paused) }) }
            }
            status["consent"]!!.jsonObject.forEach { (category,raw) ->
                val consent=raw.jsonObject
                val sync=consent["sync"]!!.jsonPrimitive.boolean
                val local=remember(revision,category) { Storage.get("context.enabled."+category)=="true" }
                val home=category=="home"
                val supported=home || category in listOf("diagnostics","activity") || (appPlatform()=="android" && category in listOf("location","notifications"))
                SheetRow(title=category.replaceFirstChar { it.uppercase() }, sub=ContextPlatform.capability(category)) {
                    if(supported) action { ContextPlatform.request(category) }
                }
                if(supported) {
                    val ai=consent["ai"]!!.jsonPrimitive.boolean
                    SheetRow(title=if(ai) "Disable AI access" else "Allow AI access with /context", sub="Only synced data; shares with the selected Hermes model when requested") {
                        if(sync) action { PersonalContext.configure(client,JsonObject(consent+mapOf("category" to JsonPrimitive(category),"ai" to JsonPrimitive(!ai)))) }
                    }
                    SheetRow(title=if(home) { if(sync) "Disable Home Watch sync" else "Enable Home Watch sync" } else if(sync && local) "Disable collection on this device" else "Enable collection on this device", sub=if(home) "Workspace-wide authorized feed · no new router login" else if(sync) "Workspace sync permitted" else "Also enables workspace sync; never enables other devices") {
                        action {
                            if(home) PersonalContext.configure(client,JsonObject(consent+mapOf("category" to JsonPrimitive(category),"sync" to JsonPrimitive(!sync),"ai" to JsonPrimitive(false))))
                            else {
                                if(!sync) PersonalContext.configure(client,JsonObject(consent+mapOf("category" to JsonPrimitive(category),"sync" to JsonPrimitive(true),"ai" to JsonPrimitive(false))))
                                PersonalContext.setEnabled(category,!(sync && local))
                            }
                            PersonalContext.refresh(client)
                            message="Device collection preference updated"
                        }
                    }
                    SheetRow(title="Retention: "+consent["retentionDays"]!!.jsonPrimitive.content+" days", sub="Tap to cycle 1 / 7 / 14 / 30 days") {
                        action {
                            val days=listOf(1,7,14,30); val old=consent["retentionDays"]!!.jsonPrimitive.int
                            PersonalContext.configure(client,JsonObject(consent+mapOf("category" to JsonPrimitive(category),"retentionDays" to JsonPrimitive(days[(days.indexOf(old)+1)%days.size]))))
                        }
                    }
                }
            }
            status["devices"]?.jsonArray?.forEach { raw ->
                val source=raw.jsonObject
                val age=((online.luchik.helm.state.nowMs()-(source["lastObserved"]?.jsonPrimitive?.longOrNull ?: 0)).coerceAtLeast(0)/60000)
                SheetRow(title=source["categories"]?.jsonArray?.joinToString(", ") { it.jsonPrimitive.content } ?: "Source",
                    sub="Last observation "+age+" min ago · a recent upload does not prove recent activity") {
                    message="Source: "+source["device"]?.jsonPrimitive?.content
                }
            }
            SheetRow(title="Recent observations", sub=status["events"]!!.jsonPrimitive.content+" stored in this workspace") {
                action {
                    val page=client.contextTimeline();observations=page["events"]!!.jsonArray.map { it.jsonObject }
                    nextCursor=page["nextCursor"]?.jsonPrimitive?.contentOrNull
                    if(observations.isEmpty())message="No observations yet. Enable a source and allow up to a minute."
                }
            }
            observations.forEach { row ->
                val id=row["id"]!!.jsonPrimitive.content;val device=row["device"]!!.jsonPrimitive.content
                SheetRow(title=row["kind"]!!.jsonPrimitive.content,
                    sub=row["values"]!!.jsonObject.entries.joinToString(" · ") { it.key+": "+it.value.jsonPrimitive.content }+" · "+((online.luchik.helm.state.nowMs()-row["at"]!!.jsonPrimitive.long).coerceAtLeast(0)/60000).toString()+" min ago") {
                    message="Evidence: "+device+" / "+id
                }
                val identity=device+":"+id
                SheetRow(title=if(deleteObservation==identity) "Confirm deletion" else "Delete observation",sub="Previously shared chat copies are separate") {
                    if(deleteObservation==identity) action {
                        client.contextRemove(id,device);observations=observations.filterNot { it["id"]==row["id"]&&it["device"]==row["device"] }
                        PersonalContext.refresh(client);deleteObservation=null
                    } else deleteObservation=identity
                }
            }
            if(nextCursor!=null)SheetRow(title="Load older observations") {
                action { val page=client.contextTimeline(nextCursor);observations=observations+page["events"]!!.jsonArray.map { it.jsonObject };nextCursor=page["nextCursor"]?.jsonPrimitive?.contentOrNull }
            }
            SheetRow(title=if(confirmDelete) "Confirm: delete context & disable all sync" else "Delete personal context", sub="Does not delete chats or voice history") {
                if(confirmDelete) action { PersonalContext.delete(client); confirmDelete=false;observations=emptyList();nextCursor=null }
                else confirmDelete=true
            }
        }
        message?.let { Text(it,color=Palette.TextDim) }
    }
}
