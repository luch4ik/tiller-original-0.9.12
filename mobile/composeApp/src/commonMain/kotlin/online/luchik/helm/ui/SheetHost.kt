package online.luchik.helm.ui

import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/**
 * Where a TillerSheet body is shown. Phones and narrow windows rise a modal
 * bottom sheet; the expanded desktop layout hosts the same body inline in the
 * context pane; the Android Auto host draws the same body inline over its
 * single window, because the car display cannot create dialog windows.
 * Bodies never know which.
 */
enum class SheetHost { Modal, Pane, Car }

val LocalSheetHost = compositionLocalOf { SheetHost.Modal }

/** One row of a [CarPickerSpec]. */
data class CarPickerOption(
    val id: String,
    val label: String,
    val sub: String? = null,
    val glyph: Glyph? = null,
)

/**
 * A menu that would otherwise open as a DropdownMenu popup. The car host
 * cannot open popups — the car display rejects every sub-window (window type
 * 2030 vs LayoutParams 2, the same wall TillerSheet's inline pages work
 * around) — so Car-mode call sites hand their options here instead and the
 * App root renders the pending spec as a TillerSheet page. Phone and desktop
 * sites keep their popups and never touch this channel.
 */
data class CarPickerSpec(
    val title: String,
    val options: List<CarPickerOption>,
    val selected: String? = null,
    val onPick: (String) -> Unit,
)

/**
 * Holds the car host's pending picker. Provided by the App root; the default
 * instance simply drops requests, so a stray open() outside a hosted tree
 * stays harmless.
 */
class CarPickerHost {
    var pending by mutableStateOf<CarPickerSpec?>(null)
        private set

    fun open(spec: CarPickerSpec) { pending = spec }

    fun close() { pending = null }
}

val LocalCarPicker = compositionLocalOf { CarPickerHost() }
