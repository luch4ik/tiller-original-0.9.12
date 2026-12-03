package online.luchik.helm.ui.shots

import java.util.Collections
import kotlinx.serialization.json.JsonObject
import online.luchik.helm.state.LoopbackHelm

/** Which house the fake helm serves. */
internal enum class House {
    /** Every LAN device answering, a mix of on/off, sensors and a scene button. */
    Live,

    /** The 2026-11-28 reality: the bridge can't reach anything (LAN moved, local keys rejected). */
    Offline,

    /** The device snapshot never arrives — the skeleton state. */
    Loading,

    /** A helm without a home bridge. */
    Empty,

    /** Contract v2, LAN healthy: kinds, gang names, the Kitchen curtain driven by `control`. */
    LiveV2,

    /** Contract v2, the 2026-11-28 state: the gateway rejects Tiller's keys, every row `unknown`. */
    RekeyV2,
}

/**
 * A loopback helm that serves a canned house for screenshots and interaction tests.
 *
 * Device names are the real inventory's (the UI's gang labels key on "main light", "bathroom &
 * laundry", "outside"); ids are invented. Nothing here can reach a real device: it is a
 * [LoopbackHelm] on 127.0.0.1, and the gate route answers 403 and is recorded so a test can assert
 * it was never asked.
 */
internal class FakeHouse(private val house: House = House.Live) : AutoCloseable {
    val posts: MutableList<String> = Collections.synchronizedList(mutableListOf())
    val gateCalls: MutableList<String> = Collections.synchronizedList(mutableListOf())

    /** Device id → switch code → value, so a fake command is read back by the shadow route. */
    private val switches = Collections.synchronizedMap(mutableMapOf<String, MutableMap<String, Boolean>>())

    /** When set, a fake device command is accepted but its shadow never confirms (rollback path). */
    @Volatile var rejectCommands = false

    /** Holds every fake device command this long, so a capture can land mid-flight. */
    @Volatile var commandDelayMs = 0L

    val helm = LoopbackHelm { path, _, params -> answer(path, params) }
    val client get() = helm.client

    private fun now() = System.currentTimeMillis()

    private fun answer(path: String, params: JsonObject?): Pair<Int, String> {
        if (path.startsWith("/api/home/gate")) {
            gateCalls += path
            return 403 to """{"error":"the test helm never opens a gate"}"""
        }
        if (params != null) posts += path
        return when {
            path == "/api/tuya/devices" -> when (house) {
                House.Loading -> { runCatching { Thread.sleep(60_000) }; 503 to "{}" }
                House.Empty -> 200 to """{"observedAt":${now()},"stale":false,"devices":[]}"""
                House.LiveV2, House.RekeyV2 -> 200 to devicesV2()
                else -> 200 to devices()
            }
            path == "/api/tuya/events" -> 200 to events()
            path == "/api/tuya/ac" && params == null -> 200 to ac()
            path == "/api/tuya/ac" -> 200 to """{"ok":true,"state":${ac()}}"""
            path == "/api/tv" && params == null -> 200 to tv()
            path == "/api/tuya/ir" && params == null -> 200 to ir()
            path.startsWith("/api/tuya/shadow/") -> 200 to shadow(path.substringAfterLast('/'))
            path == "/api/tuya/command" -> {
                if (commandDelayMs > 0) runCatching { Thread.sleep(commandDelayMs) }
                val id = params?.get("device_id")?.toString()?.trim('"')
                val code = params?.get("code")?.toString()?.trim('"')
                val value = params?.get("value")?.toString()
                if (!rejectCommands && id != null && code != null && (value == "true" || value == "false")) {
                    switches.getOrPut(id) { mutableMapOf() }[code] = value == "true"
                }
                200 to """{"ok":true}"""
            }
            else -> 200 to "{}"
        }
    }

    private fun shadow(id: String): String {
        val live = when (id) {
            "devmainlight" -> mapOf("switch_1" to true, "switch_2" to false)
            "devabovebed" -> mapOf("switch_1" to true)
            "devbedroom" -> mapOf("switch_1" to false)
            else -> mapOf("switch_1" to false)
        }.toMutableMap()
        switches[id]?.let { live.putAll(it) }
        val status = live.entries.joinToString(",") { (code, on) -> "\"$code\":$on" }
        return """{"via":"lan","status":{$status}}"""
    }

