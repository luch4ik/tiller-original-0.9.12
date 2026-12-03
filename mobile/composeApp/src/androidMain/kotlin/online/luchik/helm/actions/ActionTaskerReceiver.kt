package online.luchik.helm.actions

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import online.luchik.helm.AppContext
import online.luchik.helm.SecureStorage
import online.luchik.helm.unattendedSource
import java.security.MessageDigest

/**
 * Broadcast API for Tasker, MacroDroid and similar tools:
 *
 *   action  online.luchik.helm.action.RUN_ACTION   (package online.luchik.helm)
 *   extras  id = "lights.all.off" · key = "<action key from Settings › Actions>"
 *           confirm = true (gates and the full goodbye need it) · source = "tasker" (optional)
 *
 * Exported on purpose, so the key is the only authority: it must equal the action key this phone
 * minted (kept encrypted), and the helm then applies that key's own scope — gates only if it was
 * granted them, its near-home rule, budget and audit. The job reads the key from storage; it never
 * travels in the job's data.
 */
class ActionTaskerReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION) return
        AppContext.ensure(context)
        val id = intent.getStringExtra("id")
        val presented = intent.getStringExtra("key")
        if (!ActionRunner.validId(id) || presented.isNullOrBlank()) {
            Log.w(TAG, "refused: needs extras id and key")
            return
        }
        val stored = SecureStorage.get(context.applicationContext, ActionRunner.KEY_SLOT)
        if (stored.isNullOrEmpty() || !MessageDigest.isEqual(stored.toByteArray(), presented.trim().toByteArray())) {
            Log.w(TAG, "refused: the key does not match this phone's action key")
            return
        }
        val source = unattendedSource(intent.getStringExtra("source"), "broadcast")
        ActionWorker.enqueue(context, id!!, source = source, confirm = truthy(intent), useKey = true)
    }

    /** Tasker sends extras as strings ("true"); MacroDroid can send a real boolean. Both count. */
    private fun truthy(intent: Intent): Boolean {
        @Suppress("DEPRECATION")
        return when (val raw = intent.extras?.get("confirm")) {
            is Boolean -> raw
            is String -> raw.trim().equals("true", ignoreCase = true) || raw.trim() == "1"
            is Int -> raw == 1
            else -> false
        }
    }

    companion object {
        const val ACTION = "online.luchik.helm.action.RUN_ACTION"
        private const val TAG = "TillerActions"
    }
}
