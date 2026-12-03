package online.luchik.helm.car

import android.os.Bundle
import android.util.Log
import android.view.View
import android.widget.FrameLayout
import androidx.activity.OnBackPressedDispatcher
import androidx.activity.OnBackPressedDispatcherOwner
import androidx.activity.setViewTreeOnBackPressedDispatcherOwner
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.platform.LocalTextToolbar
import androidx.compose.ui.platform.TextToolbar
import androidx.compose.ui.platform.TextToolbarStatus
import androidx.compose.ui.geometry.Rect
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.setViewTreeLifecycleOwner
import androidx.lifecycle.setViewTreeViewModelStoreOwner
import androidx.savedstate.SavedStateRegistry
import androidx.savedstate.SavedStateRegistryController
import androidx.savedstate.SavedStateRegistryOwner
import androidx.savedstate.setViewTreeSavedStateRegistryOwner
import com.google.android.apps.auto.sdk.CarActivity
import com.google.android.gms.car.CarAudioManager
import com.google.android.gms.car.input.InputManager
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import online.luchik.helm.AppContext
import online.luchik.helm.CarHostState
import online.luchik.helm.HostSurfaces
import online.luchik.helm.ui.CarScale
import online.luchik.helm.ui.LocalSheetHost
import online.luchik.helm.ui.SheetHost
import online.luchik.helm.ui.TillerApp

/**
 * Renders Tiller's shared native Compose UI directly into Android Auto's view
 * host. This does not capture a phone display or require MediaProjection.
 * CarActivity is a ContextWrapper, so Compose's owners are installed explicitly.
 */
class TillerCarActivity : CarActivity() {
    private lateinit var owners: CarOwners
    private lateinit var http: HttpClient
    private lateinit var compose: ComposeView
    private lateinit var input: InputManager
    private lateinit var inputHost: CarInputHost
    private lateinit var container: FrameLayout

