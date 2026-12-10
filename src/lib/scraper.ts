import { fetch } from "expo/fetch";
import { Directory, File } from "expo-file-system";
import { chapterListCached, kindOf, parseSeries, sourceOf, selectChapters } from "./parser";
import type { Chapter, Series, SourceId } from "./parser";
import { getProvider, storyProvider } from "./providers/registry";
import { MOBILE_AGENT } from "./providers/assets";
import { isBrowserChallenge, ProviderError } from "./provider-errors";
import { providerInfo, sourceIdForUrl } from "./provider-info";
import type { BrowseCursor, BrowseOptions, ImageAsset, RequestContext } from "./providers/types";
import { catalogMetadata, chapterDirectory, chapterIntact, COVERS, initializeStorage, loadPreferences, mergeCatalog, patchDownloads, novelChapter } from "./storage";
import { NetworkPaused } from "./network";
import { throwIfAborted, withAbort, yieldToForeground } from "./request-control";
import { isVerificationHost, requireSourceVerification, SOURCE_AGENT, verificationCookies, verificationUserAgent } from "./source-session";
import { backgroundTransfers } from "./background-downloads";
import { recordSourceHealth, sourceForRequest } from "./library-tools";
import type { NativeChapter } from "./background-downloads";
import { imageExtension, panelFilename } from "./panel-paths";

const HEADERS = { "User-Agent": MOBILE_AGENT };
type Guard = (() => Promise<void>) & { allowsMetered?: () => boolean };
type CatalogChanged = (slugs: string[]) => void;

async function request<T>(url: string, guard: Guard, read: (response: Awaited<ReturnType<typeof fetch>>) => Promise<T>, referer?: string, signal?: AbortSignal, timeout = 30_000, assetAgent?: string): Promise<T> {
  throwIfAborted(signal);
  await withAbort(guard, signal);
  throwIfAborted(signal);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; abort(); }, timeout);
  try {
    // WEBTOON redirects mobile agents to a different HTML layout; use its public desktop pages consistently.
    const cookie = await withAbort(() => verificationCookies(url), controller.signal);
    const requestSource = sourceIdForUrl(url, true);
    const agentPolicy = requestSource ? providerInfo(requestSource).requestAgent : "mobile";
    const agent = assetAgent || (agentPolicy === "webview" ? await withAbort(verificationUserAgent, controller.signal) : agentPolicy === "desktop" ? SOURCE_AGENT : undefined);
    const headers = { ...HEADERS, ...(agent ? { "User-Agent": agent } : {}), ...(referer ? { Referer: referer } : {}), ...(cookie ? { Cookie: cookie } : {}) };
    const response = await withAbort(() => fetch(url, { signal: controller.signal, headers }), controller.signal);
    if (!response.ok) {
      const source = sourceForRequest(url);
      // A denied request is not necessarily a browser challenge. In particular,
      // verifying cannot repair a plain API or image permission failure.
      const verification = isVerificationHost(url) && (response.headers?.get("cf-mitigated") === "challenge"
        || ([403, 429, 503].includes(response.status) && isBrowserChallenge(await withAbort(() => response.text(), controller.signal))));
      const address = new URL(url);
      const target = assetAgent ? "image" : address.hostname.startsWith("api.") || address.pathname.startsWith("/api/") ? "API" : /\/chapter(?:\/|-)/.test(address.pathname) ? "chapter page" : "page";
      const message = `Request failed (${response.status}) · ${target} (${address.hostname})`;
      if (source) recordSourceHealth(source, verification ? "verification" : "unavailable", verification ? "Browser verification required" : message);
      throw verification ? requireSourceVerification(url) : source ? new ProviderError("unavailable", source, message) : new Error(message);
    }
    const result = await withAbort(() => read(response), controller.signal);
    throwIfAborted(signal);
    const source = sourceForRequest(url); if (source) recordSourceHealth(source, "ok", "Source responded successfully", true);
    return result;
  } catch (error) { if (!signal?.aborted && (timedOut || !(error instanceof Error) || !/Request failed|verification/i.test(error.message))) { const source = sourceForRequest(url); if (source) recordSourceHealth(source, "network", timedOut ? "Connection timed out" : "Connection failed"); } if (timedOut && !signal?.aborted) throw new Error("Request timed out. Retry when the connection is stable."); throw error; }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
}
async function getText(url: string, guard: Guard, referer?: string, signal?: AbortSignal, timeout = 30_000): Promise<string> {
  const text = await request(url, guard, response => response.text(), referer, signal, timeout);
  if (isVerificationHost(url) && isBrowserChallenge(text)) { recordSourceHealth(sourceIdForUrl(url)!, "verification", "Browser verification required"); throw requireSourceVerification(url); }
  return text;
}
export async function verifySourceSession(url: string, guard: Guard, signal?: AbortSignal): Promise<void> {
  const source = sourceIdForUrl(url);
  if (!source || !isVerificationHost(url)) throw new Error("Unsupported source verification URL.");
  const provider = getProvider(source);
  if (!provider.verify) throw new Error("Unsupported source verification URL.");
  await provider.verify(url, requestContext(source, guard, signal));
}
function panelFile(folder: Directory, url: string, page: number): File {
  return new File(folder, panelFilename(url, page));
}
function imageHeader(bytes: Uint8Array): boolean {
  const text = String.fromCharCode(...bytes.slice(0, 12));
  return (bytes[0] === 0xff && bytes[1] === 0xd8) || text.startsWith("\x89PNG\r\n\x1a\n") || /^GIF8[79]a/.test(text) || (text.startsWith("RIFF") && text.slice(8) === "WEBP") || /^....ftyp(?:avif|avis|mif1|msf1)/.test(text);
}
function validSavedPanel(file: File): boolean {
  if (!file.exists || file.size < 12) return false;
  if (backgroundTransfers?.validPanel) return backgroundTransfers.validPanel(file.uri);
  const handle = file.open();
  try { return imageHeader(handle.readBytes(12)); } finally { handle.close(); }
}

