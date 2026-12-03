package online.luchik.helm.car

import android.content.Intent
import android.content.res.Configuration
import android.os.IBinder
import android.util.Log
import com.google.android.apps.auto.sdk.CarActivity
import com.google.android.apps.auto.sdk.CarActivityService
import online.luchik.helm.AppContext
import online.luchik.helm.CarHostState

/**
 * Android Auto binds this service even when the phone activity never opened. The service is
 * exported with no permission (the projection SDK contract), so any app or `adb` can bind it. When
 * Android Auto is absent — or its implementation jar is withheld because the install record is not
 * accepted — the SDK's `onCreate` throws and would take the whole Tiller process down (the away
 * stream, voice, everything). Guard every SDK call: a failed proxy means "no car", not a crash.
 */
class TillerCarService : CarActivityService() {
    private var ready = false

    override fun onCreate() {
        AppContext.ensure(this)
        ready = runCatching { super.onCreate() }
            .onFailure { Log.w(TAG, "Android Auto host unavailable; car disabled this bind", it) }
            .isSuccess
    }

    override fun getCarActivity(): Class<out CarActivity> = TillerCarActivity::class.java

    /**
     * Apply the config-change mask from creation, before the activity's onCreate — the activity
     * renders Compose, which re-reads every changed dimension itself, so a car/phone display move
     * must never recreate it (it would drop the session, open sheets and recordings).
     */
    override fun getHandledConfigChanges(): Int = 0xFFFFFFFF.toInt()

    override fun onBind(intent: Intent?): IBinder? = if (ready) super.onBind(intent) else null

    override fun onUnbind(intent: Intent?): Boolean = if (ready) super.onUnbind(intent) else false

    override fun onConfigurationChanged(newConfig: Configuration) {
        if (ready) super.onConfigurationChanged(newConfig)
    }

    override fun onLowMemory() {
        if (ready) super.onLowMemory()
    }

    override fun onDestroy() {
        // The SDK never tears down the CarUiController, and CarHostState holds the activity and its
        // car-audio lambda; left set, voice would bind to a dead car mic after a disconnect.
        CarHostState.clear()
        if (ready) runCatching { super.onDestroy() }
        ready = false
    }

    private companion object { const val TAG = "TillerCar" }
}
