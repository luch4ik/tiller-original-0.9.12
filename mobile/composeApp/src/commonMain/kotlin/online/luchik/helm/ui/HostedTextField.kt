package online.luchik.helm.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.text.BasicSecureTextField
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.KeyboardActionHandler
import androidx.compose.foundation.text.input.TextFieldDecorator
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle

/** A host may supply an editor when its keyboard lives outside Compose's window. */
data class HostedTextFieldSpec(
    val state: TextFieldState,
    val enabled: Boolean,
    val lineLimits: TextFieldLineLimits,
    val keyboardOptions: KeyboardOptions,
    val onKeyboardAction: KeyboardActionHandler?,
    val textStyle: TextStyle,
    val password: Boolean = false,
)

val LocalHostedTextFieldRenderer =
    staticCompositionLocalOf<(@Composable (HostedTextFieldSpec) -> Unit)?> { null }

@Composable
fun HostedTextField(
    state: TextFieldState,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    lineLimits: TextFieldLineLimits = TextFieldLineLimits.Default,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    onKeyboardAction: KeyboardActionHandler? = null,
    textStyle: TextStyle = TextStyle.Default,
    cursorBrush: Brush = SolidColor(Color.Black),
    decorator: TextFieldDecorator? = null,
) {
    val renderer = LocalHostedTextFieldRenderer.current
    if (renderer == null) {
        BasicTextField(state = state, modifier = modifier, enabled = enabled,
            lineLimits = lineLimits, keyboardOptions = keyboardOptions,
            onKeyboardAction = onKeyboardAction, textStyle = textStyle,
            cursorBrush = cursorBrush, decorator = decorator)
    } else {
        val spec = HostedTextFieldSpec(state, enabled, lineLimits, keyboardOptions, onKeyboardAction, textStyle)
        Box(modifier) {
            if (decorator == null) renderer(spec) else decorator.Decoration { renderer(spec) }
        }
    }
}

@Composable
fun HostedSecureTextField(
    state: TextFieldState,
    modifier: Modifier = Modifier,
    textStyle: TextStyle = TextStyle.Default,
    cursorBrush: Brush = SolidColor(Color.Black),
) {
    val renderer = LocalHostedTextFieldRenderer.current
    if (renderer == null) {
        BasicSecureTextField(state = state, modifier = modifier, textStyle = textStyle, cursorBrush = cursorBrush)
    } else {
        Box(modifier) {
            renderer(HostedTextFieldSpec(state, true, TextFieldLineLimits.SingleLine,
                KeyboardOptions.Default, null, textStyle, password = true))
        }
    }
}
