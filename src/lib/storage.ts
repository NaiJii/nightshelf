import { readJson, writeJson } from "./json-store";
import { Directory, File, Paths } from "expo-file-system";
import { chapterSort } from "./parser";
import type { DiscoveryFilters, NovelText, Period, SavedStory, Series, SortOrder } from "./parser";
import { throwIfAborted } from "./request-control";
import { panelFilename } from "./panel-paths";
import { applyDownloadPatch, type DownloadJob, type DownloadPatch, type RecoverableDownloadPlan } from "./download-ledger";

export const ROOT = new Directory(Paths.document, "nightshelf");
export const LIBRARY = new Directory(ROOT, "library");
export const COVERS = new Directory(ROOT, "covers");
const CATALOG = new File(ROOT, "catalog.json");
const PREFERENCES = new File(ROOT, "preferences.json");
const HISTORY = new File(ROOT, "history.json");
const SAVED = new File(ROOT, "saved.json");
const READ = new File(ROOT, "read.json");
const RELEASES = new File(ROOT, "releases.json");
const UPDATES = new File(ROOT, "release-updates.json");
const RELEASE_SCAN = new File(ROOT, "release-scan.json");
const DOWNLOADS = new File(ROOT, "downloads.json");
const DOWNLOAD_STOPS = new Directory(ROOT, "download-stops");
export function loadDownloadStops(): string[] {
  initializeStorage();
  return DOWNLOAD_STOPS.exists ? DOWNLOAD_STOPS.list().filter(file => file instanceof File && file.name.endsWith(".stop") && safePart(file.name.slice(0, -5))).map(file => file.name.slice(0, -5)) : [];
}
export function saveDownloadStop(slug: string, stopped: boolean): void {
  if (!safePart(slug)) throw new Error("Invalid download stop target.");
  DOWNLOAD_STOPS.create({ intermediates: true, idempotent: true });
  const marker = new File(DOWNLOAD_STOPS, `${slug}.stop`);
  if (stopped) marker.write("stopped"); else if (marker.exists) marker.delete();
}
export function loadDownloads(): DownloadJob[] {
  initializeStorage();
  try { const jobs = readJson<DownloadJob[]>(DOWNLOADS, []); return Array.isArray(jobs) ? jobs.filter(job => job?.series && safePart(job.series.slug) && typeof job.selection === "string") : []; } catch { return []; }
}
export function patchDownloads(patch: DownloadPatch, native?: (payload: string) => boolean): boolean {
  if (native) return native(JSON.stringify(patch));
  const jobs = applyDownloadPatch(loadDownloads(), patch);
  if (!jobs) return false;
  writeJson(DOWNLOADS, jobs);
  return true;
}
export function recoverDownloadPlans(plans: RecoverableDownloadPlan[], native?: (payload: string) => boolean) {
  const known = new Set(loadDownloads().map(job => job.series.slug));
  let stories: Map<string, Series> | undefined, stops: Set<string> | undefined;
  for (const { id, chapters, automatic, job } of plans) {
    if (known.has(id) || !chapters.length) continue;
    const series = (stories ??= new Map(catalogMetadata().map(item => [item.slug, item]))).get(id) ?? job?.series;
    if (series?.slug !== id) continue;
    const paused = (stops ??= new Set(loadDownloadStops())).has(id);
    patchDownloads({ recoverPlan: true, add: {
      ...job, series, chapters, selection: chapters.join(","),
      native: true, autoBookmark: automatic, status: paused ? "paused" : "waiting", progress: 0,
      pauseRequested: paused, message: paused ? "Paused · saved pages kept" : "Recovered Android download",
    } }, native);
  }
}
export function loadReleaseScanCursor(): string | undefined {
  initializeStorage();
  const { slug } = readJson<{ slug?: string }>(RELEASE_SCAN, {});
  return typeof slug === "string" && safePart(slug) ? slug : undefined;
}
export function saveReleaseScanCursor(slug: string): void {
  if (!safePart(slug)) throw new Error("Invalid release scan cursor.");
  initializeStorage();
  writeJson(RELEASE_SCAN, { slug });
}
export type Preferences = DiscoveryFilters & { autoAppUpdates?: boolean; searchHistory?: Record<string, string[]>; readerContinuous: boolean; readerPrefetch: boolean; autoDownloadLimitMB: number; readerKeepAwake: boolean; readerBrightness: number; readerVolumeScroll: boolean; releaseNotifications: boolean; deleteAfterReading: boolean; autoSync: boolean; mobileData: "ask" | "allow" | "never"; sort: SortOrder; period: Period; novelFontSize: number; novelTheme: "dark" | "sepia" };
export const DEFAULT_PREFERENCES: Preferences = { readerContinuous: true, readerPrefetch: true, autoDownloadLimitMB: 2048, source: "asura", webtoonLanguage: "en", webtoonCollection: "originals", readerKeepAwake: true, readerBrightness: -1, readerVolumeScroll: false, releaseNotifications: false, deleteAfterReading: false, autoSync: true, mobileData: "ask", sort: "smart", contentMode: "all", hideDownloaded: true, hideLiked: false, hideBookmarked: false, period: "week", novelFontSize: 19, novelTheme: "dark" };
export type PanelPosition = { index: number; offset: number };
export type ReadingPosition = { chapter: string; fraction: number; readAt: string; panel?: PanelPosition; chapters?: Record<string, { fraction: number; readAt: string; panel?: PanelPosition }> };

