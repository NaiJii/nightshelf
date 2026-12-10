package expo.modules.backgrounddownloads

import android.content.Intent
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.os.Build
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.functions.Queues
import org.json.JSONObject
import org.json.JSONArray
import java.io.File

class BackgroundDownloadsModule : Module() {
  private fun ledger(context: android.content.Context) = File(context.filesDir, "nightshelf/downloads.json")
  private fun savedState(directory: File, id: String): JSONObject? =
    try { JSONObject(File(directory, "$id.state").readText()) } catch (_: Exception) { null }

  private fun hasPendingPlan(directory: File, id: String): Boolean =
    File(directory, "$id.plan").exists() && (DownloadService.isActive(id) || savedState(directory, id)?.optString("state") != "done")

  private fun transferStates(context: android.content.Context, ids: Collection<String>): String {
    val directory = DownloadService.directory(context)
    val all = JSONObject()
    for (id in ids) {
      try {
        DownloadService.checkId(id)
        val active = DownloadService.isActive(id)
        val hasPlan = File(directory, "$id.plan").exists()
        val state = savedState(directory, id)
        val saved = if (hasPlan && !active && (state == null || state.optString("state") == "preparing")) {
          JSONObject().put("state", "waiting").put("message", "Android handoff interrupted · ready to resume").put("progress", 0)
        } else state ?: continue
        if (hasPlan && !active && saved.optString("state") != "done" && TransferRecovery.isPaused(directory, id)) {
          saved.put("state", "paused").put("message", "Paused · saved pages kept")
        }
        all.put(id, saved.put("active", active).put("hasPlan", hasPlan))
      } catch (_: Exception) {}
    }
    return all.toString()
  }

