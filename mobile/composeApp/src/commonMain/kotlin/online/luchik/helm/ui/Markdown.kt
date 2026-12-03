package online.luchik.helm.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * A small, exact markdown renderer — the web `.prose` look, no library.
 * Handles what agents actually emit: paragraphs, #-headings (rendered as mono
 * uppercase labels, per the design), bullet/ordered lists, fenced code, inline
 * code/bold/italic/links, blockquotes, rules, horizontally scrollable tables.
 * Parsing a streaming body is cheap enough to run per flush; results are
 * memoized on the text.
 */

// ------------------------------------------------------------------ blocks

private sealed interface MdBlock {
    data class Para(val text: String) : MdBlock
    data class Heading(val text: String) : MdBlock
    data class Code(val lang: String, val text: String) : MdBlock
    data class Bullet(val items: List<Pair<String, String>>) : MdBlock // marker to text
    data class Quote(val text: String) : MdBlock
    data class Table(val text: String) : MdBlock
    data object Rule : MdBlock
}

private val fenceRe = Regex("^(```+|~~~+)\\s*(\\S*)\\s*$")
private val headingRe = Regex("^#{1,6}\\s+(.*)$")
private val bulletRe = Regex("^\\s{0,3}([-*+])\\s+(.*)$")
private val orderedRe = Regex("^\\s{0,3}(\\d{1,3})[.)]\\s+(.*)$")
private val ruleRe = Regex("^\\s{0,3}([-*_])\\s*(\\1\\s*){2,}$")
private val tableSeparatorRe = Regex("^\\|[\\s:|-]+\\|?$")
private val tableCellRe = Regex("(?<!\\\\)\\|")

internal fun markdownTableRows(text: String): List<List<String>> = text.lines()
    .filter { it.isNotBlank() && !tableSeparatorRe.matches(it.trim()) }
    .map { row -> row.trim().removePrefix("|").removeSuffix("|")
        .split(tableCellRe).map { it.trim().replace("\\|", "|") } }

private fun parseBlocks(text: String): List<MdBlock> {
    val blocks = mutableListOf<MdBlock>()
    val lines = text.lines()
    var i = 0
    val para = StringBuilder()

    fun flushPara() {
        if (para.isNotEmpty()) {
            blocks.add(MdBlock.Para(para.toString().trim()))
            para.clear()
        }
    }

    while (i < lines.size) {
        val line = lines[i]
        val fence = fenceRe.find(line)
        when {
            fence != null -> {
                flushPara()
                val open = fence.groupValues[1].take(3)
                val lang = fence.groupValues[2]
                val body = StringBuilder()
                i++
                while (i < lines.size && !lines[i].trimStart().startsWith(open)) {
                    body.appendLine(lines[i])
                    i++
                }
                // An unterminated fence (still streaming) renders as code too.
                blocks.add(MdBlock.Code(lang, body.toString().trimEnd('\n')))
            }

            headingRe.matches(line) -> {
                flushPara()
                blocks.add(MdBlock.Heading(headingRe.find(line)!!.groupValues[1].trim()))
            }

            ruleRe.matches(line) -> {
                flushPara()
                blocks.add(MdBlock.Rule)
            }

            bulletRe.matches(line) || orderedRe.matches(line) -> {
                flushPara()
                val items = mutableListOf<Pair<String, String>>()
                while (i < lines.size) {
                    val l = lines[i]
                    val b = bulletRe.find(l)
                    val o = orderedRe.find(l)
                    when {
                        b != null -> items.add("•" to b.groupValues[2])
                        o != null -> items.add("${o.groupValues[1]}." to o.groupValues[2])
                        l.startsWith("  ") && l.isNotBlank() && items.isNotEmpty() ->
                            // continuation line of the previous item
                            items[items.lastIndex] = items.last().let { it.first to "${it.second} ${l.trim()}" }
                        else -> break
                    }
                    i++
                }
                i--
                blocks.add(MdBlock.Bullet(items))
            }

            line.trimStart().startsWith(">") -> {
                flushPara()
                val body = StringBuilder()
                while (i < lines.size && lines[i].trimStart().startsWith(">")) {
                    body.appendLine(lines[i].trimStart().removePrefix(">").trim())
                    i++
                }
                i--
                blocks.add(MdBlock.Quote(body.toString().trim()))
            }

            line.trimStart().startsWith("|") -> {
                flushPara()
                val body = StringBuilder()
                while (i < lines.size && lines[i].trimStart().startsWith("|")) {
                    val row = lines[i].trim()
                    // separator rows are pure chrome
                    if (!tableSeparatorRe.matches(row)) body.appendLine(row)
                    i++
                }
                i--
                blocks.add(MdBlock.Table(body.toString().trimEnd('\n')))
            }

            line.isBlank() -> flushPara()

            else -> {
                // Soft-wrap: single newlines inside a paragraph collapse.
                if (para.isNotEmpty()) para.append(' ')
                para.append(line.trim())
            }
        }
        i++
    }
    flushPara()
    return blocks
}

