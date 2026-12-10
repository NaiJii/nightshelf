import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Alert, AppState } from "react-native";
import NetInfo from "@react-native-community/netinfo";
import type { SavedStory, Series } from "./parser";
import { downloadChapters, repairSavedPanel } from "./scraper";
import { chapterIntact, deleteChapters, catalogMetadata, loadCatalogAsync, loadPreferences, savedStories, readChapters, localChapters, releaseUpdates, loadDownloads, patchDownloads, loadDownloadStops, saveDownloadStop, recoverDownloadPlans } from "./storage";
import { networkGuard, NetworkPaused } from "./network";
import { automaticReleaseIds } from "./release-policy";
import { isUnmeteredWifi } from "./network-policy";
import { requestReleasePermission } from "./releases";
import { DownloadQueue, type ReaderFetch } from "./download-queue";
import { downloadConflicts, queuedChapters } from "./download-display";
import { beginReaderTransfer } from "./reader-transfers";
import { throwIfAborted, withAbort, withForeground } from "./request-control";
import { backgroundTransfers, DownloadPaused, transferStates, transferStatesFor, recoverableTransferPlans, stopTransfer } from "./background-downloads";
import { freeBytes, libraryBytesAsync, updateStoryOptions, cleanupReadDownloads } from "./library-tools";
import { readDeletionDue } from "./read-retention";

type DownloadEffects = {
  pathname: string;
  deleteAfterReading: boolean;
  noticeScope: RefObject<string>;
  setNotice: (message: string) => void;
  setNetworkNotice: (message: string) => void;
  showFailure: (error: unknown, origin?: string) => void;
  refreshCatalog: (slugs?: readonly string[]) => Promise<void>;
  reloadPreferences: () => void;
  publishSaved: (stories: Record<string, SavedStory>) => void;
};

const nativeState = (slug: string) => transferStates(slug)[slug];
function hasNativeWriter(slug: string) {
  const transfer = nativeState(slug);
  return transfer?.active || transfer?.hasPlan;
}

async function requireUnmetered(message: string) {
  if (!isUnmeteredWifi(await NetInfo.fetch())) throw new NetworkPaused(message);
}

function automaticStorageGuard(signal: AbortSignal) {
  let lastCheck = -Infinity;
  return async () => {
    if (Date.now() - lastCheck < 10_000) return;
    if (await libraryBytesAsync(signal, true) >= loadPreferences().autoDownloadLimitMB * 1024 ** 2) throw new NetworkPaused("Automatic download storage limit reached.");
    lastCheck = Date.now();
  };
}

function recoverNativeDownloads() {
  const plans = recoverableTransferPlans();
  if (plans.length) recoverDownloadPlans(plans, backgroundTransfers?.patchQueue);
}

