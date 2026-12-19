import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import {createReadCoordinator, withReadDeadline} from "../src/ui/read-coordinator.mjs";
const latch = () => { let resolve, reject; const promise = new Promise((a,b) => {resolve=a;reject=b;}); return {promise,resolve,reject}; };
test("runtime timeout releases UI read, absorbs late rejection, and retry succeeds", async () => {
  const blocked = latch();
  await assert.rejects(withReadDeadline(() => blocked.promise, 5, "timeout"), /timeout/);
  blocked.reject(Error("Actor Conduits destroyed"));
  assert.equal(await withReadDeadline(() => 42, 50, "timeout"), 42);
});
test("refresh notification storm coalesces to one active and one trailing snapshot", async () => {
  const gate = latch();
  let calls=0, running=0, max=0;
  const reads = createReadCoordinator(async () => {
    calls++; running++; max=Math.max(max,running);
    if(calls===1) await gate.promise;
    running--;
  });
  const first=reads.request();
  await Promise.resolve();
  for(let i=0;i<250;i++) assert.equal(reads.request(),first);
  gate.resolve();
  await first;
  assert.equal(calls,2);assert.equal(max,1);
});
test("read error clears coalescing gate and next request can recover", async () => {
  let calls=0;
  const reads=createReadCoordinator(async()=>{if(++calls===1)throw Error("offline");});
  await assert.rejects(reads.request(),/offline/);
  await reads.request();
  assert.equal(calls,2);
});
test("page-close cancels trailing refresh",async()=>{
  const gate=latch();let calls=0;
  const reads=createReadCoordinator(async()=>{calls++;await gate.promise;});
  const pending=reads.request();
  await Promise.resolve();reads.request();reads.cancelPending();gate.resolve();
  await pending;assert.equal(calls,1);
});
test("actual native read deadline reports calendar name, does not convert failure to empty data, retries", async()=>{
  const source=fs.readFileSync(new URL("../src/api/TaskPlanner/implementation.js",import.meta.url),"utf8");
  const code=source.slice(source.indexOf("function calendarRead("),source.indexOf("function calendars()"));
  let cancelled=0;
  const context=vm.createContext({Cc:{"@mozilla.org/timer;1":{createInstance(){let id;return {initWithCallback(cb){id=setTimeout(cb,5)},cancel(){cancelled++;clearTimeout(id)}}}}},Ci:{nsITimer:{TYPE_ONE_SHOT:0}}});
  vm.runInContext(code,context);
  const blocked=latch(), calendar={name:"Radicale",getItem:()=>blocked.promise};
  await assert.rejects(context.readItem(calendar,"task"),/Radicale.*超时/);
  blocked.reject(Error("late provider disconnect"));
  calendar.getItem=async()=>({id:"task"});
  assert.equal((await context.readItem(calendar,"task")).id,"task");
  assert.equal(cancelled,2);
});
test("actual background scheduler coalesces pending maintenance while serialized job is blocked",async()=>{
  const source=fs.readFileSync(new URL("../src/application/background.mjs",import.meta.url),"utf8");
  const code=source.slice(source.indexOf("function scheduleUpdate("),source.indexOf("async function model("));
  let queue=Promise.resolve(), timer, updateJob, updatePending=false, manualUpdateQueued=false, planError;
  const timers=[];
  const setTimeout=fn=>{timers.push(fn);return timers.length;};
  const gate=latch(), calls=[];
  const updatePlan=async manual=>{calls.push(manual);if(calls.length===1)await gate.promise;};
  const run=op=>{const result=queue.then(op);queue=result.catch(()=>{});return result;};
  const schedule=eval("("+code+")");
  schedule();timers.shift()();await Promise.resolve();
  for(let i=0;i<250;i++)schedule(i===249);
  assert.equal(timers.length,0);
  gate.resolve();await queue;await Promise.resolve();await Promise.resolve();
  assert.equal(timers.length,1);
  timers.shift()();await queue;assert.deepEqual(calls,[false,true]);
});
test("manual event refresh shares serialization queue and two callers share the job",async()=>{
  const source=fs.readFileSync(new URL("../src/application/background.mjs",import.meta.url),"utf8");
  const code=source.slice(source.indexOf('  if (message.action === "refreshEvents")'),source.indexOf('  if (message.action === "testWordPress")'));
  const blockingWrite=latch(), refreshGate=latch();
  let queue=blockingWrite.promise, eventRefreshJob, refreshCount=0;
  const run=op=>{const result=queue.then(op);queue=result.catch(()=>{});return result;};
  const api={refreshEventCalendars:async()=>{refreshCount++;await refreshGate.promise;return []}};
  const state={settings:{target:"plan"}};
  const boundTaskRefs=()=>[];
  const handle=eval("(function(message){"+code+"})");
  const first=handle({action:"refreshEvents"}), second=handle({action:"refreshEvents"});
  assert.equal(first,second);await Promise.resolve();assert.equal(refreshCount,0);
  blockingWrite.resolve();await Promise.resolve();assert.equal(refreshCount,1);
  refreshGate.resolve();assert.deepEqual(await first,{failures:[]});
  assert.deepEqual(await handle({action:"refreshEvents"}),{failures:[]});assert.equal(refreshCount,2);
});
