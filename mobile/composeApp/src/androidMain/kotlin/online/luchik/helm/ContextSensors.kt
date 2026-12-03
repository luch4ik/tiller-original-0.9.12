package online.luchik.helm

import android.content.Context
import android.hardware.*
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.coroutines.resume

/** One bounded environmental sample; never a permanent high-rate listener. */
internal suspend fun contextSensor(type: Int, name: String): ContextSample? = withTimeoutOrNull(750) {
    suspendCancellableCoroutine { continuation ->
        val manager=AppContext.app.getSystemService(Context.SENSOR_SERVICE) as SensorManager
        val sensor=manager.getDefaultSensor(type)
        if(sensor==null) { continuation.resume(null); return@suspendCancellableCoroutine }
        val listener=object: SensorEventListener {
            override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) { }
            override fun onSensorChanged(event: SensorEvent) {
                manager.unregisterListener(this)
                val value=event.values.firstOrNull()
                if(continuation.isActive)continuation.resume(if(value!=null&&value.isFinite()&&value in 0f..200000f)
                    ContextSample("device.environment","activity",buildJsonObject { put("sensor",name);put("value",value) }) else null)
            }
        }
        continuation.invokeOnCancellation { manager.unregisterListener(listener) }
        if(!manager.registerListener(listener,sensor,SensorManager.SENSOR_DELAY_NORMAL)&&continuation.isActive)continuation.resume(null)
    }
}