    private fun devices(): String {
        val online = house == House.Live
        val stale = house == House.Offline
        fun row(id: String, name: String, category: String, status: String, power: String?, extra: String = "") =
            """{"id":"$id","name":"$name","online":$online,"power":${power?.let { "\"$it\"" } ?: "null"},""" +
                """"category":"$category","status":${if (online) status else "{}"}$extra}"""
        val rows = listOf(
            row("devmainlight", "Main light", "kg", """{"switch_1":true,"switch_2":false}""", "on",
                ""","active":true,"usageCount":14,"timeCount":3,"activeSeconds":15400"""),
            row("devabovebed", "above bed", "kg", """{"switch_1":true}""", "on", ""","active":true,"usageCount":6"""),
            row("devbedroom", "bedroom light", "kg", """{"switch_1":false}""", "off"),
            row("devbath", "bathroom & laundry", "kg", """{"switch_1":false,"switch_2":true}""", "on"),
            row("devkitchencurtain", "Kitchen curtain", "kg", """{"switch_1":false,"switch_2":false}""", "off"),
            row("devcurtainwifi", "1 Curtain switch 2.4G", "clkg", """{"control":"stop","percent_state":40}""", null),
            row("devoutside", "Outside", "kg", """{"switch_1":false,"switch_2":false}""", "off"),
            row("devparking", "parking", "tdq", """{"switch_1":false}""", "off"),
        ) + if (online) listOf(
            row("devdoor", "Door Sensor", "mcs", """{"doorcontact_state":false,"battery_percentage":87}""", null),
            row("devmotion", "Motion Sensor", "pir", """{"pir":"none","battery_percentage":64}""", null),
            row("devscene", "Switch of scene", "wxkg", "{}", null),
        ) else emptyList()
        return """{"observedAt":${now() - if (stale) 11L * 24 * 3600_000 else 0},"stale":$stale,"devices":[${rows.joinToString(",")}]}"""
    }

    /** Contract v2 rows (docs/ops/DEVICES-API.md in the devices lane). */
    private fun devicesV2(): String {
        val live = house == House.LiveV2
        val t = now()
        val lastOk = t - 11L * 24 * 3600_000
        fun gangs(vararg pairs: Pair<String, String>) = pairs.joinToString(",", "[", "]") { """{"code":"${it.first}","name":"${it.second}"}""" }
        fun bools(vararg pairs: Pair<String, String>) = pairs.joinToString(",", "[", "]") { """{"code":"${it.first}","type":"bool","label":"${it.second}"}""" }
        fun row(id: String, name: String, category: String, kind: String, status: String, power: String?, gangs: String = "[]",
                controls: String = "[]", lastKnown: String = "null", extra: String = ""): String {
            val head = """{"id":"$id","name":"$name","tuyaName":"$name","category":"$category","kind":"$kind","""
            return if (live) {
                head + """"online":true,"status":$status,"power":${power?.let { "\"$it\"" } ?: "null"},"source":"lan",""" +
                    """"availability":"online","reason":null,"reasonText":null,"controllable":${controls != "[]"},""" +
                    """"controls":$controls,"gangs":$gangs,"lastSeenAt":$t,"lastKnown":null,"stale":false$extra}"""
            } else {
                head + """"online":false,"status":{},"power":${if (power != null) "\"unknown\"" else "null"},"source":"unavailable",""" +
                    """"availability":"unknown","reason":"key_rejected",""" +
                    """"reasonText":"Re-pair detected — Tiller needs the new Smart Life keys (re-key).","controllable":false,""" +
                    """"controls":$controls,"gangs":$gangs,"lastSeenAt":$lastOk,"lastKnown":$lastKnown,"stale":true$extra}"""
            }
        }
        val curtainControl = """{"code":"control","type":"enum","values":["open","stop","close"]}"""
        val rows = listOf(
            row("devmainlight", "Main light", "kg", "switch", """{"switch_1":true,"switch_2":false}""", "on",
                gangs("switch_1" to "Kitchen", "switch_2" to "Living room"), bools("switch_1" to "Kitchen", "switch_2" to "Living room"),
                """{"status":{"switch_1":true,"switch_2":false},"at":$lastOk}""", ""","usageCount":14,"timeCount":3,"activeSeconds":15400"""),
            row("devabovebed", "above bed", "kg", "switch", """{"switch_1":true}""", "on",
                gangs("switch_1" to "above bed"), bools("switch_1" to "above bed"), """{"status":{"switch_1":true},"at":$lastOk}"""),
            row("devbedroom", "bedroom light", "kg", "switch", """{"switch_1":false}""", "off",
                gangs("switch_1" to "bedroom light"), bools("switch_1" to "bedroom light"), """{"status":{"switch_1":false},"at":$lastOk}"""),
            row("devbath", "bathroom & laundry", "kg", "switch", """{"switch_1":false,"switch_2":true}""", "on",
                gangs("switch_1" to "Laundry", "switch_2" to "Bathroom"), bools("switch_1" to "Laundry", "switch_2" to "Bathroom"),
                """{"status":{"switch_1":true,"switch_2":true},"at":$lastOk}"""),
            row("devkitchencurtain", "Kitchen curtain", "kg", "curtain", """{"switch_1":false,"switch_2":false}""", "off",
                controls = "[$curtainControl]"),
            row("devcurtainwifi", "Curtain 2", "clkg", "curtain", """{"control":"stop","percent_state":40}""", "off",
                controls = """[$curtainControl,{"code":"percent_control","type":"percent","min":0,"max":100}]"""),
            // The 11-28 inventory (DEVICES-API.md): Garden was the parking module; Outside is a new single-gang module.
            row("devgarden", "Garden", "tdq", "switch", """{"switch_1":false}""", "off",
                gangs("switch_1" to "Garden"), bools("switch_1" to "Garden"), """{"status":{"switch_1":false},"at":$lastOk}"""),
            row("devoutside", "Outside", "kg", "switch", """{"switch_1":true}""", "on",
                gangs("switch_1" to "Outside"), bools("switch_1" to "Outside"), """{"status":{"switch_1":false},"at":$lastOk}"""),
            row("devgateway", "Zigbee gateway", "wg2", "gateway", "{}", null),
            row("bfaudioremote00000001", "Audio", "infrared_tv", "ir_remote", "{}", null, extra = ""","keys":["power","volup"]"""),
        )
        val lan = if (live) {
            """{"state":"ok","reason":null,"reasonText":null,"checkedAt":$t,"lastOkAt":$t,"rekeyNeeded":false,""" +
                """"hub":{"state":"ok"},"gateway":{"state":"ok"},"feed":{"state":"live"}}"""
        } else {
            """{"state":"down","reason":"key_rejected","reasonText":"Re-pair detected — Tiller needs the new Smart Life keys (re-key).",""" +
                """"checkedAt":$t,"lastOkAt":$lastOk,"rekeyNeeded":true,"hub":{"state":"ok"},""" +
                """"gateway":{"state":"key_rejected","ip":"192.0.2.4","protocol":3.5},"feed":{"state":"down"}}"""
        }
        return """{"observedAt":$t,"devices":[${rows.joinToString(",")}],"home":{"lan":$lan}}"""
    }