export function normalizePanelPosition(value: unknown): PanelPosition | undefined {
  if (!value || typeof value !== "object") return;
  const { index, offset } = value as Partial<PanelPosition>;
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || typeof offset !== "number" || !Number.isFinite(offset)) return;
  return { index, offset: Math.max(0, Math.min(1, offset)) };
}

export function loadPreferences(): Preferences {
  initializeStorage();
  try { const stored = readJson<Partial<Preferences> & { weights?: unknown; releaseCheckInterval?: unknown; interval?: unknown }>(PREFERENCES, {}); delete stored.weights; delete stored.releaseCheckInterval; delete stored.interval; if (stored.hideLiked) { stored.hideBookmarked = true; stored.hideLiked = false; } return { ...DEFAULT_PREFERENCES, ...stored, readerKeepAwake: true, readerContinuous: true }; } catch { return DEFAULT_PREFERENCES; }
}
export function savePreferences(value: Preferences): void { initializeStorage(); writeJson(PREFERENCES, value); }
export function savedStories(): Record<string, SavedStory> {
  initializeStorage();
  try {
    const entries = readJson<Record<string, SavedStory>>(SAVED, {});
    for (const story of Object.values(entries)) {
      if (story.list || story.liked) story.bookmarked = true;
      delete story.liked;
    }
    return entries;
  } catch { return {}; }
}
export function toggleSaved(slug: string, field: "liked" | "bookmarked"): void {
  const all = savedStories();
  all[slug] = { ...all[slug], [field]: !all[slug]?.[field] };
  writeJson(SAVED, all);
}
export function readingHistory(): Record<string, ReadingPosition> {
  initializeStorage();
  try { return readJson(HISTORY, {}); } catch { return {}; }
}
export function savePosition(slug: string, chapter: string, fraction: number, panel?: PanelPosition): void {
  if (![slug, chapter].every(safePart) || !Number.isFinite(fraction)) throw new Error("Invalid reading position.");
  const history = readingHistory(), previous = history[slug];
  const chapters = { ...previous?.chapters };
  if (previous && !chapters[previous.chapter]) chapters[previous.chapter] = { fraction: previous.fraction, readAt: previous.readAt, panel: previous.panel };
  const anchor = normalizePanelPosition(panel);
  const position = { fraction: Math.max(0, Math.min(1, fraction)), readAt: new Date().toISOString(), ...(anchor ? { panel: anchor } : {}) };
  chapters[chapter] = position;
  history[slug] = { chapter, ...position, chapters };
  writeJson(HISTORY, history);
}

