import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {RequestPool} from '../src/agent/request-meter.ts';
import {ContextPages,RunBudget} from '../src/agent/budget.ts';
import {admission,protectReview} from '../src/agent/budget-policy.ts';

const limits={timeout:90000,window:64000,output:4096,reserveReview:true,maxTurns:18,maxToolCalls:20,maxTokens:72000};
const work={pages:3,uncovered:1,cached:2,review:1,stable:true,repair:true};

test('concurrent continuations are charged once and cannot be spent by another task or a grandchild',async()=>{
  const pool=new RequestPool(10,9);
  const id=randomUUID(),other=randomUUID();
  const a=pool.protect(id,2),b=pool.protect(id,3),c=pool.protect(other,2);
  assert.equal(pool.held(id),3);
  const calls=await Promise.allSettled(Array.from({length:18},(_,i)=>Promise.resolve().then(()=>pool.reserve(i%2?id:other,1))));
  assert.equal(calls.filter(r=>r.status==='fulfilled').length,5);
  assert.equal(pool.total,5);
  b();b();
  assert.equal(pool.held(id),2);
  pool.reserve(id);
  assert.throws(()=>pool.reserve(other),{code:'agent_request_budget'});
  c();a();
  assert.equal(pool.total,6);
  assert.equal(pool.held(other),0);
  pool.reserve(id);
  assert.equal(pool.total,7);
});
test('a reservation survives the return to the parent, declines on sends and releases on exit',()=>{
  const p=new RequestPool(5,5);
  p.continuation('a',2);
  p.continuation('a',1);
  assert.equal(p.left('b'),3);
  p.reserve('b');p.reserve('b');p.reserve('b');
  assert.throws(()=>p.reserve('b'),{code:'agent_request_budget'});
  assert.throws(()=>p.reserve('a'),{code:'agent_request_budget'});
  p.reserve('a',0,true);
  assert.equal(p.queued('a'),1);
  p.continuation('a',0);
  assert.equal(p.left('b'),1);
  assert.equal(p.total,4);
});
test('cost projection accounts for pages without treating local commit as an extra request',()=>{
  const b=new RunBudget({...limits,pool:new RequestPool(6,5)});
  const s=b.snapshot();
  assert.equal(admission('incremental',work,s).cost.requests,3);
  assert.equal(admission('incremental',work,s).error,undefined);
  assert.equal(admission('audit',{...work,cached:0},s).error,'agent_request_budget');
  assert.equal(admission('commit',work,{...s,requests:{...s.requests,remaining:0},remaining_turns:0,remaining_tokens:0}).error,undefined);
  for(const [field,code] of [['remaining_calls','agent_tool_budget'],['window_left','agent_context_budget'],
    ['remaining_tokens','agent_token_budget'],['remaining_ms','session_timeout'],['remaining_turns','agent_turn_limit']])
    assert.equal(admission('incremental',work,{...s,[field]:0}).error,code);
});
test('policy injection can reserve more room without changing any limit or weakening the final review',async()=>{
  const b=new RunBudget({...limits,pool:new RequestPool(6,5),reservePolicy:{review:2,repair:2}});
  const meter=b.snapshot();
  assert.equal(admission('incremental',work,meter,{review:-1,repair:0}).reserve.requests,2);
  await b.run(()=>assert.rejects(protectReview('incremental',work,()=>{},async()=>assert.fail()),{code:'agent_request_budget'}));
  assert.equal(b.meter.available,5);
});

test('a folded, cloned or withdrawn image is not an observation until the identical part is delivered',()=>{
  const pages=new ContextPages();
  const image={type:'image' as const,mimeType:'image/png',data:randomUUID()};
  let seen=0;
  pages.trackImage(image,()=>seen++);
  const folded=pages.fold(image);
  pages.delivered('r1',[folded,structuredClone(image)]);
  assert.equal(seen,0);
  const ref=/ref=([a-f0-9]+)/.exec(folded.text)![1];
  pages.delivered('r2',pages.read(ref));
  pages.delivered('r2',[image]);
  assert.equal(seen,1);
  pages.trackImage(image,()=>seen++);
  pages.invalidate();
  pages.delivered('r3',[image]);
  assert.equal(seen,1);
});

test('nested calls inherit holds and a failed attempt releases unused credit without refunding real sends',async()=>{
  const pool=new RequestPool(10,8),id=randomUUID();
  const b=new RunBudget({...limits,pool,traceId:id});
  const events:string[]=[];
  await b.run(async()=>{
    await assert.rejects(protectReview('incremental',work,e=>events.push(e),async()=>{
      const child=new RunBudget(limits);
      assert.equal(child.meter.available,6);
      assert.ok(child.end<b.end);
      for(let i=0;i<6;i++) pool.reserve(id);
      assert.throws(()=>pool.reserve(id),{code:'agent_request_budget'});
      assert.equal(child.meter.child('nested').available,0);
      throw new Error('stop');
    }),/stop/);
    assert.equal(b.meter.available,2);
    assert.equal(pool.used(id),6);
    await assert.rejects(protectReview('incremental',work,e=>events.push(e),async()=>assert.fail()),{code:'agent_request_budget'});
    assert.equal(pool.used(id),6);
    assert.deepEqual(events,['action_cost_estimated','budget_reserved','budget_released','action_cost_estimated','action_budget_rejected']);
  });
});
