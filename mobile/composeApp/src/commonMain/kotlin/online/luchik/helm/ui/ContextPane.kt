package online.luchik.helm.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import online.luchik.helm.DesktopBridge
import online.luchik.helm.Haptics
import online.luchik.helm.state.AppPreferences
import online.luchik.helm.state.HelmSession
import online.luchik.helm.state.Verdict
import online.luchik.helm.state.countDiff
import online.luchik.helm.state.modeById
import online.luchik.helm.state.str
import online.luchik.helm.ui.fx.backdropFill

/** Sheets whose body the expanded layout hosts in the pane instead of a modal. */
val SheetKind.inPane: Boolean
    get() = this == SheetKind.Models || this == SheetKind.Mode || this == SheetKind.Workdir ||
        this == SheetKind.Settings || this == SheetKind.Home

/**
 * The desktop's right column. It follows the selection rather than being a
 * dashboard: a pending approval first, then the turn's changed files with the
 * chosen diff, then the terminal that heads this thread, then the thread's
 * route / permissions / folder. A picked sheet takes the whole pane.
 */
@Composable
fun ContextPane(
    session: HelmSession,
    sheet: SheetKind?,
    onSheet: (SheetKind?) -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(modifier.fillMaxHeight().backdropFill()) {
        if (sheet != null && sheet.inPane) {
            CompositionLocalProvider(LocalSheetHost provides SheetHost.Pane) {
                when (sheet) {
                    SheetKind.Models -> ModelSheet(session) { onSheet(null) }
                    SheetKind.Mode -> ModeSheet(session) { onSheet(null) }
                    SheetKind.Workdir -> WorkdirSheet(session) { onSheet(null) }
                    SheetKind.Settings -> SettingsSheet(
                        session,
                        onDismiss = { onSheet(null) },
                        openSheet = { onSheet(it) },
                        onReflected = { onSheet(null) },
                    )
                    SheetKind.Home -> HomeSheet(session) { onSheet(null) }
                    else -> {}
                }
            }
        } else {
            PaneOverview(session, onSheet)
        }
    }
}

