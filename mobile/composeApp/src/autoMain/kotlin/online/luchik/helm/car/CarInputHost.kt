package online.luchik.helm.car

import android.content.Context
import android.graphics.Color
import android.view.Gravity
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import com.google.android.gms.car.input.InputManager
import online.luchik.helm.ui.HostedTextFieldSpec

/**
 * The projection keyboard overlays our surface without reporting IME insets.
 * Edit in a stable native view at the top of the surface while retaining the
 * original Compose text state, selection, and keyboard action.
 */
internal class CarInputHost(
    private val context: Context,
    val manager: InputManager,
    private val container: FrameLayout,
) {
    private var source: CarEditText? = null
    private var editor: CarEditText? = null
    private var panel: LinearLayout? = null
    private var inputWasActive = false
    private var startupChecks = 0

    private val watchInput = object : Runnable {
        override fun run() {
            val current = editor ?: return
            val active = manager.isValid && manager.isInputActive && manager.isCurrentCarEditable(current)
            if (active) inputWasActive = true
            // Give the asynchronous projection connection time to attach. Once
            // attached, dismissal must close the editor without reopening input.
            if (!manager.isValid || (!active && (inputWasActive || ++startupChecks >= 10))) {
                stop()
            } else container.postDelayed(this, 200)
        }
    }

    fun start(sourceView: CarEditText, spec: HostedTextFieldSpec) {
        if (!manager.isValid || !spec.enabled) return
        if (source === sourceView && editor != null) return
        stop()
        source = sourceView
        val activeEditor = CarEditText(context, manager)
        editor = activeEditor
        bindEditor(spec)
        val content = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), dp(12), dp(8), dp(12))
            setBackgroundColor(Color.rgb(13, 19, 35))
            elevation = dp(8).toFloat()
            addView(activeEditor, LinearLayout.LayoutParams(0, -1, 1f))
            addView(Button(context).apply {
                text = "Close"
                contentDescription = "Close keyboard"
                isAllCaps = false
                setOnClickListener { stop() }
            }, LinearLayout.LayoutParams(dp(88), dp(56)))
        }
        panel = content
        container.addView(content, FrameLayout.LayoutParams(-1, dp(112), Gravity.TOP))
        content.post {
            if (editor === activeEditor && manager.isValid) {
                activeEditor.requestFocus()
                manager.startInput(activeEditor)
                container.postDelayed(watchInput, 200)
            }
        }
    }

    fun update(sourceView: CarEditText, spec: HostedTextFieldSpec) {
        if (source !== sourceView) return
        if (!spec.enabled) stop() else bindEditor(spec)
    }

    private fun bindEditor(spec: HostedTextFieldSpec) {
        editor?.apply {
            bind(spec)
            // Keep the editor above the keyboard on compact head units. Native
            // scrolling keeps the caret visible for longer, multiline drafts.
            minLines = 1
            maxLines = 3
            isVerticalScrollBarEnabled = true
        }
    }

    fun release(sourceView: CarEditText) {
        if (source === sourceView) stop()
    }

    fun stop() {
        container.removeCallbacks(watchInput)
        source = null
        val previous = editor
        editor = null
        previous?.release()
        previous?.clearFocus()
        panel?.let(container::removeView)
        panel = null
        inputWasActive = false
        startupChecks = 0
    }

    private fun dp(value: Int): Int = (value * context.resources.displayMetrics.density + 0.5f).toInt()
}