async function savePanel(target: File, original: File, asset: ImageAsset, guard: Guard, signal?: AbortSignal, invalidImage = "The provider did not return an image.") {
  const bytes = await request(asset.url, guard, async response => {
    if (!response.headers.get("content-type")?.startsWith("image/")) throw new Error(invalidImage);
    return response.bytes();
  }, asset.referer, signal, 60_000, asset.agent);
  throwIfAborted(signal);
  if (bytes.length < 12 || !imageHeader(bytes)) throw new Error("Incomplete or damaged image");
  const temporary = new File(`${target.uri}.part`);
  temporary.write(bytes);
  try {
    if (backgroundTransfers?.validPanel && !backgroundTransfers.validPanel(temporary.uri)) throw new Error("Incomplete or damaged image");
    if (target.exists) target.delete();
    temporary.move(target);
  } catch (error) {
    if (temporary.exists) temporary.delete();
    throw error;
  }
  original.write(asset.url);
}
async function cacheCover(series: Series, guard: Guard, signal?: AbortSignal): Promise<string | undefined> {
  if (!series.cover) return undefined;
  const provider = storyProvider(series);
  initializeStorage();
  // The same story can change its cover URL. Legacy slug-only files may hold a
  // sharing card, so never reuse them for a newly selected portrait.
  let hash = 2166136261;
  for (let index = 0; index < series.cover.length; index++) hash = Math.imul(hash ^ series.cover.charCodeAt(index), 16777619);
  const file = new File(COVERS, `${series.slug}-${(hash >>> 0).toString(16)}${imageExtension(series.cover)}`);
  if (file.exists) {
    const handle = file.open();
    let valid = false;
    try { valid = imageHeader(handle.readBytes(Math.min(12, file.size))); } finally { handle.close(); }
    if (!valid) file.delete();
  }
  if (!file.exists) {
    const bytes = await request(series.cover, guard, async response => {
      const type = response.headers.get("content-type");
      if (type && !type.startsWith("image/") && !type.startsWith("application/octet-stream")) throw new Error("Cover request did not return an image.");
      const bytes = await response.bytes();
      if (!imageHeader(bytes)) throw new Error("Cover image is invalid.");
      return bytes;
    }, provider.assetReferer?.(series.cover, series.url) || series.url, signal);
    throwIfAborted(signal);
    const temporary = new File(COVERS, `${file.name}.${Date.now()}-${Math.random().toString(36).slice(2)}.part`);
    temporary.write(bytes);
    if (file.exists) temporary.delete(); else temporary.move(file);
  }
  return file.uri;
}
async function cacheStoryCover(item: Series, guard: Guard, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const cached = await cacheCover(item, guard, signal);
    if (cached) return cached;
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof NetworkPaused || sourceOf(item) !== "asura") throw error;
  }
  if (sourceOf(item) !== "asura" || kindOf(item) !== "comic") return item.localCover;
  const cover = parseSeries(await getText(item.url, guard, undefined, signal), item.url, []).cover;
  if (!cover || cover === item.cover) return item.localCover;
  return await cacheCover({ ...item, cover }, guard, signal) || item.localCover;
}

