import { createContext, type Context, ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Alert, AppState } from "react-native";
import { usePathname } from "expo-router";
import NetInfo from "@react-native-community/netinfo";
import { chapterListCached } from "./parser";
import { browseCatalog, enrichCatalogIds, cacheFeaturedCovers, loadFeaturedStories, refreshSeries } from "./scraper";
import type { BrowseCursor, BrowseOptions } from "./scraper";
import { catalogMetadata, loadCatalogAsync, loadPreferences, Preferences, savedStories, mergeCatalog, savePreferences, readChapters, releaseUpdates, setChaptersRead } from "./storage";
import { networkGuard, NetworkPaused } from "./network";
import { connectionAccess, connectionPauseMessage, connectionLabel, isUnmeteredWifi } from "./network-policy";
import { configureBackgroundReleaseChecks, refreshTrackedReleases, notifyReleases, requestReleasePermission, releasePermissionGranted } from "./releases";
import type { DownloadQueue } from "./download-queue";
import { downloadBadgeState } from "./download-display";
import { throwIfAborted, withAbort, withLinkedAbort, withForeground } from "./request-control";
import { backgroundTransfers } from "./background-downloads";
import { updateStoryOptions, updateStoriesOptions } from "./library-tools";
import { useDownloadCoordinator } from "./use-download-coordinator";
import { refreshProgress } from "./refresh-progress";
import type { SavedStory } from "./parser";

function sameMetadata(previous: unknown, next: unknown): boolean {
  if (previous === next) return true;
  if (!previous || !next || typeof previous !== "object" || typeof next !== "object") return false;
  if (Array.isArray(previous) || Array.isArray(next)) {
    return Array.isArray(previous) && Array.isArray(next) && previous.length === next.length
      && previous.every((value, index) => sameMetadata(value, next[index]));
  }
  const before = previous as Record<string, unknown>, after = next as Record<string, unknown>;
  const keys = Object.keys(before).filter(key => before[key] !== undefined);
  return keys.length === Object.keys(after).filter(key => after[key] !== undefined).length
    && keys.every(key => sameMetadata(before[key], after[key]));
}

function afterControlFeedback(action: () => void) {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => setTimeout(action, 0));
  else action();
}


