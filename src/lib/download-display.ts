import { selectChapters } from "./parser";
import type { DownloadJob } from "./download-ledger";

export function queuedChapters(job: DownloadJob, chapterIds = job.series.chapterIds): string[] {
  if (job.chapters) return job.chapters;
  try { return selectChapters((chapterIds || []).map(id => ({id,url:""})), job.selection).map(chapter => chapter.id); }
  catch { return []; }
}
export function chapterDownloadStatus(jobs: DownloadJob[], slug: string, chapter: string): DownloadJob["status"] | "stopped" {
  return jobs.find(job => job.series.slug === slug && queuedChapters(job).includes(chapter))?.status || "stopped";
}
export function downloadBadgeState(job?: DownloadJob, chapter?: string): string {
  if (!job || (chapter && !queuedChapters(job).includes(chapter))) return "";
  if (job.status !== "downloading" || (chapter && job.currentChapter !== chapter)) return job.status;
  const fraction = chapter ? job.chapterProgress : job.progress;
  return "active:" + Math.floor(Math.max(0, Math.min(1, fraction || 0)) * 100);
}
export function downloadConflicts(job: DownloadJob, ids: string[], all = false): boolean {
  if ((job.status === "error" || job.status === "paused") && !job.native) return false;
  if (all || job.status === "cancelling") return true;
  const chapters = queuedChapters(job);
  // An unresolved plan may still select any chapter. Never delete underneath it.
  if (!chapters.length) return true;
  return ids.some(id => chapters.includes(id));
}
export function downloadDetail(job: DownloadJob): string {
  const message = (job.message.startsWith(job.series.title + " · ") ? job.message.slice(job.series.title.length + 3) : job.message).replace(/^Downloading\s*·?\s*/i, "");
  if (!job.currentChapter) return message;
  const panels = job.message.match(/(\d+\/\d+)$/)?.[1];
  const context = `Chapter ${job.currentChapter}${panels ? ` · ${panels} panels` : job.chapterProgress !== undefined ? ` · ${Math.floor(job.chapterProgress * 100)}%` : ""}${job.totalChapters ? ` · ${Math.max(0, job.totalChapters - (job.completedChapters || 0))} chapter${job.totalChapters - (job.completedChapters || 0) === 1 ? "" : "s"} left` : ""}`;
  return job.status === "downloading" ? context : `${context} · ${message}`;
}