async function getJson(url: string, guard: Guard, signal?: AbortSignal): Promise<unknown> {
  const text = await getText(url, guard, undefined, signal);
  try { return JSON.parse(text); }
  catch {
    const source = sourceForRequest(url);
    const message = "Source returned invalid JSON; its parser may need updating.";
    if (source) {
      recordSourceHealth(source, "parser", "Website returned an unexpected API response");
      throw new ProviderError("parser", source, message);
    }
    throw new Error(message);
  }
}

function requestContext(source: SourceId, guard: Guard, signal?: AbortSignal): RequestContext {
  // Reuse the details page when chapter enumeration starts there, without
  // retaining every HTML page of a large series in memory.
  let lastText: { key: string; promise: Promise<string> } | undefined;
  const validate = (url: string) => {
    throwIfAborted(signal);
    if (sourceIdForUrl(url, true) !== source) throw new Error("Provider request outside its declared hosts.");
  };
  return {
    signal,
    text(url, referer, timeout) {
      validate(url);
      const key = JSON.stringify([url, referer, timeout]);
      if (lastText?.key !== key) lastText = { key, promise: getText(url, guard, referer, signal, timeout) };
      return lastText.promise;
    },
    json(url) { validate(url); return getJson(url, guard, signal); },
  };
}

export async function refreshSeries(item: Series, guard: Guard, signal?: AbortSignal, loadChapters = true): Promise<Series> {
  const provider = storyProvider(item), info = providerInfo(provider.id);
  const context = requestContext(provider.id, guard, signal);
  let fresh = item;
  try { fresh = await provider.details(item, context); }
  catch (error) {
    throwIfAborted(signal);
    // A public chapter list can still be valid when the optional story detail
    // response is missing. Actual connection and access errors still propagate.
    if (!(loadChapters && provider.id === "asura" && kindOf(item) === "comic"
      && error instanceof Error && error.message === "Story details are unavailable.")) throw error;
  }
  if (loadChapters) fresh = await provider.chapters(fresh, context);
  else if (info.chapterCache === "inline") {
    delete fresh.chapterIds; delete fresh.chapterUrls; delete fresh.chapterTitles; delete fresh.lockedChapterIds;
  }
  throwIfAborted(signal);
  if (info.refreshCover === "details" || (info.refreshCover === "chapters" && loadChapters)) {
    try { fresh.localCover = await cacheCover(fresh, guard, signal); }
    catch (error) { throwIfAborted(signal); if (error instanceof NetworkPaused) throw error; if (info.refreshCover === "chapters") fresh.localCover = item.localCover; }
  }
  return { ...fresh, detailsCached: loadChapters || item.detailsCached };
}