    override fun onCreate(state: Bundle?) {
        AppContext.ensure(this)
        // Before super.onCreate: the SDK inflates Android Auto's frame there, and because CarActivity
        // is a ContextWrapper, setTheme after it would also restyle the host's base context too late.
        setTheme(android.R.style.Theme_DeviceDefault_NoActionBar)
        super.onCreate(state)
        setIgnoreConfigChanges(0xFFFFFFFF.toInt())
        carUiController.statusBarController.hideAppHeader()
        carUiController.menuController.hideMenuButton()
        owners = CarOwners { super.onBackPressed() }
        owners.restore(state)
        // The window recomposer searches from the window's content root, not
        // from ComposeView. The SDK wraps our view in its own hierarchy.
        c().decorView.installOwners()
        http = HttpClient(OkHttp)
        // The SDK may return a new adapter on each call. Keep one identity for
        // Compose: changing an input interceptor cancels the active keyboard.
        input = a()
        container = FrameLayout(this)
        inputHost = CarInputHost(this, input, container)
        compose = ComposeView(this).apply {
            installOwners()
            setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnViewTreeLifecycleDestroyed)
            setContent {
                CarTextInput(inputHost) {
                    // The car display cannot create dialog windows (window type 2030 vs
                    // LayoutParams 2), so every sheet and full-screen page draws inside this one
                    // window, and the text-selection toolbar (a floating popup/ActionMode) is
                    // suppressed — long-pressing transcript text must not try to open one.
                    CompositionLocalProvider(
                        LocalSheetHost provides SheetHost.Car,
                        LocalTextToolbar provides NoTextToolbar,
                    ) {
                        // Head-unit distance: everything a step larger (CAR_UI_SCALE).
                        CarScale { TillerApp(http, visibility = HostSurfaces.car) }
                    }
                }
            }
        }
        container.addView(compose, FrameLayout.LayoutParams(-1, -1))
        setContentView(container)
        owners.registry.handleLifecycleEvent(Lifecycle.Event.ON_CREATE)
        // a("audio") can be null or throw (CarNotConnectedException) — fall back to the phone
        // recorder rather than crashing the car host or binding voice to a dead manager.
        val carAudio = runCatching { a("audio") as? CarAudioManager }.getOrNull()
        if (carAudio != null) CarHostState.attach(this) { CarVoiceAudio(carAudio) { CarHostState.isOwner(this) } }
        Log.i(TAG, "Native Tiller car host created")
    }

    private fun View.installOwners() {
        setViewTreeLifecycleOwner(owners)
        setViewTreeViewModelStoreOwner(owners)
        setViewTreeSavedStateRegistryOwner(owners)
        setViewTreeOnBackPressedDispatcherOwner(owners)
    }

    override fun onStart() {
        super.onStart()
        owners.registry.handleLifecycleEvent(Lifecycle.Event.ON_START)
        // Only the current host reports: a recreated host starts before the old one is destroyed.
        if (CarHostState.isOwner(this)) HostSurfaces.carVisible(true)
    }

    override fun onResume() {
        super.onResume()
        Log.d(TAG, "Resume")
        owners.registry.handleLifecycleEvent(Lifecycle.Event.ON_RESUME)
        if (CarHostState.isOwner(this)) HostSurfaces.carVisible(true)
    }

    override fun onPause() {
        Log.d(TAG, "Pause")
        inputHost.stop()
        if (input.isInputActive) input.stopInput()
        owners.registry.handleLifecycleEvent(Lifecycle.Event.ON_PAUSE)
        super.onPause()
    }

    override fun onStop() {
        // Another Android Auto app (navigation, say) took the display: this session stops streaming
        // until Tiller is back on screen. A voice call keeps running in its own service.
        if (CarHostState.isOwner(this)) HostSurfaces.carVisible(false)
        owners.registry.handleLifecycleEvent(Lifecycle.Event.ON_STOP)
        super.onStop()
    }

    override fun onBackPressed() = owners.onBackPressedDispatcher.onBackPressed()

    override fun onSaveInstanceState(state: Bundle) {
        owners.saved.performSave(state)
        super.onSaveInstanceState(state)
    }

    override fun onDestroy() {
        inputHost.stop()
        if (CarHostState.detach(this)) {
            HostSurfaces.carVisible(false)
            online.luchik.helm.RealtimeVoice.end()
            online.luchik.helm.voice.VoiceSocketCall.end()
            online.luchik.helm.Media.stopRecording()
        }
        owners.registry.handleLifecycleEvent(Lifecycle.Event.ON_DESTROY)
        compose.disposeComposition()
        owners.viewModelStore.clear()
        http.close()
        super.onDestroy()
        Log.i(TAG, "Native Tiller car host destroyed")
    }

    private class CarOwners(fallback: () -> Unit) : LifecycleOwner, ViewModelStoreOwner,
        SavedStateRegistryOwner, OnBackPressedDispatcherOwner {
        val registry = LifecycleRegistry(this)
        val saved = SavedStateRegistryController.create(this)
        override val lifecycle: Lifecycle get() = registry
        override val viewModelStore = ViewModelStore()
        override val savedStateRegistry: SavedStateRegistry get() = saved.savedStateRegistry
        override val onBackPressedDispatcher = OnBackPressedDispatcher(fallback)

        fun restore(state: Bundle?) {
            saved.performAttach()
            saved.performRestore(state)
        }
    }

    /** No selection toolbar on the car display: its popup/ActionMode cannot open over window type 2030. */
    private object NoTextToolbar : TextToolbar {
        override val status: TextToolbarStatus get() = TextToolbarStatus.Hidden
        override fun showMenu(rect: Rect, onCopyRequested: (() -> Unit)?, onPasteRequested: (() -> Unit)?, onCutRequested: (() -> Unit)?, onSelectAllRequested: (() -> Unit)?) {}
        override fun hide() {}
    }

    companion object { private const val TAG = "TillerCar" }
}
