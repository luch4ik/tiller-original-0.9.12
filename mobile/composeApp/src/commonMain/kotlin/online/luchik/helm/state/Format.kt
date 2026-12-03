package online.luchik.helm.state

import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** Pure formatting helpers — a port of web `lib/format.ts`. */

/** 1234 → "1.2k", 1200000 → "1.2M" — for token counters. */
fun compact(n: Long): String = when {
    n < 1_000 -> n.toString()
    n < 1_000_000 -> {
        val k = n / 1000.0
        if (n < 10_000) "${(k * 10).roundToInt() / 10.0}".removeSuffix(".0") + "k" else "${k.roundToInt()}k"
    }
    else -> "${((n / 1_000_000.0) * 10).roundToInt() / 10.0}".removeSuffix(".0") + "M"
}

fun thousands(n: Long): String {
    val s = n.toString()
    val out = StringBuilder()
    s.forEachIndexed { i, c ->
        if (i > 0 && (s.length - i) % 3 == 0) out.append(',')
        out.append(c)
    }
    return out.toString()
}

/** Coarse relative time — precision past "yesterday" isn't useful here. */
fun ago(unixSeconds: Long, nowMs: Long): String {
    if (unixSeconds == 0L) return ""
    val seconds = max(0L, nowMs / 1000 - unixSeconds)
    if (seconds < 60) return "now"
    val minutes = seconds / 60
    if (minutes < 60) return "${minutes}m"
    val hours = minutes / 60
    if (hours < 24) return "${hours}h"
    val days = hours / 24
    if (days < 30) return "${days}d"
    return "${days / 30}mo"
}

fun duration(ms: Long): String {
    if (ms < 1000) return "${ms}ms"
    if (ms < 60_000) {
        val s = ms / 1000.0
        return if (ms < 10_000) "${(s * 10).roundToInt() / 10.0}".removeSuffix(".0") + "s" else "${s.roundToInt()}s"
    }
    val minutes = floor(ms / 60_000.0).toLong()
    val seconds = ((ms % 60_000) / 1000.0).roundToInt()
    return "${minutes}m" + if (seconds > 0) " ${seconds}s" else ""
}

/**
 * Keep the tail of a path — the filename identifies it; on a phone the leading
 * directories are noise.
 */
fun shortenPath(path: String, keep: Int = 2): Pair<String, String> {
    val segments = path.split('/').filter { it.isNotEmpty() }
    if (segments.isEmpty()) return "" to path
    val name = segments.last()
    val rest = segments.dropLast(1)
    val tail = rest.takeLast(keep)
    val elided = rest.size > keep
    val head = if (tail.isNotEmpty()) "${if (elided) "…/" else "/"}${tail.joinToString("/")}/" else ""
    return head to name
}

private val homeDirRe = Regex("^/home/[^/]+")
private val rootDirRe = Regex("^/root(?=/|$)")
private val whitespaceRun = Regex("\\s+")
private val boldTitleRe = Regex("^\\*\\*(.+?)\\*\\*")
private val markdownMarksRe = Regex("[*_#`]")

/** `/home/example/tiller` → `~/tiller`; long tails elide from the left. */
fun homely(path: String, maxSegments: Int = 2): String {
    val collapsed = path
        .replace(homeDirRe, "~")
        .replace(rootDirRe, "~")
    val segments = collapsed.split('/').filter { it.isNotEmpty() }
    val budget = if (segments.firstOrNull() == "~") maxSegments + 1 else maxSegments
    if (segments.size <= budget) return collapsed.ifEmpty { "/" }
    return "…/${segments.takeLast(maxSegments).joinToString("/")}"
}

/**
 * Codex wraps commands in a login shell: `/usr/bin/zsh -lc "actual command"`.
 * The wrapper is pure noise on a meta line — show the payload.
 */
private val shellWrapper = Regex(
    "^\\s*(?:\\S*/)?(?:zsh|bash|sh|dash|fish)\\s+(?:-[A-Za-z]+\\s+)*(['\"])([\\s\\S]*)\\1\\s*$",
)

fun stripShellWrapper(command: String): String {
    val inner = shellWrapper.find(command)?.groupValues?.get(2) ?: command
    return inner.replace(whitespaceRun, " ").trim()
}

/** First line, capped — for meta-line targets. */
fun oneLine(text: String, max: Int = 80): String {
    val line = text.lineSequence().firstOrNull() ?: ""
    return if (line.length > max) line.take(max - 1) + "…" else line
}

fun countDiff(text: String): Pair<Int, Int> {
    var added = 0
    var removed = 0
    for (line in text.lineSequence()) {
        if (line.startsWith("+") && !line.startsWith("+++")) added++
        else if (line.startsWith("-") && !line.startsWith("---")) removed++
    }
    return added to removed
}

/**
 * Reasoning summaries usually open with a bold `**Title**` line. That title is
 * the single most scannable thing codex produces — surface it on the meta line.
 */
fun reasoningTitle(parts: List<String>): String? {
    for (part in parts) {
        val line = part.trimStart().lineSequence().firstOrNull() ?: ""
        boldTitleRe.find(line)?.let { return it.groupValues[1].trim() }
        val plain = line.replace(markdownMarksRe, "").trim()
        if (plain.isNotEmpty()) return if (plain.length > 60) plain.take(59) + "…" else plain
    }
    return null
}

/** The live tail of streaming reasoning — the last non-empty line so far. */
fun lastLine(parts: List<String>): String? {
    for (i in parts.indices.reversed()) {
        val lines = parts[i].split('\n')
        for (j in lines.indices.reversed()) {
            val clean = lines[j].replace(markdownMarksRe, "").trim()
            if (clean.isNotEmpty()) return clean
        }
    }
    return null
}

/** Percentage of context left, clamped for display. */
fun contextLeft(total: Long, window: Long): Int =
    min(100, max(0, (100 - total * 100.0 / window).roundToInt()))