export function readChapters(): Record<string, Record<string, string>> {
  initializeStorage();
  try { return readJson(READ, {}); } catch { return {}; }
}
export function markChapterRead(slug: string, chapter: string) {
  return setChaptersRead(slug, [chapter], true);
}
export function setChaptersRead(slug: string, chapters: string[], value: boolean) {
  if (![slug, ...chapters].every(safePart)) throw new Error("Invalid chapter selection.");
  const read = readChapters();
  const state = { ...read[slug] };
  let changed = false;
  for (const chapter of chapters) {
    if (Boolean(state[chapter]) === value) continue;
    if (value) state[chapter] = new Date().toISOString();
    else delete state[chapter];
    changed = true;
  }
  if (changed) {
    read[slug] = state;
    writeJson(READ, read);
  }
  let history: ReturnType<typeof readingHistory> | undefined;
  if (!value && chapters.length) {
    history = readingHistory();
    const readAt = new Date().toISOString();
    const position = history[slug] ||= { chapter: chapters[0], fraction: 0, readAt };
    position.chapters ||= {};
    for (const chapter of chapters) {
      position.chapters[chapter] = { fraction: 0, readAt };
      if (position.chapter === chapter) { position.fraction = 0; position.readAt = readAt; delete position.panel; }
    }
    writeJson(HISTORY, history);
  }
  return { read, history };
}
export function releaseSnapshots(): Record<string, string[]> {
  initializeStorage();
  try { return readJson(RELEASES, {}); } catch { return {}; }
}
export function saveReleaseSnapshot(slug: string, chapters?: string[]): void {
  const snapshots = releaseSnapshots();
  if (chapters) snapshots[slug] = chapters;
  else delete snapshots[slug];
  writeJson(RELEASES, snapshots);
}

export function releaseUpdates(): Record<string, string[]> {
  initializeStorage();
  try { return readJson(UPDATES, {}); } catch { return {}; }
}
export function addReleaseUpdates(slug: string, chapters: string[]): void {
  const updates = releaseUpdates();
  updates[slug] = [...new Set([...(updates[slug] || []), ...chapters])];
  writeJson(UPDATES, updates);
}
export function clearReleaseUpdates(slug: string): void {
  const updates = releaseUpdates(); delete updates[slug];
  writeJson(UPDATES, updates);
}

export function chapterIntact(slug: string, chapter: string): boolean {
  return chapterReadState(slug, chapter, false).complete;
}

export const SEED: Series[] = [{
  url: "https://asurascans.com/comics/sss-class-suicide-hunter-bd5bdaf8",
  slug: "sss-class-suicide-hunter-bd5bdaf8",
  title: "SSS-Class Suicide Hunter",
  summary: "I want an S-Rank skill too! I want it so badly, I could die for it!",
  cover: "https://cdn.asurascans.com/asura-images/covers/sss-class-suicide-hunter.20c072.webp",
  rating: "9.7",
  bookmarks: "84.8K",
  status: "ongoing",
  type: "manhwa",
  chapterCount: 155,
  latestChapter: "155",
  rank: 3,
}];

let storageInitialized = false;
export function initializeStorage(): void {
  if (storageInitialized) return;
  ROOT.create({ idempotent: true, intermediates: true });
  LIBRARY.create({ idempotent: true, intermediates: true });
  COVERS.create({ idempotent: true, intermediates: true });
  storageInitialized = true;
}

export function chapterDirectory(slug: string, chapter: string): Directory {
  if (![slug, chapter].every(safePart)) throw new Error("Invalid chapter storage path.");
  return new Directory(LIBRARY, slug, `chapter-${chapter}`);
}

