import test from 'node:test';
import assert from 'node:assert/strict';
import {davAdapter} from './integration/dav-adapter.mjs';
import {normalizeSettings,baseFilter} from '../src/application/settings.mjs';

const day = '2026-12-13';
const endDay = '2026-12-19';
const t = (hhmm, date=day) => Date.parse(date+'T'+hhmm+':00Z')/1000;
let counter=0;
async function fixture({time=t('11:10'), split=false, filtered=false, failOpen=false, unbound=false, sourceCompleted=false, realDAV=false}={}) {
  const originalNow = Date.now;
  Date.now = () => time*1000;
  const settings=normalizeSettings({target:'plan',policy:split?'split':'defer',windows:[
    {day,start:'11:20',end:'12:00'}, {day,start:'14:00',end:'15:00'}, {day:endDay,start:'09:00',end:'12:00'}
  ]});
  const filter=filtered?{...baseFilter,mode:'today'}:baseFilter;
  const tasks = [
    {key:'math',title:'必刷题',order:320,estimate:1800},
    {key:'anki',title:'Anki',order:323,estimate:1800},
    {key:'bio',title:'生物',order:328,estimate:900},
    ...(unbound?[{key:'new',title:'未排程任务',order:329,estimate:900}]:[])
  ].map((x,i)=>({...x,id:x.key,calendarId:'source',created:i+1,status:'NEEDS-ACTION',completed:false,eventLinks:[]}));
  const plan={confirmed:true,id:'p',day,through:endDay,filter,settings};
  const planner={settings,filter,firstSeen:{},history:{},bindings:{},plan};
  const events = new Map();
  const add=(id,taskKey,start,end,ordinal=1)=>{
    const task=tasks.find(x=>x.key===taskKey);
    const event={id,key:JSON.stringify(['plan',id,'']),owner:id,calendarId:'plan',start,end,title:task.title,status:'CONFIRMED',revision:id+'-0',alarms:[0],alarmCount:1,note:'【计划事件 · 只读】'};
    events.set(id,event);
    planner.bindings[id]={uid:id,calendarId:'plan',confirmed:true,planId:'p',day:new Date(start*1000).toISOString().slice(0,10),taskKey,taskRef:task,ordinal,last:event};
  };
  if(split){
    add('math-e','math',t('11:20'),t('11:30'));
    add('anki-e','anki',t('11:30'),t('11:43'));
    add('bio-e','bio',t('11:43'),t('11:58'));
    add('anki-tail','anki',t('09:00',endDay),t('09:17',endDay),2);
    add('math-tail','math',t('09:17',endDay),t('09:37',endDay),2);
    if(sourceCompleted){const task=tasks.find(x=>x.key==='anki');task.completed=true;task.status='COMPLETED';task.completedAt=t('11:42');}
  } else {
    add('math-e','math',t('11:20'),t('11:50'));
    add('anki-e','anki',t('14:00'),t('14:30'));
    add('bio-e','bio',t('14:30'),t('14:45'));
  }
  const dav=realDAV?davAdapter():null;
  if(dav){
    for(const task of tasks)Object.assign(task,await dav.task(task));
    for(const [id,event] of events){
      const persisted=await dav.event(event);
      events.set(id,persisted);planner.bindings[id].last=persisted;
    }
  }
  let listener,changedListener,created=0,activated=0,failed=0,tabExists=false,focused=0;
  let hidden=new Set(), writes=[], messages=[], badge='', failId, failStore=false, failSource=false, failNative=false, nativeDelay=0, failVerify=false;
  const hook={addListener(){}};
  const timerIds = new Map();
  const realSetTimeout=globalThis.setTimeout, realClearTimeout=globalThis.clearTimeout;
  // Keep maintenance deterministic. Real background handler still runs through
  // the same serialized queue; drive its retry action to simulate timer ticks.
  globalThis.setTimeout=(fn,ms)=>{const id=realSetTimeout(fn,ms);id.unref();timerIds.set(id,{fn,ms});return id;};
  globalThis.clearTimeout=id=>{timerIds.delete(id);realClearTimeout(id);};
  const install = async () => {
    globalThis.browser={
      storage:{local:{get:async()=>({planner}),set:async()=>{if(failStore){failStore=false;throw Error("simulated storage failure");}}}},
      runtime:{getURL:path=>'moz-extension://test/'+path,onMessage:{addListener(fn){listener=fn}},sendMessage:async msg=>{messages.push(msg);}},
      tabs:{create:async({active})=>{assert.equal(active,true);if(failOpen&&failed++===0)throw Error('temporary failure');created++;tabExists=true;return {id:1,windowId:2};},
        update:async(id,options)=>{assert.equal(id,1);assert.equal(options.active,true);if(!tabExists)throw Error('closed');activated++;return {id,windowId:2};}},
      windows:{update:async(id,options)=>{assert.equal(id,2);assert.equal(options.focused,true);focused++;}},
      alarms:{onAlarm:hook,create(){}},
      browserAction:{onClicked:hook,setBadgeText:async({text})=>{badge=text;},setTitle:async()=>{}},
      TaskPlanner:{
        activate:async()=>{},setManaged:async()=>{},onOpenPlan:hook,onChanged:{addListener(fn){changedListener=fn;}},
        refreshTaskSources:async()=>[],calendarOffline:async()=>false,
        clock:async(date,times)=>({day:new Date(time*1000).toISOString().slice(0,10),timeZone:'UTC',values:times.map(x=>x==='24:00'?t('00:00',date||day)+86400:t(x,date||day))}),
        calendars:async()=>[{id:'plan',name:'Plan',writable:true,supportsEvents:true}],
        tasks:async query=>{const selected=tasks.filter(x=>query.mode==='all'||!hidden.has(x.key));return dav?(await Promise.all(selected.map(x=>dav.readTask(x)))).filter(Boolean):selected.map(x=>({...x}));},
        events:async()=>dav?(await Promise.all([...events.values()].map(x=>dav.readEvent(x)))).filter(Boolean):[...events.values()],
        getTask:async (ref,verify)=>{if(failVerify&&verify)throw Error("simulated verification failure");if(failSource)throw Error("simulated source failure");const task=tasks.find(x=>x.id===ref.id);return task&&(dav?await dav.readTask(task):{...task});},
        setOrder:async(ref,value,expected)=>{const task=tasks.find(x=>x.id===ref.id);assert.equal(task.order,expected);task.order=value;return {...task};},
        getEvent:async ref=>{const value=events.get(ref.id);return value&& (dav?await dav.readEvent(value):value);},
        writeEvent:async(value,revision)=>{
          if (failId===value.id) {failId=undefined;throw Error("simulated write failure");}
          const before=events.get(value.id);
          assert.equal(before?.revision??null,revision);
          assert.ok(!before||before.start>time,'historical or running slot was changed');
          let after={...value,key:JSON.stringify(['plan',value.id,'']),revision:crypto.randomUUID(),alarmCount:value.alarms.length,note:'【计划事件 · 只读】'};
          if(dav)after=await dav.event(after,revision);
          events.set(value.id,after);writes.push(after);return after;
        },
        rowMenuCommand:async(ref,cmd)=>{
          if(failNative)throw Error("simulated native command failure");
          time+=nativeDelay;
          const task=tasks.find(x=>x.id===ref.id);
          if(cmd==='cancel-task'){task.status='CANCELLED';if(dav)Object.assign(task,await dav.task(task,task.revision));return;}
          assert.equal(cmd,'complete-slot');task.completed=true;task.completedAt=time;task.status='COMPLETED';if(dav)Object.assign(task,await dav.task(task,task.revision));
        },
        closePlanSlot:async(ref,before,cutoff)=>{
          assert.equal(events.get(ref.id).revision,before.revision);
          if(cutoff<=before.start){if(dav)await dav.deleteEvent(ref.id,before.revision);events.delete(ref.id);writes.push({id:ref.id,deleted:true});return null;}
          let after={...before,end:cutoff,revision:crypto.randomUUID(),alarms:[],alarmCount:0};
          if(dav)after=await dav.event(after,before.revision);events.set(ref.id,after);writes.push(after);return after;
        }
      }
    };
    await import('../src/application/background.mjs?test='+counter++);
    return send('retryPlan');
  };
  const send=async(action,data={})=>listener({type:'planner',action,...data},{url:'moz-extension://test/ui/index.html'});
  const checked=async(action,data={})=>{const result=await send(action,data);assert.equal(result.error,undefined,JSON.stringify(result));return result;};
  await install();
  return {dav,planner,tasks,events,writes,messages,hidden,checked,send,install,notify(change){changedListener(change);},failWrite(id){failId=id;},failStorage(){failStore=true;},failSource(value){failSource=value;},failNative(value){failNative=value;},failVerify(value){failVerify=value;},nativeDelay(value){nativeDelay=value;},advance(value){time=value;},close(){tabExists=false;},counts(){return {created,activated,failed,badge,focused};},
    fireEndTimer(ms){const pair=[...timerIds].find(([,timer])=>timer.ms===ms);assert.ok(pair,'end timer was registered'); const [id,timer]=pair;clearTimeout(id);timer.fn();},
    dispose(){for(const id of timerIds.keys())realClearTimeout(id);globalThis.setTimeout=realSetTimeout;globalThis.clearTimeout=realClearTimeout;Date.now=originalNow;}};
}
test('explicit two-number swap offers a verified event review; no write before confirmation',async()=>{
  const f=await fixture();
  try{
    const math=f.events.get('math-e');
    const result=await f.checked('order',{key:'anki',target:'math',snapshot:[['anki',323,323],['math',320,320]],descending:false});
    assert.equal(result.reviewOrder,true);
    assert.equal(f.tasks.find(x=>x.key==='anki').order,320);
    assert.equal(f.tasks.find(x=>x.key==='math').order,323);
    assert.equal(f.writes.length,0);
    assert.equal((await f.checked('model')).pendingPlanChange,true);
    const draft=await f.checked('reviewPlan',{orderReview:true});
    assert.ok(draft.changes.some(x=>x.before?.id==='anki-e'&&x.after.start===t('11:20')));
    assert.ok(draft.changes.some(x=>x.before?.id==='math-e'&&x.after.start===t('14:00')));
    assert.equal(f.writes.length,0);
    const result2=await f.checked('confirmPlan',{token:draft.token});
    assert.equal(result2.planError,'');
    assert.equal(f.events.get('anki-e').start,t('11:20'));
    assert.equal(f.events.get('math-e').start,t('14:00'));
    assert.equal(f.events.get('math-e').id,math.id);
    assert.equal(f.planner.plan.pendingOrderReview,false);
    assert.equal((await f.checked('model')).pendingPlanChange,false);
  }finally{f.dispose();}
});
test('unbooked priority change is detected and remains pending across restart',async()=>{
  const f=await fixture({unbound:true});
  try {
    const result=await f.checked('order',{key:'new',value:319,original:['new',329,329]});
    assert.equal(result.reviewOrder,true);
    assert.ok(f.planner.plan.pendingOrderReview);
    await f.install();
    const draft=await f.checked('reviewPlan',{orderReview:true});
    assert.ok(draft.changes.some(x=>x.action==='create'&&x.after.taskKey==='new'&&x.after.start===t('11:20')));
    assert.equal(f.writes.length,0);
    await f.checked('discardReview',{token:draft.token});
    assert.ok((await f.checked('model')).pendingPlanChange);
  } finally{f.dispose();}
});
test('split segment prompts at its end despite next week reservation, no repeat, and later prompt again',async()=>{
  const f=await fixture({time:t('11:29'),split:true});
  try {
    assert.equal(f.counts().created,1); // the unconfirmed start reminder
    assert.equal(f.planner.currentWorkId,null);
    f.advance(t('11:30'));
    await f.checked('retryPlan');
    assert.equal(f.counts().created,1);
    let model=await f.checked('model');
    assert.equal(model.decisions.find(x=>x.id==='math-e').remainingBooked,1200);
    assert.equal(f.planner.bindings['math-e'].awaitingDecision,true);
    await f.checked('retryPlan');
    assert.equal(f.counts().activated,1); // end + next start; no repeat on maintenance
    await f.checked('slotDecision',{id:'math-e',choice:'scheduled'});
    assert.equal(f.events.get('math-tail').start,t('09:17',endDay));
    assert.equal(f.writes.length,0);
    assert.equal((await f.checked('model')).decisions.length,0);
    f.close();
    f.advance(t('11:43'));
    await f.checked('retryPlan');
    model=await f.checked('model');
    assert.equal(model.decisions.find(x=>x.id==='anki-e').remainingBooked,1020);
    assert.equal(f.counts().created,2);
    await f.checked('slotDecision',{id:'anki-e',choice:'complete'});
    assert.equal(f.tasks.find(x=>x.key==='anki').completed,true);
    assert.equal(f.events.get('anki-tail').status,'CANCELLED');
    assert.equal((await f.checked('model')).decisions.some(x=>x.key==='anki'),false);
  }finally{f.dispose();}
});
test('failed tab open retries; pending inquiry persists across restart and date filter',async()=>{
  const f=await fixture({time:t('11:19'),split:true,filtered:true,failOpen:true});
  try{
    f.hidden.add('math');
    f.advance(t('11:30'));
    await f.checked('retryPlan');
    assert.equal(f.counts().created,0);
    // The clock/update handler retries even when awaitingDecision was saved.
    assert.equal(f.planner.bindings['math-e'].awaitingDecision,true);
    await f.checked('retryPlan');
    assert.equal(f.counts().created,1);
    assert.ok((await f.checked('model')).decisions.some(x=>x.id==='math-e'));
    await f.install();
    assert.equal(f.counts().created,2);
    assert.ok((await f.checked('model')).decisions.some(x=>x.id==='math-e'));
  }finally{f.dispose();}
});
test('an early completed task does not get a false end inquiry',async()=>{
  const f=await fixture({time:t('11:43'),split:true,sourceCompleted:true});
  try{
    assert.equal((await f.checked('model')).decisions.some(x=>x.key==='anki'),false);
    assert.equal(f.planner.history['anki-e'].reason,'源任务已提前完成');
  }finally{f.dispose();}
});