async function chapterContent(series: Series, chapter: Chapter, guard: Guard, signal?: AbortSignal) {
  if (!series.chapterIds?.includes(chapter.id) || series.lockedChapterIds?.includes(chapter.id)) throw new Error("This public chapter is unavailable.");
  const provider = storyProvider(series);
  const content = await provider.content(series, chapter, requestContext(provider.id, guard, signal));
  throwIfAborted(signal);
  return content;
}

async function novelContent(series: Series, chapter: Chapter, guard: Guard, signal?: AbortSignal) {
  const content = await chapterContent(series, chapter, guard, signal);
  if (content.kind !== "novel") throw new Error("Expected novel text.");
  return content.text;
}

async function enrichDiscovery(items: Series[], guard: Guard, signal?: AbortSignal, changed: CatalogChanged = () => {}) {
  // Yield between small batches so cached responses and catalog writes cannot monopolize the UI thread.
  for (let start = 0; start < items.length; start += 3) {
    await new Promise(resolve => setTimeout(resolve, 0));
    await yieldToForeground(signal);
    throwIfAborted(signal);
    const batch = await Promise.all(items.slice(start, start + 3).map(async item => {
      throwIfAborted(signal);
      let fresh = item;
      try {
        if (!item.summary || !Array.isArray(item.genres) || getProvider(sourceOf(item)).needsDetails?.(item) || !(Date.now() - Date.parse(item.metadataSyncedAt || "") <= 6 * 3600_000)) fresh = await refreshSeries(item, guard, signal, false);
      } catch (error) { throwIfAborted(signal); if (error instanceof NetworkPaused) throw error; }
      try { fresh.localCover = await cacheStoryCover(fresh, guard, signal) || fresh.localCover; } catch (error) { throwIfAborted(signal); if (error instanceof NetworkPaused) throw error; }
      throwIfAborted(signal);
      return fresh;
    }));
    throwIfAborted(signal);
    items.splice(start, batch.length, ...batch); mergeCatalog(batch); changed(batch.map(item => item.slug));
  }
}

export async function loadFeaturedStories(guard: Guard, signal?: AbortSignal, changed: CatalogChanged = () => {}): Promise<string[]> {
  const provider = getProvider("asura");
  const featured = await provider.featured?.(requestContext("asura", guard, signal)) ?? [];
  throwIfAborted(signal);
  const stored = catalogMetadata();
  const items = featured.map((item, index) => {
    const previous = stored.find(value => provider.matches(value, item));
    return { ...(previous ?? item), cover: previous?.cover || item.cover, featuredRank: index + 1 };
  });
  if (items.length) {
    const ids = new Set(items.map(item => item.slug));
    const updates = [...stored.filter(item => item.featuredRank && !ids.has(item.slug)).map(item => ({ ...item, featuredRank: undefined })), ...items];
    mergeCatalog(updates);
    changed(updates.map(item => item.slug));
  }
  return items.map(item => item.slug);
}

export async function cacheFeaturedCovers(ids: string[], guard: Guard, signal?: AbortSignal, changed: CatalogChanged = () => {}) {
  const stored = new Map(catalogMetadata().map(item => [item.slug, item]));
  for (let i = 0; i < ids.length; i += 3) {
    await yieldToForeground(signal);
    const batch = await Promise.all(ids.slice(i, i + 3).map(async id => {
      const item = stored.get(id);
      if (!item || item.localCover) return undefined;
      try {
        const localCover = await cacheStoryCover(item, guard, signal);
        return localCover ? { ...item, localCover } : undefined;
      } catch (error) { if (error instanceof NetworkPaused) throw error; return undefined; }
    }));
    throwIfAborted(signal);
    const covered = batch.filter((item): item is NonNullable<typeof item> => Boolean(item));
    if (covered.length) { mergeCatalog(covered); changed(covered.map(item => item.slug)); }
  }
}

