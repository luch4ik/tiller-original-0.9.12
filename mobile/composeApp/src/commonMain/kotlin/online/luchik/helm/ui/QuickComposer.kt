package online.luchik.helm.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import online.luchik.helm.ui.HostedTextField as BasicTextField
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import online.luchik.helm.state.HelmSession

/**
 * The desktop's one-line "ask the helm" surface. Enter sends and closes;
 * Shift+Enter sends and raises the helm window; Tab cycles the target between
 * a new thread on the default route and the live sessions on this machine.
 */
@Composable
fun QuickComposer(
    session: HelmSession?,
    modifier: Modifier = Modifier,
    onClose: () -> Unit,
    onOpenHelm: () -> Unit,
) {
    val draft = rememberTextFieldState()
    val scope = rememberCoroutineScope()
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }

    val live = session?.sessions?.filter { it.live || it.detached } ?: emptyList()
    var targetIndex by remember { mutableIntStateOf(0) }
    val targetSession = live.getOrNull(targetIndex - 1)
    val targetLabel = when {
        session == null -> "Not connected · open Tiller and pair first"
        targetSession != null -> targetSession.title + " · " + listOfNotNull(targetSession.wrapper, targetSession.cwd).joinToString(" · ")
        else -> "New thread · " + (session.model?.label ?: "default route") + (session.workdir?.let { " · $it" } ?: "")
    }

    fun submit(openAfter: Boolean) {
        val current = session ?: return
        val text = draft.text.toString().trim()
        if (text.isEmpty()) return
        scope.launch {
            if (targetSession != null) current.openThread(targetSession.id) else current.newThread()
            current.send(text)
            if (openAfter) onOpenHelm() else onClose()
        }
    }

    Column(modifier.padding(horizontal = 16.dp, vertical = 12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Box(Modifier.size(6.dp).background(if (targetSession?.live == true) Palette.Accent else Palette.Hint, CircleShape))
            Text(
                targetLabel,
                style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono()),
                color = Palette.TextFaint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Spacer(Modifier.height(8.dp))
        Box(Modifier.fillMaxWidth()) {
            if (draft.text.isEmpty()) {
                Text("Ask Tiller…", fontSize = 17.sp, color = Palette.TextGhost, fontFamily = Fonts.sans())
            }
            BasicTextField(
                state = draft,
                enabled = session != null,
                lineLimits = TextFieldLineLimits.SingleLine,
                textStyle = MaterialTheme.typography.bodyLarge.copy(fontSize = 17.sp, color = Palette.Text),
                cursorBrush = SolidColor(Palette.Accent),
                modifier = Modifier
                    .fillMaxWidth()
                    .focusRequester(focus)
                    .focusable()
                    .onPreviewKeyEvent { event ->
                        if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                        when (event.key) {
                            Key.Enter -> { submit(openAfter = event.isShiftPressed); true }
                            Key.Tab -> {
                                targetIndex = if (live.isEmpty()) 0 else (targetIndex + 1) % (live.size + 1)
                                true
                            }
                            Key.Escape -> { onClose(); true }
                            else -> false
                        }
                    },
            )
        }
        Spacer(Modifier.height(8.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            listOf("Enter sends and closes", "Shift+Enter opens the thread", "Tab picks the target", "Esc").forEach {
                Text(it, style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono()), color = Palette.Hint)
            }
            Spacer(Modifier.width(0.dp))
        }
    }
}
