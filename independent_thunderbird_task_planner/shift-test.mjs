import assert from 'node:assert/strict';
import { normalizeSettings,baseFilter } from './src/application/settings.mjs';
const day='2026-12-06';
const t = value => Date.parse(day+'T00:00:00Z')/1000 + (Number(value.slice(0,2))*60+Number(value.slice(3)))*60;
let now=t('09:25');
Date.now=()=>now*1000;
const tasks=['Import','Anki','Math'].map((title,index)=>({key:title,id:title,title,calendarId:'source',created:index+1,order:index+1,estimate:1800,eventLinks:[],status:'NEEDS-ACTION'}));
const settings=normalizeSettings({target:'plan',windows:[{start:'08:00',end:'12:00'}]});
const plan={ id:'p',day,through:day,confirmed:true,settings,filter:baseFilter };
const planner={ plan,settings,filter:baseFilter,bindings:{},history:{},firstSeen:{} };
const events=new Map();
for (const [title,from,to] of [['Import','08:50','09:20'],['Anki','09:20','09:50'],['Math','09:50','10:20']]) {
  const slot={id:title,owner:title,calendarId:'plan',key:JSON.stringify(['plan',title,'']),title,start:t(from),end:t(to),revision:'1',alarms:[0],alarmCount:1,status:'CONFIRMED',note:'【计划事件 · 只读】'};
  events.set(title,slot);
  planner.bindings[title]={uid:title,calendarId:'plan',taskKey:title,taskRef:tasks.find(task=>task.key===title),planId:plan.id,confirmed:true,day,ordinal:1,last:slot};
}
let listener;
let writes=[];
let failure=true;
let busy=[];
const hook={addListener(){}};
function save(data) {
 const event={...data,revision:crypto.randomUUID(),key:JSON.stringify(['plan',data.id,'']),alarmCount:data.alarms.length,note:'【计划事件 · 只读】'};
 events.set(data.id,event);
 writes.push(data.id);
 return event;
}
globalThis.browser={
  storage:{local:{get:async()=>({planner}),set:async()=>{}}},
  runtime:{getURL:path=>'moz-extension://test/'+path,onMessage:{addListener(fn){listener=fn}},sendMessage:async()=>{}},alarms:{onAlarm:hook,create(){}},
  tabs:{create:async()=>({id:1}),update:async()=>({id:1})},
  browserAction:{onClicked:hook,setBadgeText:async()=>{},setTitle:async()=>{}},
  TaskPlanner:{activate:async()=>{},setManaged:async()=>{},onOpenPlan:hook,onChanged:hook,calendarOffline:async()=>false,
    refreshTaskSources:async()=>[],getTask:async ref=>tasks.find(task=>task.id===ref.id),
    clock:async(_,times)=>({day,timeZone:'UTC',values:times.map(t)}),
    calendars:async()=>[{id:'plan',name:'Plan',writable:true,supportsEvents:true}],
    tasks:async()=>tasks,events:async()=>[...events.values(),...busy],getEvent:async ref=>events.get(ref.id),
    writeEvent:async (data, revision)=>{
      assert.equal(events.get(data.id)?.revision??null,revision);
      if (failure && data.title==='Anki') { failure=false; throw Error('test interruption'); }
      return save(data);
    },
    closePlanSlot:async (ref,before,cutoff,split)=>{
      assert.equal(split,true);
      assert.equal(events.get(ref.id).revision,before.revision);
      return save({...before,end:cutoff});
    }}
};
await import('./src/application/background.mjs');
const send=(action,fields={})=>listener({type:'planner',action,...fields},{});
await send('retryPlan');
busy=[{id:'busy',key:'busy',title:'Meeting',status:'CONFIRMED',busy:true,start:t('09:30'),end:t('09:45')}];
assert.match((await send('reviewContinue',{id:'Import',seconds:600})).error,/冲突/);
busy=[];
assert.match((await send('reviewContinue',{id:'Import',seconds:8100})).error,/放不下/);
assert.equal(writes.length,0);
let draft=await send('reviewContinue',{id:'Import',seconds:600});
assert.equal(draft.error,undefined);
assert.equal(writes.length,0);
assert.deepEqual(draft.changes.map(x=>[x.action,x.after.title,x.after.start,x.after.end]),[
 ['create','Import',t('09:26'),t('09:36')],
 ['shorten','Anki',t('09:20'),t('09:26')],
 ['create','Anki',t('09:36'),t('10:00')],
 ['update','Math',t('10:00'),t('10:30')],
]);
await send('discardReview',{token:draft.token});
assert.ok((await send('confirmPlan',{token:draft.token})).error);
assert.equal(writes.length,0);
draft=await send('reviewContinue',{id:'Import',seconds:600});
assert.equal((await send('confirmPlan',{token:draft.token})).error,'test interruption');
assert.deepEqual(writes,['Math','Anki']);
assert.ok(planner.continuationShift);
await import('./src/application/background.mjs?restart');
await send('retryPlan');
assert.equal(planner.continuationShift,undefined);
assert.equal(writes.length,4);
assert.equal(planner.slotDecisions.Import.action,'extend');
assert.equal(events.get('Import').end,t('09:20'));
assert.equal(events.get('Anki').start,t('09:20'));
assert.equal(events.get('Anki').end,t('09:26'));
assert.ok([...events.values()].some(e=>e.title==='Anki'&&e.start===t('09:36')&&e.end===t('10:00')));
assert.ok([...events.values()].some(e=>e.title==='Import'&&e.start===t('09:26')&&e.end===t('09:36')));
assert.equal(events.get('Math').start,t('10:00'));
console.log('PASS: explicit shift, conflict rejection, discard, active start preservation, and interrupted write recovery');
process.exit(0);