export async function enrichCatalogIds(ids: string[], guard: Guard, signal?: AbortSignal, changed: CatalogChanged = () => {}) {
  await yieldToForeground(signal);
  const stored = new Map(catalogMetadata().map(item => [item.slug, item]));
  await enrichDiscovery(ids.map(id => stored.get(id)).filter((item): item is Series => Boolean(item)), guard, signal, changed);
}

export type { BrowseOptions, BrowseCursor } from "./providers/types";
export const FIRST_PAGE: BrowseCursor = {};

export async function browseCatalog(options: BrowseOptions, cursor: BrowseCursor, guard: Guard, signal?: AbortSignal, changed: CatalogChanged = () => {}, enrich = true): Promise<{ ids: string[]; cursor: BrowseCursor; hasMore: boolean }> {
  const provider = getProvider(options.source), info = providerInfo(provider.id);
  const language = info.languages?.find(([id]) => id === options.language)?.[0] || info.languages?.[0]?.[0];
  const collection = info.collections?.find(([id]) => id === options.collection)?.[0] || info.collections?.[0]?.[0];
  const mode = info.formats.length === 1 ? info.formats[0] === "novel" ? "novels" : "comics" : options.mode;
  if (cursor.source && cursor.source !== provider.id) throw new Error("Discovery cursor belongs to a different provider. Refresh to restart.");
  let page;
  try { page = await provider.browse({ ...options, language, collection, mode }, cursor.state, requestContext(provider.id, guard, signal)); }
  catch (error) { throwIfAborted(signal); if (!(error instanceof NetworkPaused) && error instanceof ProviderError && error.code === "parser") recordSourceHealth(provider.id, "parser", "Website opened, but no catalog entries were recognized. Source parser may need updating."); throw error; }
  const stored = catalogMetadata(), updates: Series[] = [], selected: Series[] = [];
  if (page.resetSourceRanks) for (const item of stored) if (page.resetSourceRanks(item)) updates.push({ ...item, sourceRank: undefined });
  for (const fresh of page.items) {
    const item = provider.merge(fresh, stored.find(previous => provider.matches(previous, fresh)));
    if (enrich && providerInfo(provider.id).rankOrder === "period") {
      try { item.localCover = await cacheCover(item, guard, signal); }
      catch (error) { throwIfAborted(signal); if (error instanceof NetworkPaused) throw error; }
    }
    selected.push(item); updates.push(item);
  }
  throwIfAborted(signal);
  if (updates.length) { mergeCatalog(updates, page.rankings); changed(updates.map(item => item.slug)); }
  if (enrich) await enrichDiscovery(providerInfo(provider.id).rankOrder === "period" ? selected.filter(item => !item.summary || !item.cover || !item.rating) : selected, guard, signal, changed);
  return { ids: selected.map(item => item.slug), cursor: { source: provider.id, state: page.cursor }, hasMore: page.hasMore };
}

export async function repairSavedPanel(series: Series, chapter: string, page: number, guard: Guard, signal?: AbortSignal): Promise<void> {
  if (!Number.isInteger(page) || page < 0 || kindOf(series) === "novel") throw new Error("Invalid panel.");
  const fresh = await refreshSeries(series, guard, signal);
  if (!fresh.chapterIds?.includes(chapter)) throw new Error("This chapter is no longer publicly available. Existing saved pages remain readable.");
  const chapterUrl = fresh.chapterUrls?.[chapter];
  if (!chapterUrl) throw new Error("Provider did not return a public chapter address.");
  const content = await chapterContent(fresh, { id: chapter, url: chapterUrl }, guard, signal);
  if (content.kind !== "images") throw new Error("Invalid panel.");
  const images = content.assets.map(asset => asset.url);
  const folder = chapterDirectory(series.slug, chapter), marker = new File(folder, ".complete");
  const manifest = JSON.parse(marker.textSync());
  if (manifest.quality !== 2 || JSON.stringify(manifest.urls) !== JSON.stringify(images) || !images[page]) throw new Error("The provider changed this chapter. Re-download it from the series page.");
  const target = panelFile(folder, images[page], page);
  await savePanel(target, new File(folder, `.original-${page + 1}`), content.assets[page], guard, signal);
  if (!Array.isArray(manifest.hashes)) manifest.hashes = [];
  manifest.hashes[page] = target.md5;
  marker.write(JSON.stringify(manifest));
  mergeCatalog([fresh]);
}

