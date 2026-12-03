package online.luchik.helm

import android.view.FrameMetrics
import android.view.Window
import android.os.Handler
import android.os.HandlerThread
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Actual rendered-frame timings. Does not request frames or animate an idle UI. */
internal object ContextFrames {
    private var thread: HandlerThread?=null
    private var window: Window?=null
    private var frames=0; private var slow=0; private var max=0.0; private var started=0L
    private val listener=Window.OnFrameMetricsAvailableListener { source, metrics, _ ->
        synchronized(this) {
            if(window!==source)return@OnFrameMetricsAvailableListener
            val ms=metrics.getMetric(FrameMetrics.TOTAL_DURATION)/1_000_000.0
            if(ms>=0) { frames++;if(ms>34)slow++;max=maxOf(max,ms) }
        }
    }
    @Synchronized fun attach(target: Window) {
        if(window===target)return
        detach(); started=android.os.SystemClock.elapsedRealtime()
        thread=HandlerThread("tiller-frame-metrics").apply { start() }
        window=target;target.addOnFrameMetricsAvailableListener(listener,Handler(thread!!.looper))
    }
    @Synchronized fun detach() {
        window?.removeOnFrameMetricsAvailableListener(listener);window=null
        thread?.quitSafely();thread=null;frames=0;slow=0;max=0.0
    }
    @Synchronized fun drain(): ContextSample? {
        val now=android.os.SystemClock.elapsedRealtime()
        val sample=if(frames>0) ContextSample("client.frame","diagnostics",buildJsonObject {
            put("frames",frames.coerceAtMost(100000));put("slowFrames",slow.coerceAtMost(100000));put("maxGapMs",max.coerceAtMost(60000.0));put("durationMs",(now-started).coerceIn(0,3600000))
        }) else null
        frames=0;slow=0;max=0.0;started=now;return sample
    }
}
