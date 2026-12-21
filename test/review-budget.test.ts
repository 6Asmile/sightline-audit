import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {RequestPool} from '../src/agent/request-meter.ts';
import {ContextPages,RunBudget} from '../src/agent/budget.ts';
import {decisionWindow} from '../src/agent/decision-budget.ts';
import {admission,protectReview,protectObservation} from '../src/agent/budget-policy.ts';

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
test('the action budget reports the admission floor including its reserve, without offering a commit',async()=>{
  const b=new RunBudget({...limits,pool:new RequestPool(2,2)});
  const cached={...work,stable:false,repair:false};
  const plan=admission('audit',cached,b.snapshot());
  assert.ok(plan.cost.requests+plan.reserve.requests>plan.minimum_requests);
  assert.ok(!('options' in plan));
  await b.run(()=>assert.rejects(protectReview('audit',cached,()=>{},async()=>assert.fail()),{
    code:'agent_request_budget',message:new RegExp('至少需要 '+plan.minimum_requests+' 次.*剩余 2 次'),
  }));
  assert.equal(b.meter.available,2);
});
test('the first draft needs a read, a specialist decision and a separate parent review',()=>{
  const state=new RunBudget({...limits,pool:new RequestPool(3,3)}).snapshot();
  const cold={pages:4,uncovered:4,cached:0,review:4,stable:false};
  const first=admission('audit',cold,state);
  assert.equal(first.error,'agent_request_budget');
  assert.equal(first.minimum_requests,4);
  assert.equal(admission('audit',{...cold,cached:1},state).error,undefined);
  assert.equal(admission('audit',cold,{...state,requests:{...state.requests,remaining:4}}).error,undefined);
  assert.equal(admission('audit',{...cold,pages:0,uncovered:0,review:0},state).minimum_requests,2);
  assert.equal(admission('commit',cold,state).minimum_requests,0);
});

test('nested reading protects the specialist verdict, image confirmation and parent decision',async()=>{
  const id=randomUUID(),pool=new RequestPool(6,6);
  const parent=new RunBudget({...limits,pool,traceId:id});
  const paid=async()=>pool.reserve(id);
  await parent.run(()=>protectReview('audit',{...work,stable:false},()=>{},async()=>{
    const session=new RunBudget({...limits,kind:'audit_react',reserveReview:false});
    await session.run(async()=>{
      await paid();
      await protectObservation('visual',async()=>{
        assert.equal(pool.held(id),3);
        await protectObservation('visual',paid);
        assert.equal(pool.held(id),3);
        await paid();
        assert.throws(()=>pool.reserve(id),{code:'agent_request_budget'});
      });
      assert.equal(pool.held(id),1);
      await assert.rejects(protectObservation('visual',paid),{code:'agent_request_budget'});
      assert.equal(pool.used(id),3);
      await protectObservation('ocr',paid);
      await assert.rejects(protectObservation('ocr',paid),{code:'agent_request_budget'});
      assert.equal(pool.held(id),1);
      await paid();
    });
  }));
  assert.equal(pool.held(id),0);
  assert.equal(pool.queued(id),1);
  assert.equal(pool.reserve(id,0,true),6);
  assert.equal(pool.queued(id),0);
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

test('decision ledger | one to three rounds, mixed issues and no hidden model call for a local receipt',()=>{
  const b=new RunBudget({...limits,pool:new RequestPool(120,25),maxTurns:12,maxToolCalls:14});
  const draft={id:'key',issue:'master',current:true,delivered:true,revision:4,blockers:[] as string[]};
  const task={intent:'audit',drafts:[draft],issues:[{id:'master'},{id:'second'}]};
  const initial=b.snapshot();
  for(const n of [1,2,3]){
    const s={...initial,remaining_turns:n-1};
    const view=decisionWindow(s,task);
    assert.equal(view.opportunities,n);
    assert.equal(view.next_decisions,n-1);
    assert.equal(view.cost.inspect.requests,0);
    assert.equal(view.cost.inspect.decisions,1);
    assert.equal(view.cost.commit.requests,0);
    assert.equal(view.cost.commit.decisions,0);
    assert.equal(view.after_read,n>=2);
    assert.deepEqual(view.pending,['master','second']);
    assert.deepEqual(view.eligible,['key']);
  }
  for(const blocker of ['conflict','restricted','outdated','disputed','pending_update']){
    const view=decisionWindow(initial,{...task,drafts:[{...draft,blockers:[blocker]}]});
    assert.equal(view.eligible.length,0);
    assert.ok(view.options.includes('pause'));
  }
  for(const cap of [{remaining_calls:0},{remaining_ms:100},{remaining_tokens:0},{window_left:0},
    {requests:{...initial.requests,remaining:0}}]){
    assert.deepEqual(decisionWindow({...initial,...cap},task).eligible,[]);
  }
  const confirm=decisionWindow(initial,{...task,drafts:[{...draft,approval:true}]});
  assert.equal(confirm.approval,true);
  assert.equal(confirm.cost.approval.requests,0);
  const last=decisionWindow({...initial,requests:{...initial.requests,remaining:1}},task);
  assert.equal(last.next_decisions,0);
  assert.equal(last.after_read,false);
  assert.equal(decisionWindow(initial,{...task,drafts:[{...draft,delivered:false}]}).eligible.length,0);
  assert.equal(decisionWindow(initial,{...task,intent:'preview'}).eligible.length,0);
  assert.equal(b.snapshot().requests.sent,0);
});

test('decision ledger | child tracks the real parent without charging another turn for local operations',async()=>{
  const p=new RunBudget({...limits,maxToolCalls:11,maxTurns:12,pool:new RequestPool(15,12)});
  p.turns=7;p.calls=8;
  await p.run(async()=>{
    const child=new RunBudget({...limits,maxTurns:50,kind:'audit_react'});
    child.turns=3;
    assert.deepEqual(child.snapshot().rounds.main,{used:7,remaining:5});
    assert.deepEqual(child.snapshot().rounds.specialist,{used:3,remaining:47});
    assert.equal(p.snapshot().remaining_calls,3);
    assert.equal(p.snapshot().requests.sent,0);
  });
});

test('finish capacity separates protected parent, next request, and coalesced pending pages',async()=>{
  const policy=await import('../src/agent/budget-policy.ts');
  const parent=new RunBudget({...limits,pool:new RequestPool(4,4),reserveReview:true});
  await parent.run(async()=>{
    const child=new RunBudget({...limits,kind:'audit_react'});
    const s=child.snapshot();
    assert.equal(s.requests.remaining,3);
    const cost=policy.finishCapacity(s,2);
    assert.equal(cost.explore,0);
    assert.equal(cost.shortfall,0);
    assert.equal(policy.finishCapacity(s,3).shortfall,1);
    assert.equal(policy.finishCapacity(s,0).explore,2);
    assert.equal(policy.finishCapacity({...s,requests:{...s.requests,remaining:0}},1).shortfall,2);
  });
});
