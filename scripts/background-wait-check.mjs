import assert from "node:assert/strict";
import { registerHooks } from "node:module";
const nativeURL = `data:text/javascript,${encodeURIComponent(`
export let state;
export const actions = [];
export function set(value) { state = value; }
export function requireOptionalNativeModule() {
  return {
    states: () => JSON.stringify(state ? { job: state } : {}),
    pause: async id => { actions.push(['pause', id]); if (state.stuck) throw Error('Could not close the writer'); },
    discard: async id => { actions.push(['discard', id]); },
  };
}
`)}`;
const hook=registerHooks({resolve(specifier,context,next){
  if(context.parentURL?.endsWith("/background-downloads.ts")) {
    if(specifier==="expo")return {url:nativeURL,shortCircuit:true};
  }
  return next(specifier,context);
}});
const {stopTransfer}=await import("../src/lib/background-downloads.ts");
const native=await import(nativeURL);
hook.deregister();
const running={state:"running",active:true,hasPlan:true};
native.set(running);
const closing=stopTransfer("job",true);
await new Promise(resolve=>setTimeout(resolve,30));
assert.deepEqual(native.actions,[["pause","job"]]);
native.set({state:"paused",active:false,hasPlan:true});
await closing;
assert.deepEqual(native.actions.at(-1),["discard","job"]);
native.set({...running,stuck:true});
await assert.rejects(stopTransfer("job",true),/Could not close the writer/);
assert.deepEqual(native.actions.at(-1),["pause","job"],"a failed stop leaves the native plan in place");
native.set(undefined);
await stopTransfer("job",true);
assert.deepEqual(native.actions.at(-1),["discard","job"],"replaying cancellation can discard an already stopped plan");
console.log("Native cancellation waits for the writer before discarding and handles restart replay");