test('wall-clock end timer actively opens/focuses an inquiry without model or manual refresh',async()=>{
  const f=await fixture({time:t('11:29'),split:true});
  try {
    f.advance(t('11:30'));
    f.fireEndTimer(60000);
    // Wait for the production debounce timer, not a retry request.
    await new Promise(resolve=>setTimeout(resolve,600));
    assert.equal(f.counts().created,1);
    assert.equal(f.counts().focused,2);
    assert.equal(f.counts().badge,'2'); // elapsed inquiry and next start
  }finally{f.dispose();}
});
test('reordering future tasks leaves current event start and end unchanged',async()=>{
  const f=await fixture({time:t('11:25')});
  try {
    const before={...f.events.get('math-e')};
    const result=await f.checked('order',{key:'bio',target:'anki',snapshot:[['bio',328,328],['anki',323,323]],descending:false});
    assert.equal(result.reviewOrder,true);
    const review=await f.checked('reviewPlan',{orderReview:true});
    assert.ok(review.changes.every(c=>c.before?.id!=='math-e'));
    const confirm=await f.checked('confirmPlan',{token:review.token});
    assert.equal(confirm.planError,'');
    assert.deepEqual(f.events.get('math-e'),before);
    assert.ok(f.events.get('bio-e').start<f.events.get('anki-e').start);
  }finally{f.dispose();}
});

