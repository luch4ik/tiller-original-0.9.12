package online.luchik.helm

import android.Manifest
import android.app.*
import android.bluetooth.*
import android.content.*
import android.content.pm.PackageManager
import android.location.*
import android.os.*
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.work.*
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*
import online.luchik.helm.net.HelmClient
import online.luchik.helm.state.Pairing
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

actual object AutomationPlatform {
    /**
     * Set by the helm's answers: an enabled rule of this phone reads location. Absent — every
     * install before 2026-10-24, or an older helm — is no, so an update alone stops the drain.
     */
    private const val LOCATION_NEEDED = "automation.location.needed"

    /** An activity is in front: only then may a location foreground service start. */
    @Volatile internal var visible = false

    @Synchronized actual fun deviceId(): String? = Storage.get("automation.device") ?: ("android-" + UUID.randomUUID()).also {
        Storage.put("automation.device", it)
    }
    actual fun enabled(): Boolean = Storage.get("automation.enabled") == "true" &&
        Storage.get("automation.owner") == AutomationRuntime.owner()
    /** The owner allows location collection on this phone (the switch); see [locationWanted]. */
    actual fun locationEnabled(): Boolean = enabled() && Storage.get("automation.location") == "true"
    internal fun locationNeeded(): Boolean = Storage.get(LOCATION_NEEDED) == "true"
    /** Collect location now: allowed by the owner and needed by a rule. */
    internal fun locationWanted(): Boolean = locationEnabled() && locationNeeded()
    actual fun status(): String = when {
        !enabled() -> "Off on this phone"
        !AutomationRuntime.bluetoothAllowed() -> "Nearby devices permission needed · tap Enable to retry"
        locationEnabled() && !AutomationRuntime.locationAllowed() -> "Location permission needed"
        locationWanted() && !AutomationLocationService.running -> "Location paused · open Tiller or tap location to restart"
        else -> Storage.get("automation.error")?.takeIf { it.isNotBlank() }
            ?: ("Bluetooth ready" + when {
                AutomationLocationService.running -> " · location active"
                locationEnabled() -> " · location off until a rule needs it"
                else -> ""
            })
    }
    actual fun setEnabled(enabled: Boolean) {
        Storage.put("automation.owner", AutomationRuntime.owner())
        Storage.put("automation.enabled", enabled.toString())
        if (!enabled) {
            Storage.put("automation.location", "false")
            stopLocation()
            AutomationRuntime.io.execute { runCatching { AutomationRuntime.clear() } }
        } else if (!AutomationRuntime.bluetoothAllowed()) {
            ContextPlatform.activity.get()?.requestAutomationBluetooth()
        }
        AutomationWorker.configure(enabled)
        refresh()
    }
    actual fun setLocationEnabled(enabled: Boolean) {
        if (!this.enabled()) return
        Storage.put("automation.location", enabled.toString())
        if (!enabled) stopLocation()
        else if (!AutomationRuntime.locationAllowed()) ContextPlatform.activity.get()?.requestAutomationLocation()
        else startLocation()
        refresh()
    }
    /**
     * Start collection if it is wanted, stop it if it is not. Called on every resume, so a phone
     * whose rules no longer read location stops collecting the next time it is opened.
     */
    internal fun startLocation() {
        if (!locationWanted() || !AutomationRuntime.locationAllowed()) { stopLocation(); return }
        if (AutomationLocationService.running) return
        runCatching { ContextCompat.startForegroundService(AppContext.app, Intent(AppContext.app, AutomationLocationService::class.java)) }
            .onFailure { Storage.put("automation.error", "Open Tiller to restart location collection") }
    }
    internal fun stopLocation() {
        runCatching { AppContext.app.stopService(Intent(AppContext.app, AutomationLocationService::class.java)) }
    }
    /**
     * The helm said whether a rule needs location (each registration and upload answer, and the
     * away stream's `tiller/automations`). Stops at once when not; starts only from the
     * foreground, because Android gives a location service started in the background no location.
     */
    internal fun applyNeeds(location: Boolean) {
        if (location != locationNeeded()) Storage.put(LOCATION_NEEDED, location.toString())
        if (!locationWanted()) stopLocation()
        else if (visible && !AutomationLocationService.running) startLocation()
    }
    actual fun refresh() {
        if (enabled() && AutomationRuntime.bluetoothAllowed()) AutomationRuntime.snapshotConnected()
        AutomationWorker.enqueue(register = true)
    }
}

