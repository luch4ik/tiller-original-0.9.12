package online.luchik.helm.actions

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.os.Bundle
import androidx.core.content.pm.ShortcutManagerCompat
import online.luchik.helm.AppContext
import online.luchik.helm.legacyPickerChoices

/**
 * The legacy "create shortcut" picker. Tasker ("Shortcut") and MacroDroid ("Launch Shortcut")
 * cannot run Android 7.1+ app shortcuts (only the launcher and the assistant may), but they do list
 * apps offering ACTION_CREATE_SHORTCUT. The pick returns the same intent as the published action
 * shortcut (its per-action proof included), so it runs with the session exactly like a Routines
 * action. Any app may launch this picker, so gates are not offered here ([legacyPickerChoices]).
 */
class CreateShortcutActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        AppContext.ensure(this)
        if (intent?.action != Intent.ACTION_CREATE_SHORTCUT) { finish(); return }
        val choices = legacyPickerChoices((ActionShortcuts.fixed() + ActionShortcuts.extras(this)).distinctBy { it.id })
        AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle("Tiller action")
            .setItems(choices.map { it.label }.toTypedArray()) { _, which ->
                setResult(RESULT_OK, ShortcutManagerCompat.createShortcutResultIntent(this, ActionShortcuts.compat(this, choices[which])))
                finish()
            }
            .setOnCancelListener { setResult(RESULT_CANCELED); finish() }
            .show()
    }
}