  override fun definition() = ModuleDefinition {
    Name("NightShelfBackgroundDownloads")
    Function("serviceRunning") { DownloadService.serviceRunning() }
    Function("setNetworkPolicy") { wifiOnly: Boolean -> MeteredPolicy.update(wifiOnly) }
    Function("syncQueue") { json: String -> appContext.reactContext?.let { QueueProgress.sync(it, JSONArray(json)) }; Unit }
    Function("queueSummary") { appContext.reactContext?.let { QueueProgress.summary(it).toString() } ?: "{}" }
    Function("patchQueue") { json: String ->
      val context = appContext.reactContext ?: error("Download context unavailable")
      val patch = JSONObject(json)
      DownloadLedger.patch(ledger(context), patch, canAdd = { id ->
        DownloadService.checkId(id)
        val directory = DownloadService.directory(context)
        val pending = hasPendingPlan(directory, id)
        if (patch.optBoolean("recoverPlan")) pending
        else !pending && !DownloadService.isActive(id)
      }, prepare = {
        val id = patch.optJSONObject("add")?.getJSONObject("series")?.getString("slug")
        if (id != null && !patch.optBoolean("recoverPlan")) removeCompletedTransfer(DownloadService.directory(context), id)
      })
    }
    Function("statesFor") { json: String ->
      val context = appContext.reactContext ?: return@Function "{}"
      val ids = JSONArray(json)
      transferStates(context, (0 until ids.length()).map { ids.getString(it) })
    }
    Function("recoverablePlans") {
      val context = appContext.reactContext ?: return@Function "[]"
      val result = JSONArray()
      val directory = DownloadService.directory(context)
      directory.listFiles { file -> file.name.endsWith(".plan") }?.forEach { file ->
        try {
          val plan = JSONObject(file.readText())
          val id = plan.getString("id")
          if (file.name != "$id.plan") return@forEach
          DownloadService.checkId(id)
          if (!hasPendingPlan(directory, id)) return@forEach
          val chapters = plan.getJSONArray("chapters")
          val ids = (0 until chapters.length()).map { chapters.getJSONObject(it).getString("id") }
          result.put(JSONObject().put("id", id).put("chapters", JSONArray(ids)).put("automatic", plan.optBoolean("automatic"))
            .put("job", plan.optJSONObject("backgroundJob")))
        } catch (_: Exception) {}
      }
      result.toString()
    }
    Function("validPanel") { uri: String ->
      val context = appContext.reactContext ?: error("Download context unavailable")
      TransferEngine.imageValid(TransferEngine.target(context, uri))
    }
    AsyncFunction("restoreScheduled") { json: String ->
      val context = appContext.reactContext ?: return@AsyncFunction
      val ids = JSONArray(json)
      val directory = DownloadService.directory(context)
      for (index in 0 until ids.length()) {
        val id = ids.getString(index)
        DownloadService.checkId(id)
        val state = savedState(directory, id) ?: continue
        if (state.optBoolean("scheduled") && !DownloadService.isActive(id) && hasPendingPlan(directory, id) &&
          TransferRecovery.canStart(true, state.optString("state"), false) && !DownloadService.recoverPause(context, id)) {
          DownloadWorker.restoreScheduled(context, id)
        }
      }
    }
    AsyncFunction("readerProgress") { id: String, title: String, message: String, progress: Double, finished: Boolean ->
      DownloadService.checkId(id)
      val context = appContext.reactContext ?: return@AsyncFunction
      val manager = context.getSystemService(NotificationManager::class.java)
      val tag = "reader:$id"
      if (finished) { manager.cancel(tag, 1); return@AsyncFunction }
      if (Build.VERSION.SDK_INT >= 24 && !manager.areNotificationsEnabled()) return@AsyncFunction
      val channel = "reader-downloads"
      if (Build.VERSION.SDK_INT >= 26) manager.createNotificationChannel(NotificationChannel(channel, "Reading downloads", NotificationManager.IMPORTANCE_LOW))
      val open = context.packageManager.getLaunchIntentForPackage(context.packageName)?.let { PendingIntent.getActivity(context, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT) }
      val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(context, channel).setTimeoutAfter(120_000) else Notification.Builder(context)
      val percent = if (progress.isFinite()) (progress.coerceIn(0.0, 1.0) * 100).toInt() else 0
      manager.notify(tag, 1, builder.setSmallIcon(android.R.drawable.stat_sys_download).setContentTitle(title).setContentText("$message · $percent%")
        .setContentIntent(open).setOngoing(true).setOnlyAlertOnce(true).setShowWhen(false).setCategory(Notification.CATEGORY_PROGRESS).setProgress(100, percent, percent == 0).build())
    }.runOnQueue(Queues.MAIN)
    Function("states") { selected: String? ->
      val context = appContext.reactContext ?: return@Function "{}"
      val ids = if (selected != null) listOf(selected) else DownloadService.directory(context).listFiles()?.filter { it.name.endsWith(".state") }?.map { it.name.removeSuffix(".state") }.orEmpty()
      transferStates(context, ids)
    }
    AsyncFunction("begin") { id: String, title: String ->
      val context = appContext.reactContext ?: throw IllegalStateException("Download context unavailable")
      DownloadService.checkId(id)
      DownloadService.clearPause(context, id)
      DownloadService.state(context, id, "preparing", "Preparing chapters…", 0.0)
      QueueProgress.register(context, id)
      val intent = Intent(context, DownloadService::class.java).putExtra("id", id).putExtra("title", title).setAction("prepare")
      if (DownloadService.serviceRunning()) context.startService(intent) else if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
      Unit
    }.runOnQueue(Queues.MAIN)
    AsyncFunction("enqueue") { json: String ->
      val context = appContext.reactContext ?: throw IllegalStateException("Download context unavailable")
      val plan = JSONObject(json); val id = plan.getString("id"); DownloadService.checkId(id)
      val backgroundJob = plan.optJSONObject("backgroundJob")
      val prepare = {
        removeCompletedTransfer(DownloadService.directory(context), id)
        DownloadService.clearPause(context, id)
        DownloadService.state(context, id, "queued", "Queued by Android", 0.0)
        DownloadService.atomic(File(DownloadService.directory(context), "$id.plan"), json)
      }
      if (backgroundJob == null) prepare()
      else {
        val file = ledger(context)
        require(backgroundJob.getJSONObject("series").getString("slug") == id)
        val added = DownloadLedger.patch(file, JSONObject().put("add", backgroundJob), canAdd = {
          !File(file.parentFile, "download-stops/$id.stop").exists() &&
            !DownloadService.isActive(id) && !hasPendingPlan(DownloadService.directory(context), id)
        }, prepare = prepare)
        if (!added) return@AsyncFunction
      }
      QueueProgress.register(context, id)
      if (plan.optBoolean("automatic")) {
        DownloadWorker.enqueue(context, id)
        DownloadService.finishPreparation(context, id)
        return@AsyncFunction
      }
      val intent = Intent(context, DownloadService::class.java).putExtra("id", id).putExtra("title", plan.getString("title")).setAction("download")
      if (DownloadService.serviceRunning()) context.startService(intent) else if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
      Unit
    }.runOnQueue(Queues.MAIN)
    AsyncFunction("pause") { id: String ->
      DownloadService.checkId(id)
      val context = appContext.reactContext ?: throw IllegalStateException("Download context unavailable")
      DownloadService.pause(context, id)
      DownloadWorker.pause(context, id).get(); DownloadService.pause(context, id)
      if (!DownloadService.isActive(id)) DownloadService.state(context, id, "paused", "Paused", 0.0)
      Unit
    }
    AsyncFunction("resume") { id: String ->
      DownloadService.checkId(id)
      val context = appContext.reactContext ?: throw IllegalStateException("Download context unavailable")
      DownloadService.clearPause(context, id)
      DownloadService.state(context, id, "queued", "Queued to resume", 0.0)
      val intent = Intent(context, DownloadService::class.java).putExtra("id", id).setAction("download")
      if (DownloadService.serviceRunning()) context.startService(intent) else if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
      Unit
    }.runOnQueue(Queues.MAIN)
    AsyncFunction("endPreparation") { id: String ->
      DownloadService.checkId(id)
      val context = appContext.reactContext ?: return@AsyncFunction
      DownloadService.finishPreparation(context, id)
    }.runOnQueue(Queues.MAIN)
    AsyncFunction("discard") { id: String ->
      DownloadService.checkId(id)
      val context = appContext.reactContext ?: throw IllegalStateException("Download context unavailable")
      DownloadWorker.pause(context, id).get()
      check(!DownloadService.isActive(id)) { "Wait for the native writer to stop" }
      val directory = DownloadService.directory(context)
      removeFile(File(directory, "$id.plan"))
      removeFile(File(directory, "$id.state"))
      Unit
    }
  }

  private fun removeCompletedTransfer(directory: File, id: String) {
    if (savedState(directory, id)?.optString("state") != "done") return
    removeFile(File(directory, "$id.plan"))
    removeFile(File(directory, "$id.state"))
  }

  private fun removeFile(file: File) {
    check(!file.exists() || file.delete()) { "Could not remove download state" }
  }
}