internal object AutomationRuntime {
    val io = Executors.newSingleThreadExecutor { task -> Thread(task, "tiller-automation-events").apply { isDaemon = true } }
    private const val QUEUE = "automation.events.v1"
    private val lock = Any()
    fun owner(): String {
        val value = Storage.get("url").orEmpty() + ":" + Pairing.id().orEmpty()
        return MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).joinToString("") { "%02x".format(it) }
    }
    fun bluetoothAllowed(): Boolean = Build.VERSION.SDK_INT < 31 ||
        ContextCompat.checkSelfPermission(AppContext.app, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED
    fun locationAllowed(): Boolean = ContextCompat.checkSelfPermission(AppContext.app, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
    fun adapter(): BluetoothAdapter? = (AppContext.app.getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager).adapter
    private fun read(): List<JsonObject> = runCatching {
        Json.parseToJsonElement(Storage.get(QUEUE) ?: "[]").jsonArray.mapNotNull { it as? JsonObject }
    }.getOrDefault(emptyList())
    fun clear() = synchronized(lock) { Storage.put(QUEUE, "") }
    fun pending(): List<JsonObject> = synchronized(lock) {
        val owner = owner()
        val fresh = freshAutomationEvents(read().filter { it["owner"]?.jsonPrimitive?.contentOrNull == owner &&
            (it["type"]?.jsonPrimitive?.contentOrNull != "bluetooth" || bluetoothAllowed()) },
            System.currentTimeMillis(), AutomationPlatform.locationWanted() && locationAllowed())
        Storage.put(QUEUE, JsonArray(fresh).toString())
        fresh.take(100)
    }
    fun acknowledge(ids: Set<String>) = synchronized(lock) {
        Storage.put(QUEUE, JsonArray(read().filterNot { it["id"]?.jsonPrimitive?.contentOrNull in ids }).toString())
    }
    fun record(event: JsonObject) { io.execute { runCatching { recordNow(event) }.onFailure { runCatching { Storage.put("automation.error", "Couldn’t save automation event") } } } }
    fun recordNow(event: JsonObject) {
        if (!AutomationPlatform.enabled()) return
        val type = event["type"]?.jsonPrimitive?.contentOrNull
        if (type == "bluetooth" && !bluetoothAllowed()) return
        if (type == "location" && !AutomationPlatform.locationWanted()) return
        synchronized(lock) {
            val tagged = JsonObject(event + mapOf("owner" to JsonPrimitive(owner())))
            Storage.put(QUEUE, JsonArray(freshAutomationEvents(read() + tagged, System.currentTimeMillis(), AutomationPlatform.locationWanted() && locationAllowed())).toString())
        }
        // A Bluetooth edge is one discrete transition and goes at once; a fix is coalesced with
        // whatever upload is already queued (it replaced one job and two requests per fix).
        AutomationWorker.enqueue(coalesce = type == "location")
    }
    @Suppress("MissingPermission")
    fun bluetoothEvent(device: BluetoothDevice, connected: Boolean, snapshot: Boolean = false): JsonObject = buildJsonObject {
        put("id", UUID.randomUUID().toString()); put("at", System.currentTimeMillis()); put("type", "bluetooth")
        put("address", device.address); put("name", runCatching { device.name }.getOrNull().orEmpty().take(120))
        put("connected", connected); if (snapshot) put("snapshot", true)
    }
    /** Profile snapshots name only known connections, never invent disconnected devices. */
    @Suppress("MissingPermission")
    fun snapshotConnected() {
        if (!bluetoothAllowed()) return
        val adapter = adapter() ?: return
        for (profile in listOf(BluetoothProfile.A2DP, BluetoothProfile.HEADSET)) runCatching {
            adapter.getProfileProxy(AppContext.app, object : BluetoothProfile.ServiceListener {
                override fun onServiceConnected(kind: Int, proxy: BluetoothProfile) {
                    try {
                        if (AutomationPlatform.enabled() && bluetoothAllowed()) proxy.connectedDevices.forEach { record(bluetoothEvent(it, true, snapshot = true)) }
                    } catch (_: SecurityException) { } finally { adapter.closeProfileProxy(kind, proxy) }
                }
                override fun onServiceDisconnected(kind: Int) = Unit
            }, profile)
        }
    }
    @Suppress("MissingPermission")
    fun registration(): JsonObject = buildJsonObject {
        val enabled = AutomationPlatform.enabled()
        val bluetooth = enabled && bluetoothAllowed()
        put("id", AutomationPlatform.deviceId()); put("label", Build.MODEL.take(120)); put("timezone", java.util.TimeZone.getDefault().id)
        put("enabled", enabled); put("heartbeatAt", System.currentTimeMillis())
        put("capabilities", buildJsonObject {
            put("bluetooth", bluetooth); put("location", enabled && AutomationPlatform.locationEnabled() && locationAllowed() && AutomationLocationService.running)
        })
        put("bluetoothDevices", buildJsonArray {
            if (bluetooth) runCatching { adapter()?.bondedDevices?.take(100)?.forEach { device ->
                add(buildJsonObject { put("address", device.address); put("name", device.name.orEmpty().take(120)) })
            } }
        })
    }
}

/** ACL broadcasts are OS-exempt implicit broadcasts, delivered even without an open activity. */
class AutomationBluetoothReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        AppContext.ensure(context)
        val connected = when (intent.action) {
            BluetoothDevice.ACTION_ACL_CONNECTED -> true
            BluetoothDevice.ACTION_ACL_DISCONNECTED -> false
            else -> return
        }
        val pending = goAsync()
        AutomationRuntime.io.execute {
            try {
                if (!AutomationPlatform.enabled() || !AutomationRuntime.bluetoothAllowed()) return@execute
                @Suppress("DEPRECATION") val device = intent.getParcelableExtra<BluetoothDevice>(BluetoothDevice.EXTRA_DEVICE) ?: return@execute
                AutomationRuntime.recordNow(AutomationRuntime.bluetoothEvent(device, connected))
            } catch (_: Exception) { runCatching { Storage.put("automation.error", "Couldn’t save Bluetooth event") } } finally { pending.finish() }
        }
    }
}

class AutomationWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) { syncMutex.withLock { sync(inputData.getBoolean(REGISTER, false)) } }
    private suspend fun sync(register: Boolean): Result {
        AppContext.ensure(applicationContext)
        val base = Storage.get("url") ?: return Result.success()
        val token = Storage.get("token") ?: return Result.success()
        return try {
            val client = HelmClient(http, base, token)
            val registration = AutomationRuntime.registration()
            // The registration is the heartbeat and the capability report. An upload does not need
            // one in front of it unless something it reports changed (location just started, say)
            // or the last one is getting old; uploads keep the heartbeat fresh on the helm too.
            val signature = JsonObject(registration - "heartbeatAt").toString()
            val now = System.currentTimeMillis()
            if (register || !AutomationPlatform.enabled() || signature != registeredSignature || now - registeredAt > REGISTRATION_REFRESH_MS) {
                AutomationPlatform.applyNeeds(automationNeedsLocation(client.automationDevice(registration)))
                registeredSignature = signature
                registeredAt = now
            }
            if (!AutomationPlatform.enabled()) { AutomationRuntime.clear(); return Result.success() }
            while (AutomationPlatform.enabled()) {
                val events = AutomationRuntime.pending()
                if (events.isEmpty()) break
                val answer = client.automationEvents(buildJsonObject {
                    put("deviceId", AutomationPlatform.deviceId())
                    put("events", JsonArray(events.map { JsonObject(it - "owner") }))
                })
                AutomationRuntime.acknowledge(events.mapNotNull { it["id"]?.jsonPrimitive?.contentOrNull }.toSet())
                AutomationPlatform.applyNeeds(automationNeedsLocation(answer))
            }
            Storage.put("automation.error", "")
            Result.success()
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) {
            Storage.put("automation.error", "Waiting to sync · check the connection")
            Result.retry()
        }
    }
    companion object {
        private const val REGISTER = "register"
        private const val REGISTRATION_REFRESH_MS = 10 * 60_000L
        private val syncMutex = Mutex()
        /** One client for every sync of this process: a new OkHttp client per fix was a new pool and threads each time. */
        private val http: HttpClient by lazy { HttpClient(OkHttp) }
        @Volatile private var registeredSignature: String? = null
        @Volatile private var registeredAt = 0L
        private fun constraints() = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
        /**
         * [register]: report the device first (resume, settings, a permission change).
         * [coalesce]: a location fix — joins an upload already queued instead of queueing another.
         */
        fun enqueue(register: Boolean = false, coalesce: Boolean = false) {
            val request = OneTimeWorkRequestBuilder<AutomationWorker>().setConstraints(constraints())
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
                .setInputData(workDataOf(REGISTER to register)).build()
            if (coalesce) WorkManager.getInstance(AppContext.app).enqueueUniqueWork("tiller-automation-fixes", ExistingWorkPolicy.KEEP, request)
            else WorkManager.getInstance(AppContext.app).enqueueUniqueWork("tiller-automation-events", ExistingWorkPolicy.APPEND_OR_REPLACE, request)
        }
        fun configure(enabled: Boolean) {
            val manager = WorkManager.getInstance(AppContext.app)
            if (!enabled) manager.cancelUniqueWork("tiller-automation-heartbeat")
            else manager.enqueueUniquePeriodicWork("tiller-automation-heartbeat", ExistingPeriodicWorkPolicy.UPDATE,
                PeriodicWorkRequestBuilder<AutomationWorker>(15, TimeUnit.MINUTES).setConstraints(constraints())
                    .setInputData(workDataOf(REGISTER to true)).build())
        }
    }
}