// ------------------------------------------------------------------ inline

private val safeLinkRe = Regex("(?i)^https?://[^\\s]+$")

/** Path links carry their path in the tag; tapping one copies it (see [inlineMarkdown]). */
internal const val PATH_LINK_TAG = "path:"

/**
 * A code span that is exactly one path or URL becomes that link. Spaces are
 * fine inside backticks: the backticks delimit it.
 */
internal fun codeSpanTarget(code: String): LinkMatch? {
    val text = code.trim()
    if (text.isEmpty() || text.length > 1024 || text.contains('\n')) return null
    if ((text.startsWith("/") && !text.startsWith("//")) || text.startsWith("~/") || text.startsWith("file:///")) {
        val path = if (text.startsWith("file://")) normalizeArtifactPath(text) ?: return null else text
        return LinkMatch.Path(0, text.length, text, path)
    }
    val link = findLinks(text).singleOrNull() ?: return null
    return link.takeIf { it.start == 0 && it.end == text.length }
}

private fun AnnotatedString.Builder.appendInline(
    text: String,
    base: SpanStyle?,
    linkColor: Color,
    codeColor: Color,
    codeBg: Color,
    strongColor: Color,
    onPath: LinkInteractionListener? = null,
) {
    var i = 0
    fun span(style: SpanStyle, body: String) {
        withStyle(style) {
            appendInline(body, null, linkColor, codeColor, codeBg, strongColor, onPath)
        }
    }
    if (base != null) {
        withStyle(base) { appendInline(text, null, linkColor, codeColor, codeBg, strongColor, onPath) }
        return
    }
    val urlStyles = TextLinkStyles(SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline))
    val pathStyles = TextLinkStyles(SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline))
    fun annotation(link: LinkMatch): LinkAnnotation = when (link) {
        is LinkMatch.Url -> LinkAnnotation.Url(link.href, urlStyles)
        is LinkMatch.Path -> LinkAnnotation.Clickable(PATH_LINK_TAG + link.path, pathStyles, onPath)
    }
    // Bare URLs, www., bare domains and local paths, found once per run of text.
    val links = findLinks(text).associateBy { it.start }
    while (i < text.length) {
        val c = text[i]
        when {
            c == '\\' && i + 1 < text.length -> {
                append(text[i + 1]); i += 2
            }

            c == '`' -> {
                val end = text.indexOf('`', i + 1)
                if (end > i) {
                    val code = text.substring(i + 1, end)
                    val style = SpanStyle(fontFamily = Fonts.mono(), color = codeColor, background = codeBg, fontSize = 12.5.sp)
                    val target = codeSpanTarget(code)
                    if (target != null) withLink(annotation(target)) { withStyle(style) { append(code) } }
                    else withStyle(style) { append(code) }
                    i = end + 1
                } else { append(c); i++ }
            }

            text.startsWith("**", i) -> {
                val end = text.indexOf("**", i + 2)
                if (end > i) {
                    span(SpanStyle(fontWeight = FontWeight.SemiBold, color = strongColor), text.substring(i + 2, end))
                    i = end + 2
                } else { append(c); i++ }
            }

            c == '*' -> {
                val end = text.indexOf('*', i + 1)
                if (end > i && end > i + 1) {
                    span(SpanStyle(fontStyle = FontStyle.Italic), text.substring(i + 1, end))
                    i = end + 1
                } else { append(c); i++ }
            }

            c == '~' && text.startsWith("~~", i) -> {
                val end = text.indexOf("~~", i + 2)
                if (end > i) {
                    span(SpanStyle(textDecoration = TextDecoration.LineThrough), text.substring(i + 2, end))
                    i = end + 2
                } else { append(c); i++ }
            }

            c == '!' && text.startsWith("![", i) && text.indexOf("](", i + 2) > i -> {
                // The artifact card renders the image; keep its label, not '!'.
                i++
            }

            c == '[' -> {
                val close = text.indexOf(']', i + 1)
                if (close > i && close + 1 < text.length && text[close + 1] == '(') {
                    val paren = text.indexOf(')', close + 2)
                    if (paren > close) {
                        val label = text.substring(i + 1, close)
                        val url = text.substring(close + 2, paren)
                        val local = if (url.startsWith("/") || url.startsWith("file://")) normalizeArtifactPath(url) else null
                        when {
                            safeLinkRe.matches(url) -> withLink(LinkAnnotation.Url(url, urlStyles)) { append(label) }
                            // A host file is copied, never handed to the platform URL handler.
                            local != null && !local.startsWith("/hermes-media/") ->
                                withLink(annotation(LinkMatch.Path(0, 0, label, local))) { append(label) }
                            // Never hand arbitrary schemes (javascript:, intent:…) to the URL handler.
                            else -> append(label)
                        }
                        i = paren + 1
                        continue
                    }
                }
                append(c); i++
            }

            links[i] != null -> {
                val link = links.getValue(i)
                withLink(annotation(link)) { append(link.text) }
                i = link.end
            }

            else -> {
                append(c); i++
            }
        }
    }
}

