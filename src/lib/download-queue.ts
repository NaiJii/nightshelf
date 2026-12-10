import type { TransferState } from "./background-downloads";
import { applyNativeProgress, recordDownloadFailure, restoreDownload, type DownloadJob } from "./download-ledger";
import type { Series } from "./parser";
import { throwIfAborted } from "./request-control";

type Worker = (job: DownloadJob, signal: AbortSignal, progress: (message: string, fraction: number) => void, plan: (chapters: string[]) => void, handoff: () => void) => Promise<void | "native">;
export type ReaderFetch = { chapter: string; page?: number; signal: AbortSignal; stop(): void; promise: Promise<void>; indicator?: DownloadJob };
const statusFields = ["status", "native", "reader", "readerHeld", "currentChapter", "chapters"] as const;
type QueueOptions = {
  save?(jobs: DownloadJob[], removed: readonly string[]): void;
  removeFiles?(slug: string): void;
  canRun?(): boolean;
  loadJobs?(): DownloadJob[];
  reserve?(job: DownloadJob): boolean;
  loadStops?(): string[];
  saveStop?(slug: string, stopped: boolean): void;
  pauseNative?(slug: string): Promise<void>;
  stopNative?(slug: string, discard?: boolean): Promise<void>;
  stopAutomatic?(slug: string): void;
};
async function drainWriters(writers: readonly (Promise<void> | undefined)[]) {
  for (const result of await Promise.allSettled(writers)) if (result.status === "rejected") throw result.reason;
}
export class DownloadQueue {
  jobs: DownloadJob[];
  readonly readers = new Map<string, ReaderFetch>();
  private running = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private cancelling = new Set<string>();
  private options: QueueOptions & { worker: Worker };
  private removed = new Set<string>();
  private nativeResumes = new WeakSet<DownloadJob>();
  private nativePauses = new Set<string>();
  private settledNative = new WeakSet<DownloadJob>();
  private readerHolds = 0;
  private readerPrefetchStops: Set<string>;
  private readerDrain?: { pending: boolean; done: Promise<void> };
  private listeners = new Set<() => void>();
  private bulkSnapshot: DownloadJob[];
  private snapshot: DownloadJob[];
  private statusSnapshot: DownloadJob[];
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.snapshot;
  getStatusSnapshot = () => this.statusSnapshot;
  constructor(jobs: DownloadJob[], worker: Worker, options: QueueOptions = {}) {
    this.jobs = jobs.map(restoreDownload);
    this.bulkSnapshot = this.snapshot = this.statusSnapshot = this.jobs.map(job => ({ ...job }));
    this.options = { ...options, worker };
    this.readerPrefetchStops = new Set(options.loadStops?.());
  }
  private recoverJobs(catalogChanges?: Set<string>) {
    const known = new Set([...this.removed, ...this.jobs.map(job => job.series.slug)]);
    const size = known.size;
    for (const job of this.options.loadJobs?.() ?? []) {
      const slug = job.series.slug;
      if ((!job.native && !job.nativePending) || known.has(slug)) continue;
      this.jobs.push(restoreDownload(job)); known.add(slug);
      if (job.native) catalogChanges?.add(slug);
    }
    return known.size !== size;
  }
  private checkpoint() { this.recoverJobs(); this.publish(); }
  private publish(checkpoint = true) {
    if (this.removed.size) this.jobs = this.jobs.filter(job => !this.removed.has(job.series.slug));
    if (this.readerHolds) checkpoint = this.holdReaderJobs() || checkpoint;
    this.bulkSnapshot = this.jobs.map(job => ({ ...job }));
    if (checkpoint || this.removed.size) this.options.save?.(this.bulkSnapshot, [...this.removed]);
    this.removed.clear();
    this.publishView();
  }
  publishView() {
    const readers = [...this.readers.values()].flatMap(reader => reader.indicator ? [{ ...reader.indicator }] : []);
    const jobs = this.snapshot = readers.length ? [...readers, ...this.bulkSnapshot.filter(job => !this.readers.get(job.series.slug)?.indicator)] : this.bulkSnapshot;
    if (jobs.length !== this.statusSnapshot.length || jobs.some((job, index) => {
      const previous = this.statusSnapshot[index];
      return job.series.slug !== previous.series.slug || statusFields.some(key => job[key] !== previous[key]);
    })) this.statusSnapshot = this.snapshot;
    this.listeners.forEach(listener => listener());
  }
  private stopReader(slug: string) {
    const reader = this.readers.get(slug);
    this.readerPrefetchStops.add(slug);
    try { this.options.saveStop?.(slug, true); } finally { reader?.stop(); }
    return reader?.promise.catch(() => {});
  }
  isBusy(slug?: string) { return slug ? this.running.has(slug) || this.cancelling.has(slug) : this.running.size > 0 || this.cancelling.size > 0; }
  isCancelling(slug: string) { return this.cancelling.has(slug); }
  allowReaderPrefetch = (slug: string) => { this.readerPrefetchStops.delete(slug); this.options.saveStop?.(slug, false); };
  canPrefetchReader(slug: string): boolean {
    return !this.readerHolds && !this.readerPrefetchStops.has(slug) && !this.jobs.some(job => job.series.slug === slug && ["paused", "error", "cancelling"].includes(job.status));
  }
  move = (slug: string, direction: -1 | 1) => {
    const waiting = this.jobs.flatMap((job, index) => job.status === "queued" && !this.running.has(job.series.slug) ? [index] : []);
    const index = waiting.findIndex(position => this.jobs[position].series.slug === slug);
    const from = waiting[index], to = waiting[index + direction];
    if (from === undefined || to === undefined) return;
    [this.jobs[from], this.jobs[to]] = [this.jobs[to], this.jobs[from]];
    this.checkpoint(); this.pump();
  };
  enqueue(series: Series, selection: string, autoBookmark = false): boolean {
    if (this.cancelling.has(series.slug) || this.jobs.some(job => job.series.slug === series.slug)) return false;
    const job: DownloadJob = { series, selection, autoBookmark, status: "queued", message: "Queued", progress: 0 };
    if (this.options.reserve?.(job) === false) { if (this.recoverJobs()) this.publish(); return false; }
    this.removed.delete(series.slug);
    if (!autoBookmark) this.allowReaderPrefetch(series.slug);
    this.jobs.push(job); this.checkpoint(); this.pump(); return true;
  }
  pause(slug: string) {
    void this.stopReader(slug);
    this.recoverJobs();
    const job = this.jobs.find(job => job.series.slug === slug);
    if (!job || job.status === "cancelling") return;
    job.retryAt = undefined; job.readerHeld = false; job.pauseRequested = true; job.resumeBlocked = false; job.status = "paused"; job.message = "Paused · saved pages kept";
    this.running.get(slug)?.controller.abort(); this.publish(); this.pump();
  }
  resume(slug: string) {
    const job = this.jobs.find(job => job.series.slug === slug);
    if (!job || !["paused", "waiting", "error"].includes(job.status)) return;
    this.allowReaderPrefetch(slug);
    this.settledNative.delete(job);
    this.requeue([job], { retryAt: undefined, retryCount: 0, readerHeld: false, pauseRequested: false, resumeBlocked: false, automatic: false });
  }
  reconcileNative(readStates: (ids: string[]) => Record<string, TransferState>, { full = true } = {}) {
    const catalogChanges = new Set<string>();
    let checkpoint = this.recoverJobs(catalogChanges), progressChanged = false;
    const changedOwner = (slug: string) => { checkpoint = true; catalogChanges.add(slug); };
    if (full) this.settledNative = new WeakSet();
    const jobs = this.jobs.filter(job => (full || job.native || job.nativePending) &&
      !this.running.has(job.series.slug) && !this.settledNative.has(job));
    const states = readStates(jobs.map(job => job.series.slug));
    for (const job of jobs) {
      const slug = job.series.slug, value = states[slug];
      // The process can die between native enqueue and persisting ownership.
      if (!value || (!job.native && !value.hasPlan && !(job.nativePending && value.state === "done"))) continue;
      if (!job.native) {
        job.native = true; job.nativePending = false; changedOwner(slug);
      }
      if (job.status === "cancelling" || job.readerHeld) continue;
      if (value.state === "done" && !value.active) {
        this.removed.add(slug); changedOwner(slug); continue;
      }
      const paused = !value.active && value.state === "paused";
      if (job.pauseRequested && !paused) {
        const pauseNative = this.options.pauseNative;
        if (pauseNative && !this.nativePauses.has(slug)) {
          this.nativePauses.add(slug);
          void Promise.resolve().then(() => pauseNative(slug)).catch(() => {}).finally(() => this.nativePauses.delete(slug));
        }
        continue;
      }
      if (job.resumeBlocked && paused) continue;
      if (job.resumeBlocked || job.pauseRequested) {
        job.resumeBlocked = job.pauseRequested = false;
        checkpoint = true;
      }
      const { statusChanged, chapterChanged, progressChanged: changed } = applyNativeProgress(job, value);
      checkpoint ||= statusChanged;
      if (statusChanged || chapterChanged) catalogChanges.add(slug);
      progressChanged ||= changed;
      // Keep ownership while Android retains the plan, including network waits.
      if (!value.active && value.hasPlan === false) {
        job.native = false; changedOwner(slug);
      }
      if (!value.active && (job.status === "paused" || job.status === "error")) this.settledNative.add(job);
    }
    if (checkpoint || progressChanged) this.publish(checkpoint);
    this.pump();
    return catalogChanges;
  }
  resumeWaiting() {
    this.requeue(this.jobs.filter(job => job.status === "waiting" && (!job.retryAt || job.retryAt <= Date.now())), { automatic: true });
  }
  private requeue(jobs: DownloadJob[], changes: Partial<DownloadJob>, message = "Queued to resume") {
    for (const job of jobs) {
      if (job.native) this.nativeResumes.add(job);
      Object.assign(job, changes, { status: "queued", message });
    }
    if (this.recoverJobs() || jobs.length) this.publish();
    this.pump();
  }
  suspend() {
    for (const job of this.jobs) if (job.status === "queued" || job.status === "downloading") {
      job.status = "waiting"; job.message = "Paused in background · resumes on reopening"; this.running.get(job.series.slug)?.controller.abort();
    }
    this.checkpoint();
  }
  async cancel(slug: string, deleteFiles = false) {
    if (this.cancelling.has(slug)) return;
    this.recoverJobs();
    this.cancelling.add(slug);
    const job = this.jobs.find(job => job.series.slug === slug), run = this.running.get(slug);
    try {
      const reader = this.stopReader(slug);
      if (job?.autoBookmark) this.options.stopAutomatic?.(slug);
      if (job) {
        Object.assign(job, {
          readerHeld: false, cancelDeleteFiles: deleteFiles, status: "cancelling",
          message: deleteFiles ? "Stopping and deleting saved chapters…" : "Cancelling…",
        });
        run?.controller.abort();
        this.publish();
      }
      await drainWriters([run?.done, reader]).then(async () => {
        await this.options.stopNative?.(slug, true);
        if (deleteFiles) this.options.removeFiles?.(slug);
        this.removed.add(slug);
      }).catch(error => {
        if (!job) throw error;
        job.status = "error";
        job.message = error instanceof Error ? error.message : String(error);
      });
    } finally { this.cancelling.delete(slug); }
    this.checkpoint(); this.pump();
  }
  private holdReaderJobs() {
    const jobs = this.jobs.filter(job => !job.readerHeld && ["queued", "downloading", "waiting"].includes(job.status));
    const writers = [this.readerDrain?.done];
    for (const job of jobs) {
      const slug = job.series.slug, running = this.running.get(slug);
      job.readerHeld = true; job.status = "paused"; job.message = "Waiting for Read now";
      running?.controller.abort();
      if (job.native || job.nativePending || running) writers.push(Promise.resolve(running?.done).then(() => this.options.stopNative?.(slug)));
    }
    if (writers.length > 1) {
      const drain = { pending: true, done: drainWriters(writers).finally(() => { drain.pending = false; this.pump(); }) };
      this.readerDrain = drain;
      void drain.done.catch(() => {});
    }
    return jobs.length > 0;
  }
  async withReader<T>(read: () => Promise<T>): Promise<T> {
    if (!this.readerHolds++ && !this.readerDrain?.pending) this.readerDrain = undefined;
    try {
      this.publish(this.recoverJobs());
      let drain;
      do { drain = this.readerDrain; await drain?.done; } while (drain !== this.readerDrain);
      return await read();
    } finally {
      if (--this.readerHolds === 0) this.requeue(this.jobs.filter(job => job.readerHeld), { readerHeld: false, pauseRequested: false }, "Resuming after Read now");
    }
  }
  pump() {
    if (this.readerHolds || this.readerDrain?.pending || this.options.canRun?.() === false) return;
    for (const job of this.jobs) if (!job.native && job.status === "waiting" && job.retryAt && job.retryAt <= Date.now()) { job.retryAt = undefined; job.status = "queued"; job.automatic = true; }
    for (const job of this.jobs) {
      const slug = job.series.slug;
      if (this.running.size >= 2) break;
      if (job.status !== "queued" || this.running.has(slug) || this.cancelling.has(slug)) continue;
      const resumeNative = this.nativeResumes.delete(job);
      if (job.native && !resumeNative) continue;
      const controller = new AbortController();
      const { signal } = controller;
      job.retryAt = undefined; job.status = "downloading"; job.message = "Preparing download…";
      // Defer execution until the running entry is installed, even for a synchronous worker error.
      const done = Promise.resolve().then(async () => {
        try {
          const commit = (fields: Partial<DownloadJob>) => { throwIfAborted(signal); Object.assign(job, fields); this.checkpoint(); };
          const result = await this.options.worker(job, signal, (message, progress) => {
            if (signal.aborted) return;
            job.message = message; job.progress = Math.max(0, Math.min(1, progress)); this.publish(false);
          }, chapters => commit({ chapters }),
          // Commit ownership before Android can finish, even if JS is killed during enqueue.
          () => commit({ nativePending: true }));
          throwIfAborted(signal);
          if (result === "native") { job.native = true; job.nativePending = false; job.status = "downloading"; job.message = "Android is saving chapters…"; }
          else this.removed.add(slug);
        } catch (error) {
          if (!signal.aborted) recordDownloadFailure(job, error);
        } finally { this.running.delete(slug); this.checkpoint(); this.pump(); }
      });
      this.running.set(slug, { controller, done }); this.checkpoint();
    }
  }
}