function safePart(value: string): boolean { return /^[a-zA-Z0-9_.-]+$/.test(value) && value !== "." && value !== ".."; }
export function deleteChapters(slug: string, ids: string[], all = false): void {
  if (!safePart(slug)) throw new Error("Invalid deletion target.");
  const owned = new Set(localChapters(slug));
  if (ids.some(id => !owned.has(id))) throw new Error("That chapter is not downloaded.");
  const targets = all ? [new Directory(LIBRARY, slug)] : ids.map(chapter => chapterDirectory(slug, chapter));
  if (targets.some(folder => !folder.uri.startsWith(`${LIBRARY.uri.replace(/\/$/, "")}/`))) throw new Error("Invalid deletion target.");
  for (const folder of targets) if (folder.exists) folder.delete();
}

export function novelChapter(slug: string, chapter: string): NovelText | null {
  try {
    const value = JSON.parse(new File(chapterDirectory(slug, chapter), "text.json").textSync());
    return typeof value.title === "string" && Array.isArray(value.paragraphs) && value.paragraphs.every((text: unknown) => typeof text === "string") ? value : null;
  } catch { return null; }
}

export function localChapters(slug: string): string[] {
  return completedChapterIds(libraryEntries(slug));
}
function libraryEntries(slug: string): (Directory | File)[] {
  const folder = safePart(slug) ? new Directory(LIBRARY, slug) : null;
  return folder?.exists ? folder.list() : [];
}

function completedChapterIds(entries: (Directory | File)[]): string[] {
  return entries.flatMap(entry => completedChapterId(entry) ?? []).sort(chapterSort);
}
function completedChapterId(entry: Directory | File): string | undefined {
  if (entry instanceof Directory && entry.name.startsWith("chapter-") && new File(entry, ".complete").exists) return entry.name.slice(8);
}

export function catalogMetadata(): Series[] {
  initializeStorage();
  let items = SEED;
  items = readJson(CATALOG, items);
  return items;
}

export function loadCatalog(): Series[] {
  return catalogMetadata().map(item => localMetadata(item, libraryEntries(item.slug)));
}
function localMetadata(item: Series, entries: (Directory | File)[], chapters = completedChapterIds(entries)): Series {
  return { ...item, updatedAt: item.sourceDates ? item.updatedAt : undefined, localChapters: chapters, hasLocalFiles: entries.length > 0 };
}
export async function loadCatalogAsync(signal?: AbortSignal, slugs?: ReadonlySet<string>): Promise<Series[]> {
  throwIfAborted(signal);
  const catalog = catalogMetadata();
  const items = slugs ? catalog.filter(item => slugs.has(item.slug)) : catalog;
  const result: Series[] = [];
  for (let start = 0; start < items.length; start += 8) {
    await new Promise(resolve => setTimeout(resolve, 0));
    throwIfAborted(signal);
    for (const item of items.slice(start, start + 8)) {
      const entries = libraryEntries(item.slug);
      const chapters: string[] = [];
      for (let index = 0; index < entries.length; index += 32) {
        await new Promise(resolve => setTimeout(resolve, 0)); throwIfAborted(signal);
        for (const entry of entries.slice(index, index + 32)) {
          const id = completedChapterId(entry);
          if (id !== undefined) chapters.push(id);
        }
      }
      result.push(localMetadata(item, entries, chapters.sort(chapterSort)));
    }
  }
  return result;
}

export function saveCatalog(items: Series[]): void {
  initializeStorage();
  writeJson(CATALOG, items.map(({ localChapters: _, hasLocalFiles: __, ...item }) => item));
}

