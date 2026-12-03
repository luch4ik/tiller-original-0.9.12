package online.luchik.helm.state

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import online.luchik.helm.Storage
import online.luchik.helm.digest.DigestScheduler

internal fun laptopSessionsEnabled(value: String?): Boolean = value != "off"
internal fun interfaceLanguage(value: String?): String = if (value == "ru") "ru" else "en"
internal fun digestHour(value: String?): Int = value?.toIntOrNull()?.takeIf { it in 0..23 } ?: 21
internal fun digestMinute(value: String?): Int = value?.toIntOrNull()?.takeIf { it in 0..59 } ?: 30

enum class AccentColor(val id: String, val label: String, val argb: Long, /** The aurora's two deep hues behind this accent. */ val glowA: Long, val glowB: Long) {
    // Lavender is the light tint of the drawer's aurora (violet + blue); it replaced sage on 2026-09-20.
    // Every accent carries its own aurora pair so "accent" recolours the glow, the toggles and the
    // selected wash too (owner 2026-09-20: "accent should also change the bg color and toggles and all").
    Lavender("lavender", "Lavender", 0xFFC4B5FD, 0xFF3B2A8A, 0xFF1F3B9B),
    Blue("blue", "Blue", 0xFF8EB8E8, 0xFF1F3B9B, 0xFF0E5A7A),
    Violet("violet", "Violet", 0xFFB3A0DE, 0xFF4A2A8A, 0xFF7A2A6B),
    Rose("rose", "Rose", 0xFFDEA1B5, 0xFF7A2A4A, 0xFF4A1F6B),
    Amber("amber", "Amber", 0xFFD9B477, 0xFF7A4A12, 0xFF5A2410),
    Cyan("cyan", "Cyan", 0xFF7FC8CB, 0xFF0B4A5A, 0xFF1F3B9B);

    companion object {
        fun fromId(value: String?): AccentColor = entries.firstOrNull { it.id == value } ?: Lavender
    }
}

/** Local to this installation; never changes another person's client. */
object AppPreferences {
    var showLaptopSessions by mutableStateOf(laptopSessionsEnabled(Storage.get("showLaptopSessions")))
        private set
    /** Tool steps as plain-language activity lines (on unless switched off). */
    var plainActivity by mutableStateOf(Storage.get("plainActivity") != "off")
        private set
    var language by mutableStateOf(interfaceLanguage(Storage.get("interfaceLanguage")))
        private set
    var accent by mutableStateOf(AccentColor.fromId(Storage.get("accentColor")))
        private set

    // ------------------------------------------------------------ desktop
    // Laptop-only layout state; harmless defaults elsewhere.
    var railVisible by mutableStateOf(Storage.get("desktop.rail") != "off")
        private set
    var paneVisible by mutableStateOf(Storage.get("desktop.pane") != "off")
        private set
    /** Follow the focused agent terminal: the transcript switches with Hyprland focus. */
    var followFocus by mutableStateOf(Storage.get("desktop.followFocus") == "on")
        private set

    fun updateRailVisible(show: Boolean) { Storage.put("desktop.rail", if (show) "on" else "off"); railVisible = show }
    fun updatePaneVisible(show: Boolean) { Storage.put("desktop.pane", if (show) "on" else "off"); paneVisible = show }
    fun updateFollowFocus(on: Boolean) { Storage.put("desktop.followFocus", if (on) "on" else "off"); followFocus = on }

    fun updateAccent(value: AccentColor) {
        Storage.put("accentColor", value.id)
        accent = value
    }

    fun updatePlainActivity(on: Boolean) {
        Storage.put("plainActivity", if (on) "on" else "off")
        plainActivity = on
    }

    fun updateLaptopSessions(show: Boolean) {
        Storage.put("showLaptopSessions", if (show) "on" else "off")
        showLaptopSessions = show
    }

    fun updateLanguage(value: String) {
        language = interfaceLanguage(value)
        Storage.put("interfaceLanguage", language)
    }

    // ------------------------------------------------------------ daily digest

    var dailyDigestEnabled by mutableStateOf(Storage.get("digest.enabled") == "on")
        private set
    var dailyDigestHour by mutableStateOf(digestHour(Storage.get("digest.hour")))
        private set
    var dailyDigestMinute by mutableStateOf(digestMinute(Storage.get("digest.minute")))
        private set
    var dailyDigestIncludeSms by mutableStateOf(Storage.get("digest.sms") == "on")
        private set
    /** Epoch ms of the last digest the helm accepted — the next run scans from here. */
    var lastDigestAt by mutableStateOf(Storage.get("digest.lastAt")?.toLongOrNull())
        private set
    /** Outcome of the last run, e.g. "3 calls, 12 SMS", "nothing to digest", "failed: …". */
    var lastDigestStatus by mutableStateOf(Storage.get("digest.status"))
        private set

    /** Persist and (re)schedule in one step so the stored time and the job never disagree. */
    fun updateDailyDigest(
        enabled: Boolean = dailyDigestEnabled,
        hour: Int = dailyDigestHour,
        minute: Int = dailyDigestMinute,
    ) {
        dailyDigestEnabled = enabled
        dailyDigestHour = hour.coerceIn(0, 23)
        dailyDigestMinute = minute.coerceIn(0, 59)
        Storage.put("digest.enabled", if (enabled) "on" else "off")
        Storage.put("digest.hour", dailyDigestHour.toString())
        Storage.put("digest.minute", dailyDigestMinute.toString())
        DigestScheduler.apply(dailyDigestEnabled, dailyDigestHour, dailyDigestMinute)
    }

    fun updateDigestIncludeSms(include: Boolean) {
        Storage.put("digest.sms", if (include) "on" else "off")
        dailyDigestIncludeSms = include
    }

    /** Written by the worker; a null `at` keeps the last accepted-upload time. */
    fun recordDigest(at: Long?, status: String) {
        if (at != null) {
            Storage.put("digest.lastAt", at.toString())
            lastDigestAt = at
        }
        Storage.put("digest.status", status)
        lastDigestStatus = status
    }
}