test('partial VEVENT write retains dirty order across restart and can finish on re-confirm',async()=>{
  const f=await fixture();
  try {
    await f.checked('order',{key:'anki',target:'math',snapshot:[['anki',323,323],['math',320,320]],descending:false});
    let draft=await f.checked('reviewPlan',{orderReview:true});
    f.failWrite('math-e');
    const result=await f.checked('confirmPlan',{token:draft.token});
    assert.match(result.planError,/simulated write failure/);
    assert.equal(f.writes.length,1);
    assert.equal(f.planner.plan.pendingOrderReview,true);
    await f.install();
    assert.equal((await f.checked('model')).pendingPlanChange,true);
    draft=await f.checked('reviewPlan',{orderReview:true});
    assert.ok(draft.changes.some(c=>c.before?.id==='math-e'));
    const finished=await f.checked('confirmPlan',{token:draft.token});
    assert.equal(finished.planError,'');
    assert.equal(f.planner.plan.pendingOrderReview,false);
    assert.equal(f.events.get('anki-e').start,t('11:20'));
    assert.equal(f.events.get('math-e').start,t('14:00'));
  }finally{f.dispose();}
});

test('wall-clock start is reminder only; actual start, stop and resume require explicit clicks',async()=>{
  const f=await fixture({time:t('11:19')});
  try {
    assert.equal((await f.send('startWork',{id:'math-e'})).error?.length>0,true);
    f.advance(t('11:20'));f.fireEndTimer(60000);
    await new Promise(resolve=>setTimeout(resolve,600));
    let m=await f.checked('model');
    assert.equal(m.startRequests[0].id,'math-e');
    assert.equal(m.currentWork,null);assert.equal(f.planner.currentWorkId,null);assert.equal(m.activeDiarySlots.length,0);
    f.advance(t('11:23'));await f.checked('startWork',{id:'math-e'});
    assert.equal(f.planner.currentWorkId,'math');
    assert.equal(f.planner.workRecords['math-e'].sessions[0].start,t('11:23'));
    assert.ok((await f.send('startWork',{id:'math-e'})).error);
    f.advance(t('11:28'));await f.checked('stopWork',{id:'math-e'});
    assert.equal(f.planner.currentWorkId,null);
    m=await f.checked('model');assert.equal(m.startRequests[0].resume,true);assert.equal(m.startRequests[0].actualDuration,300);
    f.advance(t('11:31'));await f.checked('startWork',{id:'math-e'});
    await f.install();m=await f.checked('model');
    assert.equal(m.currentWork.actualDuration,300);
    assert.equal(m.currentWork.startedAt,t('11:31'));
    f.advance(t('11:35'));await f.checked('completeWork',{id:'math-e'});
    assert.equal(f.planner.currentWorkId,null);
    const archive=f.planner.history['math-e'];
    assert.equal(archive.actualStart,t('11:23'));assert.equal(archive.actualEnd,t('11:35'));
    assert.equal(archive.actualDuration,540);assert.match(archive.diaryText,/11:23–11:35/);
    assert.equal(f.tasks[0].completed,true);
  }finally{f.dispose();}
});
test('unstarted elapsed slot never produces an actual time record or diary',async()=>{
  const f=await fixture({time:t('11:51')});
  try{
    assert.ok((await f.send('startWork',{id:'math-e'})).error);
    assert.equal(f.planner.history['math-e'].actualDuration,0);
    await f.checked('slotDecision',{id:'math-e',choice:'complete'});
    assert.equal(f.planner.currentWorkId,null);
    assert.equal(f.planner.history['math-e'].actualStart,null);
    assert.equal(f.planner.history['math-e'].actualDuration,0);
    assert.equal(f.planner.history['math-e'].diaryDecision,undefined);
  }finally{f.dispose();}
});
test('shelve persists, retires booked future slot, excludes task and reports estimate; unshelve does not auto-create',async()=>{
  const f=await fixture({unbound:true});
  try{
    const item=f.tasks.find(x=>x.key==='anki');
    await f.checked('setShelved',{identity:item,value:true});
    assert.equal(item.status,'NEEDS-ACTION');assert.equal(item.order,323);assert.equal(item.estimate,1800);
    assert.equal(f.events.get('anki-e').status,'CANCELLED');
    assert.equal(f.events.get('anki-e').alarmCount,0);
    await f.install();
    let m=await f.checked('model');
    assert.equal(m.tasks.find(x=>x.key==='anki').shelved,true);
    assert.deepEqual(m.shelved,[{key:'anki',title:'Anki',seconds:1800}]);
    const draft=await f.checked('reviewPlan');
    assert.deepEqual(draft.shelved,m.shelved);
    assert.ok(draft.changes.every(change=>change.after?.taskKey!=='anki'));
    const count=f.writes.length;
    item.title='Anki 2';item.estimate=2400;item.order=999;
    await f.checked('retryPlan');
    assert.equal((await f.checked('model')).tasks.find(x=>x.key==='anki').shelved,true);
    await f.checked('setShelved',{identity:item,value:false});
    assert.ok((await f.send('confirmPlan',{token:draft.token})).error);
    assert.equal(f.writes.length,count);
    const next=await f.checked('reviewPlan');
    assert.ok(next.changes.some(change=>change.after?.taskKey==='anki'));
    assert.equal(f.writes.length,count);
  }finally{f.dispose();}
});
test('external lifecycle transitions clear shelving even outside UI filter, never start actual clock',async()=>{
  const f=await fixture({filtered:true,unbound:true});
  try{
    const item=f.tasks.find(x=>x.key==='new');
    await f.checked('setShelved',{identity:item,value:true});f.hidden.add(item.key);
    item.status='IN-PROCESS';item.percent=20;
    await f.checked('retryPlan');
    assert.equal(f.planner.shelved.new,undefined);assert.equal(f.planner.currentWorkId,null);
    await f.checked('setShelved',{identity:item,value:true});
    item.title='changed';item.percent=30;await f.checked('retryPlan');
    assert.ok(f.planner.shelved.new);
    item.status='COMPLETED';item.completed=true;item.completedAt=t('11:10');
    await f.checked('retryPlan');
    assert.equal(f.planner.shelved.new,undefined);
    assert.equal(f.planner.currentWorkId,null);
  }finally{f.dispose();}
});
test('native rapid lifecycle transition clears shelf even if later transition returns to initial status',async()=>{
  const f=await fixture({unbound:true});
  try{
    const item=f.tasks.find(x=>x.key==='new');
    await f.checked('setShelved',{identity:item,value:true});
    f.notify({kind:'task',key:'new',task:item,taskLifecycle:{previous:{status:'NEEDS-ACTION'},current:{status:'IN-PROCESS'}}});
    await f.checked('model');
    assert.equal(f.planner.shelved.new,undefined);assert.equal(f.planner.currentWorkId,null);
  }finally{f.dispose();}
});
test('shelving an already-started actual task is rejected; another start cannot replace current pointer',async()=>{
  const f=await fixture({time:t('11:25'),split:true});
  try{
    await f.checked('startWork',{id:'math-e'});
    assert.ok((await f.send('setShelved',{identity:f.tasks[0],value:true})).error);
    f.advance(t('11:31'));await f.checked('retryPlan');
    assert.ok((await f.send('startWork',{id:'anki-e'})).error);
    assert.equal(f.planner.currentWorkId,'math');
    await f.checked('stopWork',{id:'math-e'});
    await f.checked('startWork',{id:'anki-e'});
    assert.equal(f.planner.currentWorkId,'anki');
    const item=f.tasks[1];item.status='CANCELLED';
    await f.checked('retryPlan');
    assert.equal(f.planner.currentWorkId,null);
    assert.equal(f.planner.workRecords['anki-e'].sessions[0].end,t('11:31'));
  }finally{f.dispose();}
});
test('direct extension is rejected without preview/confirmation',async()=>{
  const f=await fixture({time:t('11:51')});
  try{
    const count=f.writes.length;
    assert.match((await f.send('slotDecision',{id:'math-e',choice:'extend',seconds:300})).error,/预览/);
    assert.equal(f.writes.length,count);
    assert.ok((await f.send('confirmPlan',{token:'invalid'})).error);
  }finally{f.dispose();}
});

