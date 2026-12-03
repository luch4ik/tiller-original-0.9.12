package online.luchik.helm

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import online.luchik.helm.state.HomeSnapshot
import kotlin.math.abs
import kotlin.math.sqrt

class DoubleClapDetector {
    private var elapsedMs = 0L
    private var quietMs = 0
    private var burstMs = 0
    private var burstStart = 0L
    private var sharp = false
    private var firstClap: Long? = null
    private var cooldownUntil = 0L
    private var noiseFloor = .006f

    fun process(samples: ShortArray, count: Int = samples.size, sampleRate: Int = 16000): Boolean {
        require(count in 1..samples.size && sampleRate in 8000..48000)
        var energy = 0.0
        var peak = 0f
        for (index in 0 until count) {
            val value = samples[index] / 32768f
            energy += value * value
            peak = maxOf(peak, abs(value))
        }
        return sample(sqrt(energy / count).toFloat(), peak, (count * 1000 / sampleRate).coerceAtLeast(1))
    }

    internal fun sample(rms: Float, peak: Float, stepMs: Int = 20): Boolean {
        require(rms.isFinite() && peak.isFinite() && rms in 0f..1f && peak in 0f..1f && stepMs in 1..100)
        elapsedMs += stepMs
        if (firstClap?.let { elapsedMs - it > 900 } == true) firstClap = null
        val loud = rms >= maxOf(.055f, noiseFloor * 5f)
        if (loud) {
            if (burstMs == 0) {
                burstStart = elapsedMs
                sharp = quietMs >= 140 && peak >= .3f && peak >= rms * 2.2f
            }
            burstMs += stepMs
            quietMs = 0
            return false
        }
        quietMs += stepMs
        if (burstMs == 0) noiseFloor = (noiseFloor * .98f + rms * .02f).coerceIn(.002f, .04f)
        val clap = sharp && burstMs in 1..100
        burstMs = 0
        sharp = false
        if (!clap || elapsedMs < cooldownUntil) return false
        val previous = firstClap
        if (previous != null && burstStart - previous in 180..800) {
            firstClap = null
            cooldownUntil = elapsedMs + 8000
            return true
        }
        firstClap = burstStart
        return false
    }
}

@Serializable
data class ClapLight(val deviceId: String, val code: String, val label: String)

fun clapLightChoices(snapshot: HomeSnapshot): List<ClapLight> = snapshot.devices.flatMap { device ->
    if (device.category !in setOf("kg", "dj", "dd", "xdd", "fwd", "dc") ||
        !Regex("[a-z0-9]{20,25}").matches(device.id) ||
        Regex("(?i)gate|garage|door|curtain|blind|shutter|heater|air.?con|\\bac\\b").containsMatchIn(device.name)) emptyList()
    else device.status.entries.mapNotNull { (code, value) ->
        if ((code == "switch" || code == "switch_led" || Regex("switch_[0-9]+").matches(code)) &&
            (value as? JsonPrimitive)?.booleanOrNull != null) ClapLight(device.id, code, "${device.name} · $code") else null
    }
}

fun clapOffTargets(selected: List<ClapLight>, snapshot: HomeSnapshot, now: Long): List<ClapLight> {
    require(selected.isNotEmpty() && selected.size <= 12 && selected.distinctBy { it.deviceId to it.code }.size == selected.size) {
        "Choose up to twelve lighting circuits first."
    }
    check(!snapshot.stale && snapshot.observedAt > 0 && snapshot.observedAt <= now + 5000 && now - snapshot.observedAt <= 30_000) {
        "Light status is stale. No clap commands were sent."
    }
    val allowed = clapLightChoices(snapshot).map { it.deviceId to it.code }.toSet()
    selected.forEach { target ->
        check((target.deviceId to target.code) in allowed && snapshot.devices.any { it.id == target.deviceId && it.online }) {
            "A selected light is unavailable. No clap commands were sent."
        }
    }
    return selected.filter { target ->
        (snapshot.devices.first { it.id == target.deviceId }.status[target.code] as JsonPrimitive).booleanOrNull == true
    }
}
