package expo.modules.backgrounddownloads

import android.content.Context
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.work.*
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException
import java.util.concurrent.atomic.AtomicBoolean

class DownloadWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
  private var cancelled: AtomicBoolean? = null
  override fun doWork(): Result {
    val id = inputData.getString("id") ?: return Result.failure()
    DownloadService.checkId(id)
    if (!File(DownloadService.directory(applicationContext), "$id.plan").exists()) return Result.success()
    val saved = try { JSONObject(File(DownloadService.directory(applicationContext), "$id.state").readText()).optString("state") } catch (_: Exception) { "" }
    if (!TransferRecovery.canStart(true, saved, false)) return Result.success()
    if (DownloadService.recoverPause(applicationContext, id)) return Result.success()
    val flag = DownloadService.acquire(id) ?: return Result.retry()
    applicationContext.getSystemService(android.app.NotificationManager::class.java).cancel(id.hashCode())
    cancelled = flag
    try {
      val notification = DownloadService.makeNotification(applicationContext, "Downloading bookmarked releases…", 0)
      setForegroundAsync(if (Build.VERSION.SDK_INT >= 29) ForegroundInfo(902, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC) else ForegroundInfo(902, notification)).get()
      DownloadService.state(applicationContext, id, "running", "Saving offline chapters…", 0.0)
      TransferEngine(applicationContext).execute(id, flag) { message, progress ->
        val updated = DownloadService.makeNotification(applicationContext, message, progress)
        setForegroundAsync(if (Build.VERSION.SDK_INT >= 29) ForegroundInfo(902, updated, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC) else ForegroundInfo(902, updated))
      }
      return Result.success()
    } catch (error: Exception) {
      val paused = DownloadService.wasUserPaused(id)
      val retry = !paused && (flag.get() || error is NetworkWait || (runAttemptCount < 5 && DownloadRetry.transient(error.message, error is java.io.IOException)))
      val message = if (retry) "Retrying automatically · ${error.message ?: "Connection interrupted"}" else error.message ?: "Background download needs attention"
      DownloadService.state(applicationContext, id, if (paused) "paused" else if (retry) "waiting" else "error", message, 0.0)
      if (!paused && !retry) DownloadService.attention(applicationContext, id, message)
      return if (retry) Result.retry() else Result.failure()
    } finally { DownloadService.release(id, flag) }
  }
  override fun onStopped() { cancelled?.set(true); super.onStopped() }
  companion object {
    fun enqueue(context: Context, id: String) {
      submit(context, id, restore = false)
    }
    fun restoreScheduled(context: Context, id: String) {
      // KEEP retains a live request or recreates one if the process died before WorkManager committed it.
      submit(context, id, restore = true)?.result?.get()
    }
    private fun submit(context: Context, id: String, restore: Boolean): Operation? {
      val file = File(DownloadService.directory(context), "$id.plan")
      val plan = try { JSONObject(file.readText()) } catch (error: FileNotFoundException) {
        if (restore && !file.exists()) return null // A live request finished during recovery.
        throw error
      }
      val metered = MeteredPolicy.allowsMetered(plan.optBoolean("allowMetered")) {
        val preferences = File(context.filesDir, "nightshelf/preferences.json")
        try { preferences.exists() && JSONObject(preferences.readText()).optString("mobileData") == "never" } catch (_: Exception) { true }
      }
      val request = OneTimeWorkRequest.Builder(DownloadWorker::class.java).setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, java.util.concurrent.TimeUnit.SECONDS).setInputData(Data.Builder().putString("id", id).build()).setConstraints(Constraints.Builder().setRequiredNetworkType(if (metered) NetworkType.CONNECTED else NetworkType.UNMETERED).build()).build()
      if (!restore) DownloadService.state(context, id, "queued", "Waiting for Android · Wi-Fi downloads", 0.0, scheduled = true)
      return WorkManager.getInstance(context).enqueueUniqueWork("nightshelf-$id", ExistingWorkPolicy.KEEP, request)
    }
    fun pause(context: Context, id: String) = WorkManager.getInstance(context).cancelUniqueWork("nightshelf-$id").result
  }
}