test('confirmed cancellation of current task stops counting and clears pointer',async()=>{
  const f=await fixture({time:t('11:25')});
  try {
    await f.checked('startWork',{id:'math-e'});
    f.advance(t('11:27'));
    await f.checked('cancelWork',{id:'math-e'});
    assert.equal(f.planner.currentWorkId,null);
    assert.equal(f.tasks[0].status,'CANCELLED');
    assert.equal(f.planner.workRecords['math-e'].sessions[0].end,t('11:27'));
    assert.equal(f.planner.workRecords['math-e'].sessions[0].reason,'cancel');
  }finally{f.dispose();}
});
test('native menu cancellation of shelved task clears local shelving without scheduling',async()=>{
  const f=await fixture({unbound:true});
  try{
    const task=f.tasks.find(x=>x.key==='new');
    await f.checked('setShelved',{identity:task,value:true});
    await f.checked('rowMenuCommand',{identity:task,command:'cancel-task'});
    assert.equal(task.status,'CANCELLED');
    assert.equal(f.planner.shelved.new,undefined);
    assert.equal(f.planner.currentWorkId,null);
    assert.equal(f.writes.length,0);
  }finally{f.dispose();}
});

test('storage rejection rolls back actual start, stop, and shelving',async()=>{
  const f=await fixture({time:t('11:25')});
  try {
    f.failStorage();assert.match((await f.send('startWork',{id:'math-e'})).error,/storage failure/);
    assert.equal(f.planner.currentWorkId,null);assert.equal(f.planner.workRecords['math-e'],undefined);
    await f.checked('startWork',{id:'math-e'});
    f.failStorage();assert.match((await f.send('stopWork',{id:'math-e'})).error,/storage failure/);
    assert.equal(f.planner.currentWorkId,'math');assert.equal(f.planner.workRecords['math-e'].sessions[0].end,null);
    await f.checked('stopWork',{id:'math-e'});
    f.failStorage();assert.match((await f.send('setShelved',{identity:f.tasks[1],value:true})).error,/storage failure/);
    assert.equal(f.planner.shelved.anki,undefined);assert.equal(f.writes.length,0);
  }finally{f.dispose();}
});
test('failed native completion and cancellation cannot stop the clock',async()=>{
  const f=await fixture({time:t('11:25')});
  try{
    await f.checked('startWork',{id:'math-e'});
    f.failNative(true);
    for(const action of ['completeWork','cancelWork'])assert.match((await f.send(action,{id:'math-e'})).error,/native command failure/);
    assert.equal(f.planner.currentWorkId,'math');assert.equal(f.planner.workRecords['math-e'].sessions[0].end,null);
    f.failNative(false);f.advance(t('11:28'));f.nativeDelay(25);
    await f.checked('cancelWork',{id:'math-e'});
    assert.equal(f.planner.workRecords['math-e'].sessions[0].end,t('11:28'));
  }finally{f.dispose();}
});
test('source read failure does not silently clear shelf or end actual work',async()=>{
  const f=await fixture({time:t('11:25'),filtered:true,unbound:true});
  try{
    const item=f.tasks.find(x=>x.key==='new');
    await f.checked('setShelved',{identity:item,value:true});
    await f.checked('startWork',{id:'math-e'});
    f.hidden.add(item.key);f.hidden.add('math');f.failSource(true);
    await f.send('retryPlan');
    assert.ok(f.planner.shelved.new);assert.equal(f.planner.currentWorkId,'math');
  }finally{f.dispose();}
});
test('concurrent start clicks create exactly one session',async()=>{
  const f=await fixture({time:t('11:25')});
  try{
    const results=await Promise.all([f.send('startWork',{id:'math-e'}),f.send('startWork',{id:'math-e'})]);
    assert.equal(results.filter(x=>!x.error).length,1);
    assert.equal(f.planner.workRecords['math-e'].sessions.length,1);
    assert.equal(f.planner.currentWorkId,'math');
  }finally{f.dispose();}
});

