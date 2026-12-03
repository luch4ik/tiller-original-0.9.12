package online.luchik.helm.actions

import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.net.Uri
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import online.luchik.helm.ActionInfo
import online.luchik.helm.R
import online.luchik.helm.ROUTINE_SHORTCUTS
import online.luchik.helm.SecureStorage
import online.luchik.helm.ShortcutProof
import online.luchik.helm.net.json
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Action shortcuts for Samsung Modes and Routines, the launcher, pinned icons and the legacy
 * shortcut pickers Tasker and MacroDroid read. All are published at runtime (dynamic), never from
 * res/xml/shortcuts.xml:
 *
 * - Routines lists dynamic shortcuts as app actions (verified on the owner's S23+, Routines 5.1,
 *   2026-11-28), and how it starts them is undocumented, so the target activity has to be exported
 *   (as tailscale-android #948 ships it). An exported activity that opens gates must not trust any
 *   intent, so every shortcut carries a proof for its own action derived from this install's secret
 *   ([proof], [ShortcutProof]); a static shortcut could not.
 * - A static <intent> cannot name the package through a resource, which would break the QA build.
 *
 * The launcher allows 15 shortcuts per activity: the 4 assistant surfaces keep the first ranks (and
 * the long-press popup), then the fixed [ROUTINE_SHORTCUTS], then the owner's extra picks.
 * AssistantShortcuts.install publishes everything in one call so no set replaces another.
 */
internal object ActionShortcuts {
    private const val EXTRAS = "actions.extras.v1"
    /** Encrypted (SecureStorage.SECURED): rotating it disowns every shortcut published so far. */
    private const val TOKEN = "actions.shortcut.v1"
    const val SURFACES = 4

    // ---------------------------------------------------------------- token

    @Synchronized
    fun token(ctx: Context): String = SecureStorage.get(ctx, TOKEN) ?: fresh(ctx)

    private fun fresh(ctx: Context): String {
        val bytes = ByteArray(24).also(SecureRandom()::nextBytes)
        val value = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
        SecureStorage.put(ctx, TOKEN, value)
        return value
    }

    private fun mac(secret: String): (ByteArray) -> ByteArray {
        val key = SecretKeySpec(secret.toByteArray(), "HmacSHA256")
        return { data -> Mac.getInstance("HmacSHA256").run { init(key); doFinal(data) } }
    }

    /** What a shortcut for [id] carries: valid for that action only ([ShortcutProof]). */
    fun proof(ctx: Context, id: String): String = ShortcutProof.of(mac(token(ctx)), id)

    /** Whether [presented] is this install's proof for [id]. Never mints a secret on the way. */
    fun proofMatches(ctx: Context, id: String?, presented: String?): Boolean {
        val secret = SecureStorage.get(ctx, TOKEN)?.takeIf { it.isNotEmpty() } ?: return false
        return ShortcutProof.matches(mac(secret), id, presented)
    }

    /** New secret, shortcuts republished: pinned copies and Tasker picks made before stop working. */
    @Synchronized
    fun rotate(ctx: Context): String {
        fresh(ctx)
        online.luchik.helm.assistant.AssistantShortcuts.install(ctx)
        return "Action shortcuts renewed. Pinned icons and Tasker shortcuts made before now no longer run; add them again."
    }

    // ---------------------------------------------------------------- what is published

    fun fixed(): List<ActionInfo> = ROUTINE_SHORTCUTS.map { (id, label) -> info(id, label, iconOf(id)) }

    fun extras(ctx: Context): List<ActionInfo> = runCatching {
        (json.parseToJsonElement(SecureStorage.get(ctx, EXTRAS) ?: "[]") as JsonArray).mapNotNull { element ->
            val row = element as? JsonObject ?: return@mapNotNull null
            val id = row["id"]?.jsonPrimitive?.contentOrNull?.takeIf(ActionRunner::validId) ?: return@mapNotNull null
            info(id, row["label"]?.jsonPrimitive?.contentOrNull ?: id, row["icon"]?.jsonPrimitive?.contentOrNull ?: "routine")
        }
    }.getOrDefault(emptyList())

    private fun save(ctx: Context, rows: List<ActionInfo>) {
        SecureStorage.put(ctx, EXTRAS, buildJsonArray {
            rows.forEach { row -> add(buildJsonObject { put("id", row.id); put("label", row.label); put("icon", row.icon) }) }
        }.toString())
    }

    /** Extra slots left once the surfaces and the fixed list are counted (2 with the 15 limit). */
    fun room(ctx: Context): Int {
        val manager = ctx.getSystemService(ShortcutManager::class.java) ?: return 0
        return (manager.maxShortcutCountPerActivity - manager.manifestShortcuts.size - SURFACES - fixed().size).coerceAtLeast(0)
    }

    /** Added, removed or refused, as one line for the settings notice. Republishes on a change. */
    fun toggle(ctx: Context, action: ActionInfo): String {
        if (fixed().any { it.id == action.id }) return "“${action.label}” is always in Routines."
        val current = extras(ctx)
        val next = if (current.any { it.id == action.id }) current.filterNot { it.id == action.id }
        else {
            if (current.size >= room(ctx)) return "Routines has room for ${room(ctx)} extra actions; remove one first."
            current + info(action.id, action.label, action.icon)
        }
        save(ctx, next)
        online.luchik.helm.assistant.AssistantShortcuts.install(ctx)
        return if (next.size > current.size) "Added “${action.label}” to Routines (Then › Apps › Tiller)." else "Removed “${action.label}” from Routines."
    }

    /** Keep extra labels in step with the helm's catalog; drop extras it no longer offers. */
    fun refresh(ctx: Context, catalog: List<ActionInfo>) {
        if (catalog.isEmpty()) return
        val current = extras(ctx)
        val next = current.mapNotNull { extra -> catalog.firstOrNull { it.id == extra.id }?.let { info(it.id, it.label, it.icon) } }
        if (next != current) {
            save(ctx, next)
            online.luchik.helm.assistant.AssistantShortcuts.install(ctx)
        }
    }

    /** Fixed then extras, as platform shortcuts, at most [room]; ranks follow the surfaces. */
    fun dynamic(ctx: Context, room: Int): List<ShortcutInfo> =
        (fixed() + extras(ctx)).distinctBy { it.id }.take(room.coerceAtLeast(0)).mapIndexed { index, action ->
            ShortcutInfo.Builder(ctx, "action-${action.id}")
                .setShortLabel(action.label.take(25)).setLongLabel(action.label.take(45))
                .setIcon(Icon.createWithResource(ctx, iconFor(action.icon)))
                .setIntent(intent(ctx, action.id)).setRank(SURFACES + index).build()
        }

    /** Same id and intent as the dynamic one, so pinning a published action pins that shortcut. */
    fun compat(ctx: Context, action: ActionInfo): ShortcutInfoCompat =
        ShortcutInfoCompat.Builder(ctx, "action-${action.id}")
            .setShortLabel(action.label.take(25)).setLongLabel(action.label.take(45))
            .setIcon(IconCompat.createWithResource(ctx, iconFor(action.icon)))
            .setIntent(intent(ctx, action.id)).build()

    fun pin(ctx: Context, action: ActionInfo): Boolean =
        ShortcutManagerCompat.isRequestPinShortcutSupported(ctx) &&
            runCatching { ShortcutManagerCompat.requestPinShortcut(ctx, compat(ctx, action), null) }.getOrDefault(false)

    /** The explicit intent every action shortcut carries: the action id plus its proof (never the secret itself). */
    fun intent(ctx: Context, id: String): Intent =
        Intent(ActionRunner.ACTION_RUN, Uri.Builder().scheme("tiller-action").authority("run").appendPath(id).appendQueryParameter("k", proof(ctx, id)).build())
            .setClassName(ctx, ActionActivity::class.java.name)

    // ---------------------------------------------------------------- icons

    private fun info(id: String, label: String, icon: String) =
        ActionInfo(id, label, kind = "", group = "", icon = icon, needsConfirm = true, available = true, reason = null, permitted = true)

    private fun iconOf(id: String): String = when {
        id.startsWith("gate.") -> "gate"
        id == "lights.outside.on" -> "light-on"
        id.startsWith("lights.") -> "lights-off"
        id == "curtains.all.open" -> "curtain-open"
        id.startsWith("curtains.") -> "curtain-close"
        id.startsWith("ac.") -> "ac-off"
        id.startsWith("tv.") -> "tv-off"
        else -> "routine"
    }

    fun iconFor(icon: String): Int = when (icon) {
        "gate" -> R.drawable.ic_action_gate
        "light-on" -> R.drawable.ic_action_light_on
        "light-off", "lights-off" -> R.drawable.ic_action_lights_off
        "curtain-open" -> R.drawable.ic_action_curtain_open
        "curtain-close", "curtain-stop" -> R.drawable.ic_action_curtain_close
        "ac-on", "ac-off" -> R.drawable.ic_action_ac
        "tv-on", "tv-off" -> R.drawable.ic_action_tv
        "volume-mute", "volume-up", "volume-down" -> R.drawable.ic_action_audio
        else -> R.drawable.ic_action_routine
    }
}
