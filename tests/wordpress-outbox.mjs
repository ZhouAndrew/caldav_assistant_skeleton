import test from 'node:test';
import assert from 'node:assert/strict';
import {processOutbox} from '../src/application/wordpress.mjs';

const day='2026-12-13';
const config={enabled:true,site:'https://isolated.invalid',user:'test',password:'not-real'};
function scenario(){
  const archive={archiveId:'slot-one',taskKey:'task-one',day,start:100,end:200,archivedAt:210,status:'CONFIRMED',diaryDecision:{action:'complete'},diaryText:'actual 120–190, 70 seconds',actualStart:120,actualEnd:190,actualDuration:70};
  const state={history:{'slot-one':archive},outbox:{'slot-one':{status:'pending',attempts:0,nextAttempt:0}}};
  let postId=123, diaryDay=day, replyLost=false, persisted=0;
  const server=new Map(),posts=[];
  const response=(obj,status=200)=>new Response(JSON.stringify(obj),{status});
  const fetcher=async(url,opts)=>{
    assert.equal(url,'https://isolated.invalid/wp-json/launcheronos/v1/daily-log/today');
    assert.ok(opts.headers.Authorization.startsWith('Basic '));assert.equal(opts.redirect,'error');
    if(opts.method==='GET')return response({date:diaryDay,post_id:postId,task_plan_upsert:1,task_plan_blocks:1});
    assert.equal(opts.method,'POST');
    const key=opts.headers['Idempotency-Key'],data=JSON.parse(opts.body);
    assert.equal(data.date,diaryDay);assert.equal(data.post_id,postId);
    assert.ok(state.outbox['slot-one'].target,'target must be pinned before POST');
    const duplicate=server.has(key);server.set(key,data);posts.push({key,data});
    if(replyLost){replyLost=false;throw Error('connection lost after server write');}
    return response({date:diaryDay,post_id:postId,task_plan_upsert:1,duplicate});
  };
  return {state,archive,server,posts,lost(){replyLost=true;},differentPost(){postId++;},differentDay(){diaryDay='2026-12-14';},
    run:now=>processOutbox({state,config,now,persist:async()=>{persisted++;},fetcher}), persisted:()=>persisted};
}
test('WordPress outbox: lost POST acknowledgement retries same identity without duplicate slot',async()=>{
  const f=scenario();f.lost();await f.run(300);
  assert.equal(f.state.outbox['slot-one'].status,'pending');assert.equal(f.server.size,1);
  assert.equal(f.posts[0].data.text,f.archive.diaryText);
  await f.run(1000);assert.equal(f.state.outbox['slot-one'].status,'sent');
  assert.equal(f.posts.length,2);assert.equal(f.posts[0].key,f.posts[1].key);assert.equal(f.server.size,1);
  await f.run(2000);assert.equal(f.posts.length,2);
});
test('WordPress outbox: changed target after lost receipt blocks writing to another diary',async()=>{
  const f=scenario();f.lost();await f.run(300);f.differentPost();await f.run(1000);
  assert.equal(f.state.outbox['slot-one'].status,'blocked');assert.equal(f.posts.length,1);
  assert.equal(f.state.outbox['slot-one'].target.postId,123);
});
test('WordPress outbox: no new uploads for unconfirmed execution or mismatched date',async()=>{
  const f=scenario();delete f.archive.diaryDecision;await f.run(300);
  assert.equal(f.posts.length,0);assert.equal(f.persisted(),0);
  f.archive.diaryDecision={action:'complete'};f.differentDay();await f.run(400);
  assert.equal(f.posts.length,0);assert.equal(f.state.outbox['slot-one'].status,'blocked');
});