function useAppState() {
  const pathname = usePathname();
  const [catalog, setCatalog] = useState(catalogMetadata);
  const [catalogReady, setCatalogReady] = useState(false);
  const catalogScan = useRef({ running: null as Promise<void> | null, full: false, slugs: new Set<string>() });
  const refreshCatalog = useCallback((slugs?: readonly string[]): Promise<void> => {
    const pending = catalogScan.current;
    if (slugs) for (const slug of slugs) pending.slugs.add(slug);
    else pending.full = true;
    if (pending.running) return pending.running;
    if (!pending.full && !pending.slugs.size) return Promise.resolve();
    const scan = async () => {
      try {
        while (pending.full || pending.slugs.size) {
          const scope = pending.full ? undefined : pending.slugs;
          pending.full = false;
          pending.slugs = new Set();
          const fresh = await loadCatalogAsync(undefined, scope);
          setCatalog(previous => {
            const old = new Map(previous.map(item => [item.slug, item]));
            const hydrated = fresh.map(item => {
              const existing = old.get(item.slug);
              return existing && sameMetadata(existing, item) ? existing : item;
            });
            if (scope) {
              const found = new Set(hydrated.map(item => item.slug));
              for (const slug of scope) if (!found.has(slug)) old.delete(slug);
              for (const item of hydrated) old.set(item.slug, item);
            }
            const next = scope ? [...old.values()] : hydrated;
            return next.length === previous.length && next.every((item, index) => item === previous[index]) ? previous : next;
          });
          if (!scope) setCatalogReady(true);
        }
      } catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
      finally { pending.running = null; }
    };
    pending.running = scan();
    return pending.running;
  }, []);
  const [preferences, setPreferences] = useState(loadPreferences);
  const pendingPreferences = useRef<Preferences | null>(null);
  const currentPreferences = useRef(preferences);
  const reloadPreferences = useCallback(() => {
    const value = pendingPreferences.current ?? loadPreferences();
    currentPreferences.current = value;
    setPreferences(previous => sameMetadata(previous, value) ? previous : value);
  }, []);
  const [saved, setSaved] = useState(savedStories);
  const currentSaved = useRef(saved);
  const pendingStories = useRef(new Map<string, Partial<SavedStory>>());
  const publishSaved = useCallback((value: Record<string, SavedStory>, optimistic = false) => {
    const next = pendingStories.current.size ? { ...value } : value;
    for (const [slug, change] of pendingStories.current) {
      const previous = next[slug];
      const story = { ...previous, ...change };
      if (change.list || change.liked || change.notifyReleases) story.bookmarked = true;
      if (!story.bookmarked) { story.list = undefined; story.notifyReleases = false; }
      else if (!previous?.bookmarked) story.notifyReleases ??= false;
      next[slug] = story;
    }
    if (!optimistic && sameMetadata(currentSaved.current, next)) return;
    currentSaved.current = next;
    setSaved(next);
  }, []);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState("");
  const [networkNotice, setNetworkNotice] = useState("");
  const [connection, setConnection] = useState(() => connectionLabel({ type: "unknown", isConnected: null, isInternetReachable: null }));
  const [read, setRead] = useState(readChapters);
  const [updates, setUpdates] = useState(releaseUpdates);
  const [detailsLoading, setDetailsLoading] = useState<string[]>([]);
  const [detailsErrors, setDetailsErrors] = useState<Record<string, string>>({});
  const noticeScope = useRef("");
  const scope = `${pathname}:${preferences.source}:${preferences.webtoonLanguage}:${preferences.webtoonCollection}`;
  useEffect(() => {
    noticeScope.current = scope;
    setNotice(""); setNetworkNotice("");
  }, [scope]);
  useEffect(() => { void refreshCatalog(); }, [refreshCatalog]);
  const [notificationBusy, setNotificationBusy] = useState(false);
  const [pendingNotifications, setPendingNotifications] = useState<Record<string, boolean>>({});
  const [sourceSessionRevision, setSourceSessionRevision] = useState(0);
  const sourceSessionChanged = useCallback(() => { setNotice(current => current.includes("needs browser verification") ? "" : current); setSourceSessionRevision(value => value + 1); }, []);
  const detailLocks = useRef(new Map<string, AbortController>());
  const cancelDetails = useCallback((slug?: string) => {
    for (const [key, controller] of detailLocks.current) if (!slug || key === slug) {
      controller.abort(); detailLocks.current.delete(key);
    }
    setDetailsLoading(current => slug ? current.filter(key => key !== slug) : []);
  }, []);
  useEffect(() => () => { for (const controller of detailLocks.current.values()) controller.abort(); }, []);
  const notificationLock = useRef(false);
  const notificationIntents = useRef(new Map<string, number>()), permissionRevision = useRef(0);
  const notificationTargets = useRef(new Map<string, boolean>());
  const permissionKnown = useRef<boolean | undefined>(undefined);
  const globalNotificationIntent = useRef(0);
  const notificationRequest = useRef<{ version: number; promise: Promise<boolean> } | null>(null);
  const clearPendingNotifications = useCallback((slugs: string[]) => {
    let changed = false;
    for (const slug of slugs) if (notificationTargets.current.delete(slug)) changed = true;
    if (changed) setPendingNotifications(Object.fromEntries(notificationTargets.current));
  }, []);
  const invalidateNotificationIntents = useCallback((slugs: string[]) => {
    for (const slug of slugs) notificationIntents.current.set(slug, (notificationIntents.current.get(slug) || 0) + 1);
    clearPendingNotifications(slugs);
  }, [clearPendingNotifications]);
  const syncWork = useRef<{ controller: AbortController; done: Promise<void>; automatic: boolean } | null>(null);
  const providerRequests = useRef(new AbortController());
  const lastAccess = useRef<ReturnType<typeof connectionAccess> | null>(null);
  const lastUnmetered = useRef(false);
  const showFailure = useCallback((error: unknown, origin = noticeScope.current) => {
    if (origin !== noticeScope.current) return;
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof NetworkPaused) setNetworkNotice(message);
    else setNotice(message);
  }, []);

  const {
    downloadQueue, deleting, startDownload, pauseDownload, resumeDownload, cancelDownload, moveDownload,
    downloadBusy, removeDownloads, leaveChapter, fetchReaderChapter, autoDownload, allowReaderPrefetch,
    restoreDownloads, suspendDownloads,
  } = useDownloadCoordinator({
    pathname, deleteAfterReading: preferences.deleteAfterReading, noticeScope,
    setNotice, setNetworkNotice, showFailure, refreshCatalog, reloadPreferences, publishSaved,
  });

  const browse = useCallback(async (options: BrowseOptions, cursor: BrowseCursor, signal: AbortSignal, manual = false, refreshAccess?: () => Promise<void>) => {
    const providerSignal = providerRequests.current.signal;
    const access = refreshAccess ?? networkGuard("Load more comics and novels?", !manual);
    try {
      const page = await withLinkedAbort([signal, providerSignal], combined => browseCatalog(options, cursor, access, combined, refreshCatalog, false));
      const origin = noticeScope.current;
      void withLinkedAbort([signal, providerSignal], async combined => {
        await new Promise(resolve => setTimeout(resolve, 120)); throwIfAborted(combined);
        await enrichCatalogIds(page.ids, access, combined, refreshCatalog);
      }).catch(error => { if (!signal.aborted && !providerSignal.aborted && error instanceof NetworkPaused) showFailure(error, origin); });
      throwIfAborted(signal); throwIfAborted(providerSignal); setNetworkNotice(""); return page;
    } catch (error) { if (!signal.aborted && !providerSignal.aborted && error instanceof NetworkPaused) showFailure(error); throw error; }
  }, [showFailure, refreshCatalog]);

  const browseFeatured = useCallback(async (signal: AbortSignal, refreshAccess?: () => Promise<void>) => {
    const access = refreshAccess ?? networkGuard("Load featured stories?", true);
    const ids = await loadFeaturedStories(access, signal, refreshCatalog);
    void cacheFeaturedCovers(ids, access, signal, refreshCatalog).catch(() => {});
    return ids;
  }, [refreshCatalog]);

  const setReadStatus = useCallback((slug: string, chapters: string[], value: boolean) => {
    const result = setChaptersRead(slug, chapters, value);
    setRead(result.read);
    return result.history;
  }, []);
  const completeChapter = useCallback((slug: string, chapter: string) => { setReadStatus(slug, [chapter], true); }, [setReadStatus]);

  const loadDetails = useCallback(async (slug: string, force = false) => {
    const item = catalogMetadata().find(value => value.slug === slug);
    if (!item) return;
    const cached = chapterListCached(item);
    if (!force && cached && Array.isArray(item.genres)) return;
    if (detailLocks.current.has(slug)) return;
    const origin = noticeScope.current;
    const controller = new AbortController();
    detailLocks.current.set(slug, controller); setDetailsLoading(current => [...current, slug]);
    setDetailsErrors(current => { const next = { ...current }; delete next[slug]; return next; });
    try {
      const fresh = await withForeground(() => withAbort(() => refreshSeries(item, networkGuard("Refresh this story’s details?", !force), controller.signal, force || !cached), controller.signal));
      throwIfAborted(controller.signal);
      mergeCatalog([fresh]);
      await refreshCatalog([slug]);
      await notifyReleases([fresh]).catch(error => showFailure(error, origin)); setUpdates(releaseUpdates());
      await autoDownload().catch(error => showFailure(error, origin));
    } catch (error) {
      if (!controller.signal.aborted) setDetailsErrors(current => ({ ...current, [slug]: error instanceof Error ? error.message : String(error) }));
    }
    finally { if (detailLocks.current.get(slug) === controller) { detailLocks.current.delete(slug); setDetailsLoading(current => current.filter(value => value !== slug)); } }
  }, [autoDownload, showFailure, refreshCatalog]);


  const providerViews = useRef<Partial<Record<string, Partial<Preferences>>>>({});
  const updatePreferences = useCallback((change: Partial<Preferences>) => {
    const previous = pendingPreferences.current ?? loadPreferences();
    if (change.source && change.source !== previous.source) {
      const { sort, period, contentMode, hideDownloaded, hideLiked, hideBookmarked } = previous;
      providerViews.current[previous.source || "asura"] = { sort, period, contentMode, hideDownloaded, hideLiked, hideBookmarked };
    }
    const value = { ...previous, ...(change.source && change.source !== previous.source ? providerViews.current[change.source] : {}), ...change };
    if ((["source", "webtoonLanguage", "webtoonCollection"] as const).some(key => value[key] !== previous[key])) {
      cancelDetails(); providerRequests.current.abort(); providerRequests.current = new AbortController();
    }
    pendingPreferences.current = value;
    currentPreferences.current = value;
    setPreferences(value);
    if (previous.mobileData !== value.mobileData) backgroundTransfers?.setNetworkPolicy(value.mobileData === "never");
    const persist = () => {
      if (pendingPreferences.current !== value) return;
      try {
        const syncChanged = loadPreferences().autoSync !== value.autoSync;
        savePreferences(value);
        if (syncChanged) void configureBackgroundReleaseChecks().catch(() => {});
      }
      catch (error) {
        const restored = loadPreferences();
        currentPreferences.current = restored;
        backgroundTransfers?.setNetworkPolicy(restored.mobileData === "never");
        setPreferences(restored);
        showFailure(error);
      } finally { pendingPreferences.current = null; }
    };
    if (previous.mobileData !== value.mobileData) persist(); else afterControlFeedback(persist);
  }, [cancelDetails, showFailure]);

  const rememberSearch = useCallback((provider: string, query: string | null) => {
    const history = currentPreferences.current.searchHistory || {};
    const term = query?.trim().slice(0, 100);
    if (term && (term.length < 2 || history[provider]?.[0] === term)) return;
    if (!term && !history[provider]?.length) return;
    updatePreferences({searchHistory: {...history, [provider]: term ? [term, ...(history[provider] || []).filter(value => value.toLowerCase() !== term.toLowerCase())].slice(0,8) : []}});
  }, [updatePreferences]);

  const setStoriesOptions = useCallback((slugs: string[], change: Partial<SavedStory>) => {
    if (change.bookmarked === false || change.notifyReleases === false) invalidateNotificationIntents(slugs);
    const paintFirst = typeof requestAnimationFrame === "function";
    const intents = new Map<string, Partial<SavedStory>>();
    if (paintFirst) {
      for (const slug of slugs) {
        const pending = { ...pendingStories.current.get(slug), ...change };
        intents.set(slug, pending);
        pendingStories.current.set(slug, pending);
      }
      publishSaved(currentSaved.current, true);
    }
    let accepted = true;
    afterControlFeedback(() => {
      for (const slug of slugs) if (pendingStories.current.get(slug) === intents.get(slug)) pendingStories.current.delete(slug);
      try {
        const saved = slugs.length === 1 ? updateStoryOptions(slugs[0], change) : updateStoriesOptions(slugs, change);
        publishSaved(saved);
        if (change.autoDownload === true) for (const slug of slugs) allowReaderPrefetch(slug);
        if (change.autoDownload !== undefined) void configureBackgroundReleaseChecks().catch(() => {});
        if (change.bookmarked !== undefined || change.autoDownload !== undefined || change.notifyReleases === true) setUpdates(releaseUpdates());
        if (paintFirst && change.autoDownload === true) void autoDownload().catch(showFailure);
      } catch (error) {
        accepted = false;
        if (paintFirst) publishSaved(savedStories());
        showFailure(error);
      }
    });
    return accepted;
  }, [autoDownload, invalidateNotificationIntents, showFailure, allowReaderPrefetch, publishSaved]);
  const setStoryOptions = useCallback((slug: string, change: Partial<SavedStory>) =>
    setStoriesOptions([slug], change), [setStoriesOptions]);
  const toggleStory = useCallback((slug: string, field: "liked" | "bookmarked") => {
    const story = currentSaved.current[slug];
    setStoryOptions(slug, field === "bookmarked" ? { bookmarked: !story?.bookmarked, list: undefined } : { liked: !story?.liked });
  }, [setStoryOptions]);
  const toggleAutoDownload = useCallback((slug: string) => {
    const enabled = !currentSaved.current[slug]?.autoDownload;
    return setStoryOptions(slug, { autoDownload: enabled }) ? enabled : false;
  }, [setStoryOptions]);
  const reloadLocal = useCallback(() => { void refreshCatalog(); setRead(readChapters()); publishSaved(savedStories()); reloadPreferences(); void configureBackgroundReleaseChecks().catch(() => {}); }, [refreshCatalog, reloadPreferences, publishSaved]);

  const automaticStories = useMemo(() => Object.entries(saved).filter(([, story]) => story.autoDownload).map(([slug]) => slug).sort().join("\n"), [saved]);
  useEffect(() => { void autoDownload().catch(showFailure); }, [autoDownload, automaticStories, showFailure]);
  useEffect(() => { void configureBackgroundReleaseChecks().catch(() => {}); }, []);

  const setReleaseNotifications = useCallback(async function enableReleaseNotifications(enabled: boolean): Promise<boolean> {
    if (!enabled) {
      globalNotificationIntent.current++;
      invalidateNotificationIntents([...notificationTargets.current.keys()]);
      try { updatePreferences({ releaseNotifications: false }); return true; }
      catch (error) { showFailure(error); return false; }
    }
    if ((currentPreferences.current.releaseNotifications && permissionKnown.current !== false) || permissionKnown.current === true) {
      try { if (!currentPreferences.current.releaseNotifications) updatePreferences({ releaseNotifications: true }); return true; }
      catch (error) { showFailure(error); return false; }
    }
    const pending = notificationRequest.current;
    if (pending) return pending.version === globalNotificationIntent.current ? pending.promise : pending.promise.then(() => enableReleaseNotifications(true));
    const version = ++globalNotificationIntent.current;
    const origin = noticeScope.current;
    permissionRevision.current++;
    notificationLock.current = true; setNotificationBusy(true);
    const promise = (async () => {
      try {
        const allowed = await requestReleasePermission();
        permissionKnown.current = allowed;
        if (version !== globalNotificationIntent.current) return false;
        if (!allowed) { updatePreferences({ releaseNotifications: false }); Alert.alert("Notifications are disabled", "Allow NightShelf notifications in Android Settings to receive release alerts."); return false; }
        updatePreferences({ releaseNotifications: true });
        return true;
      } catch (error) { if (version === globalNotificationIntent.current && origin === noticeScope.current) setNotice(error instanceof Error ? error.message : String(error)); return false; }
      finally { permissionRevision.current++; notificationLock.current = false; notificationRequest.current = null; setNotificationBusy(false); }
    })();
    notificationRequest.current = { version, promise };
    return promise;
  }, [updatePreferences, invalidateNotificationIntents, showFailure]);

  const setStoryNotifications = useCallback(async (slug: string, enabled: boolean) => {
    const version = (notificationIntents.current.get(slug) || 0) + 1;
    notificationIntents.current.set(slug,version);
    if (!enabled || (currentPreferences.current.releaseNotifications && permissionKnown.current !== false)) {
      clearPendingNotifications([slug]);
      setStoryOptions(slug, { notifyReleases: enabled });
      return;
    }
    notificationTargets.current.set(slug, true);
    setPendingNotifications(Object.fromEntries(notificationTargets.current));
    try {
      if (typeof requestAnimationFrame === "function") await new Promise<void>(resolve => afterControlFeedback(resolve));
      if (notificationIntents.current.get(slug) !== version || !await setReleaseNotifications(true) || notificationIntents.current.get(slug) !== version) return;
      setStoryOptions(slug, { notifyReleases: true });
    } finally { if (notificationIntents.current.get(slug) === version) clearPendingNotifications([slug]); }
  }, [setReleaseNotifications, setStoryOptions, clearPendingNotifications]);
  const toggleStoryNotifications = useCallback((slug: string) => {
    const story = currentSaved.current[slug];
    const enabled = notificationTargets.current.get(slug) ?? Boolean(story?.bookmarked && currentPreferences.current.releaseNotifications && story.notifyReleases !== false);
    return setStoryNotifications(slug, !enabled);
  }, [setStoryNotifications]);

  const sync = useCallback(async (automatic = false, refreshAccess?: () => Promise<void>): Promise<void> => {
    if (AppState.currentState !== "active" || (automatic && !(pendingPreferences.current ?? loadPreferences()).autoSync)) return;
    const running = syncWork.current;
    if (running && !running.controller.signal.aborted && (automatic || !running.automatic)) return running.done;
    running?.controller.abort();
    const controller = new AbortController();
    const providerSignal = providerRequests.current.signal;
    const abort = () => controller.abort();
    providerSignal.addEventListener("abort", abort, { once: true });
    const { signal } = controller;
    const origin = noticeScope.current;
    refreshProgress.set("pending");
    if (!automatic) { setNetworkNotice(""); setRefreshing(true); }
    const work = { controller, done: Promise.resolve(), automatic };
    syncWork.current = work;
    work.done = (async () => {
      try {
        if (running) await running.done;
        throwIfAborted(signal);
        let hasWarnings = false;
        const warn = () => { hasWarnings = true; };
        const access = refreshAccess ?? networkGuard("Check for new chapters and refresh stories?", automatic);
        const guard = () => withAbort(access, signal);
        const fresh = await refreshTrackedReleases(guard, warn, signal, (checked, total) => {
          refreshProgress.set(Math.round(checked / total * 100));
        });
        throwIfAborted(signal);
        await refreshCatalog(fresh.map(item => item.slug));
        throwIfAborted(signal);
        await notifyReleases(fresh).catch(warn);
        throwIfAborted(signal);
        await autoDownload();
        if (!automatic && !signal.aborted && origin === noticeScope.current) setNotice(hasWarnings ? "Some stories could not refresh. Saved results are still available." : "");
      } catch (error) {
        if (!signal.aborted) {
          void refreshCatalog();
          if (!automatic) showFailure(error, origin);
        }
      } finally {
        providerSignal.removeEventListener("abort", abort);
        if (syncWork.current === work) {
          syncWork.current = null;
          refreshProgress.set(null);
          setRefreshing(false);
          reloadPreferences();
          setUpdates(releaseUpdates());
        }
      }
    })();
    return work.done;
  }, [showFailure, autoDownload, refreshCatalog, reloadPreferences]);


  useEffect(() => {
    backgroundTransfers?.setNetworkPolicy(preferences.mobileData === "never");
    let mounted = true;
    void NetInfo.fetch().then(state => {
      if (!mounted) return;
      const access = connectionAccess(state, preferences.mobileData, false);
      setNetworkNotice(current => current ? connectionPauseMessage(access) : "");
      if (access === "allow" && AppState.currentState === "active") { restoreDownloads("resume"); void sync(true); }
    }).catch(() => {});
    return () => { mounted = false; };
  }, [preferences.mobileData, preferences.autoSync, sync, restoreDownloads]);


  useEffect(() => {
    restoreDownloads();
    const app = AppState.addEventListener("change", state => {
      if (state !== "active") {
        syncWork.current?.controller.abort();
        suspendDownloads();
        return;
      }
      setNetworkNotice("");
      void refreshCatalog();
      setRead(readChapters());
      setUpdates(releaseUpdates());
      reloadPreferences();
      restoreDownloads();
      void (NetInfo.refresh?.() ?? NetInfo.fetch()).catch(() => {}).then(() => sync(true));
    });
    const unsubscribe = NetInfo.addEventListener(state => {
      const next = connectionLabel(state);
      setConnection(current => current.label === next.label ? current : next);
      const access = connectionAccess(state, (pendingPreferences.current ?? loadPreferences()).mobileData, false);
      const unmetered = isUnmeteredWifi(state);
      const reconnected = (access === "allow" && lastAccess.current !== "allow") || (unmetered && !lastUnmetered.current);
      lastUnmetered.current = unmetered;
      lastAccess.current = access;
      setNetworkNotice(current => current ? connectionPauseMessage(access) : "");
      if (reconnected && AppState.currentState === "active") { restoreDownloads("resume"); void autoDownload().catch(showFailure); void sync(true); }
    });
    return () => { syncWork.current?.controller.abort(); app.remove(); unsubscribe(); };
  }, [sync, showFailure, refreshCatalog, autoDownload, reloadPreferences, suspendDownloads, restoreDownloads]);

  useEffect(() => {
    let mounted = true;
    const check = async () => {
      const version = ++permissionRevision.current;
      try {
        const allowed = await releasePermissionGranted();
        if (mounted && version === permissionRevision.current && !notificationLock.current) {
          permissionKnown.current = allowed;
          if (!allowed && loadPreferences().releaseNotifications) updatePreferences({releaseNotifications:false});
        }
      } catch { /* A failed permission query must not change the user's settings. */ }
    };
    void check();
    const listener = AppState.addEventListener("change", state => { if (state === "active") void check(); });
    return () => { mounted = false; listener.remove(); };
  }, [updatePreferences]);

  const dismissNotice = useCallback(() => { setNotice(""); setNetworkNotice(""); }, []);
  return { rememberSearch, fetchReaderChapter, catalogReady, connection, setStoryNotifications, toggleStoryNotifications, toggleAutoDownload, pendingNotifications, setStoryOptions, setStoriesOptions, reloadLocal, sourceSessionRevision, sourceSessionChanged, catalog, saved, read, updates, completeChapter, setReadStatus, leaveChapter, detailsLoading, detailsErrors, notificationBusy, deleting, setReleaseNotifications, toggleStory, loadDetails, cancelDetails, removeDownloads, browse, browseFeatured, preferences, updatePreferences, refreshing, downloadQueue, downloadBusy, moveDownload, pauseDownload, resumeDownload, cancelDownload, notice: networkNotice || notice, dismissNotice, sync, startDownload };
}