type DownloadOptions = {
  signal?: AbortSignal;
  planned?: string[];
  onPlan?: (chapters: string[]) => void;
  onChapterSaved?: () => void;
  onReadable?: () => void;
  onNativeHandoff?: () => void;
  automaticRelease?: boolean;
  transfer?: "inline" | "native-handoff";
  // Only for callers that fetched and saved this chapter list in the same scan.
  useFreshChapterList?: boolean;
};

export async function downloadChapters(
  series: Series, selector: string, onProgress: (message: string, fraction: number) => void, guard: Guard,
  { signal, planned, onPlan, onChapterSaved = () => {}, onReadable, automaticRelease = false, transfer = "native-handoff", onNativeHandoff, useFreshChapterList = false }: DownloadOptions = {},
): Promise<void> {
  onProgress("Saving story details…", 0);
  const reuseList = useFreshChapterList && chapterListCached(series);
  const fresh = reuseList ? series : await refreshSeries(series, guard, signal);
  throwIfAborted(signal);
  if (!reuseList) mergeCatalog([fresh]);
  const novel = kindOf(series) === "novel";
  const available = (fresh.chapterIds || []).map(id => {
    const url = fresh.chapterUrls?.[id];
    if (!url) throw new Error("Provider did not return a public chapter address.");
    return { id, url };
  });
  const plannedIds = planned ? new Set(planned) : undefined;
  const chapters = plannedIds ? available.filter(chapter => plannedIds.has(chapter.id)) : selectChapters(available, selector);
  if (planned && chapters.length !== planned.length) throw new Error("Some queued chapters are no longer available. Cancel this job and choose chapters again.");
  if (!chapters.length) throw new Error("No chapters match that selection");
  const chapterIds = chapters.map(chapter => chapter.id);
  onPlan?.(chapterIds);
  const native = transfer === "inline" ? null : backgroundTransfers;
  const batch: NativeChapter[] = [];
  const prepared = () => onProgress(`Preparing chapters · ${batch.length}/${chapters.length} prepared`, 0);
  if (native) prepared();
  for (const [chapterIndex, chapter] of chapters.entries()) {
    throwIfAborted(signal);
    const folder = chapterDirectory(series.slug, chapter.id);
    if (native || novel) folder.create({ idempotent: true, intermediates: true });
    const marker = new File(folder, ".complete");
    if (novel) {
      const textFile = new File(folder, "text.json");
      const intact = chapterIntact(series.slug, chapter.id);
      if (native) {
        const data = intact ? novelChapter(series.slug, chapter.id)! : await novelContent(fresh, chapter, guard, signal);
        batch.push({ id: chapter.id, marker: marker.uri, files: [], text: JSON.stringify(data), textTarget: textFile.uri });
        prepared();
        continue;
      }
      if (!intact) {
        if (marker.exists) marker.delete();
        const data = await novelContent(fresh, chapter, guard, signal);
        throwIfAborted(signal);
        const temporary = new File(folder, "text.json.part");
        temporary.write(JSON.stringify(data));
        if (textFile.exists) textFile.delete();
        temporary.move(textFile);
        marker.write(JSON.stringify({ kind: "novel", hash: textFile.md5 }));
      }
      onProgress(`Chapter ${chapter.id} saved`, (chapterIndex + 1) / chapters.length);
      if (chapterIndex === 0) onReadable?.();
      onChapterSaved();
      await new Promise(resolve => setTimeout(resolve, 100));
      continue;
    }
    const content = await chapterContent(fresh, chapter, guard, signal);
    if (content.kind !== "images") throw new Error("Expected comic panels.");
    const images = content.assets.map(asset => asset.url);
    if (!images.length) throw new Error(`No public images found for chapter ${chapter.id}`);
    if (!native) folder.create({ idempotent: true, intermediates: true });
    // The native writer publishes this after it owns the plan. Older bridges still need it here.
    if (!native?.validPanel) new File(folder, ".panels.json").write(JSON.stringify({ urls: images }));
    let saved: { quality?: number; urls?: string[]; hashes?: string[] } = {};
    try { saved = JSON.parse(marker.textSync()) ?? {}; } catch { /* legacy chapter */ }
    if (native) {
      const files = content.assets.map(({ url, referer, agent }, page) => ({
        url, referer, agent, target: panelFile(folder, url, page).uri, original: new File(folder, `.original-${page + 1}`).uri,
        hash: saved.urls?.[page] === url ? saved.hashes?.[page] : undefined,
      }));
      batch.push({ id: chapter.id, marker: marker.uri, files });
      prepared();
      continue;
    }
    const current = saved.quality === 2 && JSON.stringify(saved.urls) === JSON.stringify(images);
    if (marker.exists && (!current || !chapterIntact(series.slug, chapter.id))) marker.delete();
    for (let page = 0; page < images.length; page++) {
      throwIfAborted(signal);
      const target = panelFile(folder, images[page], page);
      const pageMarker = new File(folder, `.original-${page + 1}`);
      let original = current;
      try { original ||= pageMarker.textSync() === images[page]; } catch { /* page has not finished downloading */ }
      const hash = saved.hashes?.[page];
      const needsDownload = !original || !target.exists || !target.size || (!current && !validSavedPanel(target)) || (hash && target.md5 !== hash);
      if (needsDownload) await savePanel(target, pageMarker, content.assets[page], guard, signal, `Page ${page + 1} failed`);
      if (chapterIndex === 0 && page === 0) onReadable?.();
      if (needsDownload) await new Promise(resolve => setTimeout(resolve, 150));
      onProgress(`Chapter ${chapter.id} · ${page + 1}/${images.length} pages`, (chapterIndex + (page + 1) / images.length) / chapters.length);
    }
    throwIfAborted(signal);
    marker.write(JSON.stringify({ quality: 2, urls: images, hashes: images.map((url, page) => panelFile(folder, url, page).md5) }));
    onChapterSaved();
  }
  if (native) {
    await guard(); throwIfAborted(signal);
    const settings = loadPreferences();
    const policy = settings.mobileData;
    const allowMetered = !automaticRelease && (policy === "allow" || (policy === "ask" && guard.allowsMetered?.() === true));
    const backgroundJob = automaticRelease && !onNativeHandoff ? {
      series: fresh, selection: chapterIds.join(","), chapters: chapterIds,
      native: true, autoBookmark: true, status: "waiting" as const, progress: 0,
      message: "Android queued new releases · Wi-Fi only",
    } : undefined;
    if (backgroundJob && !native.patchQueue && !patchDownloads({ add: backgroundJob })) return;
    onNativeHandoff?.();
    await native.enqueue(JSON.stringify({
      id: series.slug, title: series.title, chapters: batch, allowMetered,
      automatic: automaticRelease,
      limitBytes: automaticRelease ? settings.autoDownloadLimitMB * 1024 ** 2 : 0,
      backgroundJob: native.patchQueue ? backgroundJob : undefined,
    }));
    return;
  }
  throwIfAborted(signal);
}
