package online.luchik.helm.ui

/**
 * Links in agent and user text: `https://…`, `www.…`, bare domains
 * (`github.com/anthropics/x`) and local file paths (`/home/example/x.png`,
 * `~/notes.md`, `src/index.ts`, `file:///…`). Mirrored from
 * web/src/lib/linkify.ts; keep the two in step.
 *
 * Bare domains are the risky kind — `README.md`, `setup.py`, `main.rs` and
 * `Safari.app` all look like domains — so only a conservative TLD list
 * qualifies, and the ambiguous TLDs (`.io`, `.ai`, `.app`, `.dev`…) need a
 * path or a subdomain first. Numbered groups only: Kotlin/Native's regex
 * engine is not java.util.regex.
 */
sealed interface LinkMatch {
    val start: Int
    val end: Int
    val text: String

    data class Url(override val start: Int, override val end: Int, override val text: String, val href: String) : LinkMatch
    data class Path(override val start: Int, override val end: Int, override val text: String, val path: String) : LinkMatch
}

private val STRONG_TLDS = listOf(
    "com", "org", "net", "edu", "gov", "mil", "int", "info", "biz", "ru", "su", "ua", "by", "kz", "uk", "us", "ca",
    "de", "fr", "es", "it", "nl", "be", "ch", "at", "se", "no", "fi", "dk", "pl", "cz", "il", "jp", "cn", "kr", "in",
    "br", "au", "nz", "eu", "online", "site", "xyz", "club", "top", "store", "shop", "tech", "cloud", "news", "blog",
    "wiki", "page", "link", "live", "pro", "space", "website", "world", "today", "media", "digital", "studio", "design",
    "рф",
)
private val AMBIGUOUS_TLDS = listOf("io", "ai", "app", "dev", "me", "tv", "co", "gg", "so", "ly", "to", "fm", "cc", "sh", "ws", "im", "is", "am", "vc", "gl", "gd")
private val STRONG = STRONG_TLDS.toSet()
private val TLD_ALTERNATION = (STRONG_TLDS + AMBIGUOUS_TLDS).sortedByDescending { it.length }.joinToString("|")

private const val ROOTS = "home|tmp|root|mnt|opt|var|etc|usr|srv|data|media|Users|private|run|snap|nix|workspace|workspaces|code|Volumes"
private const val PATH_CHAR = """[^\s<>"'`()\[\]{},;|*]"""
private const val EXT = """\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,8}"""

private val LINKS = Regex(
    listOf(
        // 1. scheme URLs
        """(\bhttps?://[^\s<>"'`\u00a0]+)""",
        // 2. file:// URLs (a local file, not a page)
        """(\bfile:///[^\s<>"'`]+)""",
        // 3. www. domains
        """((?<![\p{L}\p{N}@./-])www\.[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?::\d{2,5})?(?:[/?#][^\s<>"'`]*)?)""",
        // 4. bare domains: labels + known TLD, a delimiter after it, then an optional path
        """((?<![\p{L}\p{N}_@./:~-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:$TLD_ALTERNATION)(?![\p{L}\p{N}_-])(?::\d{2,5})?(?:[/?#][^\s<>"'`]*)?)""",
        // 5. absolute and home paths
        """((?:(?<![\p{L}\p{N}_:/.~-])(?:~|/(?:$ROOTS))/$PATH_CHAR*|(?<![\p{L}\p{N}_:/.~-])/$PATH_CHAR+(?:/$PATH_CHAR+)+?$EXT(?![\p{L}\p{N}_/])))""",
        // 6. relative paths: a slash and an extension
        """((?<![\p{L}\p{N}_:/.~@-])(?:\.{1,2}/)?[\p{L}\p{N}_@.+-]+(?:/[\p{L}\p{N}_@.+-]+)+$EXT(?![\p{L}\p{N}_/]))""",
    ).joinToString("|"),
    RegexOption.IGNORE_CASE,
)

/** Sentence punctuation and unbalanced closers are not part of a link. */
fun trimLink(raw: String): String {
    var text = raw
    while (text.isNotEmpty()) {
        val last = text.last()
        if (last in ".,;:!?…'\"»”’*_") { text = text.dropLast(1); continue }
        val open = when (last) { ')' -> '('; ']' -> '['; '}' -> '{'; else -> null }
        if (open != null && text.count { it == last } > text.count { it == open }) { text = text.dropLast(1); continue }
        break
    }
    return text
}

private fun fileUrlPath(raw: String): String? {
    if (!raw.startsWith("file:///")) return null
    val encoded = raw.removePrefix("file://")
    return runCatching { percentDecode(encoded) }.getOrNull()
}

/** `%20` → space; invalid escapes stay as they are. */
internal fun percentDecode(value: String): String {
    if (!value.contains('%')) return value
    val bytes = ArrayList<Byte>(value.length)
    var i = 0
    while (i < value.length) {
        val c = value[i]
        if (c == '%' && i + 2 < value.length) {
            val hex = value.substring(i + 1, i + 3).toIntOrNull(16)
            if (hex != null) { bytes.add(hex.toByte()); i += 3; continue }
        }
        c.toString().encodeToByteArray().forEach(bytes::add)
        i++
    }
    return bytes.toByteArray().decodeToString()
}

