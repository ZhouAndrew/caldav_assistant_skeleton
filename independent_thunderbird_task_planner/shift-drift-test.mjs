import assert from 'node:assert/strict';
import { normalizeSettings, baseFilter } from './src/application/settings.mjs';
const day = '2026-12-06';
const ts = hhmm => Date.parse(day+'T00:00:00Z')/1000 + (Number(hhmm.slice(0,2))*60+Number(hhmm.slice(3)))*60;
let time = ts('09:00');
Date.now = () => time * 1000;
const settings = normalizeSettings({ target:'plan', windows:[{start:'08:00',end:'18:00'}] });
const slot = { id:'anki', calendarId:'plan', key:JSON.stringify(['plan','anki','']), owner:'anki', title:'Anki', start:ts('09:20'), end:ts('09:50'), alarms:[0], alarmCount:1, status:'CONFIRMED', note:'【计划事件 · 只读】',revision:'1' };
const task = { key:'task', title:'Anki', created:1, order:1, estimate:1800, eventLinks:[], status:'NEEDS-ACTION' };
const planner = {settings,filter:baseFilter,firstSeen:{},history:{},plan:{confirmed:true,id:'plan1',day,settings,filter:baseFilter},bindings:{anki:{uid:'anki',calendarId:'plan',confirmed:true,planId:'plan1',day,taskKey:'task', taskRef:task,ordinal:1,last:slot}} };
let listener;
let actual = {...slot};
let writes = [];
let events = [];
const hook = {addListener(){}};
globalThis.browser = {
  storage:{local:{get:async()=>({planner}), set:async()=>{}}},
  runtime:{getURL: path=>'moz-extension://test/'+path,sendMessage:async()=>{},onMessage:{addListener(fn){listener=fn}}},
  alarms:{onAlarm:hook,create(){}},
  browserAction:{onClicked:hook,setBadgeText:async()=>{},setTitle:async()=>{}},
  TaskPlanner:{
    activate:async()=>{},setManaged:async()=>{},onOpenPlan:hook,onChanged:hook,
    refreshTaskSources:async()=>[],getTask:async()=>task,
    clock:async(_, times)=>({day,timeZone:'UTC',values:times.map(ts)}),
    calendars:async()=>[{id:'plan',name:'Plan',writable:true,supportsEvents:true}],
    tasks:async()=>[task],events:async()=>[...(actual?[actual]:[]),...events],
    getEvent:async()=>actual,calendarOffline:async()=>false,
    writeEvent:async value=>{writes.push(value); return actual={...slot,...value};}
  }
};
await import('./src/application/background.mjs');
const send = (action, data={}) => listener({type:'planner',action,...data},{url:'moz-extension://test/ui/index.html'});
const retry = async data => assert.ok(!(await send('retryPlan',data)).error);
await retry();
time = ts('09:19');
assert.deepEqual((await send('reviewPlan')).changes, []);
await retry();
assert.equal(planner.plan.pendingPlanChange,false);
await import('./src/application/background.mjs?restart');
await retry();
assert.deepEqual((await send('reviewPlan')).changes, []);
assert.equal(writes.length,0);
actual = null;
await retry({restore:true});
assert.deepEqual(writes.map(({start,end})=>[start,end]),[[slot.start,slot.end]]);
events = [{key:'busy',calendarId:'work',id:'busy',busy:true,start:ts('09:20'),end:ts('09:40'),status:'CONFIRMED'}];
const preview = await send('reviewPlan');
assert.equal(preview.changes[0].before.start,slot.start);
assert.equal(preview.changes[0].after.start,ts('09:40'));
assert.equal(writes.length,1);
time = ts('09:22');
assert.ok((await send('confirmPlan',{token:preview.token})).error);
assert.equal(writes.length,1);
console.log('PASS: fixed booking, refresh, exact restoration, genuine external conflict, stale preview');
process.exit(0);
