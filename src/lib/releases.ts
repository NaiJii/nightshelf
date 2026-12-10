import * as Notifications from "expo-notifications";
import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import NetInfo from "@react-native-community/netinfo";
import { AppState } from "react-native";
import { chapterListCached, type Series } from "./parser";
import { downloadChapters, refreshSeries } from "./scraper";
import { loadPreferences, catalogMetadata, releaseSnapshots, savedStories, mergeCatalog, saveReleaseSnapshot, addReleaseUpdates, readChapters, releaseUpdates, loadDownloads, loadDownloadStops, localChapters, loadReleaseScanCursor, saveReleaseScanCursor } from "./storage";
import { automaticReleaseIds, newReleases, unreadReleases } from "./release-policy";
import { freeBytes, libraryBytesAsync, updateStoryOptions } from "./library-tools";
import { NetworkPaused } from "./network";
import { isUnmeteredWifi } from "./network-policy";
import { backgroundTransfers, transferStates } from "./background-downloads";
import { throwIfAborted } from "./request-control";

const TASK = "nightshelf-bookmarked-releases";
const CHANNEL = "bookmarked-releases";
Notifications.setNotificationHandler({ handleNotification: async () => ({ shouldPlaySound: false, shouldSetBadge: false, shouldShowBanner: true, shouldShowList: true }) });

let permissionRequest: Promise<boolean> | undefined;
let releaseChannel: Promise<void> | undefined;
function ensureReleaseChannel(): Promise<void> {
  return releaseChannel ??= Notifications.setNotificationChannelAsync(CHANNEL, { name: "Bookmarked releases", importance: Notifications.AndroidImportance.DEFAULT })
    .then(() => {}).catch(error => { releaseChannel = undefined; throw error; });
}
export async function releasePermissionGranted(): Promise<boolean> { return (await Notifications.getPermissionsAsync()).granted; }
export async function requestReleasePermission(promptAgain = true): Promise<boolean> {
  await ensureReleaseChannel();
  const current = await Notifications.getPermissionsAsync();
  if (current.granted) return true;
  if (current.canAskAgain === false || (!promptAgain && current.status !== "undetermined")) return false;
  permissionRequest ??= Notifications.requestPermissionsAsync().then(result => result.granted).finally(() => { permissionRequest = undefined; });
  return permissionRequest;
}

let notificationWork = Promise.resolve();
export function notifyReleases(items: Series[]): Promise<void> {
  // Detail refreshes and sync can finish together; consume each release snapshot once.
  notificationWork = notificationWork.catch(() => {}).then(() => publishReleases(items));
  return notificationWork;
}
async function publishReleases(items: Series[]): Promise<void> {
  const enabled = loadPreferences().releaseNotifications && (await Notifications.getPermissionsAsync()).granted;
  const failures: unknown[] = [];
  for (const item of items) {
    try {
      const story = savedStories()[item.slug];
      if (!(story?.bookmarked || story?.autoDownload) || !chapterListCached(item)) continue;
      if (story.autoDownload && !Array.isArray(story.autoDownloadBaseline)) updateStoryOptions(item.slug, { autoDownloadBaseline: [...item.chapterIds!] });
      const previous = releaseSnapshots()[item.slug];
      const added = newReleases(previous, item.chapterIds!);
      if (added.length) addReleaseUpdates(item.slug, added);
      if (enabled && story.notifyReleases !== false && added.length) {
        const identifier = `release-${item.slug}`;
        const pending = (await Notifications.getPresentedNotificationsAsync()).find(notification => notification.request.identifier === identifier)?.request.content.data?.chapters;
        const chapters = unreadReleases([...(Array.isArray(pending) ? pending.filter((id): id is string => typeof id === "string") : []), ...added], readChapters()[item.slug], item.chapterIds);
        // A stable identifier replaces the previous alert for this series in Android's tray.
        const current = savedStories()[item.slug];
        if (chapters.length && loadPreferences().releaseNotifications && current?.bookmarked && current.notifyReleases !== false) await Notifications.scheduleNotificationAsync({
          identifier,
          content: { title: item.title, body: `${chapters.length} new ${chapters.length === 1 ? "chapter" : "chapters"}`, data: { slug: item.slug, chapters }, sound: false },
          trigger: { channelId: CHANNEL },
        });
      }
      saveReleaseSnapshot(item.slug, [...new Set([...(previous || []), ...item.chapterIds!])]);
    } catch (error) { failures.push(error); }
  }
  if (failures.length) throw failures[0];
}

const MINIMUM_INTERVAL = 120;
function backgroundChecksEnabled(): boolean {
  return Boolean(backgroundTransfers && loadPreferences().autoSync && Object.values(savedStories()).some(story => story.autoDownload));
}