// Commit against current storage: simultaneous downloads/search must not lose entries to an older sync snapshot.
export function mergeCatalog(updates: Series[], rankings = false): void {
  const items = new Map(catalogMetadata().map(item => [item.slug, item]));
  for (const update of updates) {
    const current = items.get(update.slug);
    const newer = current && Date.parse(current.syncedAt || "") > (Date.parse(update.syncedAt || "") || 0);
    const item = newer ? { ...update, ...current } : { ...current, ...update };
    if (current?.detailsCached && (!update.detailsCached || newer)) {
      item.detailsCached = true; item.chapterIds = current.chapterIds; item.chapterUrls = current.chapterUrls; item.chapterTitles = current.chapterTitles;
      item.chapterListComplete = current.chapterListComplete;
      if (!update.metadataSyncedAt || newer) item.summary = current.summary;
    }
    item.alternativeTitles = update.alternativeTitles?.length ? update.alternativeTitles : current?.alternativeTitles;
    item.localCover = update.localCover || current?.localCover;
    item.rank = rankings ? update.rank : current?.rank ?? update.rank;
    item.popularRanks = rankings ? update.popularRanks : current?.popularRanks ?? update.popularRanks;
    items.set(item.slug, item);
  }
  saveCatalog([...items.values()]);
}

function plannedPanels(folder: Directory, urls: string[]): File[] {
  return urls.map((url, index) => new File(folder, panelFilename(url, index)));
}

function listedPanels(folder: Directory): string[] {
  return folder.list()
    .filter(item => item instanceof File && /^\d+\.(avif|gif|jpe?g|png|webp)$/i.test(item.name) && item.size > 0)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    .map(item => item.uri);
}

function savedChapterState(slug: string, chapter: string, folder: Directory, manifest: { kind?: string; hash?: string; quality?: number; urls?: string[] }) {
  if (manifest.kind === "novel") {
    const complete = Boolean(novelChapter(slug, chapter)?.paragraphs.length)
      && (!manifest.hash || new File(folder, "text.json").md5 === manifest.hash);
    return { files: [], total: 0, complete };
  }
  if (manifest.quality === 2 && Array.isArray(manifest.urls)) {
    const panels = plannedPanels(folder, manifest.urls);
    return {
      files: panels.map(file => file.uri),
      total: panels.length,
      complete: panels.length > 0 && panels.every(file => Boolean(file.exists && file.size)),
    };
  }
  const files = listedPanels(folder);
  return { files, total: files.length, complete: manifest.quality !== 2 && files.length > 0 };
}

/** Only publish an ordered prefix of committed panels; .part files are never readable. */
export function chapterReadState(slug: string, chapter: string, includePartial = true): { files: string[]; total: number; complete: boolean } {
  const empty = { files: [], total: 0, complete: false };
  try {
    const folder = chapterDirectory(slug, chapter);
    const marker = new File(folder, ".complete");
    if (marker.exists) {
      try { return savedChapterState(slug, chapter, folder, JSON.parse(marker.textSync())); }
      catch {
        if (!includePartial) return empty;
        const files = listedPanels(folder);
        return { files, total: files.length, complete: false };
      }
    }
    if (!includePartial || !folder.exists) return empty;
    try {
      const plan = JSON.parse(new File(folder, ".panels.json").textSync());
      if (Array.isArray(plan.urls) && plan.urls.every((url: unknown) => typeof url === "string")) {
        const files: string[] = [];
        for (const [index, url] of (plan.urls as string[]).entries()) {
          const file = new File(folder, panelFilename(url, index));
          if (!file.exists || !file.size) break;
          try { if (new File(folder, `.original-${index + 1}`).textSync() !== url) break; } catch { break; }
          files.push(file.uri);
        }
        return { files, total: plan.urls.length, complete: false };
      }
    } catch { /* Older partial downloads can still expose their committed prefix. */ }
    const files = listedPanels(folder);
    const gap = files.findIndex((uri, index) => Number(uri.split("/").at(-1)?.split(".")[0]) !== index + 1);
    if (gap !== -1) files.length = gap;
    return { files, total: files.length, complete: false };
  } catch { return empty; } // A cancellation can remove the folder during a scan.
}