/**
 * Inline markdown as styled text. URLs open in the browser; a local path
 * copies itself to the clipboard on tap (the file is not a page, and when it
 * is media its preview already sits under the message).
 */
@Composable
fun inlineMarkdown(text: String, strongColor: Color = Palette.Strong): AnnotatedString {
    val linkColor = Palette.Link
    val clipboard = LocalClipboardManager.current
    val onPath = remember(clipboard) {
        LinkInteractionListener { link ->
            val tag = (link as? LinkAnnotation.Clickable)?.tag ?: return@LinkInteractionListener
            if (!tag.startsWith(PATH_LINK_TAG)) return@LinkInteractionListener
            clipboard.setText(AnnotatedString(tag.removePrefix(PATH_LINK_TAG)))
            online.luchik.helm.Haptics.tick()
        }
    }
    return remember(text, linkColor, strongColor, onPath) {
        buildAnnotatedString {
            appendInline(text, null, linkColor, Palette.Lavender, Palette.Surface, strongColor, onPath)
        }
    }
}

// -------------------------------------------------------------- code fence

private const val FENCE_COLLAPSE_LINES = 24
/** An expanded fence is still laid out head+tail within this many chars. */
private const val FENCE_HARD_CAP_CHARS = 20_000

/**
 * A fenced block. Monster fences (a whole generated file) collapse to their
 * head with an honest line count — a phone transcript is not an editor.
 */
@Composable
private fun CodeFence(text: String) {
    var expanded by androidx.compose.runtime.saveable.rememberSaveable(text.hashCode()) {
        androidx.compose.runtime.mutableStateOf(false)
    }
    val lines = remember(text) { text.split('\n') }
    val overflow = !expanded && lines.size > FENCE_COLLAPSE_LINES + 6
    // Expanding a monster fence never hands text layout an unbounded string:
    // head + tail within the hard cap, with the same honest marker line.
    val shown = remember(text, overflow) {
        val body = if (overflow) lines.take(FENCE_COLLAPSE_LINES).joinToString("\n") else text
        capForDisplay(body, maxChars = FENCE_HARD_CAP_CHARS, maxLines = Int.MAX_VALUE).text
    }
    val shape = RoundedCornerShape(10.dp)

    Column(
        Modifier
            .fillMaxWidth()
            .background(Palette.Surface, shape)
            .gloss(shape),
    ) {
        Text(
            shown,
            color = Palette.TextDim,
            fontFamily = Fonts.mono(),
            fontSize = 12.sp,
            lineHeight = 18.5.sp,
            modifier = Modifier
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 12.dp, vertical = 8.dp),
        )
        if (overflow) {
            Text(
                "⋯ ${lines.size - FENCE_COLLAPSE_LINES} more lines",
                color = Palette.TextGhost,
                fontFamily = Fonts.mono(),
                fontSize = 10.5.sp,
                modifier = Modifier
                    .pressable { expanded = true }
                    .padding(horizontal = 12.dp, vertical = 6.dp),
            )
        }
    }
}

