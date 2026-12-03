package online.luchik.helm

import android.app.StatusBarManager
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.graphics.drawable.Icon
import android.os.Build
import android.os.PersistableBundle
import online.luchik.helm.actions.ActionRunner
import online.luchik.helm.actions.ActionShortcuts
import online.luchik.helm.actions.GateTileService
import online.luchik.helm.actions.LightsTileService

actual object ActionPlatform {
    actual val supported: Boolean = true

    /** Keeps the owner's extra Routines shortcuts in step with the catalog. */
    actual fun publish(actions: List<ActionInfo>) = ActionShortcuts.refresh(AppContext.app, actions)

    actual fun pin(action: ActionInfo): Boolean = ActionShortcuts.pin(AppContext.app, action)

    actual fun saveKey(token: String?) {
        SecureStorage.put(AppContext.app, ActionRunner.KEY_SLOT, token.orEmpty())
    }

    actual fun hasKey(): Boolean = !SecureStorage.get(AppContext.app, ActionRunner.KEY_SLOT).isNullOrEmpty()

    actual fun copy(text: String, sensitive: Boolean) {
        val ctx = AppContext.app
        val clip = ClipData.newPlainText("Tiller", text)
        // Android 13+ keeps a sensitive clip out of the copy preview and keyboard suggestions.
        if (sensitive && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            clip.description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
        }
        runCatching { (ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(clip) }
    }

    actual fun addTile(kind: String): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return false
        val ctx = AppContext.app
        val (service, label, icon) = when (kind) {
            "gate" -> Triple(GateTileService::class.java, R.string.tile_gate, R.drawable.ic_tile_gate)
            "lights" -> Triple(LightsTileService::class.java, R.string.tile_lights, R.drawable.ic_tile_lights_off)
            else -> return false
        }
        val manager = ctx.getSystemService(StatusBarManager::class.java) ?: return false
        return runCatching {
            manager.requestAddTileService(ComponentName(ctx, service), ctx.getString(label), Icon.createWithResource(ctx, icon), ctx.mainExecutor) { }
            true
        }.getOrDefault(false)
    }

    actual fun routineExtras(): List<String> = ActionShortcuts.extras(AppContext.app).map { it.id }
    actual fun routineRoom(): Int = ActionShortcuts.room(AppContext.app)
    actual fun toggleRoutineExtra(action: ActionInfo): String = ActionShortcuts.toggle(AppContext.app, action)
    actual fun resetShortcuts(): String = ActionShortcuts.rotate(AppContext.app)
}
