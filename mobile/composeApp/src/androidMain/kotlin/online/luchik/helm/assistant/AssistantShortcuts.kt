package online.luchik.helm.assistant

import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import online.luchik.helm.MainActivity

internal object AssistantShortcuts {
    const val SURFACE = "online.luchik.helm.ASSISTANT_SURFACE"
    val surfaces = setOf("assistant", "voice", "home", "gate", "music", "curtains", "ac")
    fun install(context: Context) {
        val manager = context.getSystemService(ShortcutManager::class.java) ?: return
        val room = (manager.maxShortcutCountPerActivity - manager.manifestShortcuts.size).coerceAtLeast(0)
        val shortcuts = listOf(
            Triple("gate", "Gate controls", android.R.drawable.ic_lock_lock),
            Triple("curtains", "Curtain controls", android.R.drawable.ic_menu_sort_by_size),
            Triple("ac", "AC controls", android.R.drawable.ic_menu_manage),
            Triple("voice", "Talk to Tiller", android.R.drawable.ic_btn_speak_now),
        // The surfaces keep the first ranks (the launcher popup); action shortcuts follow within the 15 limit.
        ).take(room).mapIndexed { rank, (surface, label, icon) ->
            ShortcutInfo.Builder(context, "tiller-$surface").setShortLabel(label).setRank(rank)
                .setIcon(Icon.createWithResource(context, icon))
                .setIntent(Intent(context, MainActivity::class.java).setAction(Intent.ACTION_VIEW)
                    .putExtra(SURFACE, surface).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
                .build()
        }
        // One call for the whole dynamic set, so the action shortcuts (ActionShortcuts) are never dropped by it.
        runCatching { manager.setDynamicShortcuts(shortcuts + online.luchik.helm.actions.ActionShortcuts.dynamic(context, room - shortcuts.size)) }
    }
}
