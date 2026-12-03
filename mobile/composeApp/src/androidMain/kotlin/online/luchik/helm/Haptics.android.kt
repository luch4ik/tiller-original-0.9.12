package online.luchik.helm

import android.content.Context
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager

actual object Haptics {
    private val vibrator: Vibrator?
        get() = if (Build.VERSION.SDK_INT >= 31) {
            (AppContext.app.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)
                ?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            AppContext.app.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }

    private fun one(ms: Long) {
        runCatching { vibrator?.vibrate(VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE)) }
    }

    actual fun send() = one(6)
    actual fun decide() = one(9)
    actual fun stop() = one(12)

    actual fun approval() {
        runCatching {
            vibrator?.vibrate(VibrationEffect.createWaveform(longArrayOf(0, 14, 70, 14), -1))
        }
    }

    actual fun tick() = one(8)
}
