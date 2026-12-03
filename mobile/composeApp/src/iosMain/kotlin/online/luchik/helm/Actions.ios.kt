package online.luchik.helm

actual object ActionPlatform {
    actual val supported: Boolean = false
    actual fun publish(actions: List<ActionInfo>) = Unit
    actual fun pin(action: ActionInfo): Boolean = false
    actual fun saveKey(token: String?) = Unit
    actual fun hasKey(): Boolean = false
    actual fun copy(text: String, sensitive: Boolean) = Unit
    actual fun addTile(kind: String): Boolean = false
    actual fun routineExtras(): List<String> = emptyList()
    actual fun routineRoom(): Int = 0
    actual fun toggleRoutineExtra(action: ActionInfo): String = "Routines shortcuts exist only in the Android app."
    actual fun resetShortcuts(): String = "Shortcuts exist only in the Android app."
}
