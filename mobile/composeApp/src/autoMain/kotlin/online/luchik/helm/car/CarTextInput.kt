package online.luchik.helm.car

import android.content.Context
import android.graphics.Color
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.widget.EditText
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.isSpecified
import androidx.compose.ui.viewinterop.AndroidView
import com.google.android.gms.car.input.CarEditable
import com.google.android.gms.car.input.CarEditableListener
import com.google.android.gms.car.input.InputManager
import online.luchik.helm.ui.HostedTextFieldSpec
import online.luchik.helm.ui.LocalHostedTextFieldRenderer

/** Native editors keep their input connection when the car keyboard takes view focus. */
@Composable
internal fun CarTextInput(host: CarInputHost, content: @Composable () -> Unit) {
    val renderer: @Composable (HostedTextFieldSpec) -> Unit = remember(host) {
        { spec ->
            AndroidView(
                factory = { CarEditText(it, host.manager, host) },
                modifier = Modifier.fillMaxWidth(),
                onRelease = { it.release() },
                update = { it.bind(spec) },
            )
        }
    }
    CompositionLocalProvider(LocalHostedTextFieldRenderer provides renderer, content = content)
}

internal class CarEditText(
    context: Context,
    private val manager: InputManager,
    private val host: CarInputHost? = null,
) : EditText(context), CarEditable {
    private var spec: HostedTextFieldSpec? = null
    private var carListener: CarEditableListener? = null
    private var updating = false
    // The host clears this under a driving "no keyboard" restriction. It must NOT disable the view:
    // a disabled EditText returns a null InputConnection (AOSP TextView.onCreateInputConnection) and
    // then ignores taps until the next bind(), so the keyboard stays dead after the restriction lifts.
    private var hostInputEnabled = true
    private var previousStart = 0
    private var previousEnd = 0

    init {
        setBackgroundColor(Color.TRANSPARENT)
        setPadding(0, 0, 0, 0)
        includeFontPadding = false
        gravity = Gravity.TOP or Gravity.START
        minimumHeight = 0
        minimumWidth = 0
        showSoftInputOnFocus = false
        importantForAutofill = IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        // Regaining focus after the car keyboard closes must not reopen it.
        setOnClickListener { startCarInput() }
        setOnEditorActionListener { _, action, _ ->
            val current = spec
            if (action != EditorInfo.IME_ACTION_NONE && current != null) {
                val finish: () -> Unit = { release(); clearFocus() }
                current.onKeyboardAction?.onKeyboardAction(finish) ?: finish()
                true
            } else false
        }
        addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
            override fun afterTextChanged(value: Editable?) { syncState() }
        })
    }

    fun bind(value: HostedTextFieldSpec) {
        spec = value
        updating = true
        try {
            val multiline = value.lineLimits as? TextFieldLineLimits.MultiLine
            val type = when {
                value.password -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                value.keyboardOptions.keyboardType == KeyboardType.Uri -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
                value.keyboardOptions.keyboardType == KeyboardType.Email -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS
                value.keyboardOptions.keyboardType == KeyboardType.Number -> InputType.TYPE_CLASS_NUMBER
                value.keyboardOptions.keyboardType == KeyboardType.Phone -> InputType.TYPE_CLASS_PHONE
                else -> InputType.TYPE_CLASS_TEXT
            } or if (multiline != null) InputType.TYPE_TEXT_FLAG_MULTI_LINE else 0
            if (inputType != type) inputType = type
            minLines = multiline?.minHeightInLines ?: 1
            maxLines = multiline?.maxHeightInLines ?: 1
            isEnabled = value.enabled
            if (!value.enabled) release()
            imeOptions = when (value.keyboardOptions.imeAction) {
                ImeAction.Send -> EditorInfo.IME_ACTION_SEND
                ImeAction.Search -> EditorInfo.IME_ACTION_SEARCH
                ImeAction.Next -> EditorInfo.IME_ACTION_NEXT
                ImeAction.Go -> EditorInfo.IME_ACTION_GO
                ImeAction.None -> EditorInfo.IME_ACTION_NONE
                else -> EditorInfo.IME_ACTION_DONE
            }
            if (value.password) imeOptions = imeOptions or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
            setTextColor(value.textStyle.color.toArgb())
            if (value.textStyle.fontSize.isSpecified) setTextSize(TypedValue.COMPLEX_UNIT_SP, value.textStyle.fontSize.value)
            val desired = value.state.text.toString()
            if (text.toString() != desired) setText(desired)
            val selection = value.state.selection
            val start = selection.start.coerceIn(0, desired.length)
            val end = selection.end.coerceIn(0, desired.length)
            if (selectionStart != start || selectionEnd != end) setSelection(start, end)
        } finally { updating = false }
        host?.update(this, value)
    }

    private fun startCarInput() {
        if (!hostInputEnabled) return
        if (host != null) {
            spec?.takeIf { it.enabled }?.let { host.start(this, it) }
            return
        }
        if (isEnabled && manager.isValid && !manager.isCurrentCarEditable(this)) {
            requestFocus()
            manager.startInput(this)
        }
    }

    private fun syncState() {
        val current = spec ?: return
        if (updating) return
        val value = text?.toString().orEmpty()
        val range = TextRange(selectionStart.coerceIn(0, value.length), selectionEnd.coerceIn(0, value.length))
        current.state.edit {
            if (toString() != value) replace(0, length, value)
            selection = range
        }
    }

    override fun onSelectionChanged(selStart: Int, selEnd: Int) {
        super.onSelectionChanged(selStart, selEnd)
        carListener?.onUpdateSelection(previousStart, previousEnd, selStart, selEnd)
        previousStart = selStart
        previousEnd = selEnd
        syncState()
    }

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? = super.onCreateInputConnection(outAttrs)
    override fun setCarEditableListener(listener: CarEditableListener?) { carListener = listener }
    override fun setInputEnabled(enabled: Boolean) {
        // Record the host's gate; never flip isEnabled (see hostInputEnabled). If the car keyboard
        // is being withdrawn, close our overlay so a stale editor is not left focused.
        hostInputEnabled = enabled
        if (!enabled) host?.release(this)
    }

    fun release() {
        host?.release(this)
        if (manager.isValid && manager.isCurrentCarEditable(this)) manager.stopInput()
        carListener = null
    }
}