    private fun events(): String {
        if (house != House.Live && house != House.LiveV2) return """{"cursor":0,"events":[]}"""
        val t = now()
        fun ev(id: Int, agoMs: Long, device: String, name: String, code: String, value: String, kind: String, physical: Boolean) =
            """{"id":$id,"ts":${t - agoMs},"deviceId":"$device","name":"$name","code":"$code","value":$value,""" +
                """"kind":"$kind","physical":$physical,"source":"lan","key":"k$id"}"""
        val rows = listOf(
            ev(48, 95_000, "devabovebed", "above bed", "switch_1", "true", "report", true),
            ev(47, 14 * 60_000, "devmainlight", "Main light", "switch_2", "false", "command", false),
            ev(46, 52 * 60_000, "devbath", "bathroom & laundry", "switch_2", "true", "report", true),
            ev(45, 3 * 3600_000L, "devoutside", "Outside", "switch_1", "false", "report", false),
        )
        return """{"cursor":48,"events":[${rows.joinToString(",")}]}"""
    }

    private fun ac(): String = if (house == House.Offline) {
        """{"power":"unknown","mode":"cool","temp":24,"fan":"auto","timers":[]}"""
    } else if (house == House.RekeyV2) {
        """{"power":"on","mode":"heat","temp":27,"fan":"high","timers":[],"readback":false,"stale":true,""" +
            """"ageS":${19L * 24 * 3600},"staleReason":"Remembered state from Nov 9 — the AC can't report its real state"}"""
    } else {
        """{"power":"on","mode":"cool","temp":24,"fan":"auto","timers":["off-60"]}"""
    }

    private fun tv(): String {
        val volume = """{"id":"volume","label":"Volume","group":"volume","value":{"type":"integer","min":0,"max":100}}"""
        val mute = """{"id":"mute","label":"Mute","group":"volume","value":{"type":"boolean"}}"""
        val keys = listOf(
            "power_off" to ("Power off" to "power"), "power_on" to ("Power on" to "power"),
            "up" to ("Up" to "navigation"), "down" to ("Down" to "navigation"),
            "left" to ("Left" to "navigation"), "right" to ("Right" to "navigation"),
            "select" to ("Select" to "navigation"), "back" to ("Back" to "navigation"),
            "home" to ("Home" to "navigation"), "menu" to ("Menu" to "navigation"),
            "source" to ("Input" to "input"),
            "play" to ("Play" to "playback"), "pause" to ("Pause" to "playback"), "stop" to ("Stop" to "playback"),
        ).joinToString(",") { (id, v) -> """{"id":"$id","label":"${v.first}","group":"${v.second}"}""" }
        val full = house == House.Live || house == House.LiveV2
        val commands = if (full) "$volume,$mute,$keys" else "$volume,$mute"
        val reason = if (full) "" else ""","reason":"Navigation and power need an authorized Samsung remote connection""""
        return """{"id":"samsung-tv","readback":true,"name":"Samsung TV","available":true,"power":"on",""" +
            """"volume":27,"muted":false,"observedAt":${now()},"commands":[$commands]$reason}"""
    }

    private fun ir(): String {
        val audio = """{"id":"bfaudioremote00000001","name":"Audio","kind":"audio","available":true,""" +
            """"keys":["power","voldown","mute","volup","input"]}"""
        val tvRemote = """{"id":"bftvremote0000000001","name":"TV","kind":"tv","available":false,"keys":[]}"""
        val acRemote = """{"id":"bfacremote0000000001","name":"Air living room","kind":"ac","available":true,""" +
            """"keys":["power","cool_22","cool_24","heat_26"]}"""
        return """{"observedAt":${now()},"remotes":[$audio,$tvRemote,$acRemote]}"""
    }

    override fun close() = helm.close()
}
