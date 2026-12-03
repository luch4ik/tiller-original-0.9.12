package online.luchik.helm

actual object AutomationPlatform {
    actual fun deviceId(): String? = null
    actual fun enabled(): Boolean = false
    actual fun locationEnabled(): Boolean = false
    actual fun status(): String = "Phone collection is available in the Android app"
    actual fun setEnabled(enabled: Boolean) = Unit
    actual fun setLocationEnabled(enabled: Boolean) = Unit
    actual fun refresh() = Unit
}
