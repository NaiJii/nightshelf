import { downloadDetail, queuedChapters } from "../../lib/download-display";
import { Pressable } from "../../components/pressable";
import { ExpandableSummary } from "../../components/expandable-summary";
import { useActionSheet } from "../../components/action-sheet";
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, RefreshControl, ScrollView, Text, TextInput, View } from "react-native";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { useDownloads, useShelf } from "../../lib/app-state";
import { Chip, color, Cover, DownloadBadge, DownloadIndicator, Icon, ui } from "../../components/ui";
import { PublicationStatus } from "../../components/story-row";
import { useDownloadDrawer } from "../../components/download-drawer-context";
import { chapterProgress, chapterList, chapterListCached, kindOf, nextUnread, sourceOf, formatRating, resumeTarget } from "../../lib/parser";
import { unreadReleases } from "../../lib/release-policy";
import { chapterIntact, chapterReadState, readingHistory } from "../../lib/storage";
import { estimateDownload, formatBytes, freeBytes } from "../../lib/library-tools";
import { useSourceRetry } from "../../components/use-source-retry";
import { providerInfo } from "../../lib/provider-info";
import { needsVerification } from "../../lib/provider-errors";
import { useReaderNavigation } from "../../components/use-reader-navigation";
import { unavailableChapter, unreadFromHere, readingActionLabel } from "../../lib/reading-ux";
import { ReadingListAction, ReleaseActions } from "../../components/story-options";

function useDownloadEstimate(slug: string, count: number, novel: boolean, sampleIds: string) {
  return useMemo(() => estimateDownload(slug, count, novel, sampleIds ? sampleIds.split(",") : []), [slug, count, novel, sampleIds]);
}
function DownloadStatus({ slug, showControls }: { slug: string; showControls: () => void }) {
  const job = useDownloads().find(value => value.series.slug === slug);
  return job ? <Pressable accessibilityLabel="Show download controls" onPress={showControls} style={[ui.row, { padding: 14, borderTopWidth: 1, borderColor: color.line }]}><Icon name="download-outline" tint={color.lilac} size={18} /><Text numberOfLines={1} style={[ui.muted, { flex: 1 }]}>{downloadDetail(job)}</Text><Icon name="chevron-up" size={17} tint={color.lilac}/></Pressable> : null;
}

