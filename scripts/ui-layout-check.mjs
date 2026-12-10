import * as networkPolicy from "../src/lib/network-policy.ts";
import * as downloadDisplay from "../src/lib/download-display.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as parser from "../src/lib/parser.ts";
import * as providerInfo from "../src/lib/provider-info.ts";
import * as providerErrors from "../src/lib/provider-errors.ts";
import * as releasePolicy from "../src/lib/release-policy.ts";
import * as exploreSessions from "../src/lib/explore-session.ts";
import * as readingUx from "../src/lib/reading-ux.ts";
import * as readRetention from "../src/lib/read-retention.ts";
import * as requestControl from "../src/lib/request-control.ts";
import * as appUpdatePolicy from "../src/lib/app-update-policy.ts";
import { DownloadQueue } from "../src/lib/download-queue.ts";
import { applyDownloadPatch } from "../src/lib/download-ledger.ts";
import { refreshProgress } from "../src/lib/refresh-progress.ts";

function component(file, extraModules = {}, globals = {}, expose = []) {
  const slots = [], effects = []; let cursor = 0;
  const element = (type, props) => ({ type, props });
  const modules = {
    "react/jsx-runtime": { jsx: element, jsxs: element },
    react: {
      createContext: value => ({ Provider: "Provider", value }), useContext: context => context.value, useCallback: fn => fn,
      useMemo(fn, deps) { const at=cursor++, previous=slots[at]; if(!previous || deps.some((value,index)=>!Object.is(value,previous.deps[index]))) slots[at]={value:fn(),deps}; return slots[at].value; },
      useEffect: (callback, deps) => effects.push({callback,deps}),
      useLayoutEffect: callback=>callback(),
      useDeferredValue: value=>value,
      useState(initial) { const at = cursor++; if (!(at in slots)) slots[at] = typeof initial === "function" ? initial() : initial; return [slots[at], value => { slots[at] = typeof value === "function" ? value(slots[at]) : value; }]; },
      useRef(initial) { const at = cursor++; return slots[at] ||= { current: initial }; },
    },
    "react-native": Object.fromEntries(["Modal", "Pressable", "ScrollView", "Text", "View", "FlatList", "RefreshControl", "TextInput", "ActivityIndicator", "Switch"].map(name => [name, name])),
    "react-native-safe-area-context": { SafeAreaView: "SafeAreaView" },
    "../lib/network-policy": networkPolicy,
    "../../lib/network": {networkGuard:()=>async()=>{}},
    "./network-policy": networkPolicy,
    "./network": {NetworkPaused:class extends Error{}},
    "./request-control": requestControl,
    "./download-display": downloadDisplay,
    "./refresh-progress": { refreshProgress },
    "../lib/refresh-progress": { refreshProgress },
    "./ui": { color: {}, ui: {}, Icon: "Icon" },
    "./reader-transfers": {beginReaderTransfer:(_item,_chapter,stop)=>({stop,progress(){},finish(){}})},
    ...extraModules,
  };
  const exports = {};
  const loadComponent = (path, target, privateExports = []) => {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    const script = ts.transpileModule(source + privateExports.map(name => `\nexport { ${name} };`).join(""), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    vm.runInNewContext(script, { exports: target, AbortController, Error, setTimeout, clearTimeout, ...globals, require: name => {
      if (name === "./use-download-coordinator" && !modules[name]) {
        modules[name] = {};
        loadComponent("../src/lib/use-download-coordinator.ts", modules[name]);
      }
      if (name.endsWith("/read-retention")) return readRetention;
      if (name.endsWith("/provider-info")) return providerInfo;
      if (name.endsWith("/provider-errors")) return providerErrors;
      if (name.endsWith("/pressable") || name === "./pressable") return {Pressable:"Pressable"};
      if (name.endsWith("/download-display")) return downloadDisplay;
      assert.ok(modules[name], name);
      return modules[name];
    } });
  };
  loadComponent(file, exports, expose);
  return { exports, effects, render(name, ...args) { cursor = 0; effects.length = 0; return exports[name](...args); } };
}
function nodes(node) { return Array.isArray(node) ? node.flatMap(nodes) : node && typeof node === "object" ? [node, ...nodes(node.props?.children)] : []; }
{
  let requests = 0;
  let connection = {type:'wifi',isConnected:true,isInternetReachable:true,details:{isConnectionExpensive:false}};
  const preferences = {autoAppUpdates:true};
  const makeUpdates = () => component('../src/components/app-updates-provider.tsx', {
    'react-native': {AppState:{currentState:'active'}},
    '@react-native-community/netinfo': {fetch:async()=>connection},
    'expo-file-system': {File:class {textSync(){return JSON.stringify({checkedAt:Date.now()});} write(){}},Directory:class {},Paths:{}},
    '../lib/app-state': {useAutoAppUpdates:()=>preferences.autoAppUpdates !== false},
    '../lib/storage': {ROOT:{create(){}}},
    '../lib/network': {networkGuard:()=>async()=>{}},
    '../lib/app-updates': {installedApp:()=>({version:'2.0.9',architecture:'arm64'})},
    '../lib/app-update-policy': appUpdatePolicy,
  }, {fetch:async()=>{requests++;return {ok:true,json:async()=>[]};}});
  const updates = makeUpdates();
  const state = () => updates.render('AppUpdatesProvider',{children:null}).props.value;
  await state().check();
  assert.equal(requests,1,'fresh startup checks even when the disk cache was checked today');
  await state().check();
  assert.equal(requests,1,'repeated foreground/network events do not duplicate a successful startup check');
  const offlineUpdates = makeUpdates();
  connection = {...connection,isConnected:false};
  await offlineUpdates.render('AppUpdatesProvider',{}).props.value.check();
  assert.equal(requests,1,'offline startup stays quiet');
  connection = {...connection,isConnected:true};
  await offlineUpdates.render('AppUpdatesProvider',{}).props.value.check();
  assert.equal(requests,2,'reconnection can complete the pending startup check');
  preferences.autoAppUpdates = false;
  await makeUpdates().render('AppUpdatesProvider',{}).props.value.check();
  assert.equal(requests,2,'automatic update preference remains respected');
}
const touch=component('../src/components/pressable.tsx');
const touchHandler=()=>{};
const touchButton=touch.render('Pressable',{onPress:touchHandler,accessibilityLabel:'Bookmark',disabled:false,style:{minHeight:48}});
let stoppedPropagation=false;
assert.equal(typeof touchButton.props.onPress,'function');
touchButton.props.onPress({stopPropagation:()=>{stoppedPropagation=true;}});
assert.equal(stoppedPropagation,true,'nested icon presses cannot activate the containing row');
assert.equal(touchButton.props.pressRetentionOffset,undefined,'native press retention tolerates normal finger drift without an artificially small cancellation rectangle');
assert.equal(touchButton.props.accessibilityLabel,'Bookmark');
assert.ok(touchButton.props.android_ripple,'Android touch feedback is native and does not await storage/network work');
assert.equal(touchButton.props.style({pressed:true})[0].minHeight,48,'touch feedback preserves button sizing');
assert.equal(touchButton.props.style({pressed:true})[1].opacity,0.72);

const refreshBar = component('../src/components/refresh-bar.tsx', {
  'react-native':{Animated:{Value:class {},View:'Animated.View'}, StyleSheet:{create:styles=>styles}},
}, {setTimeout:callback=>callback()}, ['ActiveBar']);
refreshBar.render('ActiveBar',{percent:25});
refreshBar.effects[0].callback();
assert.equal(refreshBar.render('ActiveBar',{percent:75}).props.accessibilityValue.now,75);
assert.equal(refreshBar.render('ActiveBar',{}).props.accessibilityValue.now,75,'measured progress stays visible while fetched results are applied');

const homePageRequests = [], homeFocus = [], homeChecks = [];
let finishHomeRankings;
const homeStory = (slug, extras={}) => ({slug,title:slug,url:`https://asurascans.com/comics/${slug}`,status:'Ongoing',kind:'comic',updatedAt:'2026-11-23',...extras});
const homeShelf = {
  catalog:[homeStory('banner',{featuredRank:1}),homeStory('featured-next',{featuredRank:2}),homeStory('first'),homeStory('second')],
  saved:{},read:{},preferences:{source:'asura',period:'week',contentMode:'all'},refreshing:false,
  browseFeatured:async()=>[],sync:async(...args)=>homeChecks.push(args),
  browse:async (options,cursor)=>{
    homePageRequests.push({options,cursor});
    if (options.sort==='trending') {
      const rankings = {ids:[],cursor:{},hasMore:false};
      return options.refresh ? new Promise(resolve=>{finishHomeRankings=()=>resolve(rankings);}) : rankings;
    }
    if (cursor.state?.comic===20) return {ids:['first'],cursor:{state:{comic:40}},hasMore:true};
    if (cursor.state?.comic===40) return {ids:['second'],cursor:{},hasMore:false};
    return {ids:['first'],cursor:{state:{comic:20}},hasMore:true};
  },
};
const homeScreen = component('../src/app/(tabs)/index.tsx',{
  'expo-linear-gradient':{LinearGradient:'LinearGradient'},
  'expo-router':{useFocusEffect:callback=>homeFocus.push(callback)},
  '../../lib/app-state':{useShelf:()=>homeShelf},'../../lib/storage':{readingHistory:()=>({})},
  '../../lib/parser':parser,'../../lib/scraper':{FIRST_PAGE:{}},
  '../../components/ui':{ui:{},color:{},PageHeading:'PageHeading',Cover:'Cover'},
  '../../components/refresh-bar':{RefreshBar:'RefreshBar'},
  '../../components/series-card':{openSeries(){}},
  '../../components/discovery-controls':{DiscoveryControls:'DiscoveryControls',PopularPeriods:'PopularPeriods'},
  '../../components/app-update-notice':{AppUpdateNotice:'AppUpdateNotice'},
  '../../components/reading-shortcut':{ReadingShortcut:'ReadingShortcut'},
  '../../components/release-feed':{ReleaseFeed:'ReleaseFeed'},
  '../../components/story-row':{StoryRow:'StoryRow'},
});
const drawHome = () => homeScreen.render('default');
const homeFeed = screen => nodes(screen).find(node=>node.type==='FlatList' && !node.props.horizontal);
const homeProgress = screen => nodes(screen).find(node=>node.type==='RefreshBar').props.batchProgress;
const latestStories = screen => Array.from(homeFeed(screen).props.data, row=>row.slug);
drawHome(); const initialHomeFocus = homeFocus.splice(0); initialHomeFocus.forEach(effect=>effect());
await new Promise(resolve=>setTimeout(resolve,0));
let homePage = drawHome();
const homeHeader = nodes(homeFeed(homePage).props.ListHeaderComponent);
assert.ok(homeHeader.some(node=>node.props?.accessibilityLabel==='Hot today: banner'));
assert.deepEqual(homeHeader.find(node=>node.type==='FlatList' && node.props.horizontal).props.data.map(row=>row.slug),['featured-next']);
for (const heading of ['Trending comics','Trending novels','Latest updates'])
  assert.ok(homeHeader.some(node=>node.props?.children===heading));
assert.deepEqual(latestStories(homePage),['first']);
assert.ok(nodes(homeFeed(homePage).props.renderItem({item:homeFeed(homePage).props.data[0]})).some(node=>node.type==='StoryRow'));
assert.equal(homeHeader.filter(node=>node.type==='StoryRow').length,0,'Latest Updates rows are virtualized outside the header');
homeFeed(homePage).props.onEndReached(); await new Promise(resolve=>setTimeout(resolve,0));
assert.deepEqual(latestStories(drawHome()),['first']);
homeScreen.effects.at(-1).callback();
await new Promise(resolve=>setTimeout(resolve,0));
homePage = drawHome();
assert.deepEqual(latestStories(homePage),['first','second']);
assert.equal(homePageRequests.filter(request=>request.options.sort==='updated').length,3,'a page that adds no visible rows does not stall Home');
homeFeed(homePage).props.onEndReached();
assert.equal(homePageRequests.filter(request=>request.options.sort==='updated').length,3,'Home stops fetching once the provider is exhausted');
homeFeed(homePage).props.refreshControl.props.onRefresh();
homePage = drawHome();
assert.equal(homeProgress(homePage),0,'Home shows determinate progress from the start of manual refresh');
assert.deepEqual(latestStories(homePage),['first','second'],'cached rows remain visible during the request');
assert.equal(homeChecks[0][0],false,'Home asks for a manual release check');
assert.equal(homePageRequests.filter(request=>request.options.refresh).length,2,'Home refresh reloads both rankings and latest updates');
await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(homeProgress(drawHome()),75,'the bar stays determinate after chapter checks finish while rankings are pending');
finishHomeRankings();
await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(homeProgress(drawHome()),undefined);
console.log('Home feature banner, both trending sections and continuing Latest Updates passed');

const browseRequests = [], exploreChecks = [];
const exploreShelf = {
  catalog: [{slug:'first',title:'First'}], saved: {}, preferences: {source:'asura',sort:'title'},
  rememberSearch:()=>{},sync:(...args)=>exploreChecks.push(args),browse: (options, cursor, signal, manual, access) => new Promise((resolve,reject) => browseRequests.push({options,cursor,signal,manual,access,resolve,reject})),
};
let retryExplore;
const exploreModules = {
  'expo-router': {router:{}},
  '../../lib/app-state': {useDiscoveryState:()=>exploreShelf},
  '../../lib/parser': {filterDiscovery:items=>items,sortExplore:items=>items},
  '../../lib/explore-session': exploreSessions,
  '../../lib/scraper': {FIRST_PAGE:{page:1}},
  '../../lib/reading-ux': readingUx,
  '../../components/ui': {ui:{},color:{},Icon:'Icon',Chip:'Chip',PageHeading:'PageHeading'},
  '../../components/refresh-bar': {RefreshBar:'RefreshBar'},
  '../../components/series-card': {SeriesCard:'SeriesCard'},
  '../../components/use-source-retry': {useSourceRetry:retry=>{retryExplore=retry;return ()=>{};}},
  '../../components/discovery-controls': {DiscoveryControls:'DiscoveryControls',PopularPeriods:'PopularPeriods'},
};
const explore = component('../src/app/(tabs)/explore.tsx', exploreModules);
const exploreList = () => nodes(explore.render('ExploreResults',{provider:'asura-test'})).find(node=>node.type==='FlatList');
const settleExplore = async () => { await new Promise(resolve=>setTimeout(resolve,0)); const list=exploreList(); explore.effects.at(-1).callback(); return list; };
exploreList();
const stopExplore = explore.effects[1].callback();
await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(browseRequests.length,1);
let discovery = exploreList();
discovery.props.onLayout({nativeEvent:{layout:{height:600}}});
discovery.props.onContentSizeChange(400,3000);
browseRequests[0].resolve({ids:['first'],cursor:{page:2},hasMore:true});
await settleExplore();
assert.equal(browseRequests.length,1,'being far from the bottom does not fetch another page');
discovery=exploreList();
discovery.props.onScroll({nativeEvent:{contentOffset:{y:1900}}});
discovery.props.onEndReached();
discovery.props.onScroll({nativeEvent:{contentOffset:{y:1950}}});
assert.equal(browseRequests.length,2,'approaching the bottom prefetches once, despite repeated scroll/end events');
assert.equal(nodes(explore.render('ExploreResults',{provider:'asura-test'})).find(node=>node.type==='RefreshBar').props.loading,true,'pagination displays the top loading bar');
browseRequests[1].resolve({ids:[],cursor:{page:3},hasMore:true});
await settleExplore();
assert.equal(browseRequests.length,3,'pages hidden by filters keep advancing even without a content-size/end-reached event');
assert.equal(browseRequests[2].cursor.page,3);
browseRequests[2].reject(new Error('Offline'));
await settleExplore();
discovery=exploreList();
discovery.props.onEndReached();
discovery.props.onContentSizeChange(400,2900);
discovery.props.onScroll({nativeEvent:{contentOffset:{y:2100}}});
assert.equal(browseRequests.length,3,'failed pagination stops automatic requests until explicitly retried');
assert.ok(nodes(discovery.props.ListFooterComponent).find(node=>node.props?.accessibilityLabel==='Retry loading titles'));
retryExplore();
assert.equal(browseRequests.at(-1).cursor.page,browseRequests[2].cursor.page,'verification recovery retries the failed page instead of resetting the whole search');
assert.equal(browseRequests.length,4);
assert.equal(browseRequests[3].manual,true);
browseRequests[3].resolve({ids:[],cursor:{page:4},hasMore:false});
await settleExplore();
discovery=exploreList(); discovery.props.onEndReached(); discovery.props.onContentSizeChange(400,2900);
assert.equal(browseRequests.length,4,'exhausted results stop automatic pagination');
assert.ok(!nodes(discovery.props.ListFooterComponent).some(node=>node.type==='Pressable'),'normal pagination needs no Load more button');
stopExplore();
const revisited = component('../src/app/(tabs)/explore.tsx', exploreModules);
const revisitedList = () => nodes(revisited.render('ExploreResults',{provider:'asura-test'})).find(node=>node.type==='FlatList');
revisitedList(); const stopRevisited=revisited.effects[1].callback();
await new Promise(resolve=>setTimeout(resolve,0));
let remembered = revisitedList();
assert.equal(browseRequests.length,4,'returning to a provider restores loaded pages without requesting them again');
assert.equal(remembered.props.data[0].slug,'first');
const restoredOffsets=[];remembered.props.ref.current={scrollToOffset:value=>restoredOffsets.push(value.offset)};
remembered.props.onLayout({nativeEvent:{layout:{height:600}}});remembered.props.onContentSizeChange(400,2900);
assert.deepEqual(restoredOffsets,[2100],'returning to a provider restores the previous scroll position');
remembered.props.refreshControl.props.onRefresh();
stopRevisited(); revisitedList(); const stopRefresh=revisited.effects[1].callback();
await new Promise(resolve=>setTimeout(resolve,0));
remembered=revisitedList();
assert.equal(remembered.props.data[0].slug,'first','cached stories remain usable while refresh is pending');
assert.equal(remembered.props.refreshControl.props.refreshing,true);
assert.equal(nodes(revisited.render('ExploreResults',{provider:'asura-test'})).find(node=>node.type==='RefreshBar').props.batchProgress,50,'Explore keeps determinate progress while results are pending after release checks');
assert.equal(browseRequests.length,5);
assert.equal(exploreChecks[0][0],false,'refreshing Explore manually checks tracked releases');
assert.equal(exploreChecks[0][1],browseRequests[4].access,'Explore results and chapter checks share metered consent');
browseRequests[4].reject(Error('Refresh offline'));
await new Promise(resolve=>setTimeout(resolve,0));
remembered=revisitedList();
assert.equal(remembered.props.data[0].slug,'first','a failed refresh keeps the cached list');
assert.equal(remembered.props.refreshControl.props.refreshing,false);
stopRefresh();
remembered.props.ListHeaderComponent.props.children[1].props.children.find(node=>node.type==='TextInput').props.onChangeText(' remembered query ');
assert.equal(exploreSessions.exploreQuery('asura-test'),' remembered query ','queries are remembered per provider');
assert.equal(exploreSessions.exploreQuery('other-provider'),'');
exploreSessions.rememberExploreQuery('short-test','a');
const shortSearch=component('../src/app/(tabs)/explore.tsx',exploreModules);
shortSearch.render('ExploreResults',{provider:'short-test'});const stopShort=shortSearch.effects[1].callback();
const beforeShortSearch=browseRequests.length;await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(browseRequests.length,beforeShortSearch,'one-character queries do not page through the entire provider catalog');
const shortList=nodes(shortSearch.render('ExploreResults',{provider:'short-test'})).find(node=>node.type==='FlatList');
assert.equal(shortList.props.ListEmptyComponent,null,'typing a short query does not show a no-results warning');
assert.ok(!nodes(shortList.props.ListFooterComponent).some(node=>node.props?.children==='You’ve reached the end'));
stopShort();

const summary = component("../src/components/expandable-summary.tsx");
const renderSummary = () => nodes(summary.render("ExpandableSummary", { text: "A summary of any character length." }));
const measure = count => renderSummary().find(node => node.props?.onTextLayout).props.onTextLayout({ nativeEvent: { lines: Array(count).fill({}) } });
measure(4);
assert.ok(!renderSummary().some(node => node.type === "Pressable"), "fitting summaries have no expansion control");
measure(5);
renderSummary().find(node => node.type === "Pressable").props.onPress();
assert.ok(renderSummary().some(node => node.props?.children === "Show less"));
assert.equal(renderSummary().filter(node => node.type === "Text" && node.props.children.startsWith?.("A summary"))[1].props.numberOfLines, undefined);
measure(3);
assert.ok(!renderSummary().some(node => node.type === "Pressable"), "remeasuring at a wider width or smaller font removes the unnecessary control");

let sheetPath = "/series/example";
const sheets = component("../src/components/action-sheet.tsx", {"expo-router":{usePathname:()=>sheetPath}});
const renderSheet = () => sheets.render("ActionSheetProvider", { children: null });
const show = renderSheet().props.value;
let chosen = 0;
show("Confirm", "Delete?", [{ text: "Delete", style: "destructive", onPress: () => chosen++ }]);
const confirmation = nodes(renderSheet());
const confirm = confirmation.find(node => node.type === "Pressable" && nodes(node).some(child => child.props?.children === "Delete"));
confirm.props.onPress(); confirm.props.onPress();
assert.equal(chosen, 1, "rapid taps cannot execute a sheet action twice");
show("Actions", undefined, [{ text: "Next", onPress: () => show("Confirmation", undefined, [{ text: "Delete", onPress: () => chosen++ }]) }]);
nodes(renderSheet()).find(node => node.type === "Pressable" && nodes(node).some(child => child.props?.children === "Next")).props.onPress();
assert.ok(nodes(renderSheet()).some(node => node.props?.children === "Confirmation"), "nested confirmation replaces the menu without being dismissed by the old menu");
nodes(renderSheet()).find(node => node.type === "Modal").props.onRequestClose();
assert.equal(nodes(renderSheet()).find(node => node.type === "Modal").props.visible, false);
assert.equal(chosen, 1, "Android Back dismisses confirmation without performing its action");
show('Old screen',undefined,[{text:'Stale action',onPress:()=>chosen++}]);
const staleAction=nodes(renderSheet()).find(node=>node.type==='Pressable'&&nodes(node).some(child=>child.props?.children==='Stale action'));
sheetPath='/library';renderSheet();sheets.effects.forEach(effect=>effect.callback());
assert.equal(nodes(renderSheet()).find(node=>node.type==='Modal').props.visible,false,'navigation dismisses the previous screen menu');
staleAction.props.onPress();assert.equal(chosen,1,'a queued press on an old menu cannot execute its action');

const story = { url: 'https://asurascans.com/comics/example', slug: 'example', title: 'Example', summary: 'Summary.', type: 'Comic', rating: '', chapterCount: 2, chapterIds: ['1','2'], localChapters: ['1'], detailsCached: true };
const requested = [];
const estimateCalls = [];
const positions = {example:{chapter:"2",fraction:0.6,chapters:{"1":{fraction:0.4},"2":{fraction:0.6}}}};
const shelf = { catalog: [story], read: {example:{}}, saved: {}, preferences: {}, downloads: [], detailsLoading: [], notice: '', downloadBusy: () => false, startDownload: (_, selection) => {requested.push(selection);return true;}, setReadStatus(slug, ids, value) {const ledger={...shelf.read[slug]};for (const id of ids) {if(value) ledger[id]='read';else {delete ledger[id];positions[slug].chapters[id].fraction=0;}}shelf.read={...shelf.read,[slug]:ledger};return value ? undefined : positions;} };
const chapterSheets = [], readNowChoices = [];
let chapterRouteFilter, partialPanels = [], downloadDrawerOpens = 0;
const details = component('../src/app/series/[slug].tsx', {
  'expo-router': {useLocalSearchParams: () => ({slug:'example',filter:chapterRouteFilter}), useFocusEffect: () => {}, router: {}},
  '../../lib/parser': parser,
  '../../lib/release-policy': releasePolicy,
  '../../lib/storage': {readingHistory: () => positions, chapterIntact:()=>true, chapterReadState:()=>({files:partialPanels,complete:false})},
  '../../lib/app-state': {useShelf: () => shelf,useDownloads:()=>shelf.downloads},
  '../../lib/library-tools': {estimateDownload: (...args) => {estimateCalls.push(args);return {bytes:1};}, formatBytes: () => '1 MB', freeBytes: () => 1000},
  '../../components/ui': {color: {}, ui: {}, Cover: 'Cover', Icon: 'Icon', Chip: 'Chip'},
  '../../components/story-row': {PublicationStatus: 'Status', SaveActions: 'SaveActions'},
  '../../lib/reading-ux': readingUx,
  '../../components/use-source-retry': {useSourceRetry:()=>()=>{}},
  '../../components/use-reader-navigation': {useReaderNavigation:()=>({go:id=>readNowChoices.push(id)})},
  '../../components/story-options': {ReadingListAction: 'ReadingListAction', ReleaseActions: 'ReleaseActions'},
  '../../components/download-list': {DownloadList: 'DownloadList'},
  '../../components/download-drawer-context': {useDownloadDrawer:()=>()=>{downloadDrawerOpens++;}},
  '../../components/expandable-summary': {ExpandableSummary: 'Summary'},
  '../../components/action-sheet': {useActionSheet: () => (...args) => chapterSheets.push(args)},
});
const list = () => nodes(details.render('default',{})).find(node => node.type === 'FlatList');
const header = () => nodes(list().props.ListHeaderComponent);
const row = id => nodes(list().props.renderItem({item:id}));
const readToggle = () => row('1').find(node => node.props?.accessibilityLabel === 'Chapter 1 read');
const progress = id => row(id).find(node=>node.props?.accessibilityRole==='progressbar');
assert.equal(progress('1').props.style.width,'40%','the background reflects this chapter, not just the most recent chapter');
assert.equal(progress('2').props.style.width,'60%');
assert.equal(progress('1').props.pointerEvents,'none','progress cannot intercept reading or selection taps');
assert.ok(row('1').some(node=>node.props?.name==='download-outline'),'downloaded chapters have an icon');
assert.ok(!row('2').some(node=>node.props?.name==='download-outline'));
assert.ok(!row('1').some(node=>node.props?.children==='Saved on phone'),'duplicate visual status text is removed');

readToggle().props.onPress();
assert.equal(progress('1').props.style.width,'100%');
assert.ok(header().some(node => node.props?.accessibilityLabel === 'Select all 1 unread chapters'));
readToggle().props.onPress();
assert.equal(progress('1').props.style.width,'0%','marking unread clears the full bar immediately');
positions.example.chapters['2'].fraction=1;
assert.equal(progress('2').props.style.width,'99%','position alone does not imply that the last panel was seen');
const selectUnread = header().find(node => node.props?.accessibilityLabel === 'Select all 2 unread chapters');
assert.ok(selectUnread && !selectUnread.props.disabled, 'marking a saved chapter unread immediately restores it to Select all unread');
selectUnread.props.onPress();
for (const id of ['1','2']) assert.equal(row(id).find(node => node.props?.accessibilityLabel === 'Select chapter '+id).props.accessibilityState.checked,true);
const screen = nodes(details.render('default',{}));
screen.find(node => node.type === 'Pressable' && nodes(node).some(child => child.props?.children?.join?.('') === 'Download (1)')).props.onPress();
assert.deepEqual(requested,['2'],'downloading an unread selection does not re-download chapters already saved');
details.render('default',{}); // The completed selection clears after enqueueing.
const estimatesBeforeProgress=estimateCalls.length;
for(let i=0;i<10;i++)details.render('default',{});
assert.equal(estimateCalls.length,estimatesBeforeProgress,'download progress rerenders do not rescan files for an unchanged size estimate');
console.log("Measured summary overflow, themed sheets and read/unread selection checks passed");
row('2').find(node=>node.props?.onLongPress).props.onLongPress();
chapterSheets.at(-1)[2].find(action=>action.text==='Read from here').onPress();
assert.equal(row('1').find(node=>node.props?.accessibilityLabel==='Select chapter 1').props.accessibilityState.checked,false);
assert.equal(row('2').find(node=>node.props?.accessibilityLabel==='Select chapter 2').props.accessibilityState.checked,true,'long-press selects only the requested forward range');
row('2').find(node=>node.props?.onLongPress).props.onLongPress();
chapterSheets.at(-1)[2].find(action=>action.text==='Read now').onPress();
assert.deepEqual(readNowChoices,['2'],'Read now uses the priority reader download path');
shelf.connection={label:'Offline'};
row('2').find(node=>node.props?.onLongPress).props.onPress();
assert.equal(chapterSheets.at(-1)[0],'Internet required','an unavailable unsaved chapter explains the connection requirement');
shelf.connection={label:'Wi-Fi'};shelf.catalog=[{...story,lockedChapterIds:['3']}];
row('3').find(node=>node.props?.onLongPress).props.onPress();
assert.equal(chapterSheets.at(-1)[0],'Provider access required');
assert.ok(!chapterSheets.at(-1)[2].some(action=>action.text==='Read now'),'restricted chapters never offer an unavailable download');
shelf.catalog=[story];
shelf.updates={example:['2']};
header().find(node=>node.props?.accessibilityLabel==='Search chapters').props.onChangeText('1');
chapterRouteFilter='new';
list();
assert.deepEqual([...list().props.data],['2'],'a release link skips older unread chapters');
chapterRouteFilter=undefined;
list();
shelf.downloads=[{series:story,selection:'2',chapters:['2'],status:'paused'}];
row('2').find(node=>node.props?.accessibilityLabel==='Chapter 2, download paused').props.onPress();
assert.equal(downloadDrawerOpens,1,'a paused chapter without saved panels opens its controls');
partialPanels=['file:///saved.webp'];
row('2').find(node=>node.props?.accessibilityLabel==='Chapter 2, download paused').props.onPress();
assert.deepEqual(readNowChoices,['2','2'],'saved panels remain readable during a pause');
shelf.downloads=[];partialPanels=[];
console.log('Chapter long-press range selection, Read now and contextual unavailable actions passed');


shelf.detailsErrors={example:'Vortex request failed (503)'};
shelf.loadDetails=(...args)=>requested.push(args);
const retry=header().find(node=>node.props?.accessibilityLabel==='Retry loading chapters');
assert.ok(retry,'chapter failures remain visible independently of global sync notices');
retry.props.onPress();
assert.equal(JSON.stringify(requested.at(-1)),JSON.stringify(['example',true]));

// Exercise the actual app-state handlers while keeping native effects dormant.
let route='/series/example', settings={source:'vortex',mobileData:'ask',autoSync:false,interval:10}, rejectDetails, rejectSync, detailsSignal;
const nativeControls={backgroundTransfers:null};
const automaticQueued=[], localDeletions=[];
let catalogHydrations=0, nativePoll;
let deferAutomatic, automaticSignal, finishAutomatic, manualConsent, manualStarts=0;
const catalogScopes=[];
let resolveNetwork;
const provider = component('../src/lib/app-state.tsx', {
  'expo-router': {usePathname:()=>route},
  'react-native': {AppState:{currentState:'active'}},
  '@react-native-community/netinfo': {__esModule:true,default:{fetch:()=>new Promise(resolve=>{resolveNetwork=resolve;})}},
  './parser': parser,
  './release-policy': releasePolicy,
  './storage': {catalogMetadata:()=>[story],loadCatalogAsync:async(_signal,slugs)=>{catalogHydrations++;catalogScopes.push(slugs && [...slugs]);return [story];},loadCatalog:()=>[story],loadPreferences:()=>settings,savePreferences:value=>{settings=value;},savedStories:()=>({example:{bookmarked:true,autoDownload:true,autoDownloadBaseline:['1']}}),readChapters:()=>({}),releaseUpdates:()=>({example:['2']}),loadDownloads:()=>[],deleteChapters:(...args)=>localDeletions.push(args)},
  './scraper': {refreshSeries:(_item,_guard,signal)=>{detailsSignal=signal;return new Promise((_,reject)=>{rejectDetails=reject;});}},
  './network': {networkGuard:()=>async()=>{},NetworkPaused:class extends Error{}},
  './network-policy': {...networkPolicy,connectionLabel:()=>({label:'Offline'})},
  './releases': {configureBackgroundReleaseChecks:async()=>{},refreshTrackedReleases:(guard,_warn,signal)=>{
    if(deferAutomatic) {
      automaticSignal=signal;
      return new Promise((_,reject)=>{finishAutomatic=()=>reject(Error('Automatic scan stopped'));});
    }
    manualStarts++;
    return new Promise((_,reject)=>{
      rejectSync=reject;
      if(manualConsent) void guard().catch(reject);
    });
  }},
  './download-queue': {DownloadQueue:class {jobs=[];readers=new Map();isBusy(){return false;}isCancelling(){return false;}canPrefetchReader(){return true;}pause(){}enqueue(...args){automaticQueued.push(args);} }},
  './request-control': requestControl,
  './background-downloads': nativeControls,
  './library-tools': {},
}, {setInterval:callback=>{nativePoll=callback;return 0;},clearInterval(){}});
const app=()=>provider.render('AppProvider',{}).props.value;
const navigate=path=>{route=path;app();provider.effects[0].callback();};
navigate('/series/example');
const detailsPending=app().loadDetails('example',true);
await Promise.resolve();
navigate('/settings');
rejectDetails(Error('Vortex chapter list could not be read'));
await detailsPending;
assert.equal(app().notice,'','chapter failures cannot leak into other screens, including late failures');
assert.equal(app().detailsErrors.example,'Vortex chapter list could not be read','chapter errors stay attached to the affected story');
provider.render('AppProvider',{});
const abortedDetails=app().loadDetails('example',true);
await Promise.resolve();
app().cancelDetails('example');
assert.equal(detailsSignal.aborted,true,'leaving a story aborts the provider request itself');
await abortedDetails;
await requestControl.yieldToForeground();
assert.equal(app().detailsLoading.length,0,'leaving a story releases loading and foreground priority even if its request never settles');
const visibleSync=app().sync();rejectSync(Error('Source unavailable'));await visibleSync;
assert.equal(app().notice,'Source unavailable');
navigate('/library');
assert.equal(app().notice,'','navigation clears transient banners');
const lateSync=app().sync();navigate('/explore');rejectSync(Error('Old source warning'));await lateSync;
assert.equal(app().notice,'',"an older screen's sync cannot republish its warning after navigation");
const providerSync=app().sync();rejectSync(Error('Vortex unavailable'));await providerSync;
assert.equal(app().notice,'Vortex unavailable');
settings.autoSync=true;
deferAutomatic=true;
const automaticRefresh=app().sync(true);
deferAutomatic=false;
let consentChecks=0;
manualConsent=async()=>{consentChecks++;throw Error('Network consent declined');};
const startsBeforePull=manualStarts;
const manualRefresh=app().sync(false,manualConsent);
const overlappingPull=app().sync(false,manualConsent);
assert.equal(automaticSignal.aborted,true,'pulling aborts the automatic provider scan');
assert.equal(app().refreshing,true,'manual refresh shows feedback while the automatic scan drains');
assert.equal(manualStarts,startsBeforePull);
finishAutomatic();
await Promise.all([automaticRefresh,manualRefresh,overlappingPull]);
assert.equal(manualStarts,startsBeforePull+1,'overlapping pulls share one manual run');
assert.equal(consentChecks,1,'the manual network guard remains in effect');
assert.equal(app().refreshing,false);
assert.equal(app().notice,'Network consent declined');
manualConsent=undefined;
settings.autoSync=false;
app().updatePreferences({source:'asura'});app();provider.effects[0].callback();
assert.equal(app().notice,'','changing providers clears the previous provider warning');
app().updatePreferences({sort:'rating',hideLiked:true});app().updatePreferences({source:'vortex'});
app().updatePreferences({sort:'updated',hideLiked:false});app().updatePreferences({source:'asura'});
assert.equal(app().preferences.sort,'rating','each provider restores its sorting and filters');
assert.equal(app().preferences.hideLiked,true);
app().updatePreferences({sort:'title'});app().updatePreferences({source:'asura'});
assert.equal(app().preferences.sort,'title','tapping the active provider cannot restore stale preferences');
nativeControls.backgroundTransfers={pause:async()=>{throw Error('Could not pause Android transfer');}};
nativeControls.stopTransfer=async()=>{throw Error('Could not stop Android transfer');};
app().pauseDownload('example');await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(app().notice,'Could not pause Android transfer','native pause failures become visible instead of unhandled rejections');
app().resumeDownload('example');await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(app().notice,'Could not stop Android transfer','native resume failures become visible instead of unhandled rejections');
nativeControls.transferStates=()=>({});
app();provider.effects.find(effect=>effect.deps?.length===3&&typeof effect.deps[1]==='string').callback();
const deletionPending=app().removeDownloads(story,['1']);
resolveNetwork({type:'wifi',isConnected:true,details:{isConnectionExpensive:false}});
await deletionPending;
assert.equal(localDeletions.length,1);
app().downloadQueue.jobs.push({series:story,selection:'2',chapters:['2'],status:'downloading'});
assert.equal(await app().removeDownloads(story,['1']),true,'an unrelated chapter can be deleted while the same series downloads');
assert.equal(await app().removeDownloads(story,['2']),false,'a chapter in the download plan cannot be deleted underneath its writer');
assert.equal(await app().removeDownloads(story,[],true),false,'whole-series deletion still protects active writers');
assert.equal(await app().removeDownloads({...story,slug:'other'},['1']),true,'another series download never blocks deletion');
app().downloadQueue.jobs.length=0;
assert.equal(automaticQueued.length,0,'automatic transfers cannot start writing while files are being deleted');
app();provider.effects.find(effect=>effect.deps?.length===3&&typeof effect.deps[1]==='string').callback();resolveNetwork({type:'wifi',isConnected:true,details:{isConnectionExpensive:false}});
await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(automaticQueued.length,1,'automatic transfers work again once deletion finishes');
console.log('Screen-scoped chapter errors, navigation cleanup and late-sync warning checks passed');

const releaseChanges=[], releaseSheets=[], releaseRoutes=[];
const releaseShelf={catalog:[{...story,updatedAt:'2026-10-01'}, {...story,slug:'other',title:'Other',chapterIds:['3']}],saved:{example:{bookmarked:true},other:{bookmarked:true}},read:{example:{'2':'read'}},updates:{example:['1','2','2'],other:['3']},preferences:{releaseNotifications:false},setStoryOptions:(slug,change)=>{releaseChanges.push(change);releaseShelf.saved[slug]={...releaseShelf.saved[slug],...change};},setStoryNotifications:(...args)=>releaseChanges.push(args)};
releaseShelf.pendingNotifications={};
releaseShelf.toggleAutoDownload=slug=>{const story=releaseShelf.saved[slug]||{};const enabled=!(story.bookmarked&&story.autoDownload);releaseShelf.setStoryOptions(slug,{autoDownload:enabled,...(enabled?{bookmarked:true}:{})});return enabled;};
releaseShelf.toggleStoryNotifications=slug=>releaseShelf.setStoryNotifications(slug,!(releaseShelf.pendingNotifications[slug]??Boolean(releaseShelf.saved[slug]?.bookmarked&&releaseShelf.preferences.releaseNotifications&&releaseShelf.saved[slug]?.notifyReleases!==false)));
const releaseActions=component('../src/components/story-options.tsx',{
  '../lib/app-state':{useShelf:()=>releaseShelf},
  './action-sheet':{useActionSheet:()=>(...args)=>releaseSheets.push(args)},
});
const cloud=()=>nodes(releaseActions.render('ReleaseActions',{item:story})).find(node=>node.props?.accessibilityLabel==='Auto-download new chapters');
cloud().props.onPress();assert.equal(cloud().props.accessibilityState.checked,true);assert.equal(releaseSheets.at(-1)[0],'Release alerts?');
releaseSheets.at(-1)[2].find(action=>action.text==='Notify me').onPress();assert.equal(JSON.stringify(releaseChanges.at(-1)),JSON.stringify(['example',true]));
cloud().props.onPress();assert.equal(cloud().props.accessibilityState.checked,false);
const feed=component('../src/components/release-feed.tsx',{
  './ui':{color:{},ui:{},Cover:'Cover',Icon:'Icon'},
  '../lib/app-state':{useShelf:()=>releaseShelf},'../lib/parser':parser,'../lib/release-policy':releasePolicy,
  'expo-router':{router:{push:route=>releaseRoutes.push(route),navigate:route=>releaseRoutes.push(route)}},
});
const feedNodes=nodes(feed.render('ReleaseFeed',{}));
assert.equal(feedNodes.filter(node=>node.type==='Pressable'&&node.props?.accessibilityLabel?.includes('new chapter')).length,2,'the feed groups releases into one row per story');
const feedStory=feedNodes.find(node=>node.props?.accessibilityLabel==='Example, 1 new chapter');assert.ok(feedStory,'read chapters and duplicate releases are excluded');
feedStory.props.onPress();assert.equal(releaseRoutes.at(-1).params.filter,'new');
console.log('Auto-download icon, release alert proposal, grouped feed and unread navigation checks passed');

const readerSheets=[], readerRoutes=[], readerFetches=[];
const readerSaved=new Set(['1']);let readerFocus, navigationAppEvent, navigationFileChecks=0;
const readerShelf={connection:{label:'Wi-Fi'},preferences:{readerPrefetch:true},fetchReaderChapter:(slug,chapter,automatic,signal,progress,{onReadable}={})=>new Promise((resolve,reject)=>{
  readerFetches.push({slug,chapter,automatic,signal,progress,reject,onReadable,resolve:()=>{readerSaved.add(chapter);resolve();}});
  signal.addEventListener('abort',()=>reject(Object.assign(new Error('Cancelled'),{name:'AbortError'})),{once:true});
})};
const readerNavigation=component('../src/components/use-reader-navigation.ts',{
  'react-native':{AppState:{currentState:'active',addEventListener:(_name,callback)=>{navigationAppEvent=callback;return {remove(){}};}}},
  'expo-router':{router:{push:route=>readerRoutes.push({...route,pushed:true})},useFocusEffect:callback=>{readerFocus=callback;}},
  '../lib/app-state':{useShelf:()=>readerShelf,useDownloads:()=>readerShelf.downloads || []},
  '../lib/storage':{chapterReadState:(_,chapter)=>{navigationFileChecks++;return {files:[],total:0,complete:readerSaved.has(chapter)};}},
  '../lib/parser':parser,
  './action-sheet':{useActionSheet:()=>(...args)=>readerSheets.push(args)},
  './use-source-retry':{useSourceRetry:()=>()=>{}},
});
const readerNav=()=>readerNavigation.render('useReaderNavigation','example','Example',{
  next:'2',onOpen:(chapter,previous)=>readerRoutes.push({params:{chapter,entry:previous?'end':'start'}}),
});
let nav=readerNav();let leaveReader=readerFocus();
readerShelf.catalog=[story];
nav=readerNav();
nav.go('1');
assert.equal(readerRoutes.at(-1).params.chapter,'1');
assert.equal(navigationFileChecks,0,'opening a cataloged saved chapter leaves the file check to the reader');
readerRoutes.length=0;
delete readerShelf.catalog;
nav=readerNav();
nav.go('2');assert.equal(readerFetches.length,0,'missing manual navigation requests consent first');
readerSheets.at(-1)[2].find(action=>action.text==='Download and read').onPress();
await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(readerFetches[0].automatic,false);assert.equal(readerRoutes.length,0,'reader stays put until saved');
readerFetches[0].onReadable();
assert.equal(readerRoutes.at(-1).params.chapter,'2');assert.equal(readerRoutes.at(-1).params.entry,'start');
leaveReader();assert.equal(readerFetches[0].signal.aborted,false,'opening the reader leaves the handed-off transfer running');
readerFetches[0].resolve();await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(readerRoutes.length,1,'finishing the transfer does not open the chapter twice');
nav=readerNav();leaveReader=readerFocus();
readerSaved.delete('2');readerFetches.length=0;
nav=readerNav();nav.prefetch(.7);nav.prefetch(.8);await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(readerFetches.length,1,'prefetch does not launch duplicate writers');assert.equal(readerFetches[0].automatic,true);
nav.go('2',true);readerFetches[0].resolve();await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(readerFetches.length,1,'edge navigation reuses in-flight prefetch');
nav=readerNav();nav.go('1',true,true);await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(readerRoutes.at(-1).params.entry,'end','continuous backward navigation lands at the previous end');
nav=readerNav();nav.go('1',false,true);await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(readerRoutes.at(-1).params.entry,'end','the Previous button also lands at the final panels');
const inPlace=[];const routesBeforeInPlace=readerRoutes.length;
nav=readerNavigation.render('useReaderNavigation','example','Example',{next:'2',onOpen:(id,end)=>inPlace.push({id,end})});
nav.go('1',false,true);await new Promise(resolve=>setTimeout(resolve,0));
assert.deepEqual(inPlace,[{id:'1',end:true}]);
assert.equal(readerRoutes.length,routesBeforeInPlace,'continuous navigation reuses the existing WebView without replacing the route');
const routesBefore=readerRoutes.length;
readerSaved.delete('2');nav=readerNav();nav.go('2');readerSheets.at(-1)[2].find(action=>action.text==='Download and read').onPress();await new Promise(resolve=>setTimeout(resolve,0));
leaveReader();assert.ok(readerFetches.at(-1).signal.aborted,'leaving the reader aborts its writer');await new Promise(resolve=>setTimeout(resolve,0));
readerFetches.at(-1).onReadable();
assert.equal(readerRoutes.length,routesBefore,'an aborted download never navigates after leaving');
const originalReaderFetch=readerShelf.fetchReaderChapter;
const delayedReaderRequests=[];
readerShelf.fetchReaderChapter=(_slug,id,_automatic,signal)=>new Promise(resolve=>delayedReaderRequests.push({signal,resolve:()=>{if(!signal.aborted)readerSaved.add(id);resolve();}}));
nav=readerNavigation.render('useReaderNavigation','example','Example');
const blurSlowReader=readerFocus();
nav.go('8',true);await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(readerNav().busy,true);
blurSlowReader();readerNav();readerFocus();
assert.equal(readerNav().busy,false,'returning after cancellation cannot leave a stuck reader spinner');
const beforeSlowRoutes=readerRoutes.length;
nav=readerNavigation.render('useReaderNavigation','example','Example');
nav.go('8',true);await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(delayedReaderRequests.length,1,'replacement reader request waits for the cancelled writer to drain');
delayedReaderRequests[0].resolve();await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(delayedReaderRequests.length,2,'an aborted same-chapter promise is replaced instead of reused');
assert.equal(readerRoutes.length,beforeSlowRoutes,'an old request cannot navigate after refocusing the screen');
delayedReaderRequests[1].resolve();await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(readerRoutes.length,beforeSlowRoutes+1,'the new request can open the chapter normally');
readerShelf.read={example:{'8':'read'}};
nav=readerNavigation.render('useReaderNavigation','example','Example');
nav.go('8');await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(readerRoutes.at(-1).params.entry,'start','Read again starts at the beginning of a completed chapter');
readerShelf.fetchReaderChapter=originalReaderFetch;readerSaved.delete("8");delete readerShelf.read;
console.log('Reader download consent, prefetch deduplication, continuous navigation and cancellation checks passed');

let readerNetwork={type:'wifi',isConnected:true,details:{isConnectionExpensive:false}}, closeReaderWriter;
const directReaderCalls=[], readerDeletions=[], readerPriority=[];let readerStopError;
const intactReaderChapters=new Set(['1']);
const readerStory={...story,chapterIds:['1','2'],localChapters:['1']};
const readerProvider=component('../src/lib/app-state.tsx',{
  'expo-router':{usePathname:()=>'/reader/example/1'},
  'react-native':{AppState:{currentState:'active'}},
  '@react-native-community/netinfo':{__esModule:true,default:{fetch:async()=>readerNetwork}},
  './parser':parser,'./release-policy':releasePolicy,
  './storage':{catalogMetadata:()=>[readerStory],loadCatalogAsync:async()=>[readerStory],loadPreferences:()=>({source:'asura',deleteAfterReading:true,autoDownloadLimitMB:2048}),savedStories:()=>({}),readChapters:()=>({example:{'1':new Date(Date.now()-25*3600_000).toISOString()}}),releaseUpdates:()=>({}),loadDownloads:()=>[],saveDownloadStop(){},patchDownloads:()=>true,localChapters:()=>['1'],chapterIntact:(_,chapter)=>intactReaderChapters.has(chapter),deleteChapters:(...args)=>readerDeletions.push(args)},
  './scraper':{downloadChapters:async(_item,chapter,_progress,guard,options)=>{await guard();directReaderCalls.push(options);await new Promise(resolve=>{closeReaderWriter=resolve;});requestControl.throwIfAborted(options.signal);intactReaderChapters.add(chapter);}},
  './network':{networkGuard:()=>async()=>{},NetworkPaused:class extends Error{}},
  './network-policy':{...networkPolicy,connectionLabel:()=>({label:'Wi-Fi'})},
  './releases':{requestReleasePermission:async()=>true},
  './download-queue':{DownloadQueue:class extends DownloadQueue {
    async withReader(run) {
      readerPriority.push('hold');
      try { return await super.withReader(run); }
      finally { readerPriority.push('release'); }
    }
  }},
  './request-control':requestControl,'./background-downloads':{transferStates:()=>({}),stopTransfer:async()=>{if(readerStopError)throw readerStopError;}},
  './library-tools':{freeBytes:()=>1024**3,libraryBytesAsync:async()=>0},
});
const readerApp=()=>readerProvider.render('AppProvider',{}).props.value;
const directSignal=new AbortController();
const directDownload=readerApp().fetchReaderChapter('example','2',true,directSignal.signal,()=>{});
const duplicateDownload=readerApp().fetchReaderChapter('example','2',true,directSignal.signal,()=>{});
await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(directReaderCalls.length,1,'the app enforces a single reader writer per story');
assert.equal(directReaderCalls[0].transfer,'inline','reader transfer cannot replace Android queue plans');
assert.equal(readerApp().downloadBusy('example'),true);
assert.equal(await readerApp().removeDownloads(readerStory,[],true),false,'deletion is blocked while a reader writer is active');
assert.equal(await readerApp().removeDownloads(readerStory,['1']),true,'reader prefetch only protects the chapter it is writing');
readerDeletions.length=0;
readerApp().leaveChapter('example','1');
assert.equal(readerDeletions.length,1,'delete-after-reading remains available while a different chapter is prefetched');
closeReaderWriter();await Promise.all([directDownload,duplicateDownload]);
assert.equal(readerApp().downloadBusy('example'),false,'writer lock is released after saving');
intactReaderChapters.delete('2');readerNetwork={type:'cellular',isConnected:true};
await assert.rejects(()=>readerApp().fetchReaderChapter('example','2',true,new AbortController().signal,()=>{}),/unmetered Wi-Fi/);
assert.equal(directReaderCalls.length,1,'speculative downloads never use cellular');
readerNetwork={type:'wifi',isConnected:true,details:{isConnectionExpensive:false}};
const urgentReader=readerApp().fetchReaderChapter('example','2',false,new AbortController().signal,()=>{});
await new Promise(resolve=>setTimeout(resolve,0));
assert.deepEqual(readerPriority,['hold'],'manual Read now acquires queue priority');
closeReaderWriter();await urgentReader;
assert.deepEqual(readerPriority,['hold','release'],'the bulk queue resumes after the reader finishes saving');

intactReaderChapters.delete('2');
const retiringSignal=new AbortController();
const retiringReader=readerApp().fetchReaderChapter('example','2',true,retiringSignal.signal,()=>{});
await new Promise(resolve=>setTimeout(resolve,0));
retiringSignal.abort();
const retired=assert.rejects(retiringReader,{name:'AbortError'});
const callsBeforeRetry=directReaderCalls.length;
const replacementReader=readerApp().fetchReaderChapter('example','2',true,new AbortController().signal,()=>{});
await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(directReaderCalls.length,callsBeforeRetry,'retry waits until the cancelled writer has actually closed');
closeReaderWriter();await retired;await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(directReaderCalls.length,callsBeforeRetry+1,'a fresh request does not inherit the cancelled writer failure');
closeReaderWriter();await replacementReader;
console.log('Reader writer locks, deletion safety and Wi-Fi prefetch policy checks passed');

// Chapter-number jumps locate exact decimals and never select restricted rows.
shelf.catalog=[{...story,chapterIds:['1','2','125.5'],lockedChapterIds:['126'],chapterCount:4}];
const chapterScrolls=[];
list().props.ref.current={scrollToIndex:options=>chapterScrolls.push(options),scrollToOffset:()=>{}};
header().find(node=>node.props?.accessibilityLabel==='Jump to chapter number').props.onPress();
header().find(node=>node.props?.accessibilityLabel==='Chapter number').props.onChangeText('125.5');
header().find(node=>node.props?.accessibilityLabel==='Go to chapter').props.onPress();
await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(list().props.data[chapterScrolls.at(-1).index],'125.5');
assert.ok(row('126').some(node=>node.props?.name==='lock-closed-outline'));
assert.equal(row('126').find(node=>node.props?.accessibilityLabel==='Select chapter 126').props.disabled,true);
nativeControls.backgroundTransfers=null;
app().rememberSearch('source-a',' First ');app().rememberSearch('source-a','Second');app().rememberSearch('source-a','first');
assert.equal(JSON.stringify(app().preferences.searchHistory['source-a']),JSON.stringify(['first','Second']));
app().rememberSearch('source-b','Other');app().rememberSearch('source-a',null);
assert.equal(app().preferences.searchHistory['source-b'][0],'Other','clearing recents never clears another provider');
const drawer=component('../src/components/download-drawer.tsx',{
  'expo-router':{usePathname:()=>'/library'},
  '../lib/app-state':{useDownloads:()=>[]},'./download-list':{DownloadList:'DownloadList'},
  './download-drawer-context':{DownloadDrawerContext:{Provider:'Provider'}},
});
const draw=()=>drawer.render('DownloadDrawerProvider',{children:'screen'});
assert.equal(nodes(draw()).find(node=>node.type==='Modal').props.visible,false);
assert.ok(!nodes(draw()).some(node=>node.type==='DownloadList'),'a closed drawer does not mount download progress consumers');
draw().props.value();assert.equal(nodes(draw()).find(node=>node.type==='Modal').props.visible,true);
nodes(draw()).find(node=>node.type==='DownloadList').props.onOpenStory();
assert.equal(nodes(draw()).find(node=>node.type==='Modal').props.visible,false,'opening a story dismisses the download drawer');
exploreSessions.rememberExploreQuery('recent-test','');
exploreShelf.preferences.searchHistory={'recent-test':['Hunter']};
const recentSearch=component('../src/app/(tabs)/explore.tsx',exploreModules);
const recentNodes=()=>nodes(nodes(recentSearch.render('ExploreResults',{provider:'recent-test'})).find(node=>node.type==='FlatList').props.ListHeaderComponent);
recentNodes().find(node=>node.type==='Chip'&&node.props.text==='Hunter').props.onPress();
assert.equal(exploreSessions.exploreQuery('recent-test'),'Hunter');
recentNodes().find(node=>node.props?.accessibilityLabel==='Clear search').props.onPress();
assert.equal(exploreSessions.exploreQuery('recent-test'),'');
console.log('Chapter jump, restricted state, per-provider recents and queue drawer checks passed');

const resumeNavigation=readerNavigation.render('useReaderNavigation','example','Example');
const stopResume=readerFocus();resumeNavigation.go('1');await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(readerRoutes.at(-1).pushed,true,'Home pushes the reader so Back returns to Home');
assert.equal(readerRoutes.at(-1).params.entry,undefined,'Home resume preserves the saved position');stopResume();
const cardUI=component('../src/components/series-card.tsx',{
  'react-native':{Text:'Text',View:'View',StyleSheet:{create:value=>value}},
  'expo-router':{router:{}},'../lib/parser':parser,
  './ui':{color:{},Cover:'Cover',Icon:'Icon'},
});
const translatedCard=nodes(cardUI.render('SeriesCard',{item:{...story,url:'https://www.webtoons.com/fr/fantasy/example/list?title_no=42',language:'fr'}}));
assert.ok(translatedCard.some(node=>node.type==='Icon'&&node.props.name==='globe-outline'));
assert.ok(translatedCard.some(node=>node.type==='Text'&&JSON.stringify(node.props.children).includes('WEBTOON · FR')));
console.log('Home resume navigation and source/language card checks passed');

// The reader prepares exactly two ahead sequentially, not two concurrent writers.
let twoAhead=readerNavigation.render('useReaderNavigation','example','Example',{next:'8',afterNext:'9'});
readerNavigation.effects.find(effect=>effect.deps?.[0]==='8').callback();
const stopTwo=readerFocus();const beforeTwo=readerFetches.length, preparedAhead=[];
const buffered=twoAhead.prefetch(.7,id=>preparedAhead.push(id));
await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(readerFetches.length,beforeTwo+1);assert.equal(readerFetches.at(-1).chapter,'8');
readerFetches.at(-1).resolve();await new Promise(resolve=>setTimeout(resolve,0));
assert.deepEqual(preparedAhead,['8'],'the immediate neighbor becomes readable before the second download finishes');
assert.equal(readerFetches.length,beforeTwo+2);assert.equal(readerFetches.at(-1).chapter,'9');
assert.equal(readerFetches.at(-1).automatic,true);
readerFetches.at(-1).resolve();await buffered;
assert.deepEqual(preparedAhead,['8','9']);
assert.equal(twoAhead.prefetch(.9),undefined,'repeated progress events cannot extend the buffer beyond two');
stopTwo();

let retryRevision=1,retryFocus,replayed=0;const verificationRoutes=[];
const verifiedRetry=component('../src/components/use-source-retry.ts',{
  'expo-router':{router:{push:route=>verificationRoutes.push(route)},useFocusEffect:callback=>{retryFocus=callback;}},
  '../lib/app-state':{useSourceSessionRevision:()=>retryRevision},
});
const beginVerify=()=>{const start=verifiedRetry.render('useSourceRetry',()=>replayed++);verifiedRetry.effects.forEach(effect=>effect.callback());return start;};
let verify=beginVerify();retryFocus();verify();verify();assert.equal(verificationRoutes.length,1,'rapid taps cannot stack duplicate verification screens');assert.equal(verificationRoutes.at(-1),'/verify-source');
retryRevision++;beginVerify();retryFocus();assert.equal(replayed,1,'successful verification replays the original operation once on return');
retryFocus();assert.equal(replayed,1,'subsequent focus changes cannot repeatedly replay a failed request');
verify=beginVerify();verify();beginVerify();retryFocus();assert.equal(replayed,1,'backing out of verification does not retry');
retryRevision++;beginVerify();retryFocus();assert.equal(replayed,1,'a later unrelated verification cannot revive a cancelled retry');
console.log('Two-chapter sequential prefetch and one-shot verification retry checks passed');

// Update discovery stays quiet on metered connections and keeps a validated
// cached offer across app launches. Every foreground launch checks without a time throttle.
const updatePolicy=await import('../src/lib/app-update-policy.ts');
const installedUpdate={version:'2.0.6',versionCode:23,architecture:'armv7',canInstall:false};
const publishedUpdate={version:'2.0.7',architecture:'armv7',url:'https://github.com/NaiJii/nightshelf/releases/download/v2.0.7/NightShelf-2.0.7-armv7.apk',sha256:'a'.repeat(64),size:40000000,notes:'Changes'};
const updateReleases=[{tag_name:'v2.0.7',draft:false,prerelease:false,body:'Changes',assets:[{name:'NightShelf-2.0.7-armv7.apk',state:'uploaded',browser_download_url:publishedUpdate.url,digest:'sha256:'+publishedUpdate.sha256,size:publishedUpdate.size}]}];
let updateNetwork={type:'cellular',isConnected:true}, updateRequests=0, updateConsent=0, updateCache='', updateHttpOk=true, updateAppListener;
const updateAppState={currentState:'active',addEventListener:(_event,listener)=>{updateAppListener=listener;return {remove(){}};}};
const updatePreferences={autoAppUpdates:true};
const updateModules={
 'react-native':{AppState:updateAppState},
 '@react-native-community/netinfo':{__esModule:true,default:{fetch:async()=>updateNetwork,addEventListener:()=>()=>{}}},
 'expo-file-system':{File:class{textSync(){return updateCache;}write(text){updateCache=text;}},Directory:class{exists=false;},Paths:{cache:'file:///cache/'}},
 '../lib/app-state':{useAutoAppUpdates:()=>updatePreferences.autoAppUpdates !== false},
 '../lib/storage':{ROOT:{create(){}}},'../lib/network':{networkGuard:()=>async()=>{updateConsent++;}},
 '../lib/app-updates':{installedApp:()=>installedUpdate},'../lib/app-update-policy':updatePolicy,
};
const updateGlobals={fetch:async()=>{updateRequests++;return {ok:updateHttpOk,status:updateHttpOk?200:403,json:async()=>updateReleases};}};
const updateProvider=component('../src/components/app-updates-provider.tsx',updateModules,updateGlobals);
const updater=()=>updateProvider.render('AppUpdatesProvider',{}).props.value;
await updater().check();assert.equal(updateRequests,0,'automatic update checks do not use mobile data');
updateNetwork={type:'wifi',isConnected:true,details:{isConnectionExpensive:false}};
await updater().check();assert.equal(updateRequests,1);assert.equal(updater().update.version,'2.0.7');
await updater().check();assert.equal(updateRequests,1,'duplicate events within one foreground session do not repeat the request');
const updateLifecycleCleanup=updateProvider.effects.find(effect=>effect.deps?.length===1).callback();
updateAppState.currentState='background';updateAppListener('background');
updateAppState.currentState='active';updateAppListener('active');
await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(updateRequests,2,'opening the app again immediately checks without waiting for a daily or retry interval');
updateLifecycleCleanup();
updatePreferences.autoAppUpdates=false;await updater().check(true);
assert.equal(updateRequests,3);assert.equal(updateConsent,1,'manual checks honor the existing connection consent policy');
updateHttpOk=false;await updater().check(true);
assert.match(updater().error,/limiting/);assert.equal(updater().update.version,'2.0.7','a failed check preserves the last valid update offer');
updateHttpOk=true;updatePreferences.autoAppUpdates=true;
const reopenedUpdateProvider=component('../src/components/app-updates-provider.tsx',updateModules,updateGlobals);
const reopened=()=>reopenedUpdateProvider.render('AppUpdatesProvider',{}).props.value;
assert.equal(reopened().update.version,'2.0.7','a cached update survives reopening offline');
const requestsBeforeRelaunch=updateRequests;
await reopened().check();assert.equal(updateRequests,requestsBeforeRelaunch+1,'a fresh launch checks despite a check completed moments ago');

const updatePrompts=[], updatePromptRoutes=[];
let updatePromptPath='/reader/example/1', updateMenuOpen=false, updatePromptChecking=false, promptAppListener;
const promptModules={
 'react-native':{AppState:{currentState:'active',addEventListener:(_event,listener)=>{promptAppListener=listener;return{remove(){}};}}},
 'expo-router':{usePathname:()=>updatePromptPath,router:{navigate:path=>updatePromptRoutes.push(path)}},
 '../lib/app-state':{useShelf:()=>({preferences:updatePreferences,catalogReady:true})},
 './app-updates-provider':{useAppUpdates:()=>({update:publishedUpdate,checking:updatePromptChecking})},
 './action-sheet':{useActionSheet:()=>(...args)=>updatePrompts.push(args),useActionSheetOpen:()=>updateMenuOpen},
};
const updatePrompt=component('../src/components/app-update-prompt.tsx',promptModules);
const runUpdatePrompt=()=>{updatePrompt.render('AppUpdatePrompt',{});updatePrompt.effects.find(effect=>effect.deps?.length>1).callback();};
runUpdatePrompt();assert.equal(updatePrompts.length,0,'update popup waits until leaving the reader');
updatePrompt.effects.find(effect=>effect.deps?.length===0).callback();
updatePromptPath='/library';updateMenuOpen=true;runUpdatePrompt();assert.equal(updatePrompts.length,0,'update popup cannot replace an open menu');
updateMenuOpen=false;updatePromptChecking=true;runUpdatePrompt();assert.equal(updatePrompts.length,0,'update popup waits for the current check');
updatePromptChecking=false;promptAppListener('background');runUpdatePrompt();assert.equal(updatePrompts.length,0,'background completion cannot show a popup');
promptAppListener('active');runUpdatePrompt();assert.equal(updatePrompts.length,1,'an available compatible update prompts in the foreground');
assert.equal(updatePrompts[0][0],'Update available');
updatePrompts[0][2].find(action=>action.text==='Review update').onPress();assert.equal(updatePromptRoutes[0],'/app-update');
runUpdatePrompt();assert.equal(updatePrompts.length,1,'a dismissed offer is not repeatedly shown during the same app run');
{
  let requestCount=0, finishStale, firstSignal, lifecycle;
  const lifecycleState={currentState:'active',addEventListener:(_event,callback)=>{lifecycle=callback;return{remove(){}};}};
  const raceProvider=component('../src/components/app-updates-provider.tsx',{
    ...updateModules,'react-native':{AppState:lifecycleState},
  },{fetch:async(_url,options)=>{
    requestCount++;
    if(requestCount===1){firstSignal=options.signal;return new Promise(resolve=>{finishStale=resolve;});}
    return{ok:true,json:async()=>updateReleases};
  }});
  const raceState=()=>raceProvider.render('AppUpdatesProvider',{}).props.value;
  const firstCheck=raceState().check();
  const cleanup=raceProvider.effects.find(effect=>effect.deps?.length===1).callback();
  await new Promise(resolve=>setTimeout(resolve,0));
  lifecycleState.currentState='background';lifecycle('background');assert.equal(firstSignal.aborted,true,'backgrounding aborts the old launch check');
  lifecycleState.currentState='active';lifecycle('active');
  finishStale({ok:true,json:async()=>[]});await firstCheck;await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(requestCount,2,'rapid return starts the pending new-launch check after the previous request drains');
  assert.equal(raceState().update.version,'2.0.7','late old responses cannot erase the fresh update');
  cleanup();
}
console.log('Every-launch update checks, immediate reopen, cached offers, and foreground update prompts passed');

let apkFile=false, apkSize=publishedUpdate.size, badUpdateHash=false, permissionResult='installer', appStateCallback;
const installationCalls=[], verifiedUpdates=[], deletedUpdates=[];
let updateFocus, waitForApk=false, finishApk;
const fakeUpdater={verify:async(...args)=>{verifiedUpdates.push(args);if(badUpdateHash)throw Error('Update checksum mismatch');return true;},install:async(...args)=>{installationCalls.push(args);return permissionResult;}};
const installerModules={
 'react-native':{ActivityIndicator:'ActivityIndicator',Text:'Text',View:'View',AppState:{currentState:'active',addEventListener:(_,callback)=>{appStateCallback=callback;return {remove(){}};}}},
 'expo-router':{router:{},useFocusEffect:callback=>{updateFocus=callback;}},
 '@react-native-community/netinfo':{__esModule:true,default:{fetch:async()=>({type:'wifi',isConnected:true,details:{isConnectionExpensive:false}}),addEventListener:()=>()=>{}}},
 'expo-file-system/legacy':{cacheDirectory:'file:///cache/',makeDirectoryAsync:async()=>{},deleteAsync:async uri=>{apkFile=false;deletedUpdates.push(uri);},getInfoAsync:async()=>({exists:apkFile,size:apkSize}),getContentUriAsync:async()=> 'content://com.ji.nightshelf.FileSystemFileProvider/cache/update.apk',createDownloadResumable:()=>({downloadAsync:async()=>{if(waitForApk)await new Promise(resolve=>{finishApk=resolve;});apkFile=true;return {status:200};},cancelAsync:async()=>{}})},
 '../components/app-updates-provider':{useAppUpdates:()=>({installed:installedUpdate,update:publishedUpdate,check(){}})},
 '../components/ui':{color:{},Icon:'Icon',Page:'Page',ui:{}},
 '../lib/app-updates':{appUpdates:fakeUpdater,installedApp:()=>installedUpdate},
 '../lib/network':{networkGuard:()=>async()=>{}},'../lib/storage':{loadPreferences:()=>({mobileData:'ask'})},
 '../lib/library-tools':{formatBytes:()=> '40 MB',freeBytes:()=>1024**3},
};
const installer=component('../src/app/app-update.tsx',installerModules);
const installView=()=>nodes(installer.render('default',{}));
const downloadUpdate=()=>installView().find(node=>node.type==='Pressable'&&nodes(node).some(child=>child.props?.children==='Download and install')).props.onPress();
downloadUpdate();await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(verifiedUpdates.length,2,'both download completion and installation revalidate the APK');
assert.equal(installationCalls.length,1);assert.equal(verifiedUpdates[0][1],publishedUpdate.sha256);
assert.ok(installationCalls[0][1].startsWith('content://'),'the installer receives a granted content URI rather than a private file path');

badUpdateHash=true;apkFile=false;
const invalidInstaller=component('../src/app/app-update.tsx',installerModules);
nodes(invalidInstaller.render('default',{})).find(node=>node.type==='Pressable'&&nodes(node).some(child=>child.props?.children==='Download and install')).props.onPress();
await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(installationCalls.length,1,'a failed checksum can never launch the installer');
assert.equal(apkFile,false,'failed update downloads are deleted');
assert.ok(nodes(invalidInstaller.render('default',{})).some(node=>node.props?.children==='Update checksum mismatch'));

badUpdateHash=false;permissionResult='permission';apkFile=false;
const permissionInstaller=component('../src/app/app-update.tsx',installerModules);
nodes(permissionInstaller.render('default',{})).find(node=>node.type==='Pressable'&&nodes(node).some(child=>child.props?.children==='Download and install')).props.onPress();
await new Promise(resolve=>setTimeout(resolve,0));
permissionInstaller.render('default',{});permissionInstaller.effects[1].callback();
installedUpdate.canInstall=true;permissionResult='installer';const beforePermission=installationCalls.length;
appStateCallback('active');appStateCallback('active');await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(installationCalls.length,beforePermission+1,'granting installation permission resumes once without stacking installer prompts');
console.log('Automatic Wi-Fi update checks, caching, APK validation failures and installer permission recovery passed');

waitForApk=true;apkFile=false;
const blurredUpdater=component('../src/app/app-update.tsx',installerModules);
const blurredView=()=>nodes(blurredUpdater.render('default',{}));
blurredView();const blurUpdate=updateFocus();
blurredView().find(node=>node.type==='Pressable'&&nodes(node).some(child=>child.props?.children==='Download and install')).props.onPress();
await new Promise(resolve=>setTimeout(resolve,0));
const installsBeforeBlur=installationCalls.length;
blurUpdate();finishApk();await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(installationCalls.length,installsBeforeBlur,'an update finishing behind the reader cannot open the Android installer');
assert.ok(blurredView().some(node=>node.props?.children==='Install update'),'the verified download remains ready for later installation');
console.log('Update downloads finishing outside the update screen never interrupt reading');

const retryPrefetch=readerNavigation.render('useReaderNavigation','retry-story','Retry story',{next:'10'});
readerNavigation.effects.find(effect=>effect.deps?.[0]==='10').callback();
const stopRetryPrefetch=readerFocus();
const failedPrefetch=retryPrefetch.prefetch(.75);await new Promise(resolve=>setTimeout(resolve,0));
readerFetches.at(-1).reject(Error('Waiting for Wi-Fi'));await failedPrefetch;
assert.equal(retryPrefetch.prefetch(.8),undefined,'failed speculative downloads have a cooldown instead of retrying on every scroll');
readerShelf.connection={label:'Wi-Fi'};
const recoveredPrefetch=readerNavigation.render('useReaderNavigation','retry-story','Retry story',{next:'10'});
readerNavigation.effects.find(effect=>effect.deps?.[0]==='Wi-Fi').callback();
const beforeRetry=readerFetches.length;
const retriedPrefetch=recoveredPrefetch.prefetch(.8);await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(readerFetches.length,beforeRetry+1,'returning to Wi-Fi makes a failed prefetch eligible again');
readerFetches.at(-1).resolve();await retriedPrefetch;
stopRetryPrefetch();
console.log('Failed prefetch cooldown and connection recovery passed');

const deletedRead=[];
shelf.removeDownloads=async(...args)=>{deletedRead.push(args);return true;};
shelf.read={...shelf.read,example:{'1':'read','2':'read'}};
header().find(node=>node.props?.accessibilityLabel==='Chapter actions').props.onPress();
chapterSheets.at(-1)[2].find(action=>action.text==='Delete read chapters (1)').onPress();
assert.equal(deletedRead.length,0,'per-story read deletion requires confirmation');
chapterSheets.at(-1)[2].find(action=>action.text==='Delete').onPress();
assert.equal(JSON.stringify(deletedRead[0][1]),JSON.stringify(['1']),'only saved read chapters of this series are removed');
console.log('Per-series saved read deletion confirmation and scope passed');

const switchRows=component('../src/components/toggle-row.tsx');
let switchValue=false;const switchChanges=[];
const drawSwitch=()=>switchRows.render('ToggleRow',{title:'Delete after reading',description:'Only completed chapters',value:switchValue,onValueChange:value=>{switchValue=value;switchChanges.push(value);}});
let switchRow=drawSwitch();
assert.equal(switchRow.props.style.width,'100%','setting rows use all available content width');
nodes(switchRow).find(node=>node.type==='Pressable').props.onPress();
switchRow=drawSwitch();
assert.equal(nodes(switchRow).find(node=>node.type==='Switch').props.value,true,'label taps update the same controlled switch');
nodes(switchRow).find(node=>node.type==='Switch').props.onValueChange(false);
assert.deepEqual(switchChanges,[true,false],'label and native switch each produce exactly one toggle');
const disabledSetting=nodes(switchRows.render('ToggleRow',{title:'Notifications',value:true,busy:true,onValueChange:()=>{}}));
assert.ok(disabledSetting.find(node=>node.type==='Switch').props.disabled);
assert.ok(disabledSetting.find(node=>node.type==='Pressable').props.disabled,'busy settings block both label and switch');
const ownStyle={backgroundColor:'transparent',borderRadius:0};
const checkedButton=touch.render('Pressable',{style:ownStyle,accessibilityState:{checked:true}});
assert.equal(checkedButton.props.style({pressed:false})[0],ownStyle,'generic checked buttons cannot replace their component styling');
assert.equal(checkedButton.props.style({pressed:false}).filter(Boolean).length,1,'checked semantics do not inject a permanent highlight');
const readerToggleSettings=component('../src/components/reader-options.tsx',{
  './toggle-row':{ToggleRow:'ToggleRow'},
  '../lib/app-state':{useShelf:()=>({preferences:{readerBrightness:-1,readerVolumeScroll:true,readerPrefetch:true,deleteAfterReading:false},updatePreferences:()=>{}})},
  '../lib/reader-controls':{readerControls:null},
  'expo-router':{useFocusEffect:()=>{}},'react-native-webview':{},
});
const readerOptions=nodes(readerToggleSettings.render('ReaderOptions',{error:''}));
assert.equal(readerOptions.filter(node=>node.type==='ToggleRow').length,3,'all reader boolean options share the switch row');
assert.ok(!readerOptions.some(node=>node.props?.accessibilityRole==='checkbox'));
console.log('Full-width switch rows, label and switch interactions, busy states and highlight isolation passed');

row('2').find(node=>node.props?.accessibilityLabel==='Actions for chapter 2').props.onPress();
chapterSheets.at(-1)[2].find(action=>action.text==='Select from here').onPress();
assert.equal(row('2').find(node=>node.props?.accessibilityLabel==='Select chapter 2').props.accessibilityState.checked,true);
assert.equal(row('125.5').find(node=>node.props?.accessibilityLabel==='Select chapter 125.5').props.accessibilityState.checked,true);
row('1').find(node=>node.props?.accessibilityLabel==='Actions for chapter 1').props.onPress();
chapterSheets.at(-1)[2].find(action=>action.text==='Select range to here').onPress();
assert.equal(row('1').find(node=>node.props?.accessibilityLabel==='Select chapter 1').props.accessibilityState.checked,true);
assert.equal(row('125.5').find(node=>node.props?.accessibilityLabel==='Select chapter 125.5').props.accessibilityState.checked,false);
row('2').find(node=>node.props?.accessibilityLabel==='Actions for chapter 2').props.onPress();
chapterSheets.at(-1)[2].find(action=>action.text==='Mark previous chapters read').onPress();
chapterSheets.at(-1)[2].find(action=>action.text==='Mark read').onPress();
assert.ok(shelf.read.example['1']);
const displayJob={series:story,selection:'1-2',status:'downloading',progress:.3,message:story.title+' · 2 · 3/10',currentChapter:'2',chapterProgress:.3,completedChapters:1,totalChapters:2};
assert.deepEqual(downloadDisplay.queuedChapters(displayJob),['1','2']);
assert.equal(downloadDisplay.downloadDetail(displayJob),'Chapter 2 · 3/10 panels · 1 chapter left');
assert.match(downloadDisplay.downloadDetail({...displayJob,status:'waiting',message:'Retrying automatically · Image request failed (503)'}),/Retrying automatically/,'retry reasons stay visible alongside chapter context');
console.log('Visible chapter actions, range selection, previous-read actions and contextual download labels passed');

const compactJobs=[{series:story,selection:'1',status:'downloading',message:'Saving chapter 1',progress:.25}];
const queueActions=[], stopSheets=[];
const compactDownloads=component('../src/components/download-list.tsx',{
  '../lib/app-state':{useDownloads:()=>compactJobs,useShelf:()=>({pauseDownload:slug=>queueActions.push(['pause',slug]),resumeDownload:slug=>queueActions.push(['resume',slug]),cancelDownload:(...args)=>queueActions.push(['stop',...args]),moveDownload:()=>{}})},
  './series-card':{openSeries:()=>{}},'../lib/parser':parser,
  './action-sheet':{useActionSheet:()=>(...args)=>stopSheets.push(args)},
  '../lib/background-downloads':{queueSummary:()=>({total:1,completed:0,progress:.25})},
  'expo-router':{router:{}},
});
let compactNodes=nodes(compactDownloads.render('DownloadList',{showHeading:false}));
assert.equal(compactNodes.filter(node=>node.type==='Text'&&node.props.children==='Downloads').length,0,'the drawer has one download heading');
assert.equal(compactNodes.filter(node=>node.type==='Text'&&node.props.children===story.title).length,1,'each download title appears once');
assert.equal(compactNodes.filter(node=>node.props?.accessibilityRole==='progressbar').length,1,'one pending job has one progress bar');
compactNodes.find(node=>node.props?.accessibilityLabel==='Pause Example').props.onPress();
assert.deepEqual(queueActions,[['pause','example']]);
const stopControl=compactNodes.find(node=>node.props?.accessibilityLabel==='Stop Example');
assert.equal(stopControl.props.style.minWidth,44,'compact icon controls retain comfortable tap targets');
stopControl.props.onPress();assert.equal(queueActions.length,1,'compact Stop still opens a confirmation');
stopSheets.at(-1)[2].find(action=>action.text==='Stop · keep files').onPress();
assert.deepEqual(queueActions.at(-1),['stop','example']);
compactJobs[0]={...compactJobs[0],status:'error',message:'Image request failed (403)'};
compactNodes=nodes(compactDownloads.render('DownloadList',{showHeading:false}));
assert.ok(compactNodes.some(node=>node.props?.children==='Image request failed (403)'),'compact layout preserves actionable failure text');
compactNodes.find(node=>node.props?.accessibilityLabel==='Retry Example').props.onPress();
assert.deepEqual(queueActions.at(-1),['resume','example']);
console.log('Compact download controls preserve labels, actions, error details and stop confirmation');
const readerWrites=[], readerCompletions=[], readerScripts=[], readerFocusEffects=[], chromeVisibility=[];
const readerChapterReads = [];
const readerLifecycle={currentState:'active',addEventListener:(_name,callback)=>{readerLifecycle.callback=callback;return {remove(){}};}};
let readerHistory={example:{chapter:'1',fraction:0.4,chapters:{'1':{fraction:0.4},'2':{fraction:0.7}}}};
const chapterView=component('../src/app/reader/[slug]/[chapter].tsx',{
  'react-native':{View:'View',Text:'Text',ScrollView:'ScrollView',ActivityIndicator:'ActivityIndicator',Animated:{},AppState:readerLifecycle},
  'react-native-webview':{WebView:'WebView'},
  'expo-router':{router:{},Stack:{Screen:'Screen'},useFocusEffect:callback=>readerFocusEffects.push(callback)},
  '../../../lib/storage':{chapterReadState:(_slug,id)=>{readerChapterReads.push(id);return {files:['file:///1.webp','file:///2.webp'],total:2,complete:true};},chapterDirectory:()=>({uri:'file:///reader'}),chapterFiles:()=>['file:///1.webp','file:///2.webp'],novelChapter:()=>null,localChapters:()=>['1','2'],chapterIntact:()=>true,readingHistory:()=>readerHistory,savePosition:(...args)=>readerWrites.push(args)},
  '../../../lib/parser':parser,
  '../../../lib/reader-html':{readerHtml:()=>'<html/>',readerChapterHtml:()=>'<section/>'},
  '../../../lib/reader-controls':{readerControls:null},
  '../../../components/ui':{ui:{},color:{},Icon:'Icon'},
  '../../../lib/app-state':{useDownloads:()=>[],useShelf:()=>({preferences:{},read:{},catalog:[{...story,chapterIds:['1','2','3']}],saved:{},detailsLoading:[],detailsErrors:{},loadDetails:()=>{},cancelDetails:()=>{},leaveChapter:()=>{},completeChapter:(...args)=>readerCompletions.push(args)})},
  '../../../components/download-drawer-context':{useDownloadDrawer:()=>()=>{}},
  '../../../components/action-sheet':{useActionSheet:()=>()=>{}},
  '../../../components/use-reader-navigation':{useReaderNavigation:()=>({prefetch(){},cancel:async()=>{}})},
  '../../../components/reader-options':{useReaderConveniences:()=>'',ReaderOptions:'ReaderOptions'},
}, {}, ['ChapterReader']);
const readerTree=chapterView.render('ChapterReader',{slug:'example',chapter:'1',hidden:true,setHidden:value=>chromeVisibility.push(value),optionsOpen:false,setOptionsOpen(){}});
const readerWeb=nodes(readerTree).find(node=>node.type==='WebView');
readerWeb.props.ref.current={injectJavaScript:script=>readerScripts.push(script)};
readerFocusEffects.forEach(callback=>callback());
const message=data=>readerWeb.props.onMessage({nativeEvent:{data:JSON.stringify(data)}});
readerWeb.props.onLoadEnd();
assert.equal(readerChapterReads.filter(id=>id==='1').length,1,'opening an intact chapter uses the same snapshot for its initial WebView load');
const readsBeforeControls = readerChapterReads.length;
message({chapter:'2',controls:'hide'});
assert.equal(chromeVisibility.at(-1),true);
assert.equal(readerChapterReads.length,readsBeforeControls,'reader chrome messages do not scan a neighboring chapter');
message({chapter:'1',fraction:0.5});
assert.deepEqual(readerWrites.at(-1),['example','1',0.5],'progress writes work without a native event timestamp');
message({chapter:'1',fraction:0.6});
readerLifecycle.currentState='background';readerLifecycle.callback('background');
assert.deepEqual(readerWrites.at(-1),['example','1',0.6],'backgrounding flushes the latest debounced progress');
message({chapter:'1',fraction:1,complete:true,snapshot:true});
assert.deepEqual(readerCompletions.at(-1),['example','1'],'a completion immediately before backgrounding is retained by its snapshot');
const writesAfterSnapshot=readerWrites.length;
message({chapter:'1',fraction:1,complete:true,snapshot:true});
assert.equal(readerWrites.length,writesAfterSnapshot,'identical crash-safe snapshots do not rewrite history');
message({chapter:'1',fraction:1,panel:{index:1,offset:.5},snapshot:true});
assert.deepEqual(structuredClone(readerWrites.at(-1)),['example','1',1,{index:1,offset:.5}],'a changed panel anchor is saved even if the fraction is unchanged');
readerLifecycle.currentState='active';readerLifecycle.callback('active');
assert.equal(chromeVisibility.at(-1),false,'returning to the app restores visible reader controls');
message({chapter:'1',fraction:0.65});message({activeChapter:'2'});
assert.deepEqual(readerWrites.at(-1),['example','1',0.65],'a continuous chapter transition flushes the outgoing chapter first');
readerWeb.props.onLoadStart();
const beforeReload=readerWrites.length;
message({chapter:'1',fraction:0});
assert.equal(readerWrites.length,beforeReload,'reloading HTML cannot overwrite stored progress with its initial zero');
readerWeb.props.onLoadEnd();
assert.ok(readerScripts.some(script=>script.includes('readerRestorePosition?.("2",0.7)')),'WebView reload restores the active continuous chapter and its saved position');
console.log('Reader lifecycle, timestamp-free progress, background completion and WebView reload recovery passed');
nativeControls.backgroundTransfers={};
const pollQueue=app().downloadQueue;
const pollingJob={series:story,native:true,status:'downloading',progress:0.1,completedChapters:0};
pollQueue.jobs=[pollingJob];pollQueue.pump=()=>{};
pollQueue.reconcileNative=()=>{pollingJob.progress=0.2;return new Set();};
const beforeHydration=catalogHydrations;
app();const stopNativePoll=provider.effects.find(effect=>effect.deps?.length===2&&effect.deps[0]===pollQueue).callback();
nativePoll();
await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(catalogHydrations,beforeHydration,'percentage-only updates never rescan the entire library');
pollQueue.reconcileNative=()=>{pollingJob.completedChapters=1;return new Set([story.slug]);};
nativePoll();await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(catalogHydrations,beforeHydration+1,'finishing a chapter refreshes its saved-file state');
assert.deepEqual(catalogScopes.at(-1),[story.slug],'download completion reads only the affected story folder');
stopNativePoll();pollQueue.jobs=[];
console.log('Native progress polling avoids library scans until chapter or transfer state changes');
let closingClock=0;
const closingState={active:true,hasPlan:true,state:'running'};
const closingNative={states:()=>JSON.stringify({job:closingState}),pause:async()=>{}};
const nativeClosing=component('../src/lib/background-downloads.ts',{
  expo:{NativeModule:class{},requireOptionalNativeModule:()=>closingNative},
  './network':{NetworkPaused:class extends Error{}},'./request-control':requestControl,
},{Date:{now:()=>closingClock+=30001}});
await assert.rejects(nativeClosing.render('stopTransfer','job'),/files were kept/i,'an unresponsive Android writer cannot leave cancellation spinning forever');
closingNative.pause=async()=>{closingState.active=false;};
await nativeClosing.render('stopTransfer','job');

let storageFocus;
const storageSheets=[], storageDeletes=[], summaries=[];
let scannedFiles=0;
const storageStory={...story,localChapters:['1','2','3'],hasLocalFiles:true};
let storageJobs=[{series:storageStory,chapters:['2'],selection:'2',status:'downloading'}];
const storageView=component('../src/app/storage.tsx',{
  'expo-router':{router:{},useFocusEffect:callback=>{storageFocus=callback;}},
  '../components/action-sheet':{useActionSheet:()=>(...args)=>storageSheets.push(args)},
  '../components/ui':{Page:'Page',ui:{},color:{},Icon:'Icon'},
  '../lib/app-state':{useDownloads:()=>storageJobs,useShelf:()=>({read:{example:{'1':'read','2':'read','3':'read'}},catalog:[storageStory],deleting:false,downloadBusy:()=>Boolean(storageJobs.length),startDownload(){},removeDownloads:async(...args)=>{storageDeletes.push(args);return true;}})},
  '../lib/library-tools':{formatBytes:value=>String(value),storageSummaryAsync:signal=>new Promise(resolve=>summaries.push({signal,resolve})),verifyChapterFilesAsync:async()=>{scannedFiles++;return {checked:1,damaged:1};}},
});
const storageNodes=()=>nodes(storageView.render('default',{}));
storageNodes();const blurStorage=storageFocus();
summaries[0].resolve({free:100,covers:0,stories:[{item:storageStory,bytes:20}]});await new Promise(resolve=>setTimeout(resolve,0));
const deleteReadControl=storageNodes().find(node=>node.type==='Pressable'&&nodes(node).some(child=>child.props?.children==='Delete read'));
assert.equal(deleteReadControl.props.disabled,false,'Storage keeps unrelated read-chapter deletion available during transfers');
deleteReadControl.props.onPress();storageSheets.at(-1)[2].find(action=>action.text==='Delete').onPress();
await new Promise(resolve=>setTimeout(resolve,0));
assert.deepEqual(storageDeletes[0][1],['1','3'],'Storage cleanup preserves only the chapters in the pending plan');
storageJobs=[];
const scanButton=storageNodes().find(node=>node.type==='Pressable'&&nodes(node).some(child=>child.props?.children==='Check & repair'));
scanButton.props.onPress();blurStorage();await new Promise(resolve=>setTimeout(resolve,10));
assert.equal(scannedFiles,0,'leaving Storage cancels its scan before touching more chapters');
assert.equal(storageSheets.length,1,'cancelled scans cannot open late repair menus');
storageNodes();storageFocus();
storageNodes().find(node=>node.type==='Pressable'&&nodes(node).some(child=>child.props?.children==='Check & repair')).props.onPress();
storageNodes().find(node=>node.props?.accessibilityLabel==='Cancel file check').props.onPress();
await new Promise(resolve=>setTimeout(resolve,10));
assert.equal(scannedFiles,0,'explicit Cancel stops a pending integrity check');
assert.ok(storageNodes().some(node=>node.props?.children==='Check cancelled.'));
console.log('Bounded native cancellation, scoped Storage deletion and cancellable screen-owned integrity scans passed');
const failedNative={series:story,native:false,status:'error',chapters:['1'],selection:'1',progress:0};
pollQueue.jobs=[failedNative];nativeControls.transferStates=()=>({example:{active:true,hasPlan:true,state:'running'}});
assert.equal(await app().removeDownloads(story,['1']),false,'an error label cannot bypass the native writer deletion guard');
assert.equal(await app().removeDownloads(story,['3']),true,'native safety guards still allow chapters outside its transfer plan');
pollQueue.jobs=[];nativeControls.transferStates=()=>({});
const transferNotices=[];let stoppedReaderTransfers=0;
const transfersModule=component('../src/lib/reader-transfers.ts',{
  './background-downloads':{backgroundTransfers:{readerProgress:async(...args)=>transferNotices.push(args)}},
});
const bulk={series:story,selection:'1',status:'paused',message:'Paused',progress:0};
const transferStore=new DownloadQueue([bulk],async()=>{});
const reader={chapter:'2'};
transferStore.readers.set(story.slug,reader);
const chapterTransfer=transfersModule.render('beginReaderTransfer',story,'2',()=>stoppedReaderTransfers++,job=>{reader.indicator=job;transferStore.publishView();});
assert.equal(transferStore.getSnapshot()[0].reader,true,'reader downloads join shared indicators without entering the persisted bulk queue');
assert.equal(transferStore.getSnapshot().length,1,'reader progress replaces the bulk row for the same story');
assert.equal(transferStore.jobs[0].reader,undefined);
const statusBeforeProgress=transferStore.getStatusSnapshot();
chapterTransfer.progress('Chapter 2 · 1/2 pages',0.5);
assert.equal(transferStore.getSnapshot()[0].progress,0.5);
assert.equal(transferStore.getStatusSnapshot(),statusBeforeProgress,'panel progress does not rerender status-only library subscribers');
chapterTransfer.stop();
chapterTransfer.stop();
assert.equal(stoppedReaderTransfers,1);
assert.equal(transferStore.getSnapshot()[0].status,'cancelling');
chapterTransfer.finish();chapterTransfer.progress('Late callback',0.9);
transferStore.readers.delete(story.slug);transferStore.publishView();
await new Promise(resolve=>setTimeout(resolve,0));
assert.deepEqual(transferStore.getSnapshot(),transferStore.jobs);
assert.equal(transferNotices.at(-1)[4],true,'notification updates finish with dismissal, never a resurrected late progress notification');

readerSaved.delete('mobile-chapter');readerShelf.connection={label:'Mobile data',warning:true};
nav=readerNavigation.render('useReaderNavigation','example','Example');readerFocus();
const confirmationsBeforeMobile=readerSheets.length;
nav.go('mobile-chapter');await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(readerSheets.length,confirmationsBeforeMobile,'cellular reading uses one connection confirmation instead of stacking a generic download confirmation');
const mobileRequest=readerFetches.at(-1);
mobileRequest.progress('Saving panels',0.5);
assert.equal(readerNavigation.render('useReaderNavigation','example','Example').progress,0.5,'reader buttons expose actual numeric download progress');
mobileRequest.resolve();await new Promise(resolve=>setTimeout(resolve,0));
readerShelf.connection={label:'Wi-Fi'};

let notificationPermission={granted:false,status:'denied',canAskAgain:true}, permissionPrompts=0;
const permissionModule=component('../src/lib/releases.ts',{
  'expo-notifications':{setNotificationHandler(){},setNotificationChannelAsync:async()=>{},AndroidImportance:{DEFAULT:3},getPermissionsAsync:async()=>notificationPermission,requestPermissionsAsync:async()=>{permissionPrompts++;return notificationPermission;}},
  'expo-background-task':{},'expo-task-manager':{defineTask(){}},'@react-native-community/netinfo':{},
  'react-native':{},'./parser':{},'./scraper':{},'./storage':{},'./release-policy':{},'./background-downloads':{},'./library-tools':{},
});
await permissionModule.render('requestReleasePermission',false);await permissionModule.render('requestReleasePermission',false);
assert.equal(permissionPrompts,0,'downloads do not repeatedly request a denied Android notification permission');
notificationPermission={granted:false,status:'undetermined',canAskAgain:true};
await Promise.all([permissionModule.render('requestReleasePermission',false),permissionModule.render('requestReleasePermission',false)]);
assert.equal(permissionPrompts,1,'concurrent first downloads share one Android permission request');
console.log('Single cellular confirmation, shared reader progress, cancellation, notification cleanup and permission deduplication passed');
const homeChapterRoutes=[], homeReads=[];let homeCatalogReady=true;
const resumeShortcut=component('../src/components/reading-shortcut.tsx',{
  'expo-router':{router:{push:route=>homeChapterRoutes.push(route)}},
  '../lib/app-state':{useShelf:()=>({read:{example:{}},catalogReady:homeCatalogReady})},
  '../lib/parser':parser,'../lib/reading-ux':readingUx,
  '../lib/storage':{readingHistory:()=>({example:{chapter:'1',fraction:0}})},
  './use-reader-navigation':{useReaderNavigation:()=>({busy:false,status:'',go:id=>homeReads.push(id)})},
});
const resumeHomeNodes=nodes(resumeShortcut.render('ReadingShortcut',{item:story,chapter:'1',history:{chapter:'1',fraction:0}}));
const resumeHomeButton=resumeHomeNodes.find(node=>node.props?.accessibilityLabel==='Resume chapter 1 · Example');
assert.ok(resumeHomeButton,'a previously opened first panel is resumable even at zero percent');
const homeChapterButton=resumeHomeNodes.find(node=>node.props?.accessibilityLabel==='Chapter list for Example');
assert.ok(!nodes(resumeHomeButton).includes(homeChapterButton),'the rightmost chapter control is separate from the resume tap target');
homeChapterButton.props.onPress();assert.equal(homeReads.length,0);
assert.equal(homeChapterRoutes.at(-1).params.chapters,'1','the shortcut requests the chapter-list anchor');
resumeHomeButton.props.onPress();assert.deepEqual(homeReads,['1']);
homeCatalogReady=false;
const bootNodes=nodes(resumeShortcut.render('ReadingShortcut',{item:{...story,localChapters:undefined},chapter:'1'}));
assert.ok(bootNodes.some(node=>node.props?.disabled&&node.props?.accessibilityLabel?.startsWith('Checking saved chapter')),'startup waits for local hydration instead of offering an incorrect download');
assert.ok(!bootNodes.some(node=>node.props?.children==='Download & read'),'a saved chapter never flashes a download action while storage is being checked');
homeCatalogReady=true;
console.log('Home Resume label and separate right-aligned chapter-list navigation passed');
let alertPermission=async()=>true, permissionAllowed=false, notificationPermissionCalls=0, schedulerCalls=0, optionWriteFails=false;
let controlPreferenceReads=0, controlStoryReads=0;
let alertPrefs={source:'asura',releaseNotifications:false,mobileData:'ask'};
const alertFlags={example:{bookmarked:true,autoDownload:true,notifyReleases:false},other:{bookmarked:true,notifyReleases:false}};
const permissionAlerts=[];
const alertState=component('../src/lib/app-state.tsx',{
  'expo-router':{usePathname:()=>'/series/example'},'react-native':{AppState:{currentState:'active',addEventListener:()=>({remove(){}})},Alert:{alert:(...args)=>permissionAlerts.push(args)}},
  '@react-native-community/netinfo':{},'./parser':parser,'./release-policy':releasePolicy,
  './storage':{catalogMetadata:()=>[story],loadPreferences:()=>{controlPreferenceReads++;return alertPrefs;},savePreferences:value=>{alertPrefs=value;},savedStories:()=>{controlStoryReads++;return alertFlags;},readChapters:()=>({}),releaseUpdates:()=>({}),loadDownloads:()=>[]},
  './scraper':{},'./network':{NetworkPaused:class extends Error{}},'./network-policy':{...networkPolicy,connectionLabel:()=>({label:'Wi-Fi'})},
  './releases':{releasePermissionGranted:async()=>permissionAllowed,requestReleasePermission:async()=>{notificationPermissionCalls++;return permissionAllowed=await alertPermission();},configureBackgroundReleaseChecks:async()=>{schedulerCalls++;throw Error('Android scheduler unavailable');}},
  './download-queue':{restoredDownloads:()=>[],DownloadQueue:class{jobs=[];}},
  './request-control':requestControl,'./background-downloads':{},
  './library-tools':{updateStoryOptions:(slug,change)=>{
    if(optionWriteFails)throw Error('Storage unavailable');
    const next={...alertFlags[slug],...change};if(change.autoDownload||change.notifyReleases)next.bookmarked=true;if(!next.bookmarked){next.autoDownload=false;next.notifyReleases=false;}alertFlags[slug]=next;return {...alertFlags};
  }},
});
const notificationState=()=>alertState.render('AppProvider',{}).props.value;
const releaseButtonNodes=()=>{
 const state=notificationState();Object.assign(releaseShelf,{preferences:state.preferences,saved:state.saved,pendingNotifications:state.pendingNotifications,toggleAutoDownload:state.toggleAutoDownload,toggleStoryNotifications:state.toggleStoryNotifications,setStoryNotifications:state.setStoryNotifications});
 return nodes(releaseActions.render('ReleaseActions',{item:story}));
};
const firstAlertEnable=notificationState().setStoryNotifications('example',true);
assert.equal(notificationState().pendingNotifications.example,true,'the bell reflects the requested change before Android responds');
let actionButtons=releaseButtonNodes();
assert.equal(actionButtons.find(node=>node.props?.accessibilityLabel==='New chapter notifications').props.accessibilityState.checked,true);
assert.ok(!actionButtons.some(node=>node.type==='ActivityIndicator'),'a notification toggle is not replaced by a loading spinner');
const autoButton=actionButtons.find(node=>node.props?.accessibilityLabel==='Auto-download new chapters');
assert.notEqual(autoButton.props.disabled,true,'pending notification permission does not disable auto-download');
autoButton.props.onPress();assert.equal(notificationState().saved.example.autoDownload,false);
autoButton.props.onPress();assert.equal(notificationState().saved.example.autoDownload,true,'rapid taps use current state even before a component rerenders');
const schedulesAfterAutoDownload = schedulerCalls;
await firstAlertEnable;
assert.equal(notificationState().saved.example.notifyReleases,true);
assert.equal(schedulerCalls,schedulesAfterAutoDownload,'the bell handler never touches Android background scheduling');

await notificationState().setStoryNotifications('example',false);
const beforeFastEnable=notificationPermissionCalls;
const fastEnable=notificationState().setStoryNotifications('example',true);
assert.equal(notificationState().saved.example.notifyReleases,true,'already-authorized notifications change in the same handler without awaiting native work');
await fastEnable;assert.equal(notificationPermissionCalls,beforeFastEnable,'already-authorized per-story toggles do not recheck permission');
const bellButton=releaseButtonNodes().find(node=>node.props?.accessibilityLabel==='New chapter notifications');
const readsBeforeBell=[controlPreferenceReads,controlStoryReads];
await bellButton.props.onPress();assert.equal(notificationState().saved.example.notifyReleases,false);
await bellButton.props.onPress();assert.equal(notificationState().saved.example.notifyReleases,true,'a reused bell handler follows the latest state');
assert.deepEqual([controlPreferenceReads,controlStoryReads],readsBeforeBell,'an authorized bell tap uses the current in-memory settings');
notificationState();const autoKey=alertState.effects.find(effect=>effect.deps?.length===3&&typeof effect.deps[1]==='string').deps[1];
notificationState().toggleStory('example','liked');notificationState().setStoryOptions('example',{list:'reading'});notificationState();
assert.equal(alertState.effects.find(effect=>effect.deps?.length===3&&typeof effect.deps[1]==='string').deps[1],autoKey,'likes and reading lists do not trigger automatic-download library scans');
const refreshNotificationPermission=async()=>{notificationState();const stop=alertState.effects.at(-1).callback();await new Promise(resolve=>setTimeout(resolve,0));stop();};
permissionAllowed=false;await refreshNotificationPermission();assert.equal(notificationState().preferences.releaseNotifications,false,'revoked Android permission is reflected');
let acceptAlertPermission;
alertPermission=()=>new Promise(resolve=>{acceptAlertPermission=resolve;});
notificationState().setStoryOptions('example',{notifyReleases:false});notificationState().setStoryOptions('other',{notifyReleases:false});
const permissionBeforeConcurrent=notificationPermissionCalls;
const firstStory=notificationState().setStoryNotifications('example',true), secondStory=notificationState().setStoryNotifications('other',true);
assert.equal(notificationPermissionCalls,permissionBeforeConcurrent+1,'different stories share one permission request instead of dropping the second tap');
assert.equal(notificationState().pendingNotifications.other,true);
acceptAlertPermission(true);await Promise.all([firstStory,secondStory]);
assert.equal(notificationState().saved.example.notifyReleases,true);assert.equal(notificationState().saved.other.notifyReleases,true);
permissionAllowed=false;await refreshNotificationPermission();notificationState().setStoryOptions('example',{notifyReleases:false});
const staleEnable=notificationState().setStoryNotifications('example',true);
await notificationState().toggleStoryNotifications('example');assert.equal(notificationState().pendingNotifications.example,undefined);
acceptAlertPermission(true);await staleEnable;
assert.equal(notificationState().saved.example.notifyReleases,false,'a newer bell-off tap overrides late permission approval');
permissionAllowed=false;await refreshNotificationPermission();
const staleBookmarkEnable=notificationState().setStoryNotifications('example',true);
notificationState().setStoryOptions('example',{bookmarked:false});assert.equal(notificationState().pendingNotifications.example,undefined);
acceptAlertPermission(true);await staleBookmarkEnable;
assert.equal(notificationState().saved.example.bookmarked,false,'unbookmark cancels a pending alert intent immediately');
notificationState().setStoryOptions('example',{bookmarked:true,notifyReleases:false});notificationState().setStoryOptions('other',{notifyReleases:false});
permissionAllowed=false;await refreshNotificationPermission();
const pendingGlobal=notificationState().setStoryNotifications('example',true);
await notificationState().setReleaseNotifications(false);assert.equal(Object.keys(notificationState().pendingNotifications).length,0);
acceptAlertPermission(true);await pendingGlobal;
assert.equal(notificationState().preferences.releaseNotifications,false,'global notification-off cannot be undone by an older permission request');
permissionAllowed=false;await refreshNotificationPermission();alertPermission=async()=>false;
await notificationState().setStoryNotifications('example',true);
assert.equal(notificationState().saved.example.notifyReleases,false);assert.equal(notificationState().pendingNotifications.example,undefined,'permission denial removes the pending visual state');
assert.equal(permissionAlerts.at(-1)[0],'Notifications are disabled');
const likedBefore=notificationState().saved.example.liked;optionWriteFails=true;notificationState().toggleStory('example','liked');optionWriteFails=false;
assert.equal(notificationState().saved.example.liked,likedBefore);assert.equal(notificationState().notice,'Storage unavailable','failed local writes are explained instead of silently pretending a toggle worked');
console.log('Immediate bell feedback, permission sharing, rapid taps, cancellation, unrelated-control independence and scheduler isolation passed');
const scopedVerify=verifiedRetry.render('useSourceRetry',()=>{},'asura');verifiedRetry.effects.forEach(effect=>effect.callback());retryFocus();scopedVerify();
assert.equal(verificationRoutes.at(-1).params.source,'asura');
let verificationFocus, verificationNetwork, finishVerificationProbe, verificationSignal, verifiedSessions=0, verificationBacks=0;
const verifyPage=component('../src/app/verify-source.tsx',{
 'react-native':{ActivityIndicator:'ActivityIndicator',Text:'Text',View:'View',AppState:{currentState:'active',addEventListener:()=>({remove(){}})}},
 'react-native-webview':{WebView:'WebView'},
 'expo-router':{router:{back:()=>verificationBacks++},useLocalSearchParams:()=>({source:'asura'}),useFocusEffect:callback=>{verificationFocus=callback;}},
 '@react-native-community/netinfo':{addEventListener:callback=>{verificationNetwork=callback;return ()=>{};}},
 '../lib/parser':parser,'../lib/app-state':{useDownloads:()=>[],useShelf:()=>({sourceSessionChanged:()=>verifiedSessions++,resumeDownload(){}})},
 '../lib/network':{networkGuard:()=>async()=>{}},
 '../lib/source-session':{sourceVerificationUrl:()=>story.url,isVerificationHost:url=>new URL(url).hostname==='asurascans.com'},
 '../lib/verification-policy':{verificationObserver:()=>'',verificationNavigationAllowed:()=>true,verificationNetworkKey:state=>state.type},
 '../lib/scraper':{verifySourceSession:(_url,_guard,signal)=>{verificationSignal=signal;return new Promise(resolve=>{finishVerificationProbe=resolve;});}},
 '../components/ui':{ui:{},color:{},Icon:'Icon'},
});
const verificationNodes=()=>nodes(verifyPage.render('default',{}));
verificationNodes();let closeVerification=verificationFocus();const stopVerificationNetwork=verifyPage.effects[0].callback();
verificationNetwork({type:'wifi',isConnected:true,details:{isConnectionExpensive:false}});await new Promise(resolve=>setTimeout(resolve,0));
let browserVerification=verificationNodes().find(node=>node.type==='WebView');
browserVerification.props.onMessage({nativeEvent:{data:JSON.stringify({type:'source-ready',url:story.url})}});
verificationNodes();verifyPage.effects.at(-1).callback();assert.ok(verificationSignal);
closeVerification();assert.equal(verificationSignal.aborted,true,'leaving verification aborts the access probe');
finishVerificationProbe();await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(verificationBacks,0,'a late access result cannot navigate another screen backwards');
assert.equal(verifiedSessions,0,'an abandoned probe cannot claim successful verification');
verificationNodes();closeVerification=verificationFocus();browserVerification=verificationNodes().find(node=>node.type==='WebView');
browserVerification.props.onError({nativeEvent:{description:'Connection failed'}});
assert.ok(!verificationNodes().some(node=>node.type==='ActivityIndicator'),'a failed verification page never leaves an endless loading indicator');
closeVerification();stopVerificationNetwork();
console.log('Verification focus ownership, late-result rejection and terminal loading feedback passed');

readerShelf.downloads=[{series:{...story,slug:'example'},status:'downloading',chapters:['41'],selection:'41',progress:0}];
const fetchesBeforeQueuedRead=readerFetches.length;
const queuedRead=readerNavigation.render('useReaderNavigation','example','Example');
const leaveQueuedRead=readerFocus();
queuedRead.go('41');
await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(readerRoutes.at(-1).params.chapter,'41','a queued chapter opens the progressive reader even before its first panel arrives');
assert.equal(readerFetches.length,fetchesBeforeQueuedRead,'opening queued panels never starts a competing Read now download or holds the queue');
leaveQueuedRead();readerShelf.downloads=[];
console.log('Queued chapter reading opens immediately without replacing the active download passed');

// A late transfer may finish after the user has already selected another chapter.
const contextOpens=[], contextRequests=[];
const normalFetch=readerShelf.fetchReaderChapter;
readerShelf.fetchReaderChapter=(_slug,id,_automatic,signal)=>new Promise(resolve=>contextRequests.push({id,signal,resolve}));
readerSaved.delete('61');
const oldContext=readerNavigation.render('useReaderNavigation','example','Example',{next:'61',onOpen:id=>contextOpens.push(id),readingChapter:'1'});
const leaveContext=readerFocus();readerNavigation.effects.at(-1).callback();
oldContext.go('61',true);await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(contextRequests.length,1);
const newContext=readerNavigation.render('useReaderNavigation','example','Example',{next:'3',onOpen:id=>contextOpens.push(id),readingChapter:'2'});
readerNavigation.effects.at(-1).callback();
assert.equal(contextRequests[0].signal.aborted,true,'changing active chapter cancels its stale reader-owned request');
newContext.go('1');await new Promise(resolve=>setTimeout(resolve,0));
assert.deepEqual(contextOpens,['1'],'another saved chapter remains immediately available after cancellation');
contextRequests[0].resolve();await new Promise(resolve=>setTimeout(resolve,0));
assert.deepEqual(contextOpens,['1'],'a source ignoring abort cannot navigate away when its old request finally completes');
leaveContext();readerShelf.fetchReaderChapter=normalFetch;
readerShelf.downloads=[{series:{...story,slug:'example'},status:'downloading',chapters:['71','72'],selection:'71,72',progress:0}];
const callsBeforeQueuedPrefetch=readerFetches.length, queuedPrepared=[];
const queueAware=readerNavigation.render('useReaderNavigation','example','Example',{next:'71',afterNext:'72',readingChapter:'1'});
const leaveQueueAware=readerFocus();readerNavigation.effects.forEach(effect=>effect.callback());
await queueAware.prefetch(.8,id=>queuedPrepared.push(id));
assert.equal(readerFetches.length,callsBeforeQueuedPrefetch,'prefetch attaches queued neighbors without a competing reader writer or queue wait');
assert.deepEqual(queuedPrepared,['71','72']);leaveQueueAware();readerShelf.downloads=[];

// Pause/cancel must reach an automatic reader writer as well as the bulk queue.
intactReaderChapters.delete('2');readerNetwork={type:'wifi',isConnected:true,details:{isConnectionExpensive:false}};
readerApp().downloadQueue.allowReaderPrefetch('example');readerApp().downloadQueue.jobs=[];
const pausedWriter=readerApp().fetchReaderChapter('example','2',true,new AbortController().signal,()=>{});
const pausedRejection=assert.rejects(pausedWriter,{name:'AbortError'});
await new Promise(resolve=>setTimeout(resolve,0));
readerApp().pauseDownload('example');
assert.equal(directReaderCalls.at(-1).signal.aborted,true,'pause aborts automatic prefetch, not just visible manual reader transfers');
closeReaderWriter();await pausedRejection;
const callsAfterPause=directReaderCalls.length;
await assert.rejects(readerApp().fetchReaderChapter('example','2',true,new AbortController().signal,()=>{}),/paused or cancelled/);
assert.equal(directReaderCalls.length,callsAfterPause,'paused downloads are not restarted through the prefetch fallback');
readerApp().downloadQueue.allowReaderPrefetch('example');
const cancelledWriter=readerApp().fetchReaderChapter('example','2',true,new AbortController().signal,()=>{});
const cancelledRejection=assert.rejects(cancelledWriter,{name:'AbortError'});
await new Promise(resolve=>setTimeout(resolve,0));
readerDeletions.length=0;
let cancellationDone=false;
const cancelWithDelete=readerApp().cancelDownload('example',true).then(()=>{cancellationDone=true;});
await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(cancellationDone,false,'cancel-and-delete waits for the reader writer to close');
assert.equal(readerDeletions.length,0,'files are never deleted underneath an active reader writer');
assert.equal(readerApp().startDownload(readerStory,'2'),false,'new work cannot race cancellation after a writer has been aborted');
closeReaderWriter();await cancelledRejection;await cancelWithDelete;
assert.equal(readerDeletions.at(-1)[0],'example');assert.equal(readerDeletions.at(-1)[1].length,0);
assert.equal(readerDeletions.at(-1)[2],true,'cancel-and-delete works even when only a reader transfer existed');
assert.equal(readerApp().downloadQueue.canPrefetchReader('example'),false,'cancel suppresses later speculative reader transfers');
assert.equal(readerApp().downloadBusy('example'),false);
console.log('Late chapter navigation, queue-aware prefetch, pause propagation and drained reader cancellation passed');

chapterView.render('ChapterReader',{slug:'example',chapter:'1',hidden:true,setHidden(){},optionsOpen:false,setOptionsOpen(){}});
const syncMountedNeighbors=chapterView.effects.find(effect=>effect.callback.name==='syncNeighbors');
readerScripts.length=0;syncMountedNeighbors.callback();
const firstMountRequests=readerScripts.filter(script=>script.includes('readerAttachChapter')).length;
readerScripts.length=0;syncMountedNeighbors.callback();
assert.ok(firstMountRequests>0);
assert.equal(readerScripts.filter(script=>script.includes('readerAttachChapter')).length,firstMountRequests,'React must resend neighbor mounts after the WebView may have trimmed them; stale publication caches cannot block reverse navigation');
const unrelatedQueue=[{series:{slug:'example'},selection:'2',chapters:['2'],status:'downloading'}];
assert.equal(downloadDisplay.chapterDownloadStatus(unrelatedQueue,'example','1'),'stopped','a different chapter downloading cannot make a stopped chapter show as active');
assert.equal(downloadDisplay.chapterDownloadStatus(unrelatedQueue,'example','2'),'downloading');
unrelatedQueue[0].status='paused';assert.equal(downloadDisplay.chapterDownloadStatus(unrelatedQueue,'example','2'),'paused');
console.log('Trimmed-neighbor remounts and per-chapter rather than per-story pending state passed');

readerStopError=Error('Native writer is still closing');
const deletionsBeforeFailedStop=readerDeletions.length;
await readerApp().cancelDownload('example',true);
assert.equal(readerDeletions.length,deletionsBeforeFailedStop,'a failed writer stop must retain files');
assert.match(readerApp().notice,/Native writer is still closing/,'a cancellation failure is shown instead of becoming an unhandled promise rejection');
readerStopError=undefined;

// A newer pause must invalidate an older resume waiting for Android to close.
const intentQueue=app().downloadQueue;
intentQueue.jobs=[{series:story,status:'paused',native:false,selection:'1',progress:0,message:'Paused'}];
nativeControls.backgroundTransfers={pause:async()=>{}};
let closeBeforeResume;
nativeControls.stopTransfer=()=>new Promise(resolve=>{closeBeforeResume=resolve;});
app().resumeDownload('example');app().pauseDownload('example');
closeBeforeResume();await new Promise(resolve=>setTimeout(resolve,0));
assert.equal(intentQueue.jobs[0].status,'paused','a delayed resume cannot override a more recent pause');
intentQueue.jobs=[];nativeControls.backgroundTransfers=null;
console.log('Latest download intent wins while native writers are closing passed');

const restoredCancel = slug => ({
  series: {...story,slug}, selection:'1', native:true, status:'cancelling', progress:.5, message:'Cancelling…',
  cancelDeleteFiles:slug==='delete-after-restart',
});
let restoredJobs = [
  restoredCancel('keep-after-restart'), restoredCancel('delete-after-restart'),
  {...restoredCancel('paused-after-restart'),status:'paused',pauseRequested:true},
];
const replayEvents=[], closeRestoredWriters=new Map();
const replay = component('../src/lib/use-download-coordinator.ts',{
  'react-native':{AppState:{currentState:'active'}}, '@react-native-community/netinfo':{}, './parser':parser,
  './scraper':{downloadChapters:()=>assert.fail('stopped downloads must not start')}, './release-policy':releasePolicy,
  './storage':{
    loadDownloads:()=>restoredJobs, loadDownloadStops:()=>[], loadPreferences:()=>({deleteAfterReading:false}), saveDownloadStop(){},
    patchDownloads:patch=>{restoredJobs=applyDownloadPatch(restoredJobs,patch);return true;},
    deleteChapters:slug=>replayEvents.push(['delete',slug]),
  },
  './releases':{}, './download-queue':{DownloadQueue}, './library-tools':{},
  './background-downloads':{
    backgroundTransfers:{syncQueue(){}},
    recoverableTransferPlans:()=>[],
    transferStatesFor:ids=>Object.fromEntries(ids.map(id=>[id,{state:'paused',active:false,hasPlan:true,message:'Paused',progress:.5}])),
    async stopTransfer(slug, discard) {
      await new Promise(resolve=>{replayEvents.push(['stop',slug]);closeRestoredWriters.set(slug,resolve);});
      if(discard) replayEvents.push(['discard',slug]);
    },
  },
}).render('useDownloadCoordinator',{
  pathname:'/library', noticeScope:{current:'/library'}, showFailure:error=>assert.fail(error),
  refreshCatalog:async()=>{}, setNotice(){},setNetworkNotice(){},reloadPreferences(){},publishSaved(){},
});
replay.restoreDownloads();
replay.restoreDownloads();
await new Promise(resolve=>setTimeout(resolve,0));
assert.deepEqual(replayEvents,[['stop','keep-after-restart'],['stop','delete-after-restart']],'a second restoration cannot replay in-flight cancellations');
assert.equal(restoredJobs.filter(job=>job.status==='cancelling').length,2,'restart keeps durable cancellation until the writers close');
for (const close of closeRestoredWriters.values()) close();
await new Promise(resolve=>setTimeout(resolve,0));
assert.deepEqual(replayEvents.slice(2),[['discard','keep-after-restart'],['discard','delete-after-restart'],['delete','delete-after-restart']]);
assert.deepEqual(restoredJobs.map(job=>[job.series.slug,job.status]),[['paused-after-restart','paused']]);
console.log('Coordinator restart replays each saved cancellation once, preserves its deletion choice, and keeps explicit pauses');