@Composable
private fun PaneOverview(session: HelmSession, onSheet: (SheetKind?) -> Unit) {
    val chat = session.chat
    val approval = session.approvals.firstOrNull { it.belongsTo(chat.threadId) }
    val changes = remember(chat.items.size, chat.items.lastOrNull()?.raw) {
        val byPath = LinkedHashMap<String, JsonObject>()
        chat.items.forEach { item ->
            (item.raw?.get("changes") as? JsonArray)?.forEach { change ->
                val obj = change as? JsonObject ?: return@forEach
                val path = obj.str("path") ?: return@forEach
                byPath[path] = obj
            }
        }
        byPath.values.toList().takeLast(30)
    }
    var selectedPath by remember(chat.threadId) { mutableStateOf<String?>(null) }
    val live = session.sessions.firstOrNull { it.id == chat.threadId }

    Column(
        Modifier.fillMaxHeight().fillMaxWidth().verticalScroll(rememberScrollState())
            .padding(start = 6.dp, end = 14.dp, top = 10.dp, bottom = 16.dp),
    ) {
        if (approval != null) {
            val (verb, evidence) = describeApproval(approval)
            PaneLabel("Approval")
            if (!evidence.isNullOrBlank()) {
                Text(
                    evidence,
                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = Fonts.mono(), lineHeight = 18.sp),
                    color = Palette.Text,
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp)
                        .background(Palette.Surface, RoundedCornerShape(7.dp))
                        .padding(horizontal = 11.dp, vertical = 9.dp)
                        .heightIn(max = 220.dp),
                )
            }
            MetaRow("action", tr(verb))
            MetaRow("folder", approval.params.str("cwd") ?: chat.cwd ?: session.workdir ?: "—")
            chat.threadName?.takeIf { it.isNotBlank() }?.let { MetaRow("thread", it) }
            Row(
                Modifier.padding(horizontal = 8.dp, vertical = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                PaneButton("Allow once", primary = true) { Haptics.decide(); session.decide(approval, Verdict.Once) }
                PaneButton("Session") { Haptics.decide(); session.decide(approval, Verdict.Session) }
                PaneButton("Deny", quiet = true) { Haptics.decide(); session.decide(approval, Verdict.Deny) }
            }
            // The approval stays until the helm takes the decision (decide ignores taps meanwhile).
            val sending = session.decidingApprovals.containsKey(approval.id)
            val status = if (sending) tr("Sending…") else session.approvalErrors[approval.id]
            if (status != null) {
                Text(
                    status,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (sending) Palette.TextDim else MaterialTheme.colorScheme.error,
                    modifier = Modifier.padding(horizontal = 8.dp).padding(bottom = 6.dp),
                )
            }
        }

        if (changes.isNotEmpty()) {
            PaneLabel("Changes · ${changes.size} file${if (changes.size == 1) "" else "s"}")
            changes.forEach { change ->
                val path = change.str("path") ?: return@forEach
                val diff = change.str("unifiedDiff") ?: change.str("diff") ?: ""
                val (added, removed) = countDiff(diff)
                val selected = selectedPath == path
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 30.dp)
                        .pressable(scaleTo = 0.995f) { selectedPath = if (selected) null else path }
                        .background(if (selected) Palette.LiveWash else Color.Transparent, RoundedCornerShape(7.dp))
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        path,
                        style = MaterialTheme.typography.labelMedium.copy(fontFamily = Fonts.mono()),
                        color = if (selected) Palette.Text else Palette.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Spacer(Modifier.width(8.dp))
                    if (added > 0) Text("+$added", style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono()), color = Palette.Ok)
                    if (removed > 0) {
                        Spacer(Modifier.width(4.dp))
                        Text("−$removed", style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono()), color = Palette.Bad)
                    }
                }
                if (selected && diff.isNotEmpty()) {
                    val kind = change.str("kind")
                    Box(Modifier.padding(horizontal = 8.dp, vertical = 4.dp)) {
                        DiffView(diff, when (kind) { "add" -> "add"; "delete" -> "del"; else -> null }, cascadeKey = path)
                    }
                }
            }
        }

        if (live != null || chat.terminal != null) {
            PaneLabel("Session")
            live?.let { row ->
                MetaRow("terminal", listOfNotNull(
                    row.wrapper,
                    row.waitingFor?.let { "waiting · $it" } ?: row.liveState ?: if (row.detached) "detached" else null,
                    if (row.detached && row.waitingFor != null) "detached" else null,
                ).joinToString(" · ").ifEmpty { "—" })
                row.cwd?.let { MetaRow("folder", it) }
                row.windowTitle?.let { MetaRow("window", it) } ?: row.window?.let { MetaRow("window", it) }
            }
            chat.terminal?.label?.let { MetaRow("live", it) }
            val address = live?.window
            if (address != null && DesktopBridge.available) {
                Row(Modifier.padding(horizontal = 8.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    PaneButton("Focus terminal") { DesktopBridge.focusWindow(address) }
                }
            }
        }

        PaneLabel("Thread")
        SheetRow(
            title = "Route",
            sub = modelLabel(chat.routeLabel?.takeIf { it.isNotBlank() } ?: session.model?.label ?: "default"),
            disclosure = true,
        ) { onSheet(SheetKind.Models) }
        SheetRow(title = tr("Permissions"), sub = modeById(session.modeId).label, disclosure = true) { onSheet(SheetKind.Mode) }
        SheetRow(title = tr("Folder"), sub = chat.cwd ?: session.workdir ?: "—", disclosure = true) { onSheet(SheetKind.Workdir) }
        if (DesktopBridge.available) {
            SheetRow(
                title = "Follow focus",
                sub = "Open the thread of the terminal Hyprland focuses",
                toggleState = AppPreferences.followFocus,
            ) { AppPreferences.updateFollowFocus(!AppPreferences.followFocus) }
        }

        if (approval == null && changes.isEmpty() && live == null) {
            Spacer(Modifier.height(18.dp))
            Text(
                "Approvals, changed files and the terminal for this thread appear here.",
                style = MaterialTheme.typography.bodySmall,
                color = Palette.TextGhost,
                modifier = Modifier.padding(horizontal = 10.dp),
            )
        }
    }
}

@Composable
private fun PaneLabel(text: String) {
    Text(
        text.uppercase(),
        style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono(), letterSpacing = 1.3.sp),
        color = Palette.TextGhost,
        modifier = Modifier.padding(start = 8.dp, top = 18.dp, bottom = 6.dp),
    )
}

@Composable
private fun MetaRow(key: String, value: String) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 2.dp), verticalAlignment = Alignment.Top) {
        Text(
            key.uppercase(),
            style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono(), letterSpacing = 1.sp),
            color = Palette.TextGhost,
            modifier = Modifier.width(84.dp).padding(top = 2.dp),
        )
        Text(
            value,
            style = MaterialTheme.typography.bodySmall.copy(fontFamily = Fonts.mono(), lineHeight = 18.sp),
            color = Palette.TextDim,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun PaneButton(label: String, primary: Boolean = false, quiet: Boolean = false, onTap: () -> Unit) {
    Text(
        tr(label),
        style = MaterialTheme.typography.labelLarge,
        color = when { primary -> Palette.Text; quiet -> Palette.TextFaint; else -> Palette.TextDim },
        modifier = Modifier
            .pressable(scaleTo = 0.97f) { onTap() }
            .background(
                when { primary -> Palette.LiveWash; quiet -> Color.Transparent; else -> Palette.High.copy(alpha = 0.68f) },
                RoundedCornerShape(8.dp),
            )
            .padding(horizontal = 12.dp, vertical = 7.dp),
    )
}