export default function SeriesDetails() {
  const showSheet = useActionSheet();
  const showDownloads = useDownloadDrawer();
  const { slug, filter: initialFilter, chapters: showChapters } = useLocalSearchParams<{ slug: string; filter?: string; chapters?: string }>();
  const { catalog, startDownload, loadDetails, cancelDetails, detailsLoading, detailsErrors, notice, dismissNotice, read, updates, setReadStatus, removeDownloads, deleting, connection } = useShelf();
  const downloads = useDownloads(true);
  const routeFilter = initialFilter === "downloaded" ? "saved" : initialFilter === "unread" || initialFilter === "new" ? initialFilter : "all";
  const routeKey = `${slug}:${routeFilter}`;
  const [filterRoute, setFilterRoute] = useState(routeKey);
  const [filter, setFilter] = useState(routeFilter);
  const [query, setQuery] = useState("");
  const [newest, setNewest] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
  if (filterRoute !== routeKey) {
    setFilterRoute(routeKey);
    setFilter(routeFilter);
    setQuery("");
    setSelected([]);
  }
  const [jumpOpen, setJumpOpen] = useState(false);
  const [jumpValue, setJumpValue] = useState("");
  const [jumpMessage, setJumpMessage] = useState("");
  const [jumpTarget, setJumpTarget] = useState("");
  const jumpAttempts = useRef(0);
  const jumpRequest = useRef("");
  const visibleIds = useRef<string[]>([]);
  const jumpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(()=>()=>{if(jumpTimer.current)clearTimeout(jumpTimer.current);},[]);
  const [history, setHistory] = useState(readingHistory);
  const listRef = useRef<FlatList<string>>(null);
  const chapterShortcut = useRef(showChapters === "1"), chapterOffset = useRef<number | null>(null);
  const chapterContentReady = useRef(false);
  function openChapterList() {
    if (chapterShortcut.current && chapterContentReady.current && chapterOffset.current !== null && listRef.current) {
      listRef.current.scrollToOffset({offset:chapterOffset.current,animated:false}); chapterShortcut.current = false;
    }
  }
  useFocusEffect(useCallback(() => { setHistory(readingHistory()); }, [setHistory]));
  useFocusEffect(useCallback(() => { void loadDetails(slug); return () => cancelDetails(slug); }, [loadDetails, cancelDetails, slug]));
  const item = catalog.find(value => value.slug === slug);
  const readNow = useReaderNavigation(slug, item?.title);
  const verifyDetails = useSourceRetry(() => { void loadDetails(slug, true); }, item ? sourceOf(item) : undefined);
  const { owned, ownedSet, savedRead, all, listed, locked, available } = useMemo(() => {
    const owned = item?.localChapters || [];
    const ownedSet = new Set(owned);
    const all = chapterList(item?.chapterIds, owned);
    return {
      owned, ownedSet, all,
      savedRead: owned.filter(id => read[slug]?.[id]),
      listed: chapterList([...(item?.chapterIds || []), ...(item?.lockedChapterIds || [])], owned),
      locked: new Set((item?.lockedChapterIds || []).filter(id => !ownedSet.has(id))),
      available: new Set(all),
    };
  }, [item, read, slug]);
  const chosen = selected.filter(id => available.has(id));
  const missing = chosen.filter(id => !ownedSet.has(id));
  const sampleIds = owned.slice(-5).join(",");
  const novel = Boolean(item && kindOf(item) === "novel");
  const missingCount = missing.length;
  const estimate = useDownloadEstimate(slug, missingCount, novel, sampleIds);
  const ledger = useMemo(() => read[slug] || {}, [read, slug]);
  const searchTerm = useDeferredValue(query);
  const newChapters = useMemo(() => new Set(unreadReleases(updates?.[slug], ledger, item?.chapterIds)), [updates, slug, ledger, item?.chapterIds]);
  const visible = useMemo(() => {
    const chapters = chapterList(listed, owned, ledger, filter, searchTerm, newest, item?.chapterTitles);
    return filter === "new" ? chapters.filter(id => newChapters.has(id)) : chapters;
  }, [listed, owned, ledger, filter, searchTerm, newest, item?.chapterTitles, newChapters]);
  const unread = useMemo(() => chapterList(item?.chapterIds, owned, ledger, "unread", "", false), [item?.chapterIds, owned, ledger]);
  useLayoutEffect(()=>{ visibleIds.current = visible; },[visible]);
  if (!item) return <SafeAreaView style={ui.safe}><Pressable onPress={() => router.back()}><Text style={ui.empty}>Back · story unavailable</Text></Pressable></SafeAreaView>;
  const rating = formatRating(item.rating);
  const fullList = chapterListCached(item);
  const loadingChapters = detailsLoading.includes(slug);
  const chapterError = detailsErrors?.[slug];
  const emptyMessage = filter === "new" && !newChapters.size ? "No new unread chapters."
    : all.length ? "No chapters match these filters."
    : sourceOf(item) === "webtoon" && item.detailsCached ? "No public episodes. Restricted episodes require WEBTOON."
    : "No chapters loaded. Pull to refresh.";
  const savedSelection = chosen.filter(id => ownedSet.has(id));
  const chosenSet = new Set(chosen);
  const job = downloads.find(value => value.series.slug === slug);
  const pendingChapters = new Set(job ? queuedChapters(job) : []);
  const blocked = deleting;
  const ascendingSaved = chapterList([], owned, {}, "all", "", false);
  const continuation = nextUnread(ascendingSaved, history[slug], ledger);
  const firstSaved = resumeTarget(item, history[slug], ledger) || nextUnread(chapterList(item.chapterIds, owned, {}, "all", "", false), undefined, ledger) || continuation || ascendingSaved[0];
  const continueLabel = firstSaved ? readingActionLabel(firstSaved, ownedSet.has(firstSaved), chapterProgress(history[slug], firstSaved), Boolean(ledger[firstSaved])) : "";
  const offline = ["Offline", "No internet"].includes(connection?.label || "");
  function setChapterReading(ids: string[], value: boolean) {
    const nextHistory = setReadStatus(slug, ids, value);
    if (nextHistory) setHistory(nextHistory);
  }
  function explain(chapter: string) {
    const failed = job?.status === "error" && pendingChapters.has(chapter);
    const message = unavailableChapter({ locked: locked.has(chapter), offline: !ownedSet.has(chapter) && offline, damaged: ownedSet.has(chapter) && !chapterIntact(slug, chapter), failed: !ownedSet.has(chapter) && failed });
    if (!message) return false;
    showSheet(locked.has(chapter) ? "Provider access required" : offline ? "Internet required" : "Chapter not ready", message, [
      { text: "Close", style: "cancel" },
      ...(!offline && !locked.has(chapter) ? [{ text: "Read now", onPress: () => readNow.go(chapter) }] : []),
    ]);
    return true;
  }
  function withFullList(action: () => void) {
    if (!fullList) { showSheet("Chapter list incomplete", "Refresh the full chapter list first.", [{text:"Close",style:"cancel"},{text:"Refresh chapters",onPress:()=>void loadDetails(slug,true)}]); return; }
    action();
  }
  function chapterActions(chapter: string) {
    if (locked.has(chapter)) { explain(chapter); return; }
    showSheet(item?.chapterTitles?.[chapter] || `Chapter ${chapter}`, undefined, [
      { text: "Read now", onPress: () => { if (!explain(chapter)) readNow.go(chapter); } },
      { text: "Read from here", onPress: () => {
        if (!fullList) { showSheet("Chapter list incomplete", "Refresh the full chapter list before selecting everything from here.", [{ text: "Close", style: "cancel" }, { text: "Refresh chapters", onPress: () => void loadDetails(slug, true) }]); return; }
        const ids = unreadFromHere(chapterList(item?.chapterIds, owned, {}, "all", "", false), chapter, read[slug] || {});
        setSelected(ids); setFilter("all"); setQuery("");
      } },
      { text: "Select from here", onPress: () => withFullList(() => { const ids = chapterList(item?.chapterIds, owned, {}, "all", "", false); setSelected(ids.slice(ids.indexOf(chapter))); setFilter("all"); setQuery(""); }) },
      { text: "Mark previous chapters read", onPress: () => withFullList(() => { const ids = chapterList(item?.chapterIds, owned, {}, "all", "", false); mark(ids.slice(0, ids.indexOf(chapter))); }) },
      ...(selected.length ? [{ text: "Select range to here", onPress: () => withFullList(() => { const ids = chapterList(item?.chapterIds, owned, {}, "all", "", false); const a = ids.indexOf(selected[0]), b = ids.indexOf(chapter); if(a>=0 && b>=0) setSelected(ids.slice(Math.min(a,b),Math.max(a,b)+1)); }) }] : []),
      { text: ledger[chapter] ? "Mark unread" : "Mark read", onPress: () => setChapterReading([chapter], !ledger[chapter]) },
      { text: "Cancel", style: "cancel" },
    ]);
  }
  function toggle(chapter: string) { if (explain(chapter)) return; setSelected(current => current.includes(chapter) ? current.filter(id => id !== chapter) : [...current, chapter]); }
  function scrollToJump() { const index=visibleIds.current.indexOf(jumpRequest.current); if(index>=0)listRef.current?.scrollToIndex({index,animated:true,viewPosition:0.2}); }
  function jump() {
    const number = jumpValue.trim();
    const target = /^\d+(?:\.\d+)?$/.test(number) ? listed.find(id=>Number(id)===Number(number)) : undefined;
    if (!target) { setJumpMessage("Chapter not loaded. Check the number or refresh the list."); return; }
    setFilter("all"); setQuery(""); setJumpTarget(target); setJumpOpen(false); setJumpMessage(""); jumpAttempts.current=0; jumpRequest.current=target;
    if (jumpTimer.current) clearTimeout(jumpTimer.current);
    jumpTimer.current=setTimeout(scrollToJump,0);
  }
  function mark(ids: string[]) {
    if (!ids.length) return;
    showSheet("Reading status", `${ids.length} chapter${ids.length === 1 ? "" : "s"}`, [
      { text: "Cancel", style: "cancel" },
      { text: "Mark read", onPress: () => { setChapterReading(ids, true); setSelected([]); } },
      { text: "Mark unread", onPress: () => { setChapterReading(ids, false); setSelected([]); } },
    ]);
  }
  function erase(ids: string[], everything = false) {
    if (!item) return;
    showSheet(everything ? "Delete all saved chapters?" : `Delete ${ids.length} saved chapters?`, "Reading history and bookmarks will stay. You can download the chapters again.", [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: () => { void removeDownloads(item, ids, everything).then(ok => { if (ok) setSelected([]); }); } },
    ]);
  }
  function download() {
    if (!item || !missing.length) return;
    if (job) { showSheet("Download already listed", "Resume or cancel this story’s existing download using the controls above the chapter list before starting another selection."); return; }
    const run = () => { if (startDownload(item, missing.join(","))) setSelected([]); };
    if (missing.length > 20) showSheet(`Download ${missing.length} chapters?`, `Estimated ${formatBytes(estimate.bytes)} · ${formatBytes(freeBytes())} free. Downloads continue in the background.`, [{ text: "Cancel", style: "cancel" }, { text: "Download", onPress: run }]); else run();
  }
  return <SafeAreaView style={ui.safe} edges={["top", "bottom"]}>
    <View style={[ui.row, { paddingHorizontal: 10, borderBottomWidth: 1, borderColor: color.line }]}><Pressable accessibilityLabel="Back" onPress={() => router.back()} style={{ padding: 12 }}><Icon name="arrow-back" /></Pressable><Text numberOfLines={1} style={[ui.text, { flex: 1, fontWeight: "700" }]}>{item.title}</Text><DownloadIndicator/></View>
    <FlatList keyboardDismissMode="on-drag" ref={listRef} onContentSizeChange={() => { chapterContentReady.current = true; openChapterList(); }} onScrollBeginDrag={() => { chapterShortcut.current = false; }} onScrollToIndexFailed={info=>{
      if(visibleIds.current.indexOf(jumpRequest.current)!==info.index)return;
      if(jumpAttempts.current++>=3){setJumpMessage("Could not scroll to this chapter. Use Find a chapter to narrow the list.");return;}
      listRef.current?.scrollToOffset({offset:Math.max(0,info.averageItemLength*info.index),animated:false});
      jumpTimer.current=setTimeout(scrollToJump,150);
    }} data={visible} keyExtractor={id => id} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 24 }} refreshControl={<RefreshControl refreshing={detailsLoading.includes(slug)} onRefresh={() => void loadDetails(slug, true)} tintColor={color.lilac} colors={[color.purple]} />}
      ListHeaderComponent={<View>
        <View style={[ui.row, { marginTop: 24, alignItems: "flex-start" }]}><Cover item={item} style={{ width: 115, height: 165, borderRadius: 17 }} /><DownloadBadge slug={slug}/><View style={{ flex: 1 }}><Text style={[ui.title, { fontSize: 25 }]}>{item.title}</Text><Text style={[ui.muted, { marginTop: 12 }]}>{item.type} · {item.chapterCount} chapters</Text><Text style={{ color: color.lilac, marginTop: 12, fontWeight: "800" }}>{rating ? `★ ${rating} · ` : ""}{item.bookmarks ? `${item.bookmarks} ${providerInfo(sourceOf(item)).audienceNoun}` : ""}</Text></View></View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 7, paddingVertical: 10 }}>{item.genres?.map(tag => <View key={tag} style={[ui.chip, { minHeight: 30, paddingHorizontal: 10 }]}><Text style={{ color: color.muted, fontSize: 11 }}>{tag}</Text></View>)}</ScrollView>
        <PublicationStatus item={item} /><View style={[ui.row, { gap: 0, marginTop: 6, borderBottomWidth: 1, borderColor: color.line }]}><ReadingListAction item={item} iconsOnly /><ReleaseActions item={item} /></View>
        {notice ? <Pressable onPress={dismissNotice} style={{ paddingVertical: 12 }}><Text style={ui.muted}>{notice} · Dismiss</Text></Pressable> : null}
        {providerInfo(sourceOf(item)).verification && needsVerification(chapterError || notice) && <Pressable onPress={verifyDetails} style={{ paddingVertical: 12 }}><Text style={{ color: color.lilac }}>Verify and retry</Text></Pressable>}
        <ExpandableSummary key={`${slug}/${item.summary}`} text={item.summary || (detailsLoading.includes(slug) ? "Loading summary…" : "No summary available.")} />
        {firstSaved && <Pressable onPress={() => readNow.go(firstSaved)} accessibilityLabel={continueLabel} style={[ui.primary, { marginTop: 18 }]}><Text style={ui.primaryText}>{continueLabel}</Text></Pressable>}
        <View onLayout={event => { chapterOffset.current = event.nativeEvent.layout.y; openChapterList(); }} style={[ui.row, { marginTop: 18, justifyContent: "space-between" }]}><Pressable accessibilityLabel="Jump to chapter number" accessibilityState={{expanded:jumpOpen}} onPress={()=>setJumpOpen(value=>!value)} style={[ui.row,{gap:7,paddingVertical:12}]}><Text style={ui.title}>Chapters</Text><Icon name="keypad-outline" size={17} tint={color.lilac}/></Pressable><Pressable accessibilityLabel="Chapter actions" onPress={() => showSheet("Chapter actions", undefined, [{ text: "Cancel", style: "cancel" }, { text: "Mark all read / unread", onPress: () => mark(all) }, ...(savedRead.length ? [{ text: `Delete read chapters (${savedRead.length})`, style: "destructive" as const, onPress: () => { erase(savedRead); } }] : []), ...(item.hasLocalFiles ? [{ text: "Delete all saved files", style: "destructive" as const, onPress: () => { erase([], true); } }] : [])])} style={{ padding: 12 }}><Icon name="ellipsis-horizontal" /></Pressable></View>
        {jumpOpen && <View style={[ui.row,{gap:8,marginBottom:10}]}><TextInput accessibilityLabel="Chapter number" value={jumpValue} onChangeText={setJumpValue} keyboardType="decimal-pad" returnKeyType="go" onSubmitEditing={jump} placeholder="125 or 125.5" placeholderTextColor={color.muted} style={{flex:1,padding:14,color:color.text,backgroundColor:color.surface,borderRadius:12}}/><Pressable accessibilityLabel="Go to chapter" onPress={jump} style={ui.chip}><Icon name="arrow-forward" tint={color.lilac}/></Pressable></View>}
        {jumpMessage ? <Text accessibilityLiveRegion="polite" style={ui.muted}>{jumpMessage}</Text>:null}
        {locked.size>0 && <View style={[ui.row,{gap:6,paddingVertical:8}]}><Icon name="lock-closed-outline" size={13} tint={color.muted}/><Text style={[ui.muted,{fontSize:11}]}>{locked.size} restricted by the provider</Text></View>}
        {connection && ["Offline","No internet"].includes(connection.label) && <Text style={[ui.muted,{fontSize:11,paddingVertical:8}]}>Offline · saved chapters are readable. Downloads need internet.</Text>}
        <Text style={[ui.muted, { fontSize: 12 }]}>{owned.length} saved · {all.filter(id => ledger[id]).length} read · {all.length} {fullList ? "available" : "loaded"}</Text>
        {loadingChapters && <View accessibilityLiveRegion="polite" style={[ui.row, { paddingVertical: 12 }]}><ActivityIndicator size="small" color={color.lilac} /><Text style={ui.muted}>{fullList ? "Refreshing chapters…" : "Loading chapters…"}</Text></View>}
        {chapterError && !loadingChapters && <View accessibilityLiveRegion="polite" style={{ paddingVertical: 12 }}><Text style={{ color: "#f08080", fontSize: 12 }}>{chapterError}</Text><Pressable accessibilityLabel="Retry loading chapters" onPress={() => void loadDetails(slug, true)} style={{ minHeight: 44, justifyContent: "center", alignSelf: "flex-start" }}><Text style={{ color: color.lilac, fontWeight: "700" }}>Retry chapters</Text></Pressable></View>}
        <TextInput accessibilityLabel="Search chapters" placeholder="Find a chapter…" placeholderTextColor={color.muted} value={query} onChangeText={setQuery} style={{ color: color.text, padding: 14, borderRadius: 12, backgroundColor: color.surface, marginTop: 14 }} />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 7, marginVertical: 12 }}>{[["all", "All"], ["unread", "Unread"], ["saved", "Saved"], ...(newChapters.size || filter === "new" ? [["new", "New"]] : [])].map(([key, label]) => <Chip key={key} text={label} active={filter === key} onPress={() => setFilter(key)} />)}<Pressable accessibilityLabel={`Chapter order: ${newest ? "newest first" : "oldest first"}. Tap to reverse.`} onPress={() => setNewest(value => !value)} style={[ui.chip, ui.row]}><Icon name="swap-vertical-outline" size={16} tint={color.lilac} /><Text style={{ color: color.lilac, fontSize: 12, fontWeight: "700" }}>{newest ? "Newest" : "Oldest"}</Text></Pressable></View>
        <View style={[ui.row, { flexWrap: "wrap", paddingBottom: 12 }]}><Pressable disabled={deleting || !all.length || !fullList} onPress={() => setSelected(current => [...new Set([...current, ...all.filter(id=>!locked.has(id))])])} style={{ paddingVertical: 10 }}><Text style={{ color: color.lilac }}>Select all ({all.length})</Text></Pressable><Pressable accessibilityLabel={`Select all ${unread.length} unread chapters`} accessibilityHint="Includes saved chapters. Download saves only missing chapters." disabled={deleting || !fullList || !unread.length} onPress={() => { setSelected(unread); setFilter("unread"); setQuery(""); }} style={{ minHeight: 44, justifyContent: "center", opacity: deleting || !fullList || !unread.length ? 0.4 : 1 }}><Text style={{ color: color.lilac }}>Select all unread ({unread.length})</Text></Pressable></View>
      </View>}
      ListEmptyComponent={loadingChapters || chapterError ? null : <View style={{ paddingVertical: 28 }}><Text style={ui.muted}>{emptyMessage}</Text></View>}
      renderItem={({ item: chapter }) => {
        const isSaved = ownedSet.has(chapter), isRead = Boolean(ledger[chapter]), checked = chosenSet.has(chapter);
        const status = pendingChapters.has(chapter) ? job?.status : undefined;
        const needsControls = status === "paused" || status === "error" || status === "cancelling";
        const detail = isSaved ? "downloaded" : status === "error" ? "download needs attention" : status === "paused" ? "download paused" : status === "cancelling" ? "download stopping" : status === "waiting" ? "download waiting" : status ? "download pending" : "not downloaded";
        const openRow = () => {
          if (isSaved) { readNow.go(chapter); return; }
          if (!status) { toggle(chapter); return; }
          if (needsControls) {
            const state = chapterReadState(slug, chapter);
            if (!state.complete && !state.files.length) { showDownloads(); return; }
          }
          readNow.go(chapter);
        };
        const progress = isRead ? 1 : Math.min(0.99, chapterProgress(history[slug], chapter));
        const chapterTitle = item.chapterTitles?.[chapter] || `Chapter ${chapter}`;
        return <View style={[ui.row, { position: "relative", overflow: "hidden", gap: 3, borderBottomWidth: 1, borderColor: color.line, backgroundColor: checked || chapter===jumpTarget ? "#8b5cf626" : isSaved ? "#65cba10d" : "transparent", borderLeftWidth: 3, borderLeftColor: isSaved ? "#65cba180" : "transparent" }]}>
          <View pointerEvents="none" accessibilityRole="progressbar" accessibilityLabel={`Chapter ${chapter} reading progress`} accessibilityValue={{ min: 0, max: 100, now: Math.floor(progress * 100) }} style={{ position: "absolute", top: 0, bottom: 0, left: 0, width: `${progress * 100}%`, backgroundColor: isRead ? "#65cba118" : "#8b5cf61c" }} />
          <Pressable disabled={deleting || locked.has(chapter)} accessibilityRole="checkbox" accessibilityLabel={`Select chapter ${chapter}`} accessibilityState={{ checked }} onPress={() => toggle(chapter)} style={{ padding: 12 }}><Icon name={checked ? "checkbox" : "square-outline"} tint={checked ? color.lilac : color.muted} /></Pressable>
          <Pressable disabled={deleting} accessibilityLabel={`${chapterTitle}, ${detail}`} accessibilityHint={locked.has(chapter) ? "Provider access required" : needsControls && !isSaved ? "Read saved panels or open download controls." : isSaved || status ? "Open reader. Hold for more actions." : "Select for download. Hold for Read now or Read from here."} onPress={openRow} onLongPress={() => chapterActions(chapter)} style={{ flex: 1, paddingVertical: 16 }}><View style={[ui.row, { gap: 7 }]}>{locked.has(chapter)?<Icon name="lock-closed-outline" size={16} tint={color.muted}/>:isSaved ? <Icon name="download-outline" size={16} tint="#9de1bf" /> : null}<Text style={[ui.text, { flex: 1, fontWeight: "600", color: isSaved ? "#9de1bf" : color.text }]}>{chapterTitle}</Text></View></Pressable>
          <View style={{marginLeft:4}}>{!isSaved && <DownloadBadge slug={slug} chapter={chapter}/>}</View><Pressable accessibilityLabel={`Actions for chapter ${chapter}`} onPress={() => chapterActions(chapter)} style={{padding:10,minHeight:44,justifyContent:"center"}}><Icon name="ellipsis-vertical" size={18} tint={color.muted}/></Pressable><Pressable accessibilityRole="checkbox" accessibilityLabel={`Chapter ${chapter} read`} accessibilityState={{ checked: isRead }} onPress={() => setChapterReading([chapter], !isRead)} style={{ padding: 14 }}><Icon name={isRead ? "checkmark-circle" : "checkmark-circle-outline"} tint={isRead ? "#65cba1" : color.muted} /></Pressable>
        </View>;
      }} />
    <DownloadStatus slug={slug} showControls={showDownloads} />
    {readNow.needsVerification && <Pressable onPress={readNow.verify} style={{padding:12}}><Text style={{color:color.lilac}}>Verify and retry</Text></Pressable>}
    {readNow.status ? <Pressable accessibilityLabel={readNow.busy ? "Cancel Read now download" : "Dismiss Read now status"} onPress={readNow.busy ? readNow.cancel : readNow.clearStatus} style={[ui.row,{padding:12,borderTopWidth:1,borderColor:color.line}]}>{readNow.busy && <ActivityIndicator size="small" color={color.lilac}/>}<Text accessibilityLiveRegion="polite" style={[ui.muted,{flex:1,fontSize:12}]}>{readNow.status}</Text><Icon name="close" size={16}/></Pressable> : null}
    {chosen.length > 0 && <View style={{ paddingHorizontal: 20, paddingVertical: 10, borderTopWidth: 1, borderColor: color.line, backgroundColor: color.surface }}>
      <View style={[ui.row, { justifyContent: "space-between" }]}><Text accessibilityLiveRegion="polite" style={ui.text}>{chosen.length} selected</Text><Pressable disabled={deleting} onPress={() => setSelected([])} style={{ padding: 10 }}><Text style={{ color: color.lilac }}>Clear</Text></Pressable></View>
      {missing.length > 0 && <Text style={[ui.muted, { fontSize: 11, marginBottom: 8 }]}>About {formatBytes(estimate.bytes)} · {formatBytes(freeBytes())} free</Text>}
      <View style={[ui.row, { flexWrap: "wrap", gap: 8 }]}>{missing.length > 0 && <Pressable disabled={deleting} onPress={download} style={[ui.primary, { flexGrow: 1 }]}><Text style={ui.primaryText}>Download ({missing.length})</Text></Pressable>}<Pressable disabled={deleting} onPress={() => mark(chosen)} style={{ padding: 12 }}><Text style={{ color: color.lilac }}>Read status</Text></Pressable>{savedSelection.length > 0 && <Pressable disabled={blocked} accessibilityState={{ disabled: blocked }} onPress={() => erase(savedSelection)} style={{ padding: 12, opacity: blocked ? 0.4 : 1 }}>{deleting ? <ActivityIndicator color={color.lilac} /> : <Text style={{ color: "#f08080" }}>Delete ({savedSelection.length})</Text>}</Pressable>}</View>
    </View>}
  </SafeAreaView>;
}





