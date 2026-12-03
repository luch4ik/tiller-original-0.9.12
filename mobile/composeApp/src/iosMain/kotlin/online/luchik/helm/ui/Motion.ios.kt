package online.luchik.helm.ui

import platform.UIKit.UIAccessibilityIsReduceMotionEnabled

actual fun systemReduceMotion(): Boolean = UIAccessibilityIsReduceMotionEnabled()
