package online.luchik.helm.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.Placeholder
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.ui.text.buildAnnotatedString
import online.luchik.helm.net.HelmClient

data class BackgroundReceipt(val id: String, val state: String, val title: String, val description: String, val details: String)

fun backgroundReceipt(text: String): BackgroundReceipt? {
    val match = Regex("^\\[Background job (proc_[a-f0-9]+)\\]\\n([^\\n]+)(?:\\n|$)").find(text) ?: return null
    val state = when {
        match.groupValues[2].startsWith("Background process finished (exit 0).") -> "finished"
        match.groupValues[2].startsWith("Background process failed (exit ") -> "failed"
        match.groupValues[2].startsWith("Tracking was interrupted;") -> "interrupted"
        else -> return null
    }
    return BackgroundReceipt(match.groupValues[1], state,
        when(state) { "finished" -> "Background step finished"; "failed" -> "Background step failed"; else -> "Tracking interrupted" },
        when(state) { "finished" -> "The command has finished. Check its result below."; "failed" -> "The command stopped with an error. It wasn’t restarted."; else -> "Completion couldn’t be confirmed. The command wasn’t restarted." },
        text.substring(match.range.last + 1).trim())
}

/**
 * A background job's receipt, in the transcript's own grammar: one quiet
 * activity row (state glyph, what happened, a chevron for the raw details),
 * the artifacts it produced directly beneath. No card, no icon tile, no
 * eyebrow, no badge — the earlier card stacked all four and then nested the
 * artifact frames inside it, which is exactly the "card soup" the design
 * rules forbid. A finished job needs no explanatory sentence; failure and
 * interruption keep theirs.
 */
@Composable
fun BackgroundReceiptCard(receipt: BackgroundReceipt, artifacts: List<String>, client: HelmClient) {
    var expanded by remember(receipt.id) { mutableStateOf(false) }
    val failed = receipt.state == "failed"
    val tone = when (receipt.state) { "finished" -> Palette.TextGhost; "failed" -> Palette.Bad; else -> Palette.Warn }
    val title = tr(receipt.title)
    Column(Modifier.fillMaxWidth().padding(vertical = 2.dp)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth().heightIn(min = 40.dp).expandableSemantics(expanded)
                .semantics { contentDescription = title }.pressable { expanded = !expanded }.padding(vertical = 6.dp),
        ) {
            Box(Modifier.size(16.dp), contentAlignment = Alignment.Center) {
                when (receipt.state) {
                    "finished" -> StrokeIcon(Glyph.Check, tone, 13.dp)
                    "failed" -> StrokeIcon(Glyph.Close, tone, 13.dp)
                    else -> Canvas(Modifier.size(13.dp)) {
                        val y = size.height / 2f
                        drawLine(tone, Offset(size.width * 0.15f, y), Offset(size.width * 0.85f, y), 1.5.dp.toPx(), StrokeCap.Round)
                    }
                }
            }
            Spacer(Modifier.width(8.dp))
            Text(
                buildAnnotatedString { append(title); append(" "); appendInlineContent("chevron", "›") },
                inlineContent = mapOf(
                    "chevron" to InlineTextContent(Placeholder(14.sp, 12.sp, PlaceholderVerticalAlign.TextCenter)) {
                        StrokeIcon(Glyph.ChevronRight, Palette.TextGhost, 12.dp, Modifier.graphicsLayer { rotationZ = if (expanded) 90f else 0f })
                    },
                ),
                style = MaterialTheme.typography.bodySmall.copy(textDirection = TextDirection.Content),
                color = if (failed) Palette.Text else Palette.TextFaint,
                maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
            )
        }
        if (receipt.state != "finished") {
            Text(
                tr(receipt.description),
                style = MaterialTheme.typography.bodySmall,
                color = Palette.TextFaint,
                modifier = Modifier.padding(start = 24.dp, bottom = 6.dp),
            )
        }
        artifacts.forEach { InlineArtifact(client = client, path = it, modifier = Modifier.fillMaxWidth().padding(top = 4.dp, end = 4.dp)) }
        if (expanded) {
            Column(Modifier.padding(start = 24.dp, top = 6.dp, bottom = 4.dp)) {
                Text(receipt.id, style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono()), color = Palette.TextGhost)
                if (receipt.details.isNotBlank()) {
                    Text(
                        receipt.details.take(10000),
                        style = MaterialTheme.typography.bodySmall.copy(fontFamily = Fonts.mono()),
                        color = Palette.TextFaint,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                }
            }
        }
    }
}
