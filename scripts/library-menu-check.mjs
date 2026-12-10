import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as parser from "../src/lib/parser.ts";
import * as readingUx from "../src/lib/reading-ux.ts";

// Click the real component's handlers with native presentation stubbed out.
const alerts = [], routes = [], deletions = [];
let busy = false, cursor = 0; const slots=[];
const story = { status: "Ongoing", slug: "example", title: "Example", hasLocalFiles: true, localChapters: ["1"] };
const edits=[];
const bulkEdits=[];
const shelf = { catalogReady:true, setStoriesOptions:(slugs,change)=>{bulkEdits.push([slugs,change]);edits.push(...slugs.map(slug=>[slug,change]));},setStoryOptions:(...args)=>edits.push(args),pauseDownload:()=>{}, catalog: [story], saved: {example:{bookmarked:true}}, read: {}, updates: {}, deleting: false, downloadBusy: () => busy, removeDownloads: async (...args) => deletions.push(args) };
const element = (type, props) => ({ type, props });
const modules = {
  "react/jsx-runtime": { jsx: element, jsxs: element },
  react: { useState: initial => {const at=cursor++;if(!(at in slots))slots[at]=typeof initial==="function"?initial():initial;return [slots[at],value=>{slots[at]=typeof value==="function"?value(slots[at]):value;}];}, useDeferredValue: value => value, useMemo: fn => fn(), useCallback: value => value },
  "react-native": { TextInput:"TextInput",ActivityIndicator:"ActivityIndicator",FlatList: "FlatList", RefreshControl: "RefreshControl", Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", View: "View", Alert: { alert: (...args) => alerts.push(args) } },
  "react-native-safe-area-context": { SafeAreaView: "SafeAreaView" },
  "expo-router": { router: { push: route => routes.push(route) }, useFocusEffect: () => {}, useLocalSearchParams: () => ({}) },
  "../../lib/app-state": { useDownloads:()=>[],useShelf: () => shelf },
  "../../components/action-sheet": { useActionSheet: () => (...args) => alerts.push(args) },
  "../../lib/storage": { readingHistory: () => ({}) },
  "../../lib/reading-ux": readingUx,
  "../../lib/parser": parser,
  "../../components/reading-action": {ReadingAction:"ReadingAction"},
  "../../lib/release-policy": { unreadReleases: () => [] },
  "../../components/ui": { PageHeading: "PageHeading", Chip: "Chip", Cover: "Cover", Icon: "Icon", color: {}, ui: {} },
  "../../components/refresh-bar": { RefreshBar: "RefreshBar" },
  "../../components/series-card": { openSeries: () => {} },
  "../../components/story-row": { PublicationStatus: "PublicationStatus" },
  "../../components/download-list": { DownloadList: "DownloadList" },
  "../../components/story-options": { READING_LISTS: [["reading","Reading"]] },
};
const compiled = ts.transpileModule(readFileSync(new URL("../src/app/(tabs)/library.tsx", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const exports = {};
vm.runInNewContext(compiled, { exports, require: name => { if(name.endsWith("/pressable"))return {Pressable:"Pressable"}; assert.ok(modules[name], name); return modules[name]; } });
function nodes(node) { return Array.isArray(node) ? node.flatMap(nodes) : node && typeof node === "object" ? [node, ...nodes(node.props?.children)] : []; }
const render=()=>{cursor=0;return exports.default();};
const root = render();
const list = nodes(root).find(node => node.type === "FlatList");
assert.ok(list, "library uses a virtualized list");
assert.equal(list.props.data.length, 1);
const libraryTabs=nodes(list.props.ListHeaderComponent).filter(node=>node.props?.accessibilityRole==='tab');
assert.equal(libraryTabs.length,3);
const countedTab=libraryTabs.find(node=>node.props.accessibilityLabel==='Downloads, 1 story');
assert.ok(countedTab,'icon tab exposes its name and actual count to accessibility');
assert.ok(nodes(countedTab).some(node=>node.type==='Text'&&node.props.children.join?.("")==="Downloads · 1"),'Downloads displays its actual story count');
assert.equal(countedTab.props.accessibilityState.selected,false);
assert.equal(libraryTabs.every(tab=>nodes(tab).some(node=>node.type==='Icon')),true,'all library tabs use compact icons');
const bookmarkTab=libraryTabs.find(node=>node.props.accessibilityLabel.startsWith('Reading list,'));
bookmarkTab.props.onPress();
assert.ok(nodes(nodes(render()).find(node=>node.type==='FlatList').props.ListHeaderComponent).some(node=>node.props?.accessibilityRole==='tab'&&node.props.accessibilityLabel.startsWith('Reading list,')&&node.props.accessibilityState.selected),'icon tabs still switch library scope');
countedTab.props.onPress();
let activeList=nodes(render()).find(node=>node.type==='FlatList');
nodes(activeList.props.ListHeaderComponent).find(node=>node.props?.accessibilityLabel==='Filter: All stories').props.onPress();
alerts.at(-1)[2].find(action=>action.text==='Unread chapters').onPress();
assert.equal(nodes(render()).find(node=>node.type==='FlatList').props.data.length,1,'Unread shows stories with unread saved chapters');
shelf.read={example:{'1':'read'}};
assert.equal(nodes(render()).find(node=>node.type==='FlatList').props.data.length,0,'read status updates filtered membership immediately');
countedTab.props.onPress();
assert.equal(nodes(render()).find(node=>node.type==='FlatList').props.data.length,1,'choosing a category clears hidden status filters');
shelf.read={};
story.chapterIds=['0','1','2'];
const downloadAction=nodes(nodes(render()).find(node=>node.type==='FlatList').props.renderItem({item:story})).find(node=>node.type==='ReadingAction');
assert.equal(downloadAction.props.chapter,'1','Downloads points to a saved chapter even when earlier chapters exist online');

assert.ok(!nodes(list.props.ListHeaderComponent).some(node => node.type === "DownloadList"), "queue controls live in the shared drawer rather than expanding the library header");
assert.equal(list.props.refreshControl.type, "RefreshControl");
assert.ok(!nodes(root).some(node => node.props?.accessibilityLabel === "Library actions for Example"), "rows are created lazily");
shelf.catalog = Array.from({length: 1500}, (_, index) => ({...story, slug: `story-${index}`}));
const large = nodes(render()).find(node => node.type === "FlatList");
assert.equal(large.props.data.length, 1500);
assert.equal(large.props.initialNumToRender, 8);
const button = nodes(list.props.renderItem({item: story})).find(node => node.props?.accessibilityLabel === "Library actions for Example");
assert.ok(button?.props.onPress, "library dots expose a working action handler");
button.props.onPress();
const actions = alerts.at(-1)[2];
assert.ok(actions.some(action => action.style === "cancel"), "the action sheet can be dismissed without choosing an operation");
actions.find(action => action.text === "Saved chapters").onPress();
assert.equal(routes.at(-1).params.filter, "downloaded");
const erase = actions.find(action => action.text === "Delete saved files");
erase.onPress();
assert.equal(deletions.length, 0, "opening the menu or confirmation cannot delete files");
alerts.at(-1)[2].find(action => action.text === "Delete").onPress();
assert.equal(deletions.length, 1);
assert.equal(deletions[0][0].slug, story.slug); assert.equal(deletions[0][2], true);
busy = true; erase.onPress();
assert.equal(alerts.at(-1)[0], "Download in progress");
assert.equal(deletions.length, 1, "active downloads block deletion");
console.log("Library menu navigation, confirmation and download guard checks passed");

shelf.catalog=[story,{...story,slug:'automatic',title:'Automatic',alternativeTitles:['Ragnar: L’Héritier de la Lame']}];
shelf.saved={automatic:{bookmarked:true,autoDownload:true}};
const autoTab=nodes(nodes(render()).find(node=>node.type==='FlatList').props.ListHeaderComponent).find(node=>node.props?.accessibilityRole==='tab'&&node.props.accessibilityLabel?.startsWith('Auto-downloads,'));
assert.ok(autoTab);autoTab.props.onPress();
assert.deepEqual(nodes(render()).find(node=>node.type==='FlatList').props.data.map(item=>item.slug),['automatic'],'Auto-downloads contains only enabled stories');

const findList=()=>nodes(render()).find(node=>node.type==='FlatList');
const libraryHeader=()=>nodes(findList().props.ListHeaderComponent);
libraryHeader().find(node=>node.props?.accessibilityRole==='tab'&&node.props.accessibilityLabel?.startsWith('Downloads,')).props.onPress();
libraryHeader().find(node=>node.props?.accessibilityLabel==='Search your library').props.onChangeText('auto');
assert.deepEqual(findList().props.data.map(item=>item.slug),['automatic'],'search filters the active shelf');
libraryHeader().find(node=>node.props?.accessibilityLabel==='Search your library').props.onChangeText('lheritier');
assert.deepEqual(findList().props.data.map(item=>item.slug),['automatic'],'alternate provider titles find the canonical library entry');
libraryHeader().find(node=>node.props?.accessibilityLabel==='Clear library search').props.onPress();
assert.equal(findList().props.data.length,2);
assert.equal(libraryHeader().find(node=>node.type==='PageHeading').props.action,undefined);
nodes(findList().props.renderItem({item:story})).find(node=>node.props?.onLongPress).props.onLongPress();
assert.equal(nodes(findList().props.renderItem({item:story})).find(node=>node.props?.accessibilityLabel==='Select Example').props.accessibilityState.checked,true);
let selectionNodes=nodes(render());
selectionNodes.find(node=>node.props?.accessibilityLabel==='Select all stories').props.onPress();
nodes(render()).find(node=>node.props?.accessibilityLabel==='Bulk library actions').props.onPress();
alerts.at(-1)[2].find(action=>action.text==='Move to Reading').onPress();
assert.equal(bulkEdits.length,1,'a bulk selection dispatches one storage mutation');
assert.deepEqual(edits.map(([slug,change])=>[slug,change.list]),[['example','reading'],['automatic','reading']]);
assert.ok(!nodes(render()).some(node=>node.props?.accessibilityLabel==='Bulk library actions'),'bulk list changes exit selection mode');
libraryHeader().find(node=>node.props?.accessibilityLabel?.startsWith('Downloads,')).props.onPress();
shelf.catalog = [
  {...story, slug:'finished', status:'Completed'},
  {...story, slug:'hiatus', status:'On hiatus'},
  {...story, slug:'active-hiatus', status:'On hiatus'},
  story,
];
shelf.saved = {'active-hiatus':{bookmarked:true,list:'reading'}};
assert.deepEqual(findList().props.data.map(item=>item.slug),['active-hiatus','example','hiatus','finished']);
shelf.catalog=[{...story,slug:'a',title:'A',status:'Completed',updatedAt:'2026-12-09'},{...story,slug:'b',title:'B',updatedAt:'2026-12-01'}];
libraryHeader().find(node=>node.props?.accessibilityLabel==='Sort: Recent activity').props.onPress();
alerts.at(-1)[2].find(action=>action.text==='Title').onPress();
assert.deepEqual(findList().props.data.map(item=>item.slug),['a','b'],'Title sorting does not group by publication status first');
libraryHeader().find(node=>node.props?.accessibilityLabel==='Sort: Title').props.onPress();
alerts.at(-1)[2].find(action=>action.text==='Recently updated').onPress();
assert.deepEqual(findList().props.data.map(item=>item.slug),['a','b'],'Recently updated uses release date before publication status');
console.log('Library search, long-press selection, status ordering and bulk changes passed');
