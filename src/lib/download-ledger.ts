import type { TransferState } from "./background-downloads";
import type { Series } from "./parser";

export type DownloadJob = {
  series: Series; selection: string; chapters?: string[];
  status: "queued" | "downloading" | "paused" | "waiting" | "error" | "cancelling";
  message: string; progress: number;
  automatic?: boolean;
  retryAt?: number; retryCount?: number;
  autoBookmark?: boolean;
  native?: boolean;
  nativePending?: boolean;
  reader?: boolean;
  currentChapter?: string; chapterProgress?: number; completedChapters?: number; totalChapters?: number;
  pauseRequested?: boolean;
  resumeBlocked?: boolean;
  readerHeld?: boolean;
  cancelDeleteFiles?: boolean;
};
export type RecoverableDownloadPlan = { id: string; chapters: string[]; automatic: boolean; job?: DownloadJob };

export function restoreDownload(job: DownloadJob): DownloadJob {
  const restored = { ...job, resumeBlocked: false };
  if (job.readerHeld) return {
    ...restored, readerHeld: false, ...(job.native || job.nativePending ? { pauseRequested: true } : {}),
    status: "paused", message: "Read now interrupted · resume bulk download",
  };
  if (job.native || job.status === "paused" || job.status === "error" || job.status === "cancelling") return restored;
  return { ...restored, status: "waiting", automatic: true, message: "Interrupted · ready to resume" };
}

export function recordDownloadFailure(job: DownloadJob, error: unknown) {
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  job.status = name === "NetworkPaused" ? "waiting" : name === "DownloadPaused" ? "paused" : "error";
  const transient = /image request failed.*(?:408|429|5[0-9]{2})|incomplete.*image|timed? ?out|connection (?:reset|interrupted)|network request failed|fetch failed/i.test(message);
  if (!job.native && transient && (job.retryCount || 0) < 5) {
    job.retryCount = (job.retryCount || 0) + 1;
    job.retryAt = Date.now() + Math.min(300000, 30000 * 2 ** (job.retryCount - 1));
    job.status = "waiting";
  }
  job.resumeBlocked = Boolean(job.native && job.status === "waiting");
  job.message = job.retryAt ? `Retrying automatically · ${message}` : message;
}

export function applyNativeProgress(job: DownloadJob, state: TransferState) {
  const { active, hasPlan, scheduled, state: phase, progress, currentChapter, chapterProgress, completedChapters, totalChapters } = state;
  // An idle writer with a scheduled retry still belongs to Android.
  const scheduledWait = !active && hasPlan && scheduled === true && ["queued", "running", "waiting"].includes(phase);
  const interrupted = !active && hasPlan && !scheduledWait && (phase === "running" || (phase === "queued" && scheduled === false));
  const status = scheduledWait ? "queued" : interrupted ? "waiting"
    : phase === "paused" || phase === "waiting" || phase === "error" || phase === "queued" ? phase : "downloading";
  const message = interrupted ? "Transfer interrupted · ready to resume" : scheduledWait && phase !== "queued" ? "Waiting for Android to retry" : state.message;
  const fields = { progress, currentChapter, chapterProgress, completedChapters, totalChapters, message };
  const statusChanged = job.status !== status;
  const chapterChanged = (job.completedChapters ?? job.currentChapter) !== (completedChapters ?? currentChapter);
  const progressChanged = (Object.keys(fields) as (keyof typeof fields)[]).some(key => job[key] !== fields[key]);
  Object.assign(job, fields, { status });
  return { statusChanged, chapterChanged, progressChanged };
}

export type DownloadPatch = {
  add?: DownloadJob;
  recoverPlan?: boolean;
  upsert?: readonly DownloadJob[];
  remove?: readonly string[];
  order?: readonly string[];
};

/** JS fallback for environments without the Android bridge. */
export function applyDownloadPatch(jobs: DownloadJob[], patch: DownloadPatch): DownloadJob[] | null {
  const entries = new Map(jobs.map(job => [job.series.slug, job]));
  if (patch.add && entries.has(patch.add.series.slug)) return null;
  for (const id of patch.remove ?? []) entries.delete(id);
  if (patch.add) entries.set(patch.add.series.slug, patch.add);
  for (const job of patch.upsert ?? []) {
    if (entries.has(job.series.slug)) entries.set(job.series.slug, job);
  }
  const ordered: DownloadJob[] = [];
  for (const id of patch.order ?? []) {
    const job = entries.get(id);
    if (job) { ordered.push(job); entries.delete(id); }
  }
  return [...ordered, ...entries.values()];
}
