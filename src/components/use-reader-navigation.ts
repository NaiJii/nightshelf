import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { useDownloads, useShelf } from "../lib/app-state";
import { chapterReadState } from "../lib/storage";
import { queuedChapters } from "../lib/download-display";
import { useSourceRetry } from "./use-source-retry";
import { useActionSheet } from "./action-sheet";
import { needsVerification } from "../lib/provider-errors";
import { sourceOf } from "../lib/parser";

function mayRetryPrefetch(retryAt: number) {
  return retryAt > 0 && Date.now() >= retryAt;
}

type ReaderNavigation = {
  next?: string;
  afterNext?: string;
  readingChapter?: string;
  onOpen?: (chapter: string, previous: boolean) => void;
};

export function useReaderNavigation(slug: string, title?: string, { next, afterNext, readingChapter, onOpen }: ReaderNavigation = {}) {
  const { preferences, fetchReaderChapter, connection, read, catalog } = useShelf();
  const downloads = useDownloads(true);
  const canRead = (target: string) => {
    const state = chapterReadState(slug, target);
    return state.complete || state.files.length > 0 || downloads.some(job => job.series.slug === slug && ["queued", "downloading", "waiting"].includes(job.status) && queuedChapters(job).includes(target));
  };
  const showSheet = useActionSheet();
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [verification, setVerification] = useState<{ target: string; automatic: boolean; previous: boolean } | null>(null);
  const active = useRef(false), navigating = useRef(false);
  const generation = useRef(0);
  const request = useRef<{ chapter: string; automatic: boolean; controller: AbortController; promise: Promise<void> } | null>(null);
  const attempted = useRef("");
  const retryPrefetchAt = useRef(0);
  useEffect(() => {
    if (retryPrefetchAt.current) { attempted.current = ""; retryPrefetchAt.current = 0; }
  }, [connection?.label]);
  const ahead = useRef([next, afterNext]);
  useEffect(() => { ahead.current = [next, afterNext]; }, [next, afterNext]);
  useFocusEffect(useCallback(() => {
    active.current = true;
    generation.current++;
    if (!navigating.current) setBusy(false);
    if (retryPrefetchAt.current) { attempted.current = ""; retryPrefetchAt.current = 0; }
    const subscription = AppState.addEventListener("change", state => {
      if (state !== "active") {
        generation.current++;
        if (navigating.current) setStatus("Download paused · tap the chapter to retry.");
        navigating.current = false; setBusy(false); request.current?.controller.abort();
      }
      else if (retryPrefetchAt.current) { attempted.current = ""; retryPrefetchAt.current = 0; }
    });
    return () => { generation.current++; active.current = false; navigating.current = false; setBusy(false); request.current?.controller.abort(); subscription.remove(); };
  }, []));

  function fetchChapter(target: string, automatic: boolean, onReadable?: () => void) {
    if (request.current?.chapter === target && !request.current.controller.signal.aborted && (automatic || !request.current.automatic)) return request.current.promise;
    const previous = request.current;
    previous?.controller.abort();
    const controller = new AbortController();
    const version = generation.current;
    const promise = Promise.resolve(previous?.promise).catch(() => {}).then(() => {
      if (controller.signal.aborted) throw new Error("Cancelled");
      return fetchReaderChapter(slug, target, automatic, controller.signal, (message, fraction) => {
        if (request.current?.controller === controller && active.current && version === generation.current && navigating.current) { setProgress(Math.max(0,Math.min(1,fraction))); setStatus(`${message}${fraction > 0 ? ` · ${Math.round(fraction * 100)}%` : ""}`); }
      }, { onReadable: onReadable && (() => {
        if (request.current?.controller !== controller || controller.signal.aborted || version !== generation.current || !active.current || AppState.currentState !== "active") return;
        // The app-level transfer owns the rest of the download after navigation.
        request.current = null;
        onReadable();
      }) });
    }).finally(() => { if (request.current?.controller === controller) request.current = null; });
    request.current = { chapter: target, automatic, controller, promise };
    return promise;
  }

  async function open(target: string, automatic: boolean, previous: boolean, alreadyReadable = false) {
    if (!active.current || navigating.current || AppState.currentState !== "active") return;
    navigating.current = true;
    const version = generation.current;
    setVerification(null);
    setBusy(true);
    setProgress(0);
    const retry = onOpen ? "Tap next or previous to retry." : "Choose Read now to retry.";
    let opened = false;
    const present = () => {
      opened = true;
      navigating.current = false;
      setBusy(false); setStatus("");
      if (onOpen) { onOpen(target, previous); return; }
      router.push({ pathname: "/reader/[slug]/[chapter]", params: { slug, chapter: target, title, entry: read?.[slug]?.[target] ? "start" : undefined } });
    };
    try {
      if (!alreadyReadable && !canRead(target)) {
        setStatus(`Preparing chapter ${target}…`);
        // Backward entry needs the actual final panel to land at the end.
        await fetchChapter(target, automatic, automatic || previous ? undefined : present);
        if (opened || !active.current || version !== generation.current || AppState.currentState !== "active") return;
        if (!canRead(target)) throw new Error(`Chapter download is incomplete. ${retry}`);
      }
      present();
    } catch (error) {
      if (opened) return;
      if (active.current && version === generation.current && needsVerification(error)) setVerification({ target, automatic, previous });
      if (active.current && version === generation.current) setStatus(error instanceof Error && error.name !== "AbortError" ? error.message : `Download paused. ${retry}`);
    } finally {
      if (!opened && version === generation.current) { navigating.current = false; if (active.current) setBusy(false); }
    }
  }
  function go(target?: string, automatic = false, previous = false) {
    if (!target || navigating.current) return;
    if (automatic) { void open(target, true, previous); return; }
    if (story?.localChapters?.includes(target) || canRead(target)) { void open(target, false, previous, true); return; }
    if (["Offline","No internet"].includes(connection?.label)) { showSheet("Internet required","This chapter is not saved. Connect to download it; your saved chapters remain readable."); return; }
    // The connection guard supplies the cellular confirmation; avoid a second dialog.
    if (connection?.label !== "Wi-Fi" && connection?.label !== "Online") { void open(target, false, previous); return; }
    showSheet(`Download chapter ${target}?`, "Save this chapter on your phone and open it when ready. Mobile-data preferences still apply.", [
      { text: "Cancel", style: "cancel" },
      { text: "Download and read", onPress: () => { void open(target, false, previous); } },
    ]);
  }
  function prefetch(fraction: number, prepared?: (chapter: string) => void) {
    const key = `${next || ""}/${afterNext || ""}`;
    if (!preferences.readerPrefetch || fraction < 0.65 || !next || (attempted.current === key && !mayRetryPrefetch(retryPrefetchAt.current)) || request.current || navigating.current || !active.current || AppState.currentState !== "active") return;
    attempted.current = key; retryPrefetchAt.current = 0;
    const version = generation.current;
    return (async () => {
      for (const target of [next, afterNext]) {
        if (!target || !ahead.current.includes(target) || !active.current || version !== generation.current || navigating.current || AppState.currentState !== "active") break;
        if (!canRead(target)) await fetchChapter(target, true);
        if (active.current && version === generation.current) prepared?.(target);
      }
      return next;
    })().catch(() => { if (version === generation.current && attempted.current === key) retryPrefetchAt.current = Date.now() + 30000; return undefined; });
  }
  const cancel = useCallback(async () => {
    generation.current++; navigating.current = false;
    setBusy(false); setStatus(""); setVerification(null);
    const pending = request.current; pending?.controller.abort(); await pending?.promise.catch(()=>{});
  }, []);
  const story = catalog?.find(item => item.slug === slug);
  const verify = useSourceRetry(() => { if (verification) void open(verification.target, verification.automatic, verification.previous); }, story ? sourceOf(story) : undefined);
  const context = useRef(readingChapter);
  useEffect(() => {
    if (context.current === readingChapter) return;
    context.current = readingChapter;
    void cancel(); attempted.current = ""; retryPrefetchAt.current = 0;
  }, [readingChapter, cancel]);
  return { go, prefetch, status, busy, progress, cancel, verify, needsVerification: Boolean(verification), clearStatus: () => setStatus("") };
}
