package online.luchik.helm

import android.content.Context
import androidx.work.*
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import online.luchik.helm.net.HelmClient
import java.util.concurrent.TimeUnit

/** OS-scheduled catch-up, not continuous tracking or an exact 15-minute timer. */
class ContextWorker(context: Context, params: WorkerParameters): CoroutineWorker(context,params) {
    override suspend fun doWork(): Result {
        AppContext.ensure(applicationContext)
        if(Storage.get("context.background")!="true")return Result.success()
        val base=Storage.get("url") ?: return Result.success()
        val token=Storage.get("token") ?: return Result.success()
        val http=HttpClient(OkHttp)
        return try {
            PersonalContext.tick(HelmClient(http,base,token),background=true)
            if(PersonalContext.error==null)Result.success() else Result.retry()
        } finally { http.close() }
    }
    companion object {
        fun configure(enabled: Boolean) {
            Storage.put("context.background",enabled.toString())
            val manager=WorkManager.getInstance(AppContext.app)
            if(!enabled) { manager.cancelUniqueWork("tiller-context"); return }
            val request=PeriodicWorkRequestBuilder<ContextWorker>(15,TimeUnit.MINUTES)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).setRequiresBatteryNotLow(true).build())
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL,1,TimeUnit.MINUTES).build()
            manager.enqueueUniquePeriodicWork("tiller-context",ExistingPeriodicWorkPolicy.UPDATE,request)
        }
    }
}
