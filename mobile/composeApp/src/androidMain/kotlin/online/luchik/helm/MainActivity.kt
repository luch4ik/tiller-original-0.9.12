package online.luchik.helm

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import online.luchik.helm.digest.DigestScheduler
import online.luchik.helm.notify.AwayCatchUpWorker
import online.luchik.helm.notify.AwayService
import online.luchik.helm.state.AppPreferences
import online.luchik.helm.state.DeepLink
import online.luchik.helm.ui.Motion
import online.luchik.helm.ui.TillerApp

class MainActivity : ComponentActivity() {
    private val askAutomationBluetooth = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        AutomationPlatform.refresh()
    }
    private val askAutomationLocation = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        AutomationPlatform.startLocation()
        AutomationPlatform.refresh()
    }
    fun requestAutomationBluetooth() {
        if (Build.VERSION.SDK_INT >= 31) askAutomationBluetooth.launch(Manifest.permission.BLUETOOTH_CONNECT)
        else AutomationPlatform.refresh()
    }
    fun requestAutomationLocation() {
        askAutomationLocation.launch(arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION))
    }
    private val askContextLocation = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }
    fun requestContextLocation() { askContextLocation.launch(Manifest.permission.ACCESS_COARSE_LOCATION) }
    fun requestContextBackgroundLocation() {
        if(ContextCompat.checkSelfPermission(this,Manifest.permission.ACCESS_COARSE_LOCATION)!=PackageManager.PERMISSION_GRANTED) {
            requestContextLocation();return
        }
        if(Build.VERSION.SDK_INT>=30) startActivity(Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            android.net.Uri.parse("package:"+packageName)))
        else if(Build.VERSION.SDK_INT>=29)askContextLocation.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
    }
    private val http = HttpClient(OkHttp)

    private val askNotify =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { /* declined = no alerts */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        AppContext.app = applicationContext
        ContextPlatform.activity = java.lang.ref.WeakReference(this)
        MediaHost.init(this)
        online.luchik.helm.assistant.AssistantShortcuts.install(this)
        // Idempotent (UPDATE policy): keeps the daily slot alive across updates
        // and the Android 15 boot path, where the receiver may not run it.
        if (AppPreferences.dailyDigestEnabled) {
            DigestScheduler.apply(true, AppPreferences.dailyDigestHour, AppPreferences.dailyDigestMinute)
        }
        openThreadFrom(intent)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )
        setContent { TillerApp(http, onAuthenticated = ::startAlerts, visibility = HostSurfaces.phone) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        openThreadFrom(intent)
    }

    /** A notification tap names the thread to land in; consume it once. */
    private fun openThreadFrom(intent: Intent?) {
        if (intent?.action == Intent.ACTION_ASSIST) DeepLink.pendingAssistant.value = "assistant"
        intent?.getStringExtra(online.luchik.helm.assistant.AssistantShortcuts.SURFACE)?.let { surface ->
            if (surface in online.luchik.helm.assistant.AssistantShortcuts.surfaces) DeepLink.pendingAssistant.value = surface
            intent.removeExtra(online.luchik.helm.assistant.AssistantShortcuts.SURFACE)
        }
        intent?.data?.toString()?.let(DeepLink::assistantUrl)
        val id = intent?.getStringExtra(EXTRA_OPEN_THREAD)?.takeIf { it.isNotBlank() } ?: return
        intent.removeExtra(EXTRA_OPEN_THREAD)
        DeepLink.pendingThread.value = id
    }

    /**
     * The away listener only earns its foreground slot once the app is paired —
     * before that it would hold a socket it cannot authenticate.
     */
    private fun startAlerts() {
        if (Storage.get("url").isNullOrEmpty()) return
        if (Storage.get("token").isNullOrEmpty()) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            askNotify.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        // Visible: Android lets the listener into the foreground, whatever refused it before.
        AwayService.start(this, visible = true)
        AwayCatchUpWorker.schedule(this)
        AutomationPlatform.refresh()
        AutomationWorker.configure(AutomationPlatform.enabled())
    }

    /**
     * "Remove animations" can be switched on while we are backgrounded, and
     * ANIMATOR_DURATION_SCALE is only readable by asking. Re-ask on every
     * resume so the accessibility preference is live rather than whatever it
     * happened to be at process start.
     */
    override fun onResume() {
        super.onResume()
        onScreen = true
        HostSurfaces.phoneVisible(true)
        AutomationPlatform.visible = true
        Motion.refreshReduced()
        if (!Storage.get("url").isNullOrEmpty() && !Storage.get("token").isNullOrEmpty()) {
            // Opening the app always restores background alerts: the cooldown binds only background callers.
            AwayService.start(this, visible = true)
            // Location starts only if a rule needs it, and stops if none does any more; the
            // registration below re-reads that from the helm.
            if (AutomationPlatform.enabled()) { AutomationPlatform.startLocation(); AutomationWorker.enqueue(register = true) }
        }
    }

    override fun onStop() {
        onScreen = false
        ContextFrames.detach()
        HostSurfaces.phoneVisible(false)
        AutomationPlatform.visible = false
        if (!CarHostState.active && !online.luchik.helm.assistant.RealtimeService.backgroundAllowed)
            stopService(Intent(this, online.luchik.helm.assistant.RealtimeService::class.java))
        if (!CarHostState.active) MediaLifecycle.backgrounded()
        super.onStop()
    }

    override fun onDestroy() {
        http.close()
        super.onDestroy()
    }

    companion object {
        const val EXTRA_OPEN_THREAD = "online.luchik.helm.OPEN_THREAD"
        /** The owner is looking at the app (resumed, not yet stopped). False in a process the
         * boot receiver started, so background alerts are never swallowed before first open. */
        @Volatile @JvmStatic var onScreen = false
    }
}