export function useDownloadCoordinator({
  pathname, deleteAfterReading, noticeScope, setNotice, setNetworkNotice, showFailure, refreshCatalog, reloadPreferences, publishSaved,
}: DownloadEffects) {
  const deleteLock = useRef(false);
  const [deleting, setDeleting] = useState(false);

  const pendingResumes = useRef(new Map<string, symbol>());
  const [queue] = useState(() => new DownloadQueue(loadDownloads(), async (job, signal, progress, plan, handoff) => {
    try {
      const item = catalogMetadata().find(item => item.slug === job.series.slug) || job.series;
      const current = nativeState(item.slug);
      const access = networkGuard("Save these chapters for offline reading?", job.automatic, Boolean(backgroundTransfers));
      const checkStorage = automaticStorageGuard(signal);
      const checkWifi = () => requireUnmetered("Automatic downloads wait for unmetered Wi-Fi.");
      const guard = async () => {
        if (backgroundTransfers && nativeState(item.slug)?.state === "paused") throw new DownloadPaused("Paused from notification");
        if (job.autoBookmark) {
          await checkWifi();
          if (freeBytes() < 64 * 1024 ** 2) throw new NetworkPaused("Automatic download storage limit reached.");
          await checkStorage();
        }
        await access();
      };
      await access();
      backgroundTransfers?.setNetworkPolicy(loadPreferences().mobileData === "never");
      if (backgroundTransfers && AppState.currentState === "active") await requestReleasePermission(false);
      throwIfAborted(signal);
      if (backgroundTransfers && current?.hasPlan) {
        if (job.autoBookmark) await checkWifi();
        throwIfAborted(signal);
        if (!current.active) await backgroundTransfers.resume(item.slug);
        return "native" as const;
      }
      if (backgroundTransfers) await backgroundTransfers.begin(item.slug, item.title);
      await downloadChapters(item, job.selection, progress, Object.assign(guard, { allowsMetered: access.allowsMetered }), {
        signal, planned: job.chapters, onPlan: plan, onNativeHandoff: handoff,
        onChapterSaved: () => void refreshCatalog([item.slug]),
        automaticRelease: job.autoBookmark,
      });
      if (backgroundTransfers) return "native" as const;
    } finally { if (signal.aborted) await stopTransfer(job.series.slug); await backgroundTransfers?.endPreparation(job.series.slug).catch(() => {}); void refreshCatalog([job.series.slug]); reloadPreferences(); }
  }, {
    save(jobs, removed) {
      patchDownloads({ upsert: jobs, remove: removed, order: jobs.map(job => job.series.slug) }, backgroundTransfers?.patchQueue);
      backgroundTransfers?.syncQueue(JSON.stringify(loadDownloads().map(job => ({ id: job.series.slug, native: Boolean(job.native), progress: job.progress }))));
    },
    removeFiles: slug => deleteChapters(slug, [], true),
    canRun: () => AppState.currentState === "active" || Boolean(backgroundTransfers?.serviceRunning()),
    loadJobs: loadDownloads,
    loadStops: loadDownloadStops,
    saveStop: (slug, stopped) => { try { saveDownloadStop(slug, stopped); } catch (error) { showFailure(error); } },
    reserve: job => patchDownloads({ add: job }, backgroundTransfers?.patchQueue),
    stopNative: stopTransfer,
    pauseNative: async slug => { try { await backgroundTransfers?.pause(slug); } catch (error) { showFailure(error); } },
    stopAutomatic(slug) {
      try { publishSaved(updateStoryOptions(slug, { autoDownload: false })); }
      catch (error) { showFailure(error); }
    },
  }));
  const queuedDownloadBusy = useCallback((slug?: string) => queue.isBusy(slug) || queue.jobs.some(job => job.readerHeld && (!slug || job.series.slug === slug)) || Object.entries(transferStates(slug)).some(([id, value]) => (value.active || (value.hasPlan && ["queued", "waiting", "running", "preparing"].includes(value.state))) && (!slug || id === slug)), [queue]);
  const downloadBusy = useCallback((slug?: string) => (slug ? queue.readers.has(slug) : queue.readers.size > 0) || queuedDownloadBusy(slug), [queue, queuedDownloadBusy]);
  const pauseDownload = useCallback((slug: string) => {
    pendingResumes.current.delete(slug);
    const origin = noticeScope.current;
    try { queue.pause(slug); } catch (error) { showFailure(error, origin); }
    void backgroundTransfers?.pause(slug).catch(error => showFailure(error, origin));
  }, [queue, showFailure, noticeScope]);
  const resumeDownload = useCallback(async (slug: string) => {
    if (deleteLock.current || queue.isCancelling(slug) || queue.readers.has(slug)) { setNotice("Wait for the reader download or deletion to finish before resuming downloads."); return; }
    const origin = noticeScope.current, intent = Symbol();
    const isCurrent = () => pendingResumes.current.get(slug) === intent;
    pendingResumes.current.set(slug, intent);
    try { await stopTransfer(slug); if (isCurrent()) queue.resume(slug); }
    catch (error) { if (isCurrent()) showFailure(error, origin); }
    finally { if (isCurrent()) pendingResumes.current.delete(slug); }
  }, [queue, showFailure, setNotice, noticeScope]);
  const cancelDownload = useCallback(async (slug: string, deleteFiles = false) => {
    if (queue.isCancelling(slug)) return;
    pendingResumes.current.delete(slug);
    const origin = noticeScope.current;
    try { await queue.cancel(slug, deleteFiles); }
    catch (error) { showFailure(error, origin); }
    finally { void refreshCatalog([slug]); }
  }, [queue, refreshCatalog, showFailure, noticeScope]);

  const removeDownloads = useCallback(async (item: Series, chapters: string[], all = false) => {
    if (deleteLock.current) return false;
    const reader = queue.readers.get(item.slug);
    const native = nativeState(item.slug);
    const job = queue.jobs.find(job => job.series.slug === item.slug);
    const conflicts = job ? downloadConflicts(native?.active ? { ...job, native: true } : job, chapters, all) : native?.active;
    if ((reader && (all || chapters.includes(reader.chapter))) || conflicts) { setNotice("These chapters are part of a pending download. Cancel that download before deleting them."); return false; }
    deleteLock.current = true;
    setDeleting(true);
    await new Promise(resolve => setTimeout(resolve, 30));
    try { deleteChapters(item.slug, chapters, all); return true; }
    catch (error) { Alert.alert("Could not delete chapters", error instanceof Error ? error.message : String(error)); return false; }
    finally { void refreshCatalog([item.slug]); deleteLock.current = false; setDeleting(false); }
  }, [queue, refreshCatalog, setNotice]);

  const leaveChapter = useCallback((slug: string, chapter: string) => {
    const pending = queue.readers.get(slug);
    if (pending?.chapter === chapter) return;
    if (!loadPreferences().deleteAfterReading || !readDeletionDue(readChapters()[slug]?.[chapter]) || !localChapters(slug).includes(chapter) || queue.jobs.some(job => job.series.slug === slug)) return;
    try { deleteChapters(slug, [chapter]); void refreshCatalog([slug]); }
    catch { setNotice("The read chapter could not be deleted. You can remove it in Manage downloads."); }
  }, [queue, refreshCatalog, setNotice]);
  const autoDownload = useCallback(async () => {
    const network = await NetInfo.fetch();
    if (deleteLock.current || AppState.currentState !== "active" || !isUnmeteredWifi(network)) return;
    const pending = releaseUpdates();
    const targets = new Set(Object.entries(savedStories()).filter(([slug, story]) => story.autoDownload && pending[slug]?.length).map(([slug]) => slug));
    if (!targets.size) return;
    const items = await loadCatalogAsync(undefined, targets);
    if (deleteLock.current || AppState.currentState !== "active") return;
    const options = savedStories(), ledger = readChapters(), releases = releaseUpdates();
    for (const item of items) if (!queue.readers.has(item.slug) && options[item.slug]?.autoDownload && item.detailsCached) {
      if (hasNativeWriter(item.slug) || !queue.canPrefetchReader(item.slug)) continue;
      const ids = automaticReleaseIds(options[item.slug], item, releases[item.slug], ledger[item.slug]);
      if (ids.length) queue.enqueue(item, ids.join(","), true);
    }
  }, [queue]);

  const fetchReaderChapter = useCallback(function fetchChapter(
    slug: string, chapter: string, automatic: boolean, signal: AbortSignal, progress: (message: string, fraction: number) => void,
    { repairPage, onReadable }: { repairPage?: number; onReadable?: () => void } = {},
  ): Promise<void> {
    const item = catalogMetadata().find(item => item.slug === slug);
    if (!item || !item.chapterIds?.includes(chapter)) return Promise.reject(new Error("This public chapter is unavailable. Refresh the story’s chapters first."));
    if (queue.isCancelling(slug)) return Promise.reject(new Error("Wait for cancellation to finish."));
    const checkPrefetch = () => { if (automatic && !queue.canPrefetchReader(slug)) throw new NetworkPaused("Download paused or cancelled. Resume it explicitly to continue."); };
    if (deleteLock.current) return Promise.reject(new Error("Wait for deletion to finish."));
    const pending = queue.readers.get(slug);
    if (pending?.signal.aborted) return withAbort(async () => {
      await pending.promise.catch(() => {});
      throwIfAborted(signal);
      return fetchChapter(slug, chapter, automatic, signal, progress, { repairPage, onReadable });
    }, signal);
    if (pending) return pending.chapter === chapter && pending.page === repairPage ? withAbort(() => pending.promise, signal) : Promise.reject(new Error("Another chapter is downloading in this reader."));
    const callerSignal = signal, controller = new AbortController();
    const abort = () => controller.abort(); callerSignal.addEventListener("abort", abort, {once:true});
    if (callerSignal.aborted) controller.abort(); signal = controller.signal;
    let transfer: ReturnType<typeof beginReaderTransfer> | undefined;
    const report = progress; progress = (message, fraction) => { report(message, fraction); transfer?.progress(message, fraction); };
    const access = networkGuard(`Download chapter ${chapter} of ${item.title} using this connection?`, false);
    const checkStorage = automaticStorageGuard(signal);
    const guard = async () => {
      throwIfAborted(signal);
      checkPrefetch();
      if (automatic) {
        if (AppState.currentState !== "active") throw new NetworkPaused("Reader download paused.");
        await requireUnmetered("Next chapter waits for unmetered Wi-Fi.");
        await checkStorage();
      }
      if (freeBytes() < 32 * 1024 ** 2) throw new NetworkPaused("Phone storage is almost full.");
      if (!automatic) await access();
      throwIfAborted(signal);
    };
    const run = async () => {
      if (repairPage !== undefined) {
        if (queuedDownloadBusy(slug)) throw new Error("Pause this story’s queued download before repairing a panel.");
        progress("Repairing panel…", 0);
        return repairSavedPanel(item, chapter, repairPage, guard, signal);
      }
      throwIfAborted(signal);
      const ownsChapter = () => queue.jobs.find(job => job.series.slug === slug &&
        (["queued", "downloading", "waiting", "cancelling"].includes(job.status) || nativeState(slug)?.active) &&
        queuedChapters(job, item.chapterIds).includes(chapter));
      for (let job = ownsChapter(); job && !chapterIntact(slug, chapter); job = ownsChapter()) {
        checkPrefetch();
        progress("Waiting for the queued chapter…", job.progress);
        await withAbort(() => new Promise(resolve => setTimeout(resolve, 500)), signal);
      }
      throwIfAborted(signal);
      checkPrefetch();
      if (!chapterIntact(slug, chapter)) await downloadChapters(item, chapter, progress, guard, { signal, planned: [chapter], transfer: "inline", onReadable });
    };
    const readNow = async () => {
      if (repairPage !== undefined) return run();
      await guard();
      await requestReleasePermission(false).catch(() => false);
      throwIfAborted(signal);
      transfer = beginReaderTransfer(item, chapter, abort, job => { reader.indicator = job; queue.publishView(); });
      progress("Prioritizing chapter…", 0);
      return queue.withReader(run);
    };
    const promise = Promise.resolve().then(() => automatic ? run() : withForeground(readNow)).finally(() => {
      callerSignal.removeEventListener("abort", abort);
      queue.readers.delete(slug);
      if (transfer) { transfer.finish(); queue.publishView(); }
      void refreshCatalog([slug]);
    });
    const reader: ReaderFetch = { chapter, page: repairPage, signal, stop: () => (transfer?.stop ?? abort)(), promise };
    queue.readers.set(slug, reader);
    return promise;
  }, [queue, refreshCatalog, queuedDownloadBusy]);

  const reconcile = useCallback((full = true) => {
    const changed = queue.reconcileNative(transferStatesFor, { full });
    if (changed.size) void refreshCatalog([...changed]);
  }, [queue, refreshCatalog]);
  const startDownload = useCallback((item: Series, selection: string) => {
    if (deleteLock.current || queue.isCancelling(item.slug) || queue.readers.has(item.slug)) { setNotice("Wait for the reader’s download or deletion to finish before adding another download for this story."); return false; }
    setNetworkNotice("");
    try {
      const added = queue.enqueue(item, selection);
      if (added) pendingResumes.current.delete(item.slug);
      else if (!queue.jobs.some(job => job.series.slug === item.slug)) {
        recoverNativeDownloads();
        reconcile();
      }
      return added;
    } catch (error) { showFailure(error); return false; }
  }, [queue, reconcile, showFailure, setNotice, setNetworkNotice]);

  const cleanupPath = useRef(pathname), cleanupRunning = useRef(false);
  useEffect(() => { cleanupPath.current = pathname; }, [pathname]);
  const cleanupExpired = useCallback(async () => {
    if (cleanupRunning.current || AppState.currentState !== "active" || !loadPreferences().deleteAfterReading) return;
    cleanupRunning.current = true;
    try {
      const changed = await cleanupReadDownloads(slug => AppState.currentState !== "active" || deleteLock.current || cleanupPath.current.startsWith(`/reader/${slug}/`) || queue.readers.has(slug) || queue.jobs.some(job => job.series.slug === slug) || Boolean(hasNativeWriter(slug)));
      if (changed.length) void refreshCatalog(changed);
    } finally { cleanupRunning.current = false; }
  }, [queue, refreshCatalog]);
  const restoreDownloads = useCallback((mode: "restore" | "resume" = "restore") => {
    if (mode === "restore") {
      try { recoverNativeDownloads(); } catch (error) { showFailure(error); }
    }
    reconcile();
    queue.resumeWaiting();
    if (mode === "resume") return;
    const ids = queue.jobs.filter(job => job.native && job.status === "queued" && !job.pauseRequested).map(job => job.series.slug);
    if (ids.length) void backgroundTransfers?.restoreScheduled?.(JSON.stringify(ids)).catch(showFailure);
    for (const job of queue.jobs) {
      if (job.status === "cancelling") void cancelDownload(job.series.slug, Boolean(job.cancelDeleteFiles)).catch(showFailure);
    }
    void cleanupExpired();
  }, [queue, reconcile, cancelDownload, showFailure, cleanupExpired]);
  const suspendDownloads = useCallback(() => { if (!backgroundTransfers) queue.suspend(); }, [queue]);

  useEffect(() => {
    if (!backgroundTransfers) return;
    const timer = setInterval(() => {
      if (AppState.currentState === "active") reconcile(false);
      else queue.pump();
    }, 1000);
    return () => clearInterval(timer);
  }, [queue, reconcile]);

  useEffect(() => {
    void cleanupExpired();
    const timer = setInterval(() => { void cleanupExpired(); }, 5 * 60_000);
    return () => clearInterval(timer);
  }, [cleanupExpired, deleteAfterReading]);

  return {
    downloadQueue: queue, deleting, startDownload, pauseDownload, resumeDownload, cancelDownload, moveDownload: queue.move,
    downloadBusy, removeDownloads, leaveChapter, fetchReaderChapter, autoDownload, allowReaderPrefetch: queue.allowReaderPrefetch,
    restoreDownloads, suspendDownloads,
  };
}
