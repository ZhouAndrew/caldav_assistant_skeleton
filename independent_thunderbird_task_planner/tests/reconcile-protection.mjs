import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {reconcile,protectedBinding,protectedKeys,sameAlarms} from '../src/application/reconcile.mjs';
import {normalizeSettings} from '../src/application/settings.mjs';

const now=1800000000, day='2027-01-15';
const key=id=>JSON.stringify(['plan',id,'']);
function fixture({surplus='delete',active=false}={}){
 const settings=normalizeSettings({target:'plan',surplus});
 const task={key:'task',id:'task',calendarId:'source',title:'Task',estimate:600,completed:false,status:'NEEDS-ACTION'};
 const last={key:key('a'),id:'a',owner:'a',calendarId:'plan',title:'Task',start:active?now-60:now+60,end:now+600,revision:'original',status:'CONFIRMED',alarms:[0],alarmCount:1,note:'【计划事件 · 只读】'};
 const binding={uid:'a',calendarId:'plan',confirmed:true,planId:'p',day,taskKey:task.key,taskRef:task,ordinal:1,last};
 const state={bindings:{a:binding},history:{}}, plan={day,id:'p',settings};
 const input={tasks:[task],universe:[task],windows:[],events:[]}, managed=[],writes=[];
 let actual={...last}, fail=false, writesBeforeFailure=false;
 const api={getEvent:async()=>structuredClone(actual), getTask:async()=>task, 
  deleteEvent:async(ref,expected)=>{ assert.equal(expected.revision,actual.revision); assert.ok(protectedBinding(binding)); writes.push('delete'); if(fail&&!writesBeforeFailure)throw Error('offline'); actual=null;if(fail)throw Error('lost response');},
  closePlanSlot:async(ref,expected,cutoff)=>{assert.equal(expected.revision,actual.revision);writes.push('close');assert.ok(protectedBinding(binding));actual=cutoff<=last.start?null:{...actual,end:cutoff,alarms:[],alarmCount:0};return actual},
  setManaged:async(keys)=>managed.push([...keys]),
  writeEvent:async(desired,expected)=>{assert.equal(expected,actual.revision);writes.push('cancel');return actual={...actual,...desired,revision:'saved'};}
 };
 const run=(reviewed={segments:[],unscheduled:[]})=>reconcile({api,state,plan,input,now,persist:async()=>{},manual:true,reviewed});
 return {state,plan,task,binding,input,api,run,writes,managed,actual:()=>actual,fail:(value,after=false)=>{fail=value;writesBeforeFailure=after}};
}
test('self-deleted future event archived, removed from managed set; no remaining phantom lock',async()=>{
 const f=fixture();await f.run();assert.deepEqual(f.writes,['delete']);assert.equal(f.actual(),null);
 assert.equal(f.binding.removedFromCalendar,true);assert.equal(f.binding.deleting,undefined);
 assert.ok(f.state.history.a);assert.equal(f.binding.last.status,'CANCELLED');
 assert.equal(protectedBinding(f.binding),false);assert.deepEqual(f.managed.at(-1),[]);
});
test('failed deletion keeps protection and journal; retry removes only after success',async()=>{
 const f=fixture();f.fail(true);assert.match((await f.run()).failures[0],/offline/);
 assert.ok(protectedBinding(f.binding));assert.equal(f.binding.deleting,true);assert.equal(f.state.history.a,undefined);assert.equal(f.actual().status,'CONFIRMED');
 f.fail(false);assert.equal((await f.run()).failures.length,0);assert.equal(protectedBinding(f.binding),false);assert.ok(f.state.history.a);
});
test('lost response after own deletion recovers without another delete; archived event is not guarded',async()=>{
 const f=fixture();f.fail(true,true);assert.match((await f.run()).failures[0],/lost response/);
 assert.equal(f.actual(),null);assert.ok(protectedBinding(f.binding));assert.equal(f.binding.deleting,true);
 f.fail(false);
 // Recovery is not a stale user review; it uses the persisted deletion journal.
 const result=await f.run(null);assert.equal(result.failures.length,0);
 assert.deepEqual(f.writes,['delete']);assert.equal(protectedBinding(f.binding),false);assert.ok(f.state.history.a);
});
test('cancelled event which really remains in calendar keeps protection',async()=>{
 const f=fixture({surplus:'cancel'});await f.run();assert.equal(f.actual().status,'CANCELLED');
 assert.ok(f.state.history.a);assert.ok(protectedBinding(f.binding));assert.deepEqual(protectedKeys(f.state),[key('a')]);
});
test('source completion at slot start removes ghost lock; shortening an ongoing event preserves its lock',async()=>{
 for(const atStart of [true,false]){
  const f=fixture({active:true});f.task.completed=true;f.task.status='COMPLETED';f.task.completedAt=atStart?f.binding.last.start:now-10;f.input.tasks=[];
  assert.equal((await f.run()).failures.length,0);
  assert.equal(Boolean(protectedBinding(f.binding)),!atStart);
  assert.equal(Boolean(f.actual()),!atStart);assert.ok(f.state.history.a);
  if(atStart)assert.deepEqual(f.managed.at(-1),[]);
  else assert.equal(f.actual().end,now-10);
 }
});
test('managed checks never drop concurrent outside notifications while waiting on another read',async()=>{
 const s=fs.readFileSync(new URL('../src/application/background.mjs',import.meta.url),'utf8');
 const guard=s.slice(s.indexOf('const managedChecks ='),s.indexOf('async function releasePlanProtection'));
 let queue=Promise.resolve(), checks=[], updates=0, checkCalendar=false;
 const run=operation=>{const result=queue.then(operation);queue=result.catch(()=>{});return result;};
 const state={settings:{missingNote:'restore'},history:{},bindings:{}};
 for(const id of ['a','b'])state.bindings[id]={uid:id,calendarId:'plan',confirmed:true,last:{title:id,start:now+60,end:now+600,status:'CONFIRMED',owner:id,alarms:[],alarmCount:0,note:'【计划事件 · 只读】'}};
 const eventKey=entry=>key(entry.uid), persist=async()=>{}, tell=()=>{}, scheduleUpdate=()=>updates++;
 let entered, unblock;const reading=new Promise(r=>entered=r), gate=new Promise(r=>unblock=r);
 const api={getEvent:async ref=>{checks.push(ref.id);if(ref.id==='a'){entered();await gate;}return ref.id==='b'?{...state.bindings.b.last,title:'external'}:state.bindings.a.last;}};
 const schedule=eval('(function(){'+guard+';return scheduleManagedCheck})()');
 schedule(key('a'));await reading;schedule(key('b'));unblock();await new Promise(r=>setTimeout(r,500));await queue;
 assert.deepEqual(checks,['a','b']);assert.equal(checkCalendar,true);assert.equal(updates,1);
});
test('pending deletion cannot silently delete a separately modified event',async()=>{
 const f=fixture();f.fail(true);await f.run();assert.equal(f.binding.deleting,true);
 f.actual().revision='external';f.actual().start+=30;
 f.fail(false);assert.match((await f.run(null)).failures[0],/并发修改/);
 assert.equal(f.actual().revision,'external');assert.equal(f.binding.deleting,true);assert.ok(protectedBinding(f.binding));
});
