import {strict as assert} from 'node:assert';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {test,type TestContext} from 'node:test';
import {RequestPool,RequestMeter,activeMeter,type WireEvent} from '../src/agent/request-meter.ts';
import {RunBudget,assertActionBudget} from '../src/agent/budget.ts';
import {modelFetch,type Transport} from '../src/models/transport.ts';
import {ModelSlots} from '../src/model-slots.ts';
import {createAssistantMessageEventStream,normalizeContext,type AssistantMessage} from '@earendil-works/pi-ai';
import type {StreamFn} from '@earendil-works/pi-agent-core';
import {resilientStream,transientRequest} from '../src/runtime-transport.ts';
import {DraftFeedback} from '../src/agent/draft-feedback.ts';

async function gateway(t:TestContext) {
  const paths:string[]=[];
  const arrived=Promise.withResolvers<void>();
  const server=createServer((req,res)=>{
    paths.push(req.url!);
    if(req.url==='/held') {arrived.resolve();return;}
    if(req.url==='/retry') res.statusCode=503;
    res.end('{}');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const url='http://127.0.0.1:'+address.port;
  const slots=new ModelSlots(3);
  const call=(path:string,signal?:AbortSignal)=>modelFetch({slots} as Transport,url+path,{signal,method:'POST',body:'{}'})
    .then(async r=>{await r.text();return r.status;});
  return {paths,slots,call,arrived:arrived.promise};
}
const limits={window:72000,output:8192,timeout:30000,maxTokens:84000,maxTurns:9,maxToolCalls:21};
test('post-queue wire counts cover nested retries, reserve a return request and preserve unknown usage',async t=>{
  const g=await gateway(t),events:WireEvent[]=[];
  const id=randomUUID(),pool=new RequestPool(8,4);
  const parent=new RunBudget({...limits,reserveReview:true,onRequest:e=>events.push(e),traceId:id,pool});
  await parent.run(async()=>{
    assert.equal(await g.call('/agent'),200);
    parent.meter.record({input:101,output:7,cacheRead:31});
    assertActionBudget('audit');
    const child=new RunBudget({...limits,kind:'specialist'});
    await child.run(async()=>{
      assert.equal(activeMeter(),child.meter);
      assert.equal(await g.call('/retry'),503);
      assert.equal(await g.call('/recheck'),200);
      child.meter.record({input:17,output:19});
      await assert.rejects(child.meter.child('ocr').run(()=>g.call('/blocked')),{code:'agent_request_budget'});
      assert.equal(child.meter.available,0);
    });
    assert.equal(parent.meter.available,1);
    assert.throws(()=>assertActionBudget('audit'),{code:'agent_request_budget'});
    assert.equal(await g.call('/return'),200);
    parent.meter.record({input:63,output:5});
    assert.throws(()=>parent.checkRequest(1),{code:'agent_request_budget'});
    assert.equal(parent.snapshot().requests.unknown_usage,1);
    assert.equal(parent.snapshot().task.unmetered_calls,1);
    assert.equal(parent.snapshot().local.unmetered_calls,0);
    assert.equal(child.snapshot().local.unmetered_calls,1);
    assert.equal(child.snapshot().task.unmetered_calls,1);
    assert.equal(parent.snapshot().task.cost_units,null);
  });
  assert.deepEqual(g.paths,['/agent','/retry','/recheck','/return']);
  assert.equal(pool.used(id),4);
  assert.deepEqual(events.filter(e=>e.phase==='sent').map(e=>e.number),[1,2,3,4]);
  assert.deepEqual(events.filter(e=>e.phase==='usage').map(e=>e.number),[1,3,4]);
  assert.equal(events.filter(e=>e.phase==='blocked').length,1);
  assert.equal(activeMeter(),undefined);
});
test('parallel tasks and child invocations cannot exceed the common ceiling or a per-task limit',async t=>{
  const g=await gateway(t),pool=new RequestPool(11,5),events:WireEvent[]=[];
  const ids=Array.from({length:4},()=>randomUUID());
  const meters=ids.map(id=>new RequestMeter(id,randomUUID(),'agent',pool,{onEvent:e=>events.push(e)}));
  const results=await Promise.allSettled(Array.from({length:44},(_,i)=>{
    const m=meters[i%meters.length].child('child-'+i);
    return m.run(async()=>{await g.call('/parallel');m.record({input:7,output:4});});
  }));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,11);
  assert.equal(g.paths.length,pool.total);
  assert.ok(ids.every(id=>pool.used(id)<=5));
  assert.equal(new Set(events.filter(e=>e.phase==='sent').map(e=>e.number)).size,11);
  assert.equal(events.filter(e=>e.phase==='usage').length,11);
  assert.equal(events.filter(e=>e.phase==='blocked').length,33);
  assert.ok(meters.every(m=>m.snapshot().unknown_usage===0));
});
test('cancelling before a slot is free is uncharged, cancelling after dispatch remains a request with unknown tokens',async t=>{
  const g=await gateway(t),events:WireEvent[]=[];
  g.slots.update(1);
  const pool=new RequestPool(2,2),m=new RequestMeter(randomUUID(),'run','ocr',pool,{onEvent:e=>events.push(e)});
  const a=new AbortController(),b=new AbortController();
  const sent=m.run(()=>g.call('/held',a.signal));
  await g.arrived;
  const queued=m.run(()=>g.call('/queued',b.signal));
  b.abort();
  await assert.rejects(queued,{name:'AbortError'});
  a.abort();
  await assert.rejects(sent,{name:'AbortError'});
  assert.equal(pool.total,1);
  assert.deepEqual(g.paths,['/held']);
  assert.equal(m.snapshot().unknown_usage,1);
  assert.deepEqual(events.map(e=>[e.phase,e.usage]),[['sent',null],['interrupted',null]]);
});
test('zero permission and depleted turn or tool budgets stop expensive actions before dispatch',async t=>{
  const g=await gateway(t),m=new RequestMeter('t','run','root',new RequestPool(0));
  await assert.rejects(m.run(()=>g.call('/blocked')),{code:'agent_request_budget'});
  assert.deepEqual(g.paths,[]);
  const b=new RunBudget({...limits,reserveReview:true});
  b.run(()=>{
    b.turns=limits.maxTurns;
    assert.throws(()=>assertActionBudget('audit'),{code:'agent_turn_limit'});
    b.turns--;
    b.calls=limits.maxToolCalls;
    assert.throws(()=>assertActionBudget('audit'),{code:'agent_tool_budget'});
    assertActionBudget('commit');
  });
});
test('only a full matching draft returned in a provider tool result acknowledges delivery',()=>{
  const events:{kind:string;data:object}[]=[];
  const f=new DraftFeedback((kind,_,data)=>events.push({kind,data}));
  const d={draft_id:randomUUID(),issue:'row',revision:5,review:{uncovered:[randomUUID()]}};
  f.expect(d);
  const result=(x:object)=>JSON.stringify({input:[{type:'function_call_output',output:JSON.stringify(x)}]});
  f.sent(JSON.stringify({messages:[{role:'user',content:JSON.stringify(d)}]}));
  f.sent(result({...d,review:{}}));
  f.sent(result({...d,revision:d.revision+1}));
  f.decision('commit_audit',{draft_id:d.draft_id});
  assert.equal(events.length,0);
  f.sent(result(d)); f.sent(result(d));
  f.decision('commit_audit',{draft_id:randomUUID()});
  f.decision('find_audit_rules',{issue:d.issue});
  f.decision('commit_audit',{draft_id:d.draft_id});
  assert.deepEqual(events.map(e=>e.kind),['draft_feedback_delivered','draft_decision']);
  const next={...d,draft_id:randomUUID(),revision:6};
  f.expect(next);f.clear();f.sent(result(next));
  assert.equal(events.length,2);
});

test('resume preserves the wire sequence and both ceilings without charging a live task twice',()=>{
  const pool=new RequestPool(12,6);
  const id=randomUUID();
  pool.restore(id,3,2,9);
  pool.restore(id,3,2,9);
  assert.equal(pool.total,9);
  assert.equal(pool.left(id),2);
  assert.equal(pool.reserve(id),10);
  pool.restore(id,3,4,9);
  assert.equal(pool.left(id),1);
  assert.equal(pool.reserve(id),11);
  assert.throws(()=>pool.reserve(id),{code:'agent_request_budget'});
  assert.equal(pool.reserve('other'),12);
  assert.throws(()=>pool.reserve('other'),{code:'agent_request_budget'});
  assert.throws(()=>new RequestPool(4,2).restore(id,3,1,3),{code:'agent_request_budget'});
  assert.throws(()=>new RequestPool().restore(id,3,1,2),{code:'agent_request_budget'});
});

const mockModel={id:'local',api:'openai-responses',provider:'local'} as Parameters<StreamFn>[0];
const interrupted=():AssistantMessage=>({role:'assistant',content:[],api:mockModel.api,provider:mockModel.provider,model:mockModel.id,
  stopReason:'error',timestamp:Date.now(),errorMessage:'connection lost',
  usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});

test('partial SSE text is delivered before failure and neither text nor a tool stream is replayed',{timeout:4000},async()=>{
  for(const mode of ['text','tool'] as const) {
    let calls=0;
    const output=createAssistantMessageEventStream();
    const raw=interrupted();
    const start=resilientStream(()=>{calls++;return output;},2000);
    const stream=await start(mockModel,normalizeContext({messages:[]}));
    const it=stream[Symbol.asyncIterator]();
    output.push({type:'start',partial:raw});
    if(mode==='text') {
      output.push({type:'text_start',contentIndex:0,partial:raw});
      output.push({type:'text_delta',contentIndex:0,delta:'正在核对',partial:raw});
    } else output.push({type:'toolcall_start',contentIndex:0,partial:raw});
    assert.equal((await it.next()).value.type,'start');
    if(mode==='text') assert.equal((await it.next()).value.type,'text_start');
    assert.equal((await it.next()).value.type,mode==='text'?'text_delta':'toolcall_start');
    output.push({type:'error',reason:'error',error:raw});
    assert.equal((await it.next()).value.type,'error');
    assert.ok((await it.next()).done);
    assert.equal(calls,1);
  }
});

test('cancellation, queued correction, reported usage and exhausted budget stop automatic replay',{timeout:4500},async()=>{
  for(const mode of ['cancel','steer','used','cached','budget']) {
    const abort=new AbortController();
    let calls=0,queued=false;
    const start=resilientStream(()=>{
      calls++;
      const raw=interrupted();
      const stream=createAssistantMessageEventStream();
      if(mode==='used') raw.usage.input=2;
      if(mode==='cached') raw.usage.cacheRead=26;
      stream.push({type:'error',reason:'error',error:raw});
      if(mode==='cancel') setTimeout(()=>abort.abort(),10);
      if(mode==='steer') setTimeout(()=>{queued=true;},10);
      return stream;
    },2000,()=>assert.fail('unexpected replay'),()=>!queued&&mode!=='budget');
    const stream=await start(mockModel,normalizeContext({messages:[]}),{signal:abort.signal});
    assert.equal((await stream.result()).stopReason,mode==='cancel'?'aborted':'error');
    assert.equal(calls,1);
  }
  for(const status of [400,401,402,403,404,422]) assert.equal(transientRequest('Provider API error ('+status+'): network error'),false);
  for(const status of [408,429,502,503]) assert.equal(transientRequest('Provider API error ('+status+'): offline'),true);
  assert.equal(transientRequest('Provider API error (429): insufficient_quota'),false);
});

test('restoring overlapping checkpoints of one batch charges each historic send once in either order',()=>{
  for(const reverse of [true,false]){
    const pool=new RequestPool(18,9);
    const checkpoints:[string,number,number,number][]=[['p',4,5,6],['q',6,3,11]];
    const [a,b]=reverse?checkpoints.reverse():checkpoints;
    pool.restore(...a);
    assert.equal(pool.reserve(a[0]),a[3]+1);
    pool.restore(...b);
    assert.equal(pool.total,12);
    pool.restore(...a);
    assert.equal(pool.total,12);
    assert.equal(pool.used('p')+pool.used('q'),11);
    for(let i=13;i<=18;i++)assert.equal(pool.reserve('new'),i);
    assert.throws(()=>pool.reserve('new'),{code:'agent_request_budget'});
  }
});
