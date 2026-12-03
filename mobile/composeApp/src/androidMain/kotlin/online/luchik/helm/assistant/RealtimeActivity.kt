package online.luchik.helm.assistant

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.widget.*
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import kotlinx.coroutines.*
import online.luchik.helm.AppContext
import online.luchik.helm.Storage
import online.luchik.helm.net.HelmClient
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp

/** Native audio controls. The one-use ticket stays in process memory. */
class RealtimeActivity : ComponentActivity() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var status: TextView
    private var preparing = false
    private var attempted = false
    private var preparation: Job? = null
    private val permissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        status.text = if (missingPermissions().isEmpty()) "Permissions granted. Tap Start when ready."
        else "Microphone and notification access are required. Allow them in App permissions, then tap Start."
    }
    private fun missingPermissions(): List<String> = buildList {
        add(Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
    }.filter { ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState); AppContext.ensure(this)
        val link = intent.getStringExtra("link")
        intent.removeExtra("link")
        val params = link?.let { runCatching { RealtimeLaunch.parse(it) }.getOrNull() }
        val workspaceToken = Storage.get("token")
        // Identity for the guard below: the pairing survives a session renewal, the bearer does not.
        val workspacePairing = online.luchik.helm.state.Pairing.id()
        var failedModels = params?.failedModels.orEmpty()
        var selectedModel: String? = null
        val column = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(32, 48, 32, 32) }
        fun text(value: String) = TextView(this).also { it.text = value; it.textSize = 18f; it.setPadding(0, 16, 0, 16); column.addView(it) }
        text("Realtime voice").textSize = 26f
        text("Live audio uses your workspace’s conversation, memory and granted tools. End stops the microphone. Already submitted workspace requests may continue in chat.")
        val models = Spinner(this).also {
            column.addView(it)
        }
        fun refreshModels() {
            val selection = models.selectedItemPosition.coerceAtLeast(0)
            models.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, params?.models.orEmpty().map { id ->
                id.replace("gpt-", "GPT ").replace('-', ' ') + if (id in failedModels) " — last connection failed" else ""
            })
            if (selection < (params?.models?.size ?: 0)) models.setSelection(selection)
        }
        refreshModels()
        val background = CheckBox(this).apply {
            text = "Continue this call with screen off / while locked (replies are audible)"
            column.addView(this)
        }
        text("Off by default. This permits only a call you start now, not voice unlocking or automatic microphone startup. Keep the notification visible for End.")
        status = text(if (params == null) RealtimeService.status else "Choose a model and tap Start. Each attempt opens a fresh voice session.")
        val start = Button(this).apply {
            text = "Start"; isEnabled = params != null
            setOnClickListener {
                val missing = missingPermissions()
                if (missing.isNotEmpty()) { permissions.launch(missing.toTypedArray()); return@setOnClickListener }
                if (params == null || preparing || RealtimeService.active) return@setOnClickListener
                selectedModel = params.models[models.selectedItemPosition]
                val continueInBackground = background.isChecked
                preparing = true; isEnabled = false
                models.isEnabled = false; background.isEnabled = false
                status.text = "Opening voice session…"
                preparation = scope.launch {
                    val http = HttpClient(OkHttp)
                    try {
                        fun sameWorkspace() = Storage.get("url")?.trimEnd('/') == params.base && online.luchik.helm.state.Pairing.id() == workspacePairing
                        check(workspaceToken != null && sameWorkspace())
                        val fresh = withTimeout(30_000) { RealtimeLaunch.parse(HelmClient(http, params.base, workspaceToken).realtimeLink(params.thread)) }
                        check(sameWorkspace() && selectedModel in fresh.models)
                        failedModels = fresh.failedModels; refreshModels()
                        stopService(Intent(this@RealtimeActivity, WakeService::class.java))
                        online.luchik.helm.Media.stopRecording()
                        RealtimeService.pending = fresh.copy(model = selectedModel!!, background = continueInBackground, language = Storage.get("voice.language") ?: "auto")
                        ContextCompat.startForegroundService(this@RealtimeActivity, Intent(this@RealtimeActivity, RealtimeService::class.java))
                        attempted = true
                    } catch (cancelled: CancellationException) {
                        if (cancelled !is TimeoutCancellationException) throw cancelled
                        status.text = "Opening voice timed out. Check your connection and try again."
                    } catch (_: Exception) {
                        RealtimeService.pending = null
                        status.text = "Could not open voice. Check your connection and workspace login, then try again."
                    } finally { preparing = false; http.close() }
                }
            }; column.addView(this)
        }
        val mute = Button(this).apply { text = "Mute / unmute"; setOnClickListener { RealtimeService.toggleMute() } }
        column.addView(mute)
        column.addView(Button(this).apply {
            text = "App permissions"
            setOnClickListener { startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:$packageName"))) }
        })
        column.addView(Button(this).apply { text = "End"; setOnClickListener { stopService(Intent(this@RealtimeActivity, RealtimeService::class.java)); finish() } })
        setContentView(ScrollView(this).apply { addView(column) })
        scope.launch {
            while (isActive) {
                val active = RealtimeService.active
                if (!preparing && (attempted || active || params == null)) status.text = RealtimeService.status
                if (!preparing && attempted && !active) {
                    if (RealtimeService.status.contains("Selected voice model is unavailable")) {
                        failedModels = failedModels + listOfNotNull(selectedModel); refreshModels()
                    }
                    attempted = false; start.text = "Retry"
                }
                start.isEnabled = params != null && !preparing && !active
                models.isEnabled = start.isEnabled; background.isEnabled = start.isEnabled
                mute.isEnabled = active
                delay(300)
            }
        }
    }
    override fun onStop() {
        super.onStop()
        preparation?.cancel()
        if (!RealtimeService.backgroundAllowed) stopService(Intent(this, RealtimeService::class.java))
    }
    override fun onDestroy() { scope.cancel(); super.onDestroy() }
}
