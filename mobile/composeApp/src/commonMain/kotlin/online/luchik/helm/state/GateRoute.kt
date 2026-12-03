package online.luchik.helm.state

/** The owner's clock: the gates are in Israel wherever the phone thinks it is. */
const val GATE_ZONE = "Asia/Jerusalem"

/** UTC offset of [zoneId], in minutes, at [atMs] (DST included). */
internal expect fun zoneOffsetMinutes(zoneId: String, atMs: Long): Int

/**
 * The gate a tap on the pinned row opens right now. The helm decides (`resolveGate` in
 * server/src/palgate.ts, and the VPS CLI's `route_by_time`); this is the same rule, only so the
 * row can say which gate it is before anything is sent: 07:00-14:59 Jerusalem → `trio`, the third
 * gate; otherwise `btzet`, the main gate.
 */
fun autoGate(nowMs: Long, offsetMinutes: Int): String {
    val minuteOfDay = ((nowMs / 60_000 + offsetMinutes) % 1440 + 1440) % 1440
    return if (minuteOfDay / 60 in 7..14) "trio" else "btzet"
}

fun autoGateNow(): String = nowMs().let { autoGate(it, zoneOffsetMinutes(GATE_ZONE, it)) }

/** Short, spoken-style names for the three gates. */
fun gateName(gate: String?): String = when (gate) {
    "trio" -> "third gate"
    "shlomi" -> "Gate B gate"
    "btzet" -> "main gate"
    else -> "gate"
}
