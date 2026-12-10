package expo.modules.backgrounddownloads

import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** Serialize queue changes shared by the foreground and headless Expo runtimes. */
internal object DownloadLedger {
  private fun parse(file: File): JSONArray? =
    try { JSONArray(file.readText()) } catch (_: Exception) { null }

  private fun entries(array: JSONArray?) = buildList {
    if (array != null) for (index in 0 until array.length()) array.optJSONObject(index)?.let { add(it) }
  }

  private fun id(job: JSONObject) = job.optJSONObject("series")?.optString("slug").orEmpty()

  @Synchronized fun patch(file: File, patch: JSONObject, canAdd: (String) -> Boolean = { true }, prepare: () -> Unit = {}): Boolean {
    val backup = File(file.path + ".bak")
    val primary = parse(file)
    val jobs = entries(primary ?: parse(backup)).filter { id(it).isNotEmpty() }.associateByTo(linkedMapOf(), ::id)
    val add = patch.optJSONObject("add")
    if (add != null && (id(add) in jobs || !canAdd(id(add)))) return false
    // An automatic handoff writes its recoverable plan under the same lock as its reservation.
    prepare()
    val remove = patch.optJSONArray("remove")
    if (remove != null) for (index in 0 until remove.length()) jobs.remove(remove.optString(index))
    if (add != null) jobs[id(add)] = add
    for (job in entries(patch.optJSONArray("upsert"))) if (id(job) in jobs) jobs[id(job)] = job
    val next = JSONArray()
    val order = patch.optJSONArray("order")
    if (order != null) for (index in 0 until order.length()) jobs.remove(order.optString(index))?.let { next.put(it) }
    jobs.values.forEach { next.put(it) }
    if (primary != null) DownloadService.atomic(backup, primary.toString())
    DownloadService.atomic(file, next.toString())
    return true
  }
}