private val BARE_SCHEME = Regex("^https?://$", RegexOption.IGNORE_CASE)
/** A bare root (`/tmp`, `~/`) names no file. */
private val BARE_ROOT = Regex("^(?:~/?|/[^/]*/?)$")

/** Every link in plain text, in order, non-overlapping. */
fun findLinks(text: String, paths: Boolean = true): List<LinkMatch> {
    val out = ArrayList<LinkMatch>()
    for (match in LINKS.findAll(text)) {
        val groups = match.groups
        val index = (1..6).firstOrNull { groups[it] != null } ?: continue
        val raw = groups[index]!!.value
        val trimmed = trimLink(raw)
        if (trimmed.isEmpty()) continue
        val start = match.range.first
        val end = start + trimmed.length
        when (index) {
            1 -> if (!BARE_SCHEME.matches(trimmed)) out += LinkMatch.Url(start, end, trimmed, trimmed)
            2 -> if (paths) fileUrlPath(trimmed)?.let { out += LinkMatch.Path(start, end, trimmed, it) }
            3 -> out += LinkMatch.Url(start, end, trimmed, "https://$trimmed")
            4 -> {
                val host = trimmed.split('/', '?', '#', ':').first()
                val labels = host.split('.')
                val tld = labels.last().lowercase()
                val rest = trimmed.substring(host.length)
                val hasPath = rest.length >= 2 && rest[0] in "/?#"
                if (tld in STRONG || hasPath || labels.size >= 3) out += LinkMatch.Url(start, end, trimmed, "https://$trimmed")
            }
            else -> if (paths && !BARE_ROOT.matches(trimmed)) out += LinkMatch.Path(start, end, trimmed, trimmed)
        }
    }
    return out
}

/** Hosts the helm never fetches and a phone cannot reach anyway. */
fun privateHost(host: String): Boolean {
    val name = host.lowercase()
    if (name.startsWith("[")) {
        val v6 = name.removePrefix("[").removeSuffix("]")
        return v6 == "::1" || v6.startsWith("::") || v6.startsWith("fc") || v6.startsWith("fd") ||
            Regex("^fe[89ab]").containsMatchIn(v6)
    }
    if (Regex("""^\d{1,3}(?:\.\d{1,3}){3}$""").matches(name)) {
        val (a, b) = name.split('.').map { it.toInt() }
        return a == 0 || a == 10 || a == 127 || (a == 169 && b == 254) || (a == 172 && b in 16..31) ||
            (a == 192 && b == 168) || (a == 100 && b in 64..127) || a >= 224
    }
    return !name.contains('.') || name.endsWith(".localhost") || name.endsWith(".local") ||
        name.endsWith(".internal") || name.endsWith(".lan") || name.endsWith(".home.arpa")
}

private val FENCED = Regex("""(?m)^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}\1[`~]*[ \t]*(?=\n|$)|(?![\s\S]))""")
private val INLINE_CODE = Regex("""`[^`\n]+`""")

/** Fenced blocks and inline code are commands and examples, not links to preview. */
fun withoutCode(markdown: String): String = INLINE_CODE.replace(FENCED.replace(markdown, " "), " ")

private fun hostOf(href: String): String? =
    Regex("""^https?://(\[[^\]]+\]|[^/?#:]+)""", RegexOption.IGNORE_CASE).find(href)?.groupValues?.get(1)?.lowercase()

/**
 * The http(s) links worth a preview card, in order: no duplicates, no code,
 * no private hosts, at most `cap`.
 */
fun previewUrls(markdown: String, cap: Int = 3, skip: (String) -> Boolean = { false }): List<String> {
    val seen = ArrayList<String>()
    for (link in findLinks(withoutCode(markdown), paths = false)) {
        if (link !is LinkMatch.Url) continue
        val href = link.href
        val host = hostOf(href) ?: continue
        if (privateHost(host) || skip(href) || href in seen) continue
        seen += href
        if (seen.size >= cap) break
    }
    return seen
}

/** `src/x.png` against the session's directory; `~/x` against the user's home. */
fun resolveLocalPath(path: String, cwd: String?): String? {
    if (path.startsWith("/")) return normalizeSegments(path)
    if (path.startsWith("~/")) {
        val home = cwd?.let { Regex("^(/home/[^/]+|/root|/Users/[^/]+)").find(it)?.groupValues?.get(1) } ?: return null
        return normalizeSegments(home + path.substring(1))
    }
    if (cwd == null || !cwd.startsWith("/")) return null
    return normalizeSegments(cwd.trimEnd('/') + "/" + path)
}

private fun normalizeSegments(path: String): String? {
    val out = ArrayList<String>()
    for (segment in path.split('/')) {
        when (segment) {
            "", "." -> Unit
            ".." -> { if (out.isEmpty()) return null; out.removeAt(out.lastIndex) }
            else -> out += segment
        }
    }
    return "/" + out.joinToString("/")
}
