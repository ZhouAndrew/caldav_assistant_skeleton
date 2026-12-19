import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const source=fs.readFileSync(new URL('../src/ui/view.mjs',import.meta.url),'utf8');
const fn=(start,end)=>source.slice(source.indexOf(start),source.indexOf(end));
test('real saveOrder UI function refreshes and opens order-specific review only after save',async()=>{
  let orderSaving=false,stale=false,menuRequest=0,serial=0,deferredRead=false,retryReadTimer,hideDone=false,shelfFilter="all";
  const nodes=new Map();
  const $=id=>{if(!nodes.has(id))nodes.set(id,{hidden:false,textContent:'',removeAttribute(){}});return nodes.get(id);};
  const calls=[];
  const lockTasks=()=>calls.push(['lock',orderSaving,stale]);
  const send=async(action,data)=>{calls.push(['send',action,data]);return {changed:true,reviewOrder:true};};
  const refresh=async force=>calls.push(['refresh',force]);
  const show=(...args)=>calls.push(['show',...args]);
  const invoke=f=>f;
  const openReview=async(...args)=>{calls.push(['review',...args]);assert.equal(orderSaving,false);};
  const save=eval('('+fn('async function saveOrder(values)','$("retryOrderRead").onclick')+')');
  await save({key:'anki',target:'math'});
  assert.ok(calls.find(x=>x[0]==='refresh'&&x[1]===true));
  assert.deepEqual(calls.at(-1),['review',undefined,undefined,true]);
});
test('real completion-card markup offers original booked segment acknowledgement, without duplicate requeue',async()=>{
  const sent=[];
  const data={extensionMinutes:30};
  const node=(tag,text='')=>({tag,textContent:text,children:[],dataset:{},classList:{remove(){},add(){}},
    setAttribute(){},append(...children){this.children.push(...children);},reportValidity(){return false;}});
  const renderSlotDecisions=()=>{};
  const refresh=async()=>{};
  const show=()=>{};
  const send=async(action,values)=>{sent.push([action,values]);return {planError:''};};
  const attentionCards=new Map();
  const openReview=async()=>assert.fail('Must not open requeue review for already-booked time');
  const makeCard=eval('('+fn('function makeAttentionCard(entry)','$("showAttention").onclick')+')');
  const card=makeCard({id:'anki-e',title:'Anki',remainingBooked:1020});
  assert.deepEqual(Object.keys(card.buttons),['complete','scheduled']);
  await card.buttons.scheduled.onclick();
  // onclick wraps async submit without returning it; allow its continuation to settle.
  await Promise.resolve();
  assert.equal(sent[0][0],'slotDecision');
  assert.equal(sent[0][1].choice,'scheduled');
  const normal=makeCard({id:'bio-e',title:'Biology',remainingBooked:0});
  assert.deepEqual(Object.keys(normal.buttons),['complete','extend','requeue']);
});
