import type { DownloadJob } from "./download-ledger";
import type { Series } from "./parser";
import { backgroundTransfers } from "./background-downloads";

export function beginReaderTransfer(series: Series, chapter: string, cancel: () => void, publish: (job: DownloadJob) => void) {
  const job: DownloadJob = {
    series, selection: chapter, chapters: [chapter], reader: true, currentChapter: chapter, totalChapters: 1,
    completedChapters: 0, chapterProgress: 0, status: "downloading", message: `Preparing chapter ${chapter}…`, progress: 0,
  };
  publish(job);
  const id = `reader-${series.slug}-${chapter}`;
  let finished = false, lastNotice = -Infinity, notice = Promise.resolve();
  function notify(done: boolean) {
    notice = notice.then(async () => { await backgroundTransfers?.readerProgress?.(id, series.title, job.message, job.progress, done); }).catch(() => {});
  }
  notify(false);
  return {
    stop() {
      if (finished || job.status === "cancelling") return;
      job.status = "cancelling"; job.message = "Stopping chapter download…"; publish(job);
      cancel();
    },
    progress(message: string, fraction: number) {
      if (finished || job.status === "cancelling") return;
      job.message = message; job.progress = Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0; job.chapterProgress = job.progress;
      publish(job);
      if (Date.now() - lastNotice >= 1000 || fraction >= 1) { lastNotice = Date.now(); notify(false); }
    },
    finish() {
      if (finished) return; finished = true;
      notify(true);
    },
  };
}