type Shelf = ReturnType<typeof useAppState>;
type DiscoveryPreferences = Pick<Preferences, "source" | "webtoonLanguage" | "webtoonCollection" | "genreFilters" |
  "contentMode" | "hideDownloaded" | "hideLiked" | "hideBookmarked" | "sort" | "period" | "searchHistory">;
type DiscoveryState = Pick<Shelf, "catalog" | "saved" | "browse" | "updatePreferences" | "rememberSearch" | "sync" | "refreshing"> & {
  preferences: DiscoveryPreferences;
};
const AppContext = createContext<Shelf | null>(null);
const DownloadQueueContext = createContext<DownloadQueue | null>(null);
const LibraryStatusContext = createContext<Pick<Shelf, "catalog" | "saved" | "read" | "updates"> | null>(null);
const PageStatusContext = createContext<Pick<Shelf, "connection" | "notice" | "dismissNotice"> | null>(null);
const DiscoveryContext = createContext<DiscoveryState | null>(null);
const SourceSessionRevisionContext = createContext<number | null>(null);
const AutoAppUpdatesContext = createContext<boolean | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const shelf = useAppState();
  const { catalog, saved, read, updates, connection, notice, dismissNotice, browse, updatePreferences, rememberSearch, sync, refreshing } = shelf;
  const { source, webtoonLanguage, webtoonCollection, genreFilters, contentMode, hideDownloaded, hideLiked, hideBookmarked, sort, period, searchHistory } = shelf.preferences;
  const discoveryPreferences = useMemo(() => ({
    source, webtoonLanguage, webtoonCollection, genreFilters, contentMode, hideDownloaded, hideLiked, hideBookmarked, sort, period, searchHistory,
  }), [source, webtoonLanguage, webtoonCollection, genreFilters, contentMode, hideDownloaded, hideLiked, hideBookmarked, sort, period, searchHistory]);
  const discovery = useMemo(() => ({
    catalog, saved, browse, updatePreferences, rememberSearch, sync, refreshing, preferences: discoveryPreferences,
  }), [catalog, saved, browse, updatePreferences, rememberSearch, sync, refreshing, discoveryPreferences]);
  const library = useMemo(() => ({ catalog, saved, read, updates }), [catalog, saved, read, updates]);
  const pageStatus = useMemo(() => ({ connection, notice, dismissNotice }), [connection, notice, dismissNotice]);
  return (
    <AppContext.Provider value={shelf}>
      <DownloadQueueContext.Provider value={shelf.downloadQueue}>
        <LibraryStatusContext.Provider value={library}>
          <PageStatusContext.Provider value={pageStatus}>
            <DiscoveryContext.Provider value={discovery}>
              <SourceSessionRevisionContext.Provider value={shelf.sourceSessionRevision}>
                <AutoAppUpdatesContext.Provider value={shelf.preferences.autoAppUpdates !== false}>
                  {children}
                </AutoAppUpdatesContext.Provider>
              </SourceSessionRevisionContext.Provider>
            </DiscoveryContext.Provider>
          </PageStatusContext.Provider>
        </LibraryStatusContext.Provider>
      </DownloadQueueContext.Provider>
    </AppContext.Provider>
  );
}
function useAppContext<Value>(context: Context<Value | null>): Value {
  const value = useContext(context);
  if (value === null) throw new Error("AppProvider is missing");
  return value;
}
function useDownloadQueue() { return useAppContext(DownloadQueueContext); }
export function useShelf() { return useAppContext(AppContext); }
export function useLibraryStatus() { return useAppContext(LibraryStatusContext); }
export function usePageStatus() { return useAppContext(PageStatusContext); }
export function useDiscoveryState() { return useAppContext(DiscoveryContext); }
export function useSourceSessionRevision() { return useAppContext(SourceSessionRevisionContext); }
export function useAutoAppUpdates() { return useAppContext(AutoAppUpdatesContext); }
export function useDownloads(statusOnly = false) {
  const downloadQueue = useDownloadQueue(); const snapshot = statusOnly ? downloadQueue.getStatusSnapshot : downloadQueue.getSnapshot;
  return useSyncExternalStore(downloadQueue.subscribe, snapshot, snapshot);
}

// Visible badges subscribe to their own rendered value. Progress in a different
// story, or in a different chapter of this story, keeps the same snapshot.
export function useDownloadBadge(slug: string, chapter?: string) {
  const downloadQueue = useDownloadQueue();
  const snapshot = useCallback(() => downloadBadgeState(
    downloadQueue.getSnapshot().find(job => job.series.slug === slug),
    chapter,
  ), [downloadQueue, slug, chapter]);
  return useSyncExternalStore(downloadQueue.subscribe, snapshot, snapshot);
}
