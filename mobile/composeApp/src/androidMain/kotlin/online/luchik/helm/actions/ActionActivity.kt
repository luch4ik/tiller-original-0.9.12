package online.luchik.helm.actions

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.util.Log
import android.widget.Toast
import online.luchik.helm.AppContext
import online.luchik.helm.SecureStorage
import online.luchik.helm.unattendedSource
import java.security.MessageDigest

/**
 * The target of every action shortcut (Samsung Modes and Routines, the launcher, pinned icons,
 * Tasker/MacroDroid shortcut picks) and of Tasker's "Send Intent → Activity". It has no window
 * (Theme.NoDisplay) and finishes inside onCreate after handing the action to [ActionWorker].
 *
 * Exported, because Routines may start a shortcut's intent itself; so nothing runs without proof:
 * - `tiller-action://run/<id>?k=<proof>` — the proof this install's shortcut for that one action
 *   carries (ActionShortcuts.proof): runs that action with the stored session, like a tap in the app;
 * - extras `id` + `key` — the action key minted in Settings (Tasker, MacroDroid): runs with that
 *   key, so the helm applies the key's own scope (no gates unless granted, near-home, budget).
 * Anything else — another app guessing the URI — is refused before it reaches the helm.
 */
class ActionActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        AppContext.ensure(this)
        // A restored or recreated instance must not run the action a second time.
        if (savedInstanceState == null) intent?.let(::handle)
        finish()
    }

    private fun handle(incoming: Intent) {
        val data = incoming.data?.takeIf { it.scheme == "tiller-action" }
        val id = data?.lastPathSegment ?: incoming.getStringExtra(ActionRunner.EXTRA_ACTION_ID) ?: incoming.getStringExtra("id")
        if (!ActionRunner.validId(id)) { refuse("Unknown Tiller action"); return }
        val token = data?.getQueryParameter("k")
        val key = incoming.getStringExtra("key")?.trim()
        when {
            ActionShortcuts.proofMatches(this, id, token) ->
                ActionWorker.enqueue(this, id!!, source = sourceOf(incoming, "shortcut"), confirm = true)
            !key.isNullOrEmpty() && keyMatches(key) ->
                ActionWorker.enqueue(this, id!!, source = sourceOf(incoming, "tasker"), confirm = truthy(incoming), useKey = true)
            token != null -> refuse("This Tiller shortcut is out of date. Add it again from Tiller › Settings › Actions.")
            else -> refuse("Tiller refused an action request without a valid shortcut or action key.")
        }
    }

    private fun keyMatches(presented: String): Boolean {
        val stored = SecureStorage.get(applicationContext, ActionRunner.KEY_SLOT)
        return !stored.isNullOrEmpty() && MessageDigest.isEqual(stored.toByteArray(), presented.toByteArray())
    }

    private fun refuse(message: String) {
        Log.w("TillerActions", "refused: $message")
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
    }

    /**
     * For the helm's audit and its near-home rule: a routine, a shortcut or Tasker, as best Android can
     * tell — always an unattended source. Whatever an intent claims, it is never "app": that would
     * exempt the run from the owner's near-home rule for unattended gate runs.
     */
    private fun sourceOf(incoming: Intent, fallback: String): String {
        val caller = referrer?.host.orEmpty()
        val guessed = if ("routine" in caller || "bixby" in caller) "routine" else fallback
        return unattendedSource(incoming.getStringExtra(ActionRunner.EXTRA_SOURCE) ?: incoming.getStringExtra("source"), guessed)
    }

    /** Tasker sends extras as strings ("true"); MacroDroid can send a real boolean. Both count. */
    private fun truthy(incoming: Intent): Boolean {
        @Suppress("DEPRECATION")
        return when (val raw = incoming.extras?.get("confirm")) {
            is Boolean -> raw
            is String -> raw.trim().equals("true", ignoreCase = true) || raw.trim() == "1"
            is Int -> raw == 1
            else -> false
        }
    }
}