let configuration = Promise.resolve();
export function configureBackgroundReleaseChecks(): Promise<void> {
  configuration = configuration.catch(() => {}).then(async () => {
    const enabled = backgroundChecksEnabled();
    const registered = await TaskManager.isTaskRegisteredAsync(TASK);
    const options = registered ? await TaskManager.getTaskOptionsAsync<{ minimumInterval?: number }>(TASK) : undefined;
    if (registered && (!enabled || options?.minimumInterval !== MINIMUM_INTERVAL)) await BackgroundTask.unregisterTaskAsync(TASK);
    if (enabled && options?.minimumInterval !== MINIMUM_INTERVAL) await BackgroundTask.registerTaskAsync(TASK, { minimumInterval: MINIMUM_INTERVAL });
  });
  return configuration;
}

TaskManager.defineTask(TASK, async () => {
  const { Success, Failed } = BackgroundTask.BackgroundTaskResult;
  if (!backgroundChecksEnabled() || AppState.currentState === "active") return Success;
  const controller = new AbortController();
  const { signal } = controller;
  const app = AppState.addEventListener("change", state => { if (state === "active") controller.abort(); });
  const deadline = setTimeout(() => controller.abort(), 4 * 60_000);
  const guard = async () => {
    throwIfAborted(signal);
    if (AppState.currentState === "active" || !loadPreferences().autoSync || !isUnmeteredWifi(await NetInfo.fetch())) throw new NetworkPaused("Background release check paused.");
    throwIfAborted(signal);
  };
  try {
    const stories = savedStories();
    const tracked = catalogMetadata().filter(item => stories[item.slug]?.autoDownload);
    const cursor = loadReleaseScanCursor();
    const start = tracked.findIndex(item => item.slug === cursor) + 1;
    let bytes: number | undefined;
    for (const item of [...tracked.slice(start), ...tracked.slice(0, start)]) {
      await guard();
      const { slug } = item;
      if (!savedStories()[slug]?.autoDownload) continue;
      // Record the attempt before provider work so a killed task can move on.
      try { saveReleaseScanCursor(slug); } catch { /* Continue the scan if the cursor cannot be saved. */ }
      try {
        const fresh = await refreshSeries(item, guard, signal);
        await guard();
        if (!savedStories()[slug]?.autoDownload) continue;
        mergeCatalog([fresh]);
        await notifyReleases([fresh]).catch(() => {});
        const ids = automaticReleaseIds(savedStories()[slug], { ...fresh, localChapters: localChapters(slug) }, releaseUpdates()[slug], readChapters()[slug]).slice(0, 20);
        if (!ids.length) continue;
        const canQueue = () => {
          const transfer = transferStates(slug)[slug];
          return savedStories()[slug]?.autoDownload && !loadDownloadStops().includes(slug)
            && !loadDownloads().some(job => job.series.slug === slug)
            && !transfer?.active && !transfer?.hasPlan;
        };
        if (!canQueue() || freeBytes() < 64 * 1024 ** 2) continue;
        bytes ??= await libraryBytesAsync(signal, true);
        if (bytes >= loadPreferences().autoDownloadLimitMB * 1024 ** 2) continue;
        const downloadGuard = async () => {
          await guard();
          if (!canQueue()) throw new Error("Auto-download is off or this story already has a download.");
        };
        await downloadChapters(fresh, ids.join(","), () => {}, downloadGuard, {
          signal, planned: ids, automaticRelease: true, transfer: "native-handoff", useFreshChapterList: true,
        });
      } catch (error) {
        // A provider that is down or needs verification should not block other titles.
        throwIfAborted(signal);
        if (error instanceof NetworkPaused) throw error;
      }
    }
    return Success;
  } catch (error) {
    return signal.aborted || error instanceof NetworkPaused ? Success : Failed;
  } finally { clearTimeout(deadline); app.remove(); }
});

export async function refreshTrackedReleases(
  guard: () => Promise<void>,
  warn: (message: string) => void,
  signal?: AbortSignal,
  onProgress?: (checked: number, total: number) => void,
): Promise<Series[]> {
  const saved = savedStories();
  const tracked = catalogMetadata().filter(item => saved[item.slug]?.bookmarked || saved[item.slug]?.autoDownload);
  const fresh: Series[] = [];
  if (tracked.length) onProgress?.(0, tracked.length);
  try {
    for (const [index, item] of tracked.entries()) {
      throwIfAborted(signal);
      await guard();
      try {
        const details = await refreshSeries(item, guard, signal);
        throwIfAborted(signal);
        fresh.push(details);
      } catch (error) {
        throwIfAborted(signal);
        if (error instanceof NetworkPaused) throw error;
        warn(error instanceof Error ? error.message : `Could not check ${item.title} for releases.`);
      }
      onProgress?.(index + 1, tracked.length);
    }
  } finally {
    if (fresh.length) mergeCatalog(fresh);
  }
  return fresh;
}