test('legacy confirmed diary is preserved without execution metadata',async()=>{
  const f=await fixture({time:t('11:51')});
  try{
    const archive=f.planner.history['math-e'];
    Object.assign(archive,{diaryDecision:{action:'scheduled',timeZone:'UTC'},diaryText:'legacy diary',diaryRevision:9,actualStart:t('11:20'),actualEnd:t('11:50'),actualDuration:1800});
    await f.checked('slotDecision',{id:'math-e',choice:'complete'});
    assert.equal(archive.diaryText,'legacy diary');assert.equal(archive.diaryRevision,9);
    assert.equal(archive.actualStart,t('11:20'));assert.equal(archive.actualDuration,1800);
  }finally{f.dispose();}
});

test('elapsed-slot completion does not commit a decision before authoritative task verification',async()=>{
  const f=await fixture({time:t('11:25')});
  try{
    await f.checked('startWork',{id:'math-e'});
    f.advance(t('11:51'));await f.checked('retryPlan');
    f.failVerify(true);
    assert.match((await f.send('slotDecision',{id:'math-e',choice:'complete'})).error,/verification failure/);
    assert.equal(f.planner.slotDecisions['math-e'],undefined);
    assert.equal(f.planner.currentWorkId,'math');
    assert.equal(f.planner.history['math-e'].diaryDecision,undefined);
    f.failVerify(false);await f.checked('retryPlan');
    assert.equal(f.planner.currentWorkId,null);
  }finally{f.dispose();}
});
test('failed storage of elapsed-slot requeue rolls back its decision and timer together',async()=>{
  const f=await fixture({time:t('11:25')});
  try{
    await f.checked('startWork',{id:'math-e'});
    f.advance(t('11:51'));await f.checked('retryPlan');
    f.failStorage();
    assert.match((await f.send('slotDecision',{id:'math-e',choice:'requeue',seconds:600})).error,/storage failure/);
    assert.equal(f.planner.slotDecisions['math-e'],undefined);
    assert.equal(f.planner.continuations.math,undefined);
    assert.equal(f.planner.currentWorkId,'math');
    assert.equal(f.planner.workRecords['math-e'].sessions[0].end,null);
    await f.checked('slotDecision',{id:'math-e',choice:'requeue',seconds:600});
    assert.equal(f.planner.currentWorkId,null);
    assert.equal(f.planner.continuations.math.seconds,600);
  }finally{f.dispose();}
});

