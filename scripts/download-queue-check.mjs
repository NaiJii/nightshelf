import assert from 'node:assert/strict';
import { registerHooks, createRequire } from 'node:module';
import { throwIfAborted, withAbort } from '../src/lib/request-control.ts';
const hook = registerHooks({resolve(specifier,context,next){
  if(specifier==='./request-control' && context.parentURL?.endsWith('/download-queue.ts'))return next(new URL('../src/lib/request-control.ts',import.meta.url).href,context);
  return next(specifier,context);
}});
const { DownloadQueue } = await import('../src/lib/download-queue.ts'); hook.deregister();
const {AbortController:LegacyAbortController}=createRequire(import.meta.url)('abort-controller');
const legacy=new LegacyAbortController();
assert.equal(typeof legacy.signal.throwIfAborted,'undefined','exercise the same legacy signal shape used by React Native');
const blocked=withAbort(()=>new Promise(()=>{}),legacy.signal); legacy.abort();
await assert.rejects(()=>blocked,{name:'AbortError'});
assert.throws(()=>throwIfAborted(legacy.signal),{name:'AbortError'});

const tick = () => new Promise(resolve => setImmediate(resolve));
function borrowQueue(queue) {
  let open, release;
  const ready = new Promise(resolve => { open = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const done = queue.withReader(() => { open(); return hold; });
  return { ready, release, done };
}
const tasks = new Map(), removed = [], changes = [];
let active = 0, peak = 0, foreground = true;
const series = slug => ({slug,title:slug,url:`https://asurascans.com/comics/${slug}`});
let updateProgress, queueReads=0, queueWrites=0;
const isolated = new DownloadQueue([], async (_,__,progress) => { updateProgress=progress; return new Promise(()=>{}); }, {
  loadJobs:()=>{queueReads++;return [];}, save:()=>{queueWrites++;},
});
let progressEvents=0;const unsubscribe=isolated.subscribe(()=>progressEvents++);
isolated.enqueue(series('isolated'),'1');await tick();
const statusBeforeProgress=isolated.getStatusSnapshot(), progressBefore=isolated.getSnapshot();
const readsBeforeProgress=queueReads, writesBeforeProgress=queueWrites;
updateProgress('Panel 1',0.2);updateProgress('Panel 2',0.3);
assert.equal(queueReads,readsBeforeProgress,'panel progress does not reread the saved queue');
assert.equal(queueWrites,writesBeforeProgress,'panel progress does not write a queue checkpoint');
assert.equal(isolated.getStatusSnapshot(),statusBeforeProgress,'progress does not invalidate status-only subscribers or the application context');
assert.notEqual(isolated.getSnapshot(),progressBefore,'progress indicators receive immutable updated snapshots');
assert.equal(progressBefore[0].progress,0,'previous snapshots are never mutated');
assert.ok(progressEvents>=3);
isolated.pause('isolated');
assert.notEqual(isolated.getStatusSnapshot(),statusBeforeProgress,'pause controls and badges still receive status changes');
unsubscribe();const eventsBefore=progressEvents;updateProgress('Late panel',0.4);assert.equal(progressEvents,eventsBefore);
const queue = new DownloadQueue([], async (job,signal,progress,plan) => {
  signal.throwIfAborted(); active++; peak = Math.max(peak,active);
  assert.ok(active <= 2,'at most two series run concurrently');
  plan(job.chapters || ['1','2']); progress('Page saved',0.5);
  try {
    await new Promise((resolve,reject) => {
      tasks.set(job.series.slug,{resolve,reject,signal,chapters:job.chapters});
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    });
    signal.throwIfAborted();
  } finally { active--; }
}, {save:jobs=>changes.push(structuredClone(jobs)), removeFiles:slug=>{
  assert.ok(!queue.isBusy(slug) || !tasks.get(slug) || tasks.get(slug).signal.aborted,'delete follows abort');
  assert.equal(active,0,'this test only deletes after all writers stopped'); removed.push(slug);
}, canRun:()=>foreground});

queue.enqueue(series('a'),'@latest'); queue.enqueue(series('b'),'@first'); queue.enqueue(series('c'),'1-2');
assert.equal(queue.enqueue(series('a'),'3-4'),false,'the same series cannot have competing writers');
await tick(); assert.equal(active,2); assert.equal(queue.jobs.find(job=>job.series.slug==='c').status,'queued');
queue.pause('a'); await tick();
assert.equal(queue.jobs.find(job=>job.series.slug==='a').status,'paused'); assert.ok(tasks.has('c'),'pausing frees a slot');
queue.resume('a'); tasks.get('b').resolve(); await tick();
assert.deepEqual(tasks.get('a').chapters,['1','2'],'resume uses the original chapter plan');
tasks.get('c').resolve(); tasks.get('a').resolve(); await tick(); assert.equal(queue.jobs.length,0);
queue.enqueue(series('keep'),''); await tick(); await queue.cancel('keep');
assert.deepEqual(removed,[],'cancel keeping files never invokes deletion');
queue.enqueue(series('delete'),''); await tick(); await queue.cancel('delete',true);
assert.deepEqual(removed,['delete']); assert.equal(active,0);
queue.enqueue(series('failed'),''); await tick(); tasks.get('failed').reject(Error('HTTP failure')); await tick();
assert.equal(queue.jobs[0].status,'error'); assert.equal(queue.isBusy('failed'),false);
queue.resume('failed'); await tick(); tasks.get('failed').resolve(); await tick();
queue.enqueue(series('manual'),''); queue.enqueue(series('background'),''); await tick();
queue.pause('manual'); foreground=false; queue.suspend(); await tick();
assert.equal(queue.jobs.find(job=>job.series.slug==='background').status,'waiting');
foreground=true; queue.resumeWaiting(); await tick();
assert.equal(queue.jobs.find(job=>job.series.slug==='manual').status,'paused','network recovery never resumes a user-paused job');
tasks.get('background').resolve(); await tick(); await queue.cancel('manual');
const restored = new DownloadQueue([{series:series('restart'),selection:'1-2',chapters:['1','2'],status:'downloading',message:'x',progress:0.5}],async()=>{});
assert.equal(restored.jobs[0].status,'waiting','an interrupted preparation remains eligible for safe automatic rescheduling');
assert.deepEqual(restored.jobs[0].chapters,['1','2']);
assert.equal(peak,2); assert.ok(changes.length>0);
console.log('Concurrent download queue check passed');

// Native transfers leave the JS preparation slots free; cancellation still awaits the writer.
const nativeOrder=[];
let closeWriter;
const delegated=new DownloadQueue([],async()=>"native", {
  stopNative: (slug, discard) => new Promise(resolve => {
    assert.deepEqual([slug, discard],['n2',true]);
    closeWriter=()=>{nativeOrder.push('writer closed');resolve();};
  }),
  removeFiles:slug=>nativeOrder.push('deleted:'+slug),
});
for(const slug of ['n1','n2','n3'])delegated.enqueue(series(slug),'1');
await tick();await tick();
assert.equal(delegated.jobs.length,3);assert.ok(delegated.jobs.every(job=>job.native),'all queued series can be handed to Android while it limits actual image workers');
assert.equal(delegated.isBusy(),false,'JS metadata slots are released after native handoff');
delegated.reconcileNative(() => ({n1:{state:'done',active:false,message:'Done',progress:1},n2:{state:'running',active:true,message:'Pages',progress:0.5}}));
assert.equal(delegated.jobs.length,2);assert.equal(delegated.jobs.find(job=>job.series.slug==='n2').progress,0.5);
const cancelNative=delegated.cancel('n2',true);
await tick();assert.deepEqual(nativeOrder,[],'native files cannot be deleted before their stream closes');
closeWriter();await cancelNative;assert.deepEqual(nativeOrder,['writer closed','deleted:n2']);
delegated.pause('n3');
delegated.reconcileNative(() => ({n3:{state:'running',active:true,message:'Stopping',progress:0.2}}));
assert.equal(delegated.jobs[0].status,'paused','a pending pause is not overwritten by stale native progress');
delegated.reconcileNative(() => ({n3:{state:'paused',active:false,message:'Paused',progress:0.2}}));
assert.equal(delegated.jobs[0].status,'paused');
console.log('Native handoff, progress reconciliation and safe cancellation checks passed');

let reserved=[], failAfterRemove=true;
const retried = new DownloadQueue([],async()=>{}, {
  canRun:()=>false,
  reserve:job=>{reserved.push(job);return true;},
  save:(jobs,removed)=>{
    reserved=structuredClone(jobs);
    if(removed.length && failAfterRemove) {
      failAfterRemove=false;
      throw Error('Queue notification failed after saving');
    }
  },
});
const reused=series('reused-slug');
retried.enqueue(reused,'1');
await assert.rejects(retried.cancel(reused.slug),/Queue notification failed/);
assert.deepEqual(reserved,[]);
assert.equal(retried.enqueue(reused,'2'),true);
assert.deepEqual(reserved.map(job=>job.selection),['2'],'a new reservation supersedes any pending removal of an earlier request for the same story');

const nativeJob={series:series('reopened'),selection:'1-2',chapters:['1','2'],status:'downloading',native:true,message:'Saving',progress:.25};
const reopened=new DownloadQueue([nativeJob],async()=>"native", {canRun:()=>false});
reopened.reconcileNative(() => ({reopened:{state:'running',active:true,hasPlan:true,message:'Saving page 8',progress:.8}}));
assert.equal(reopened.jobs[0].status,'downloading','a live Android transfer is not restored as user-paused');
assert.equal(reopened.jobs[0].progress,.8,'native progress refreshes immediately after reopening');
reopened.reconcileNative(() => ({reopened:{state:'waiting',active:false,hasPlan:true,message:'Waiting for Wi-Fi',progress:.8}}));
assert.equal(reopened.jobs[0].native,true,'network waits retain native ownership');
reopened.resumeWaiting();
assert.equal(reopened.jobs[0].native,true,'a pending resume must not lose ownership before JS can run');
reopened.reconcileNative(() => ({reopened:{state:'done',active:false,hasPlan:false,message:'Saved',progress:1}}));
assert.equal(reopened.jobs.length,0,'a completed background transfer is removed even when a resume was queued');

let disk=[], resumed=0;
const recovered=new DownloadQueue([],async()=>{resumed++;return 'native';}, {save:jobs=>{disk=structuredClone(jobs);}, loadJobs:()=>disk});
disk=[{...nativeJob,status:'waiting'}];
recovered.reconcileNative(() => ({reopened:{state:'running',active:true,hasPlan:true,message:'Saving',progress:.5}}));
assert.equal(recovered.jobs.length,1,'automatically queued background jobs become visible without restarting');
assert.equal(recovered.jobs[0].status,'downloading');
recovered.pause('reopened');
assert.equal(disk[0].pauseRequested,true,'an explicit pending pause is durable');
recovered.reconcileNative(() => ({reopened:{state:'running',active:true,hasPlan:true,message:'Stopping',progress:.6}}));
assert.equal(recovered.jobs[0].status,'paused','native progress cannot undo a user pause');
recovered.reconcileNative(() => ({reopened:{state:'paused',active:false,hasPlan:true,message:'Paused',progress:.6}}));
recovered.resume('reopened');await tick();
assert.equal(resumed,1,'resuming a recovered native job delegates exactly once');
await recovered.cancel('reopened');
assert.equal(recovered.jobs.length,0);assert.equal(disk.length,0,'publishing cancellation cannot resurrect the stale persisted job');

let pendingDisk=[];
const merged=new DownloadQueue([],async()=>new Promise(()=>{}), {save:jobs=>{pendingDisk=structuredClone(jobs);}, canRun:()=>false, loadJobs:()=>pendingDisk});
pendingDisk=[{...nativeJob,status:'queued'}];merged.enqueue(series('manual-new'),'1');
assert.equal(pendingDisk.length,2,'publishing a foreground job preserves background jobs added since the last poll');
assert.equal(merged.jobs.length,2);

const denied=new DownloadQueue([{...nativeJob,status:'paused'}],async()=>{throw Object.assign(Error('Waiting for Wi-Fi'),{name:'NetworkPaused'});});
denied.resume('reopened');await tick();
denied.reconcileNative(() => ({reopened:{state:'paused',active:false,hasPlan:true,message:'Paused',progress:.25}}));
assert.equal(denied.jobs[0].status,'waiting','a network-blocked resume keeps its useful waiting reason instead of reverting to an old native pause');
denied.reconcileNative(() => ({reopened:{state:'done',active:false,hasPlan:false,message:'Saved',progress:1}}));
assert.equal(denied.jobs.length,0);

const interrupted=new DownloadQueue([nativeJob],async()=>"native", {canRun:()=>false});
interrupted.reconcileNative(() => ({reopened:{state:'running',active:false,hasPlan:true,message:'Saving',progress:.25}}));
assert.equal(interrupted.jobs[0].status,'waiting','an interrupted native writer must offer resume instead of an endless spinner');
console.log('Restart, background recovery, terminal completion, pause intent and metered-resume regression checks passed');

let allowPriority=false;const priorityOrder=[];
const priority=new DownloadQueue([],async(job)=>{priorityOrder.push(job.series.slug);return new Promise(()=>{});}, {canRun:()=>allowPriority});
for(const id of ['first','second','third'])priority.enqueue(series(id),'1');
const prioritySnapshot=priority.getStatusSnapshot();
priority.move('third',-1);priority.move('third',-1);
assert.deepEqual(priority.jobs.map(job=>job.series.slug),['third','first','second']);
assert.notEqual(priority.getStatusSnapshot(),prioritySnapshot,'order changes reach status subscribers and persistence');
allowPriority=true;priority.pump();await tick();
assert.deepEqual(priorityOrder,['third','first'],'promoted jobs are prepared first');
priority.move('third',1);
assert.deepEqual(priorityOrder,['third','first'],'reordering does not interrupt active work');
const nativePriority=new DownloadQueue([{series:series('native-a'),status:'queued',native:true},{series:series('native-b'),status:'queued',native:true}],async()=>{}, {canRun:()=>false});
nativePriority.move('native-b',-1);
assert.deepEqual(nativePriority.jobs.map(job=>job.series.slug),['native-b','native-a'],'Android-waiting jobs can be reordered after handoff');
console.log('Download priority checks passed');

// Read now borrows the queue until both JS and native writers are closed.
const urgentStarts=[], urgentStops=[]; let finishStop;
const urgent=new DownloadQueue([],async(job,signal)=>{
  urgentStarts.push(job.series.slug);
  await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
},{
  async stopNative(id, discard) {
    if (discard) return;
    urgentStops.push(id);
    if(id==='bulk-a')await new Promise(resolve=>{finishStop=resolve;});
  },
});
for(const id of ['bulk-a','bulk-b','bulk-c'])urgent.enqueue(series(id),'1');
await tick(); assert.deepEqual(urgentStarts,['bulk-a','bulk-b']);
let priorityReady=false;
const borrow=borrowQueue(urgent);
void borrow.ready.then(()=>{priorityReady=true;});
await tick();
assert.equal(priorityReady,false,'the reader cannot write while a previous writer is still closing');
urgent.enqueue(series('bulk-d'),'1');await tick();
assert.equal(urgentStarts.length,2,'newly queued work waits behind Read now');
const heldSnapshot=urgent.getStatusSnapshot();
urgent.pause('bulk-a');assert.notEqual(urgent.getStatusSnapshot(),heldSnapshot,'explicitly pausing a held job immediately updates its action controls');
await urgent.cancel('bulk-b');
finishStop();await borrow.ready;
assert.equal(priorityReady,true);assert.equal(urgentStops.length,2);
borrow.release();borrow.release();await borrow.done;await tick();
assert.equal(urgent.jobs.find(job=>job.series.slug==='bulk-a').status,'paused','an explicit pause during Read now is preserved');
assert.ok(!urgent.jobs.some(job=>job.series.slug==='bulk-b'),'a cancelled bulk download is not resurrected');
assert.deepEqual(urgentStarts.slice(2),['bulk-c','bulk-d'],'remaining downloads resume in their original order');
urgent.pause('bulk-c');urgent.pause('bulk-d');await tick();

const nativeStarts=[];
const borrowNative=new DownloadQueue([{...nativeJob,status:'downloading'}],async job=>{nativeStarts.push(job.series.slug);return 'native';}, {stopNative:async()=>{}});
const lease1=borrowQueue(borrowNative);await lease1.ready;
const lease2=borrowQueue(borrowNative);await lease2.ready;
borrowNative.reconcileNative(() => ({reopened:{state:'paused',active:false,hasPlan:true,message:'Paused',progress:.3}}));
assert.equal(borrowNative.jobs[0].readerHeld,true,'native reconciliation cannot erase the temporary hold');
lease1.release();await lease1.done;await tick();assert.equal(nativeStarts.length,0,'overlapping reader requests keep the queue held until both finish');
lease2.release();await lease2.done;await tick();assert.deepEqual(nativeStarts,['reopened'],'native plans resume once the final reader releases them');
assert.equal(borrowNative.jobs[0].readerHeld,false);
const failedBorrow=new DownloadQueue([{...nativeJob,status:'queued'}],async()=> 'native', {stopNative:async()=>{throw Error('Cannot stop native writer');}});
await assert.rejects(()=>failedBorrow.withReader(()=>assert.fail('an undrained writer must block reading')),/Cannot stop/);
assert.equal(failedBorrow.jobs[0].readerHeld,false,'a failed pause releases its hold instead of permanently blocking the queue');
console.log('Read-now writer draining, queue suspension, restoration, nested leases and explicit user intent checks passed');

const nestedStarts=[];
const lateQueue=new DownloadQueue([],async job=>{nestedStarts.push(job.series.slug);return 'native';});
const first=borrowQueue(lateQueue);await first.ready;
lateQueue.enqueue(series('late-target'),'1');
const second=borrowQueue(lateQueue);await second.ready;
first.release(); await first.done; await tick();
assert.equal(lateQueue.jobs[0].status,'paused');
assert.equal(lateQueue.jobs[0].readerHeld,true,'late queued chapters cannot be mistaken for an active bulk writer by Read now');
lateQueue.resume('late-target');
assert.equal(lateQueue.jobs[0].readerHeld,true,'an explicit resume still waits for the active reader');
assert.equal(nestedStarts.length,0);
second.release();await second.done;await tick();
assert.deepEqual(nestedStarts,['late-target']);
console.log('Late enqueue and explicit resume during nested reader holds passed');

let failPublication=true; const afterFailureStarts=[];
const diskFailure=new DownloadQueue([{...nativeJob,status:'downloading'}],async job=>{afterFailureStarts.push(job.series.slug);return 'native';}, {
  stopNative:async()=>{},
  save:()=>{if(failPublication){failPublication=false;throw Error('Disk full');}},
});
await assert.rejects(()=>diskFailure.withReader(()=>assert.fail('a failed checkpoint must block reading')),/Disk full/);
diskFailure.enqueue(series('after-failure'),'1');await tick();
assert.deepEqual(afterFailureStarts,['reopened','after-failure'],'a failed reader-hold publication cannot leave the queue permanently borrowed');

let lateDisk=[], closeLateWriter; const lateNativeStarts=[];
const writerClosed=new Promise(resolve=>{closeLateWriter=resolve;});
const lateNative=new DownloadQueue([],async job=>{lateNativeStarts.push(job.series.slug);return 'native';},{
  loadJobs:()=>lateDisk,
  stopNative:()=>writerClosed,
});
const late=borrowQueue(lateNative);await late.ready;
lateDisk=[{...nativeJob,series:series('late-native'),status:'downloading'}];
lateNative.enqueue(series('other'),'1');await tick();late.release();await late.done;await tick();
assert.deepEqual(lateNativeStarts,[],'releasing a reader cannot restart workers while a late Android writer is still closing');
let nextReaderStarted=false;
const nextReader=lateNative.withReader(async()=>{nextReaderStarted=true;});
await tick();assert.equal(nextReaderStarted,false,'a new reader must also wait for an unfinished drain from the previous reader');
closeLateWriter();await nextReader;await tick();
assert.deepEqual(lateNativeStarts,['other','late-native']);
console.log('Disk-failure lease recovery and late native writer draining passed');

let retryCalls=0;
const transientQueue=new DownloadQueue([],async()=>{retryCalls++;throw Error('Image request failed (503)');});
transientQueue.enqueue(series('temporary-image'),'1');await tick();
assert.equal(transientQueue.jobs[0].status,'waiting');assert.equal(retryCalls,1);
transientQueue.pump();await tick();assert.equal(retryCalls,1,'backoff prevents immediate retry loops');
transientQueue.jobs[0].retryAt=Date.now()-1;transientQueue.pump();await tick();
assert.equal(retryCalls,2);assert.equal(transientQueue.jobs[0].retryCount,2);
transientQueue.pause('temporary-image');transientQueue.pump();await tick();assert.equal(retryCalls,2,'intentional pause cancels automatic retry');
const restrictedQueue=new DownloadQueue([],async()=>{throw Error('Image request failed (403)');});
restrictedQueue.enqueue(series('restricted'),'1');await tick();
assert.equal(restrictedQueue.jobs[0].status,'error','verification/access failures require attention instead of blind retries');
const cancelledRestart=new DownloadQueue([{series:series('cancelled-restart'),selection:'1',status:'cancelling',message:'Cancelling',progress:0}],async()=>{});
assert.equal(cancelledRestart.jobs[0].status,'cancelling','a process restart must not revive a cancelled transfer');
console.log('Transient image retries, backoff, explicit pause and cancellation preservation passed');

let cappedAttempts=0;
const cappedRetry=new DownloadQueue([],async()=>{cappedAttempts++;throw Error('Image request failed (503)');});
cappedRetry.enqueue(series('capped'),'1');await tick();
for(let attempt=0;attempt<5;attempt++){cappedRetry.jobs[0].retryAt=Date.now()-1;cappedRetry.pump();await tick();}
assert.equal(cappedAttempts,6);assert.equal(cappedRetry.jobs[0].status,'error','exhausted image retries become an actionable error');
let nativeWrites=0;
const chapterQueue=new DownloadQueue([{...nativeJob}],async()=>{}, {canRun:()=>false,save:()=>{nativeWrites++;}});
assert.deepEqual([...chapterQueue.reconcileNative(() => ({reopened:{state:'running',active:true,hasPlan:true,progress:.25,message:'Saving',currentChapter:'2',chapterProgress:.4,completedChapters:1,totalChapters:4}}))],['reopened']);
assert.equal(chapterQueue.jobs[0].currentChapter,'2');assert.equal(chapterQueue.jobs[0].chapterProgress,.4);
const chapterSnapshot=chapterQueue.getSnapshot();
assert.equal(chapterQueue.reconcileNative(() => ({reopened:{state:'running',active:true,hasPlan:true,progress:.25,message:'Saving',currentChapter:'2',chapterProgress:.6,completedChapters:1,totalChapters:4}})).size,0,'panel progress does not refresh the catalog');
assert.notEqual(chapterQueue.getSnapshot(),chapterSnapshot,'chapter metadata updates notify the visible chapter progress indicators');
assert.equal(nativeWrites,0,'native progress uses the in-memory snapshot');
console.log('Bounded retry exhaustion and live chapter progress reconciliation passed');

const prefetchPolicy=new DownloadQueue([],async()=>{}, {canRun:()=>false});
assert.equal(prefetchPolicy.canPrefetchReader('intent'),true);
prefetchPolicy.pause('intent');assert.equal(prefetchPolicy.canPrefetchReader('intent'),false,'pause without a queue entry still suppresses reader prefetch');
prefetchPolicy.enqueue(series('intent'),'1,2');assert.equal(prefetchPolicy.canPrefetchReader('intent'),true,'an explicit new download clears the stop intent');
prefetchPolicy.pause('intent');assert.equal(prefetchPolicy.canPrefetchReader('intent'),false);
prefetchPolicy.resume('intent');assert.equal(prefetchPolicy.canPrefetchReader('intent'),true);
prefetchPolicy.jobs[0].status='error';assert.equal(prefetchPolicy.canPrefetchReader('intent'),false,'a failed queue cannot be bypassed by speculative reading');
prefetchPolicy.resume('intent');
await prefetchPolicy.cancel('intent',false);assert.equal(prefetchPolicy.jobs.length,0);
assert.equal(prefetchPolicy.canPrefetchReader('intent'),false,'cancelling retains the prefetch stop after removing the queue entry');
prefetchPolicy.enqueue(series('intent'),'1');
const prefetchHold=borrowQueue(prefetchPolicy);await prefetchHold.ready;
assert.equal(prefetchPolicy.canPrefetchReader('different-story'),false,'prefetch respects a manual reader writer hold');
prefetchHold.release();await prefetchHold.done;assert.equal(prefetchPolicy.canPrefetchReader('intent'),true);
let publishPlan;
const planStatus=new DownloadQueue([],async(_job,_signal,_progress,plan)=>{publishPlan=plan;await new Promise(()=>{});});
planStatus.enqueue(series('plan'),'1,2');await tick();
const statusBeforePlan=planStatus.getStatusSnapshot();publishPlan(['1','2']);
assert.notEqual(planStatus.getStatusSnapshot(),statusBeforePlan,'the resolved chapter plan reaches reader status subscribers even when download status stays unchanged');
const statusBeforeChapter=chapterQueue.getStatusSnapshot();
chapterQueue.reconcileNative(() => ({reopened:{state:'running',active:true,hasPlan:true,progress:.5,message:'Saving',currentChapter:'3',chapterProgress:0,completedChapters:2,totalChapters:4}}));
assert.notEqual(chapterQueue.getStatusSnapshot(),statusBeforeChapter,'chapter changes reach reader status subscribers while the queue keeps running');
console.log('Pause/cancel prefetch intent, explicit resume, writer holds, and chapter-plan visibility passed');
