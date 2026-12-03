package online.luchik.helm

/**
 * legacy.example.invalid lapsed at the registrar on 2026-11-17 and every name under it
 * now resolves to a parking page. The same helms answer under example.invalid, and a
 * saved session is host-independent (it is signed by the helm, not the name),
 * so an install paired to the old name only needs its saved URL moved: nothing
 * else about the pairing changes.
 */
private val LEGACY_HELM_HOSTS = mapOf(
    "tiller.legacy.example.invalid" to "tiller.example.invalid",
    "tiller-vps.legacy.example.invalid" to "tiller-vps.example.invalid",
    "gf.legacy.example.invalid" to "gf.example.invalid",
    "leon.legacy.example.invalid" to "leon.example.invalid",
)

private val HELM_URL = Regex("^(https?://)([^/:?#]+)(.*)$", RegexOption.IGNORE_CASE)

/** The example.invalid equivalent of a saved helm URL on a lapsed host, else null. */
internal fun migrateLegacyHelmUrl(url: String?): String? {
    val match = HELM_URL.matchEntire(url?.trim() ?: return null) ?: return null
    val (scheme, host, rest) = match.destructured
    val replacement = LEGACY_HELM_HOSTS[host.lowercase()] ?: return null
    return scheme + replacement + rest
}

/** Storage reads of the helm URL go through here, so every reader (UI, workers,
 *  receivers) sees the migrated host and the move is persisted exactly once. */
internal inline fun migratedHelmUrl(key: String, value: String?, persist: (String) -> Unit): String? {
    if (key != "url") return value
    val moved = migrateLegacyHelmUrl(value) ?: return value
    persist(moved)
    return moved
}
