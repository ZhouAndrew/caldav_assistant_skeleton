// Test-only adapter: the production planner background runs against real
// Radicale HTTP storage, but Thunderbird's native Experiment API is simulated.
import assert from 'node:assert/strict';
import http from 'node:http';
const url=process.env.PLANNER_TEST_DAV;
const auth=process.env.PLANNER_TEST_DAV_AUTH;
const dt=n=>new Date(n*1000).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'');
const ts=s=>Date.parse(s.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'))/1000;
const prop=(ics,k)=>ics.match(new RegExp('^'+k+'(?:;[^:\r\n]*)?:([^\r\n]*)','m'))?.[1];
const esc=s=>String(s).replaceAll('\\','\\\\').replaceAll('\n','\\n').replaceAll(',','\\,').replaceAll(';','\\;');
const calendar=(component,fields)=>['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Task Planner acceptance//EN','BEGIN:'+component,...fields,'END:'+component,'END:VCALENDAR',''].join('\r\n');
export function davAdapter(){
  assert.ok(url?.startsWith('http://127.0.0.1:')&&auth,'disposable Radicale fixture required');
  let writes=0;
  const href=(kind,id)=>url+kind+'/'+encodeURIComponent(id)+'.ics';
  async function request(kind,id,method,body,headers={}){
    return new Promise((resolve,reject)=>{
      const req=http.request(href(kind,id),{method,agent:false,headers:{Authorization:auth,...headers,...(body!=null?{'Content-Length':Buffer.byteLength(body)}:{})}},res=>{
        let text='';res.setEncoding('utf8');res.on('data',chunk=>text+=chunk);
        res.on('end',()=>resolve({status:res.statusCode,etag:res.headers.etag,text}));
        res.on('error',reject);
      });
      req.on('error',reject);req.setTimeout(5000,()=>req.destroy(new Error("Radicale request timeout")));
      req.end(body);
    });
  }
  async function put(kind,id,body,revision){
    const r=await request(kind,id,'PUT',body,{'Content-Type':'text/calendar; charset=utf-8',...(revision?{'If-Match':revision}:{'If-None-Match':'*'})});
    assert.ok([201,204].includes(r.status),JSON.stringify(r));writes++;
    const check=await request(kind,id,'GET');
    assert.equal(check.status,200);assert.ok(check.etag);return check;
  }
  return {
    count:()=>writes,
    request,
    async task(value,revision){
      const r=await put('tasks',value.id,calendar('VTODO',['UID:'+value.id,'DTSTAMP:20261213T000000Z','SUMMARY:'+esc(value.title),'STATUS:'+value.status,...(value.completedAt?['COMPLETED:'+dt(value.completedAt)]:[])]),revision);
      return {...value,status:prop(r.text,'STATUS'),completed:prop(r.text,'STATUS')==='COMPLETED',revision:r.etag};
    },
    async readTask(value){
      const r=await request('tasks',value.id,'GET');if(r.status===404)return null;
      assert.equal(r.status,200);const status=prop(r.text,'STATUS');
      return {...value,status,completed:status==='COMPLETED',completedAt:prop(r.text,'COMPLETED')?ts(prop(r.text,'COMPLETED')):undefined,revision:r.etag};
    },
    async event(value,revision){
      const r=await put('plan',value.id,calendar('VEVENT',['UID:'+value.id,'DTSTAMP:20261213T000000Z','DTSTART:'+dt(value.start),'DTEND:'+dt(value.end),'SUMMARY:'+esc(value.title),'STATUS:'+value.status,...(value.alarms?.length?['BEGIN:VALARM','ACTION:DISPLAY','DESCRIPTION:Plan','TRIGGER:PT0S','END:VALARM']:[])]),revision);
      assert.equal(ts(prop(r.text,'DTSTART')),value.start);assert.equal(ts(prop(r.text,'DTEND')),value.end);
      assert.equal(prop(r.text,'STATUS'),value.status);
      assert.equal(r.text.includes('BEGIN:VALARM'),Boolean(value.alarms?.length));
      return {...value,revision:r.etag};
    },
    async readEvent(value){
      const r=await request('plan',value.id,'GET');if(r.status===404)return null;
      assert.equal(r.status,200);
      return {...value,start:ts(prop(r.text,'DTSTART')),end:ts(prop(r.text,'DTEND')),status:prop(r.text,'STATUS'),revision:r.etag,alarmCount:r.text.includes('BEGIN:VALARM')?1:0};
    },
    async deleteEvent(id,revision){
      const r=await request('plan',id,'DELETE',undefined,{'If-Match':revision});assert.equal(r.status,200);writes++;
      assert.equal((await request('plan',id,'GET')).status,404);
    }
  };
}
