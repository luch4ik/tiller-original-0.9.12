package online.luchik.helm.ui

/**
 * Display caps for machine output. Android text layout is linear in the string
 * it is handed: one 4.5 MB single-line command output laid out as a `Text`
 * held the main thread for >10 s on the owner's phone. Extraction stays
 * untruncated — only what a phone screen is asked to lay out is bounded.
 */
class CappedText(
    val text: String,
    /** Characters of the original that the shown text does not contain. */
    val hiddenChars: Int,
    /** Whole lines of the original that the shown text does not contain. */
    val hiddenLines: Int,
) {
    val capped: Boolean get() = hiddenChars > 0 || hiddenLines > 0
}

/** Hard ceiling for "show all": never lay out an unbounded string on a phone. */
const val EVIDENCE_HARD_CAP_CHARS = 200_000

/**
 * Keep the head (~60%) and the tail (~40%) of `text` within both budgets, with
 * an honest `⋯ N more lines / N KB hidden` marker line in between. Short text
 * comes back untouched (same instance).
 */
fun capForDisplay(text: String, maxChars: Int = 16_000, maxLines: Int = 400): CappedText {
    if (text.length <= maxChars && countLines(text) <= maxLines) return CappedText(text, 0, 0)

    // Head: the first 60% of the char budget, then trimmed to 60% of the line budget.
    var headEnd = minOf(text.length, (maxChars.toLong() * 6 / 10).toInt())
    val headLines = (maxLines.toLong() * 6 / 10).toInt().coerceAtLeast(1)
    var seen = 0
    var i = text.indexOf('\n')
    while (i in 0 until headEnd) {
        seen++
        if (seen == headLines) { headEnd = i + 1; break }
        i = text.indexOf('\n', i + 1)
    }

    // Tail: the last 40% of the char budget, then trimmed to 40% of the line budget.
    var tailStart = maxOf(0, text.length - (maxChars.toLong() * 4 / 10).toInt())
    val tailLines = (maxLines.toLong() * 4 / 10).toInt().coerceAtLeast(1)
    seen = 0
    // Start before a trailing newline so it does not count as an (empty) line.
    var j = text.lastIndexOf('\n', text.length - 2)
    while (j >= tailStart) {
        seen++
        if (seen == tailLines) { tailStart = j + 1; break }
        j = text.lastIndexOf('\n', j - 1)
    }
    if (tailStart < headEnd) tailStart = headEnd

    val hiddenChars = tailStart - headEnd
    var hiddenLines = 0
    var k = text.indexOf('\n', headEnd)
    while (k in headEnd until tailStart) { hiddenLines++; k = text.indexOf('\n', k + 1) }
    if (hiddenChars == 0) return CappedText(text, 0, 0)

    val marker = buildString {
        append("⋯ ")
        if (hiddenLines > 0) append(hiddenLines).append(" more line").append(if (hiddenLines == 1) "" else "s").append(" / ")
        append(kbOf(hiddenChars)).append(" KB hidden")
    }
    val shown = buildString(headEnd + marker.length + (text.length - tailStart) + 2) {
        append(text, 0, headEnd)
        if (headEnd > 0 && text[headEnd - 1] != '\n') append('\n')
        append(marker)
        if (tailStart < text.length && text[tailStart] != '\n') append('\n')
        append(text, tailStart, text.length)
    }
    return CappedText(shown, hiddenChars, hiddenLines)
}

private fun kbOf(chars: Int): Int = (chars + 1023) / 1024

/** Line count without materialising a list — `lines()` on 4 MB is the ANR itself. */
fun countLines(text: String): Int {
    if (text.isEmpty()) return 0
    var count = 1
    var i = text.indexOf('\n')
    while (i >= 0) { count++; i = text.indexOf('\n', i + 1) }
    return count
}

/** The last non-blank line — the live tail of a streaming body — via lastIndexOf, not lines(). */
fun lastNonBlankLine(text: String): String? {
    var end = text.length
    while (end > 0) {
        val start = text.lastIndexOf('\n', end - 1) + 1
        val line = text.substring(start, end)
        if (line.isNotBlank()) return line
        end = start - 1
    }
    return null
}

/** The last `count` lines of `text` — the window a phone shows while reasoning streams. */
fun tailLines(text: String, count: Int): String {
    if (count <= 0) return ""
    var seen = 0
    var i = text.lastIndexOf('\n')
    while (i >= 0) {
        seen++
        if (seen == count) return text.substring(i + 1)
        i = text.lastIndexOf('\n', i - 1)
    }
    return text
}
