package online.luchik.helm.ui

import androidx.compose.runtime.Composable

/**
 * The M3 bottom sheet lives in its own dialog window, and Android's contrast
 * enforcement paints a WHITE scrim under the gesture bar on dark sheets.
 * Called from inside every TillerSheet to make that window honest about our
 * palette. No-op off Android.
 */
@Composable
expect fun FixSheetSystemBars()