// ---------------------------------------------------------------- renderer

/**
 * Agent prose — the one place the interface hands over to a reading face.
 * `dim` renders the plan/reasoning variant (smaller, fainter).
 */
@Composable
fun MarkdownProse(
    text: String,
    modifier: Modifier = Modifier,
    color: Color = Palette.Text,
    fontSize: androidx.compose.ui.unit.TextUnit = 15.sp,
    lineHeight: androidx.compose.ui.unit.TextUnit = 23.sp,
) {
    val blocks = remember(text) { parseBlocks(text) }
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(9.dp)) {
        blocks.forEach { block ->
            when (block) {
                is MdBlock.Para -> Text(
                    inlineMarkdown(block.text),
                    color = color,
                    fontFamily = Fonts.sans(),
                    fontSize = fontSize,
                    lineHeight = lineHeight,
                )

                is MdBlock.Heading -> Text(
                    // Headings are quiet titles, not banners — the Relay look.
                    inlineMarkdown(block.text, strongColor = Palette.Text),
                    color = Palette.Text,
                    fontFamily = Fonts.sans(),
                    fontSize = 15.5.sp,
                    lineHeight = 21.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(top = 7.dp),
                )

                is MdBlock.Code -> CodeFence(block.text)

                is MdBlock.Bullet -> Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    block.items.forEach { (marker, item) ->
                        Row {
                            Text(
                                marker,
                                color = Palette.Hint,
                                fontFamily = Fonts.sans(),
                                fontSize = fontSize,
                                lineHeight = lineHeight,
                                modifier = Modifier.width(22.dp),
                            )
                            Text(
                                inlineMarkdown(item),
                                color = color,
                                fontFamily = Fonts.sans(),
                                fontSize = fontSize,
                                lineHeight = lineHeight,
                            )
                        }
                    }
                }

                is MdBlock.Quote -> Row {
                    Box(
                        Modifier
                            .width(2.dp)
                            .background(Palette.Edge)
                            .padding(vertical = 2.dp),
                    ) { Text("", lineHeight = lineHeight) }
                    Text(
                        inlineMarkdown(block.text),
                        color = Palette.TextFaint,
                        fontFamily = Fonts.sans(),
                        fontSize = fontSize,
                        lineHeight = lineHeight,
                        modifier = Modifier.padding(start = 10.dp),
                    )
                }

                is MdBlock.Table -> Column(
                    Modifier
                        .fillMaxWidth()
                        .background(Palette.Surface, RoundedCornerShape(10.dp)),
                ) {
                    val rows = remember(block.text) { markdownTableRows(block.text) }
                    val columns = rows.maxOfOrNull { it.size } ?: 1
                    Column(Modifier.horizontalScroll(rememberScrollState())) {
                        rows.forEachIndexed { index, cells ->
                            Row(Modifier.background(if (index == 0) Palette.Edge else Color.Transparent)) {
                                repeat(columns) { column ->
                                    Text(
                                        inlineMarkdown(cells.getOrElse(column) { "" }),
                                        color = Palette.TextDim,
                                        fontWeight = if (index == 0) FontWeight.SemiBold else FontWeight.Normal,
                                        fontSize = 13.sp,
                                        modifier = Modifier.width(150.dp).padding(10.dp),
                                    )
                                }
                            }
                        }
                    }
                }

                is MdBlock.Rule -> Box(
                    Modifier
                        .fillMaxWidth()
                        .padding(vertical = 2.dp)
                        .background(Palette.Outline.copy(alpha = 0.62f)),
                ) { Box(Modifier.padding(top = 1.dp)) }
            }
        }
    }
}