/**
 * Location for the owner's rules, only while one needs it; the ongoing notification makes
 * collection visible. One balanced-power request (Wi-Fi/cell, no GPS lock) every five minutes —
 * it used to be every enabled provider, GPS included, at 60 s / 0 m around the clock with no rule
 * at all (owner audit 2026-10-24: 725 mAh of GPS and 2,694 upload jobs in 26 h).
 */
class AutomationLocationService : Service(), LocationListener {
    private var manager: LocationManager? = null
    private var lastFixAt = 0L
    private var lastSent: Location? = null
    override fun onBind(intent: Intent?): IBinder? = null
    override fun onCreate() {
        super.onCreate(); AppContext.ensure(this)
        val notifications = getSystemService(NotificationManager::class.java)
        // MIN: background plumbing for the owner's rules; the card only exists because Android
        // requires one for a location service.
        notifications.createNotificationChannel(NotificationChannel(CHANNEL, "Automation location", NotificationManager.IMPORTANCE_MIN))
        val open = PendingIntent.getActivity(this, 8602, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val stop = PendingIntent.getService(this, 8603, Intent(this, AutomationLocationService::class.java).setAction(STOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        try {
            startForeground(8602, NotificationCompat.Builder(this, CHANNEL).setSmallIcon(online.luchik.helm.R.drawable.ic_stat_tiller)
                .setContentTitle("Tiller location automations").setContentText("Location is available to your enabled rules")
                .setContentIntent(open).setOngoing(true).addAction(0, "Stop location", stop).build())
        } catch (_: RuntimeException) {
            // Permission revoked between the Activity check and service creation, or a start
            // Android refused from the background.
            Storage.put("automation.error", "Location permission needed")
            stopSelf()
        }
    }
    @Suppress("MissingPermission")
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == STOP) Storage.put("automation.location", "false")
        if (!AutomationPlatform.locationWanted() || !AutomationRuntime.locationAllowed()) { stopSelf(); return START_NOT_STICKY }
        if (!running) {
            val manager = getSystemService(Context.LOCATION_SERVICE) as LocationManager
            this.manager = manager
            try {
                val provider = provider(manager)
                if (provider == null) { Storage.put("automation.error", "Turn on device location to use location rules"); stopSelf(); return START_NOT_STICKY }
                if (Build.VERSION.SDK_INT >= 31) {
                    val request = LocationRequest.Builder(AUTOMATION_FIX_INTERVAL_MS)
                        .setQuality(LocationRequest.QUALITY_BALANCED_POWER_ACCURACY)
                        .setMinUpdateIntervalMillis(AUTOMATION_FIX_MIN_INTERVAL_MS)
                        .build()
                    manager.requestLocationUpdates(provider, request, mainExecutor, this)
                } else {
                    manager.requestLocationUpdates(provider, AUTOMATION_FIX_INTERVAL_MS, 0f, this, Looper.getMainLooper())
                }
                running = true
                // The capability changed: the next sync reports it before the first fix.
                AutomationWorker.enqueue(register = true)
            } catch (_: SecurityException) { stopSelf() }
            catch (_: IllegalArgumentException) { Storage.put("automation.error", "Location provider unavailable"); stopSelf() }
        }
        return START_NOT_STICKY
    }
    /** One provider: the platform fused provider where it exists (Android 12+), else the network one; GPS only as the last resort. */
    private fun provider(manager: LocationManager): String? = when {
        Build.VERSION.SDK_INT >= 31 && manager.hasProvider(LocationManager.FUSED_PROVIDER) && manager.isProviderEnabled(LocationManager.FUSED_PROVIDER) -> LocationManager.FUSED_PROVIDER
        manager.isProviderEnabled(LocationManager.NETWORK_PROVIDER) -> LocationManager.NETWORK_PROVIDER
        manager.isProviderEnabled(LocationManager.GPS_PROVIDER) -> LocationManager.GPS_PROVIDER
        else -> null
    }
    override fun onLocationChanged(location: Location) {
        if (!AutomationPlatform.locationWanted() || !AutomationRuntime.locationAllowed()) { stopSelf(); return }
        val now = System.currentTimeMillis()
        if (!location.hasAccuracy() || location.accuracy <= 0 || location.time <= lastFixAt || now - location.time !in 0..AUTOMATION_EVENT_MAX_AGE_MS) return
        lastFixAt = location.time
        val previous = lastSent
        if (!automationFixDue(previous?.time, previous?.distanceTo(location), location.time)) return
        lastSent = location
        AutomationRuntime.record(buildJsonObject {
            put("id", UUID.randomUUID().toString()); put("at", location.time); put("type", "location")
            put("latitude", location.latitude); put("longitude", location.longitude); put("accuracy", location.accuracy)
        })
    }
    override fun onProviderDisabled(provider: String) { Storage.put("automation.error", "Location provider unavailable") }
    override fun onDestroy() {
        runCatching { manager?.removeUpdates(this) }
        val wasRunning = running
        running = false
        // Report the capability change; without it the helm keeps expecting fixes.
        if (wasRunning) AutomationWorker.enqueue(register = true)
        super.onDestroy()
    }
    companion object {
        @Volatile var running = false
            private set
        private const val CHANNEL = "tiller-automation-location"
        private const val STOP = "online.luchik.helm.STOP_AUTOMATION_LOCATION"
    }
}
