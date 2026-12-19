import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
const source = fs.readFileSync(new URL('../src/api/TaskPlanner/implementation.js', import.meta.url), 'utf8');
const OWNER = 'X-ZHOUANDREW-PLANNER-BINDING';
const now = Math.floor(Date.now()/1000);
const ref = (id, calendarId='plan') => ({id, calendarId});
const key = ({id, calendarId='plan'}) => JSON.stringify([calendarId,id,'']);
const plan = (id, extra={}) => ({...ref(id),owner:id,title:id,start:now+3600,end:now+7200,status:'CONFIRMED',alarms:[0,300],...extra});
const latch = () => { let resolve; const promise = new Promise(r => resolve=r); return {promise,resolve}; };
function fixture() {
  let decision=1, prompts=0, commits=0;
  const all = new Map(), changes=[];
  const chron = nativeTime => ({nativeTime, timezone:{tzid:'UTC'}, isDate:false});
  class Event {
    constructor(){ this.props={}; this.alarms=[]; }
    clone(){const e=new Event(); Object.assign(e,this,{props:{...this.props},alarms:this.alarms.slice()}); return e;}
    isEvent(){return true} isTodo(){return false}
    setProperty(k,v){this.props[k]=v} getProperty(k){return this.props[k]??null} deleteProperty(k){delete this.props[k]}
    getAlarms(){return this.alarms} addAlarm(a){this.alarms.push(a)} clearAlarms(){this.alarms=[]}
    get icalString(){return JSON.stringify([this.id,this.title,this.startDate?.nativeTime,this.endDate?.nativeTime,this.status,this.props,this.alarms,this.serverVersion]);}
  }
  class Modify {constructor(item,oldItem){Object.assign(this,{item,oldItem})}}
  class Delete {constructor(item){this.item=item}}
  class Manager {async commit(tx){commits++; if(tx instanceof Delete) return tx.item.calendar.deleteItem(tx.item); if(tx instanceof Modify) return tx.item.calendar.modifyItem(tx.item,tx.oldItem);}}
  class Batch extends Manager { async commit(tx){return super.commit(tx);} }
  const win={openEventDialogForViewing(){return 'view'}};
  function createCalendar(id){
    const items=new Map(), observers=new Set();
    const calendar={id,name:id,type:'storage',supportsScheduling:false,
      getProperty(){return null},addObserver(o){observers.add(o)},removeObserver(o){observers.delete(o)},
      async getItem(id){return items.get(id)?.clone()??null},
      emit(action,...args){for(const o of observers)o[action](...args)},
      async addItem(item){if(calendar.beforeWrite)await calendar.beforeWrite('add',item);items.set(item.id,item.clone());calendar.emit('onAddItem',items.get(item.id));if(calendar.afterWrite)await calendar.afterWrite('add',item);},
      async modifyItem(item, previous){if(calendar.beforeWrite)await calendar.beforeWrite('modify',item);const old=items.get(item.id);if(old?.icalString!==previous.icalString)throw Error('stale provider revision');items.set(item.id,item.clone());calendar.emit('onModifyItem',items.get(item.id),old);if(calendar.afterWrite)await calendar.afterWrite('modify',item);},
      async deleteItem(item){if(calendar.beforeWrite)await calendar.beforeWrite('delete',item);const old=items.get(item.id);if(old?.icalString!==item.icalString)throw Error('stale provider revision');items.delete(item.id);calendar.emit('onDeleteItem',old);if(calendar.afterWrite)await calendar.afterWrite('delete',item);}
    }; all.set(id,calendar);return calendar;
  }
  const calendar=createCalendar('plan'), other=createCalendar('other');
  const services={io:{offline:false},obs:{addObserver(){},removeObserver(){}},wm:{getMostRecentWindow(){return win}},prompt:{confirmEx(){prompts++;return decision},alert(){}}};
  const cal={manager:{getCalendarById:id=>all.get(id),getCalendars:()=>[...all.values()],addObserver(){},removeObserver(){}},
    dtz:{UTC:{},defaultTimezone:{tzid:'UTC'}},acl:{isCalendarWritable:c=>!c.readOnly,userCanModifyItem:()=>true,userCanDeleteItemsFromCalendar:()=>true},
    createDuration:()=>({inSeconds:0}),createDateTime:()=>({...chron(0),resetTo(){}})};
  class EventManager {constructor(args){this.args=args}api(){return {addListener:fn=>this.args.register({async:async(...args)=>fn(...args)})}}}
  const modules={
    'ExtensionCommon.sys.mjs':{ExtensionCommon:{ExtensionAPI:class{},EventManager}},
    'calUtils.sys.mjs':{cal},
    'ExtensionSupport.sys.mjs':{ExtensionSupport:{registerWindowListener(){},unregisterWindowListener(){}}},
    'CalEvent.sys.mjs':{CalEvent:Event},
    'CalRelation.sys.mjs':{CalRelation:class{}},
    'CalAlarm.sys.mjs':{CalAlarm:class{}},
    'CalTransactionManager.sys.mjs':{CalTransactionManager:Manager,CalBatchTransaction:Batch,CalModifyTransaction:Modify,CalDeleteTransaction:Delete},
    'CalDavRequestHandlers.sys.mjs':{CalDavMultigetSyncHandler:class{}},
  };
  const Cc={"@mozilla.org/timer;1":{createInstance(){let timer;return {
    initWithCallback(cb,ms){timer=setTimeout(cb,ms);},cancel(){clearTimeout(timer);}
  };}}};
  const ctx=vm.createContext({Cc,ChromeUtils:{importESModule:url=>modules[url.split('/').at(-1)],generateQI:()=>()=>{}},Ci:{nsITimer:{TYPE_ONE_SHOT:0},calICalendar:{},calIAlarm:{ALARM_RELATED_START:1}},Services:services,Cr:{NS_ERROR_ABORT:1},Components:{Exception:m=>Error(m)}});
  vm.runInContext(source,ctx);
  const ext=new ctx.TaskPlanner();ext.extension={id:'test'};
  const api=ext.getAPI({}).TaskPlanner;
  ext.activate();
  api.onChanged.addListener(change=>changes.push(change));
  const native=new Manager();
  return {ext,api,calendar,other,changes,native,Modify,Delete,Batch,win,stats:()=>({prompts,commits}),decide:v=>decision=v};
}
const add = (f,id,extra)=>f.api.writeEvent(plan(id,extra),null);
const own = (f,...refs)=>f.api.setManaged(refs.map(key));
test('all internal writes succeed through active native protection; no prompt or echo',async()=>{
  const f=fixture();
  // Already-managed IDs also cover recovery/recreation.
  await own(f,ref('a'),ref('b'));
  let a=await add(f,'a'), b=await add(f,'b');
  a=await f.api.writeEvent({...a,title:'new',start:a.start+60,end:a.end+60},a.revision);
  assert.equal(a.title,'new');assert.equal(a.owner,'a');
  a=await f.api.clearEventAlarms(ref('a'),a.revision);assert.equal(a.alarmCount,0);
  a=await f.api.writeEvent({...a,alarms:[60]},a.revision);assert.deepEqual([...a.alarms],[60]);
  a=await f.api.closePlanSlot(ref('a'),a,a.end-60,true);assert.equal(a.alarmCount,1);
  // Cancel a retained booking, then delete the other future booking.
  a=await f.api.writeEvent({...a,status:'CANCELLED',alarms:[],cancellationReason:'test'},a.revision);
  assert.equal(a.status,'CANCELLED');assert.match(a.note,/取消原因：test/);
  await f.api.deleteEvent(ref('b'),b);assert.equal(await f.calendar.getItem('b'),null);
  await f.api.releaseEvent(ref('a'));const released=await f.calendar.getItem('a');assert.equal(released.getProperty(OWNER),null);
  assert.deepEqual(f.stats(),{prompts:0,commits:0});
  assert.equal(f.changes.length,0);assert.equal(f.ext.managed.size,2);
});
test('early finish and cancellation at start delete or shorten without releasing other protections',async()=>{
  const f=fixture();await own(f,ref('a'),ref('b'));
  let a=await f.api.writeEvent(plan('a',{start:now-100,end:now+300}),null,true);
  a=await f.api.closePlanSlot(ref('a'),a,now-10);assert.equal(a.end,now-10);assert.equal(a.alarmCount,0);
  const b=await add(f,'b');assert.equal(await f.api.closePlanSlot(ref('b'),b,b.start),null);
  assert.equal(f.changes.length,0);assert.equal(f.stats().prompts,0);
});
test('concurrent UI transactions cannot borrow internal write authorization, even on the same item',async()=>{
  const f=fixture();let a=await add(f,'a');await add(f,'b');await add(f,'a',{calendarId:'other'});await own(f,ref('a'),ref('b'),ref('a','other'));
  const old=await f.calendar.getItem('a'), other=await f.calendar.getItem('b'), sameUid=await f.other.getItem('a');
  const entered=latch(), proceed=latch();
  f.calendar.beforeWrite=async(action,item)=>{if(item.id==='a'){entered.resolve();await proceed.promise}};
  const job=f.api.writeEvent({...a,title:'updated'},a.revision);await entered.promise;
  const edited=old.clone();edited.title='manual';
  await assert.rejects(f.native.commit(new f.Modify(edited,old)),/正在同步/);
  await assert.rejects(f.native.commit(new f.Delete(old)),/正在同步/);
  await assert.rejects(new f.Batch().commit(new f.Delete(old)),/正在同步/);
  await assert.rejects(f.api.rowMenuCommand(ref('a'),'force-edit'),/正在同步/);
  await assert.rejects(f.ext.releaseProtection(old,true),/正在同步/);
  assert.equal(await f.ext.editProtectedEvent(f.win,old,()=>{throw Error('edit')},[]),'view');
  await assert.rejects(f.native.commit(new f.Delete(other)),/仍受保护/);
  await assert.rejects(f.native.commit(new f.Delete(sameUid)),/仍受保护/);
  await assert.rejects(f.api.writeEvent({...a,title:'collision'},a.revision),/正在同步/);
  assert.equal(f.ext.managed.size,3);
  proceed.resolve();await job;
  await assert.rejects(f.native.commit(new f.Delete(await f.calendar.getItem('a'))),/仍受保护/);
  assert.equal(f.stats().commits,0);
});
test('separate calendar and UID writes can proceed simultaneously; external notifications are still delivered',async()=>{
  const f=fixture();let a=await add(f,'a'), b=await add(f,'a',{calendarId:'other'}), c=await add(f,'c');
  await own(f,ref('a'),ref('a','other'),ref('c'));
  const entered=latch(), proceed=latch();
  f.calendar.beforeWrite=async(action,item)=>{if(item.id==='a'){entered.resolve();await proceed.promise}};
  const job=f.api.writeEvent({...a,title:'one'},a.revision);await entered.promise;
  b=await f.api.writeEvent({...b,title:'two'},b.revision);assert.equal(b.title,'two');
  c=await f.api.writeEvent({...c,title:'three'},c.revision);assert.equal(c.title,'three');
  let external=await f.calendar.getItem('a');external.title='foreign';f.calendar.emit('onModifyItem',external,await f.calendar.getItem('a'));
  let separate=await f.other.getItem('a');separate.title='foreign other';f.other.emit('onModifyItem',separate,await f.other.getItem('a'));
  assert.deepEqual(f.changes.map(x=>x.key),[key(ref('a','other'))]);proceed.resolve();await job;
  assert.deepEqual(f.changes.map(x=>x.key),[key(ref('a','other')),key(ref('a'))]);
});
test('provider rejection and post-write verification failure both clear scope and preserve notifications',async()=>{
  const f=fixture();let a=await add(f,'a');await own(f,ref('a'));
  f.calendar.beforeWrite=async()=>{throw Error('offline')};
  await assert.rejects(f.api.writeEvent({...a,title:'failed'},a.revision),/offline/);
  await assert.rejects(f.native.commit(new f.Delete(await f.calendar.getItem('a'))),/仍受保护/);
  f.calendar.beforeWrite=null;
  f.calendar.afterWrite=async()=>{throw Error('lost response')};
  await assert.rejects(f.api.writeEvent({...a,title:'partial'},a.revision),/lost response/);
  assert.equal(f.changes.length,1);
  f.calendar.afterWrite=null;a=await f.api.getEvent(ref('a'),false);
  const read=f.calendar.getItem.bind(f.calendar);
  f.calendar.afterWrite=()=>{f.calendar.getItem=async()=>null;};
  await assert.rejects(f.api.writeEvent({...a,title:'no readback'},a.revision),/找不到写入后的/);
  assert.equal(f.changes.length,2);f.calendar.getItem=read;f.calendar.afterWrite=null;
  a=await f.api.getEvent(ref('a'),false);
  a=await f.api.writeEvent({...a,title:'recovered'},a.revision);assert.equal(a.title,'recovered');assert.equal(f.changes.length,2);
});
test('readback normalization succeeds, and actual transitions differing from the verified revision are not discarded',async()=>{
  const f=fixture();let a=await add(f,'a');
  f.calendar.afterWrite=async(action,item)=>{
    const normalized=await f.calendar.getItem(item.id);normalized.serverVersion=1;
    // Simulate server response normalized content without changing protected fields.
    const before=await f.calendar.getItem(item.id);
    const hook=f.calendar.afterWrite;f.calendar.afterWrite=null;await f.calendar.modifyItem(normalized,before);f.calendar.afterWrite=hook;
  };
  a=await f.api.writeEvent({...a,title:'normalized'},a.revision);assert.equal(a.title,'normalized');
  assert.equal(f.changes.length,1); // conservative: the second transition has a different previous revision
});
test('guard still blocks manual delete/drag; explicit force release persists and cleans transaction, ordinary transactions unaffected',async()=>{
  const f=fixture();await add(f,'a');await add(f,'b');await own(f,ref('a'));
  const a=await f.calendar.getItem('a'), edited=a.clone();edited.title='manual';
  await assert.rejects(f.native.commit(new f.Modify(edited,a)),/仍受保护/);
  await assert.rejects(f.native.commit(new f.Delete(a)),/仍受保护/);
  const b=await f.calendar.getItem('b'), bEdit=b.clone();bEdit.title='ordinary';await f.native.commit(new f.Modify(bEdit,b));
  assert.equal((await f.calendar.getItem('b')).title,'ordinary');
  let released=0;f.api.onReleaseProtection.addListener(async(k,clean)=>{released++;assert.equal(k,key(ref('a')));assert.equal(clean,false);await own(f);});
  f.decide(0);await f.native.commit(new f.Modify(edited,a));
  assert.equal(released,1);assert.equal((await f.calendar.getItem('a')).getProperty(OWNER),null);
});
test('existing concurrency revision and started-time safeguards must not be bypassed',async()=>{
  const f=fixture();const a=await add(f,'a');await own(f,ref('a'));
  await assert.rejects(f.api.writeEvent({...a,title:'bad'},'wrong'),/并发修改/);
  await assert.rejects(f.api.deleteEvent(ref('a'),{...a,revision:'wrong'}),/并发修改/);
  const b=await f.api.writeEvent(plan('b',{start:now-10,end:now+100}),null,true);
  await assert.rejects(f.api.writeEvent({...b,start:now+100},b.revision),/已开始/);
  await assert.rejects(f.api.deleteEvent(ref('b'),b),/已开始/);
  f.calendar.readOnly=true;await assert.rejects(f.api.writeEvent({...a,title:'blocked'},a.revision),/不可写/);
});
test('newly created event cannot be manually deleted before its managed binding is published',async()=>{
  const f=fixture();let entered=latch(),proceed=latch();
  f.calendar.afterWrite=async()=>{entered.resolve();await proceed.promise;};
  const job=add(f,'new');await entered.promise;
  assert.equal(f.ext.managed.size,0);
  const item=await f.calendar.getItem('new');
  await assert.rejects(f.native.commit(new f.Delete(item)),/正在同步/);
  proceed.resolve();await job;assert.equal(f.changes.length,0);
});
test('external modification during alarm clearing cannot be accepted as the new confirmed plan',async()=>{
  const f=fixture();let a=await add(f,'a');await own(f,ref('a'));
  f.calendar.afterWrite=async(action,item)=>{
    const before=await f.calendar.getItem(item.id), external=before.clone();external.startDate={...external.startDate,nativeTime:external.startDate.nativeTime+60*1000000};external.title='foreign';
    f.calendar.afterWrite=null;await f.calendar.modifyItem(external,before);
  };
  await assert.rejects(f.api.clearEventAlarms(ref('a'),a.revision),/回读不一致/);
  assert.equal(f.changes.length,2);assert.ok(f.ext.managed.has(key(ref('a'))));
  await assert.rejects(f.native.commit(new f.Delete(await f.calendar.getItem('a'))),/仍受保护/);
});