test('real Radicale: no preview write; shelving, explicit start and completion round trip', {skip:!process.env.PLANNER_TEST_DAV},async()=>{
  const f=await fixture({unbound:true,realDAV:true});
  try{
    const count=f.dav.count();
    let draft=await f.checked('reviewPlan');
    assert.equal(f.dav.count(),count);
    await f.checked('discardReview',{token:draft.token});
    const task=f.tasks[1];
    await f.checked('setShelved',{identity:task,value:true});
    assert.equal((await f.dav.readTask(task)).status,'NEEDS-ACTION');
    const canceled=await f.dav.readEvent(f.events.get('anki-e'));
    assert.equal(canceled.status,'CANCELLED');assert.equal(canceled.alarmCount,0);
    draft=await f.checked('reviewPlan');assert.ok(draft.shelved.some(x=>x.key==='anki'));
    const before=f.dav.count();
    await f.checked('setShelved',{identity:task,value:false});
    assert.equal(f.dav.count(),before);
    draft=await f.checked('reviewPlan');assert.equal(f.dav.count(),before);
    await f.checked('confirmPlan',{token:draft.token});assert.ok(f.dav.count()>before);
    f.advance(t('11:25'));await f.checked('retryPlan');
    assert.equal(f.planner.currentWorkId,null);
    await f.checked('startWork',{id:'math-e'});assert.equal(f.planner.currentWorkId,'math');
    f.advance(t('11:29'));await f.checked('completeWork',{id:'math-e'});
    assert.equal((await f.dav.readTask(f.tasks[0])).status,'COMPLETED');
    assert.equal(f.planner.currentWorkId,null);
    assert.equal(f.planner.workRecords['math-e'].sessions[0].end,t('11:29'));
    assert.equal(f.planner.history['math-e'].actualDuration,240);
    // A stale conditional update cannot overwrite the provider's new revision.
    const actual=await f.dav.request('tasks','math','GET');
    const wrong=await f.dav.request('tasks','math','PUT',actual.text,{'If-Match':'"stale"','Content-Type':'text/calendar'});
    assert.equal((await f.dav.readTask(f.tasks[0])).status,'COMPLETED');
    assert.equal(wrong.status,412);
    // External real-provider status changes are seen without changing VTODO
    // status during shelving and never implicitly start a timer.
    const extra=f.tasks.find(x=>x.key==='new');
    await f.checked('setShelved',{identity:extra,value:true});
    assert.ok(f.planner.shelved.new);
    const latest=await f.dav.readTask(extra);
    await f.dav.task({...latest,status:'IN-PROCESS'},latest.revision);
    await f.checked('retryPlan');
    assert.equal(f.planner.shelved.new,undefined);
    assert.equal(f.planner.currentWorkId,null);
  }finally{f.dispose();}
});
