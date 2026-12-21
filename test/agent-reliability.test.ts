import assert from 'node:assert/strict';
import {randomInt,randomUUID} from 'node:crypto';
import test from 'node:test';
import {TaskContext,type Amendment} from '../src/agent/task-context.ts';
import {ReadingRepair} from '../src/agent/reading-repair.ts';
import {stageReview,stageRevision} from '../src/agent/draft-branch.ts';
import {AuditDependencyGraph} from '../src/agent/audit-dependencies.ts';
import {recordRead} from '../src/agent/output-contract.ts';
import {deliveryView,restrictEffect} from '../src/agent/review-decision.ts';
import {ValidationError} from '../src/agent/tool-problems.ts';
import {userLimits} from '../src/chat-intent.ts';
import {sha256} from '../src/protocol.ts';
import {call,returns,startLab,type Packet,type Lab,type Chat,type LabOptions} from './decision-gateway.ts';

const one='single';
const fixture=(message:string=randomUUID())=>new TaskContext(randomUUID(),message,[]);
const cause=(code:string)=>(err:unknown)=>err instanceof ValidationError&&err.issues.some(p=>p.cause===code);

test('goals | local reads never downgrade an audit, change an excerpt or authorize another matter',()=>{
  const request=randomUUID(),task=fixture(request);
  const sibling=randomUUID();
  task.issues.push({id:sibling,title:randomUUID()});
  task.update({intent:'audit'});
  task.stage({intent:'preview'},sibling).apply();
  const before=task.checkpoint();
  for(const scope of [sibling,one]){
    for(const intent of ['consult','audit','preview'] as const) {
      recordRead(task,scope,'message',intent);
      recordRead(task,scope,'message',intent,'fields');
      assert.equal(task.initialIntent(scope,intent),undefined);
    }
  }
  assert.deepEqual(task.checkpoint(),before);
  assert.equal(restrictEffect(task,'write',sibling),true);
  assert.equal(restrictEffect(task,'write',one),false);
  assert.throws(()=>task.update({intent:'preview'}),cause('intent_revision'));
  task.update({intent:'preview',intent_basis:{source:'message',quote:request,reason:'修正交付范围'}});
  assert.equal(task.intentOrigin?.revision,task.version);
  assert.equal(restrictEffect(task,'write',one),true);
  const read=fixture();
  recordRead(read,one,'message','consult','verbatim');
  const bound=structuredClone(read.outputs.get(one));
  recordRead(read,one,'message','audit');
  assert.deepEqual(read.outputs.get(one),bound);
  assert.equal(read.intent,'consult');
});

test('goals | saved drafts, open questions and actual receipts are counted per issue',()=>{
  const task=fixture(),other=randomUUID(),a=randomUUID(),b=randomUUID();
  task.issues.push({id:other,title:randomUUID()});
  task.update({intent:'preview'});
  task.stage({intent:'audit'},other).apply();
  task.drafts.set(one,{id:a,issue:one});
  task.drafts.set(other,{id:b,issue:other});
  const view=(receipt?:string)=>deliveryView(task,{current:()=>true,receipt:id=>id===receipt});
  assert.deepEqual(view().items.map(i=>i.status),['draft_saved','needs_commit']);
  task.committed.set(other,b);
  assert.equal(view(randomUUID()).completed,false);
  assert.ok(view(b).completed);
  task.update({unresolved:[randomUUID()]});
  assert.deepEqual(view(b).pending.map(i=>i.id),[one]);
  task.update({unresolved:[]});
  task.drafts.get(one)!.disputed=true;
  assert.equal(view(b).items[0].status,'needs_review');
  task.drafts.get(one)!.current=false;
  assert.equal(view(b).completed,false);
});

test('sources | calendar aliases preserve the citation, role and offset',()=>{
  const y=randomInt(2070,2140),m=randomInt(1,10),d=randomInt(1,10),iso=y+'-0'+m+'-0'+d;
  for(const quote of [y+'年'+m+'月'+d+'日',y+'/'+m+'/'+d,y+'.'+m+'.'+d]){
    const text='通知 '+randomUUID()+' '+quote,task=fixture(text);
    task.update({review_date:iso,sources:{review_date:{source:task.messageRef,quote:iso}}});
    const [f]=task.declared;
    assert.equal(task.date,iso);
    assert.equal(f.quote,quote);
    assert.equal(f.offset,text.indexOf(quote));
    task.update({review_date:iso});
    assert.equal(task.declared[0].ref,f.ref);
    assert.throws(()=>fixture(quote+' '+iso).update({review_date:iso}),cause('date_unresolved'));
    assert.throws(()=>fixture('签发日期 '+quote).update({review_date:iso}),cause('date_role_conflict'));
  }
  const invalid=y+'-02-31';
  assert.throws(()=>fixture(invalid).update({review_date:invalid}),cause('invalid_calendar'));
});

test('sources | repeated values require a unique surrounding quote, even for equal digits',()=>{
  const label='mark-'+randomUUID().replace(/\d/g,'X'),value=String(randomInt(3000,9999)),text=label+' '+value+' / '+value;
  const task=fixture(text);
  assert.throws(()=>task.update({declarations:{serial:value}}),(e:unknown)=>{
    assert.ok(e instanceof ValidationError);
    assert.deepEqual(e.issues[0].offsets,[text.indexOf(value),text.lastIndexOf(value)]);
    return true;
  });
  task.update({declarations:{serial:value},sources:{serial:{source:'message',quote:label+' '+value}}});
  assert.equal(task.declared[0].offset,0);
  const other='row-'+randomUUID().slice(0,8),serial='item-'+randomUUID();
  const source=serial+' '+other+'\n'+serial+' '+label;
  const record={declarations:{lines:[{ref:serial,location:label}]}};
  const scoped=fixture(source);
  scoped.update(record);
  assert.equal(scoped.declared[0].offset,source.lastIndexOf(serial));
  assert.throws(()=>fixture(source+'\n'+serial+' '+label).update(record),cause('quote_ambiguous'));
});

test('sources | reuse independently validates identical values, changed sources, wrong values and stale groups',()=>{
  const mark=randomUUID(),other=randomUUID(),prompt=mark+' '+other,task=fixture(prompt);
  const repair=new ReadingRepair(),source={source:'message',quote:mark};
  const stage=(p:Amendment&{reuse_readings?:string})=>repair.stage(task,one,p,patch=>task.stage(patch).apply());
  let key:string|undefined;
  assert.throws(()=>stage({declarations:{label:mark,area:randomUUID()},sources:{label:source}}),(err:unknown)=>{
    assert.ok(err instanceof ValidationError);
    key=err.issues[0].reuse_readings;
    return !!key;
  });
  for(const [value,quote] of [[other,mark],[mark,prompt]]) {
    assert.throws(()=>stage({reuse_readings:key,declarations:{label:value},sources:{label:{...source,quote}}}),cause('fact_conflict'));
    assert.deepEqual(task.metadata,{});
  }
  stage({reuse_readings:key,declarations:{label:mark,area:other},sources:{label:source}});
  assert.deepEqual(task.metadata,{label:mark,area:other});
  assert.throws(()=>stage({reuse_readings:key}),cause('source_retired'));
});

test('revision | a repeated withdrawal within a branch is idempotent, a foreign reference remains invalid',()=>{
  const quote=randomUUID(),task=fixture(quote);
  const reading={key:'dimension',meaning:randomUUID(),rationale:'原文',citations:[{source:'message',quote}]};
  task.update({intent:'audit',interpretations:[reading]});
  const g=new AuditDependencyGraph(task.turn),ref=task.readings[0].ref;
  g.add('request','request',task.messages);
  g.add(ref,'interpretation',reading,['request']);
  g.add('draft','draft',{},[ref]);
  task.drafts.set(one,{id:randomUUID(),revision:1});
  const stage=(patch:Amendment)=>stageReview(task,one,patch,userLimits(quote),g.snapshot(),()=>{});
  stage({interpretations:[{...reading,rationale:randomUUID()}]});
  assert.equal(task.explorations.size,0);
  const review=stage({withdraw_readings:[ref]});
  assert.ok(review?.blocking&&review.assessment.recheck.includes(ref));
  const corrected={...reading,meaning:randomUUID()};
  stage({withdraw_readings:[ref],interpretations:[corrected,corrected]});
  assert.throws(()=>stage({withdraw_readings:[randomUUID()]}),cause('source_retired'));
  assert.equal(task.readings[0].ref,ref);
  stageRevision(task,one,{}).apply();
  assert.deepEqual(task.readings.map(r=>r.meaning),[corrected.meaning]);
  assert.throws(()=>task.update({withdraw_readings:[ref]}),cause('source_retired'));
});

const isolated={skip:process.env.AUDIT_AGENT_ACCEPTANCE!=='1'};
const steps=(turn:Packet,kind:string):Packet[]=>turn.steps.filter((s:Packet)=>s.kind===kind);
const end=(t:Packet)=>JSON.parse(steps(t,'task_ended').at(-1)!.detail);
const last=(p:Packet)=>returns(p).at(-1)!;
const query=()=>call('find_audit_rules',{query:'',full:true,intent:'consult'});
const makeDraft=(c:Chat)=>(p:Packet)=>{
  const ref=returns(p).flatMap(r=>r.matches??[]).find(m=>m.rule===c.script.rules.seat.rule_id)?.ref;
  assert.ok(ref);
  return call('audit_uploaded_product',{ref,files:[{id:c.files.ticket,role:'package_photos'}]});
};
async function reconnect(lab:Lab,c:Chat){
  const response=await fetch(lab.url+c.path+'/stream',{headers:{cookie:lab.cookie}});
  assert.equal(response.status,200);
  const reader=response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text='';
  try{
    while(!text.includes('\n\n')){
      const {value,done}=await reader.read();
      assert.ok(!done);
      text+=value;
    }
    assert.match(text,/^event: snapshot/);
    return JSON.parse(text.split('\n')[1].slice(6));
  } finally {await reader.cancel();}
}

test('delivery | an existing draft survives reads, does not request registration and is visible after restart',isolated,async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open(),memo=randomUUID();
  c.script.actions.push(()=>call('update_audit_task',{intent:'preview',goal:memo}),query,makeDraft(c),p=>{
    const view=last(p);
    assert.equal(view.state,'draft');
    assert.equal(view.task_state.intent,'preview');
    assert.equal(view.task_state.delivery[0].status,'draft_saved');
    assert.equal(view.task_state.decision_budget,undefined);
    assert.equal(view.task_state.request_plan,undefined);
    return call('read_chat_attachment',{id:c.files.ticket,view:'image',intent:'consult'});
  },p=>{
    assert.equal(last(p).task_state.intent,'preview');
    assert.equal(last(p).task_state.delivery[0].status,'draft_saved');
    return '已正式登记。';
  });
  const {id}=await c.send(memo+' 请整理一份预览，暂不登记。');
  const turn=await c.wait();
  assert.equal(turn.state,'completed');
  assert.match(turn.answer,/草稿/);
  assert.doesNotMatch(turn.answer,/已正式登记/);
  assert.equal(c.script.main.length,5);
  assert.equal(end(turn).delivery_state,'draft_saved');
  assert.deepEqual(end(turn).pending_issues,[]);
  const [row]=await c.records(id);
  assert.equal(row.committed,false);
  assert.equal(row.run_id,null);
  await lab.restart();
  const loaded=await reconnect(lab,c);
  assert.equal(loaded.turn.id,id);
  assert.equal(loaded.turn.answer,turn.answer);
  assert.equal(end(loaded.turn).delivery_state,'draft_saved');
  assert.equal((await c.records(id))[0].id,row.id);
});

test('delivery | exploratory reads preserve the decision to register, with an aligned receipt and model feedback',isolated,async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open();
  c.script.actions.push(()=>call('update_audit_task',{intent:'audit'}),
    ()=>call('read_chat_attachment',{view:'image',id:c.files.ticket,intent:'consult'}),query,makeDraft(c),
    p=>{assert.equal(last(p).task_state.delivery[0].status,'needs_commit');return query();},
    p=>{
      const view=last(p).task_state;
      assert.equal(view.intent,'audit');
      assert.ok(view.drafts[0].current&&view.drafts[0].delivered);
      return call('commit_audit',{draft_id:view.drafts[0].id});
    });
  const {id}=await c.send('登记本次凭据检查，备注 '+randomUUID());
  const turn=await c.wait();
  const [row]=await c.records(id);
  assert.ok(row.committed&&row.aligned);
  assert.equal(end(turn).delivery[0].status,'registered');
  assert.deepEqual(end(turn).receipts,[row.id]);
  assert.deepEqual((await lab.ledger(id)).audit_receipts.map((r:Packet)=>r.run),[row.id]);
  assert.equal((await reconnect(lab,c)).turn.answer,turn.answer);
});

test('discovery | an empty owner lookup reports object absence independently of permission',isolated,async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open();
  const browse=()=>call('discover_tools',{group:'supplier'});
  const requirement=(p:Packet)=>last(p).requirements.find((r:Packet)=>r.name==='register_supplier_receipt');
  c.script.actions.push(browse,p=>{
    assert.equal(requirement(p).objects,'unknown');
    return call('list_supplier_cases',{});
  },p=>{
    assert.equal(last(p).state,'empty');
    assert.equal(last(p).scope,'owner');
    assert.equal(last(p).materials,1);
    return browse();
  },p=>{
    const r=requirement(p);
    assert.equal(r.objects,'empty');
    assert.equal(r.needs_existing,true);
    assert.notEqual(r.permission,'denied');
    return '未查询到记录。';
  });
  const {id}=await c.send('查看当前补拍记录 '+randomUUID());
  assert.equal((await c.wait()).state,'completed');
  assert.deepEqual(await c.records(id),[]);
});

test('approval | reconnect and duplicate decisions cannot widen or consume another operation',isolated,async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open('manual',['primary-'+randomUUID(),'primary-'+randomUUID()]);
  for(const id of Object.values(c.files)) c.script.actions.push(()=>call('read_chat_attachment',{id,view:'image'}));
  c.script.actions.push(()=>'已停止。');
  const {id}=await c.send('逐项确认后分别查看这两张材料 '+randomUUID());
  const [first]=(await c.wait(true)).approvals;
  assert.equal(first.tool,'read_chat_attachment');
  const count=c.script.main.length;
  for(let i=0;i<2;i++){
    const snapshot=await reconnect(lab,c);
    assert.equal(snapshot.turn.id,id);
    assert.equal(snapshot.approvals[0].id,first.id);
    assert.equal(snapshot.live,true);
  }
  assert.equal(count,c.script.main.length);
  const respond=(card:Packet,allow:boolean)=>fetch(lab.url+c.path+'/approval',{
    method:'POST',headers:{'content-type':'application/json',cookie:lab.cookie},body:JSON.stringify({id:card.id,allow})});
  const results=await Promise.all([respond(first,true),respond(first,true)]);
  assert.equal(results.filter(r=>r.ok).length,1);
  await Promise.all(results.map(r=>r.arrayBuffer()));
  const [second]=(await c.wait(true)).approvals;
  assert.notEqual(first.id,second.id);
  assert.equal(second.tool,first.tool);
  assert.equal((await reconnect(lab,c)).approvals[0].id,second.id);
  await lab.api(c.path+'/approval',{id:second.id,allow:false});
  const turn=await c.wait(),waiting=steps(turn,'approval_wait'),decided=steps(turn,'approval_decision');
  assert.deepEqual(waiting.map(s=>s.approval.origin),['operation','operation']);
  assert.deepEqual(waiting.map(s=>s.approval.call_ref),[sha256(first.id),sha256(second.id)]);
  assert.notEqual(waiting[0].approval.binding,waiting[1].approval.binding);
  assert.deepEqual(waiting.map(s=>s.approval.binding),decided.map(s=>s.approval.binding));
  assert.deepEqual(decided.map(s=>s.approval.outcome),['allowed','skipped']);
  const dispatched=steps(turn,'tool_dispatch').map(s=>JSON.parse(s.detail)).filter(s=>s.approval_origin);
  assert.deepEqual(dispatched.map(s=>s.executed),[true,false]);
  for(const [i,s] of dispatched.entries()){
    const operation=waiting[i].approval;
    assert.equal(operation.revision,1);
    assert.equal(operation.issue,one);
    assert.equal(operation.arg_digest,s.arg_digest);
    assert.equal(operation.invocation_ref,s.invocation_ref);
  }
  assert.deepEqual((await lab.approvals(id)).map(r=>r.state),['allowed','skipped']);
  assert.equal(steps(turn,'material_view').length,1);
  assert.deepEqual(await c.records(id),[]);
});

test('approval | a pause is distinct from an operation, cancellation retires the actual pending card',isolated,async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open('manual');
  c.script.actions.push(()=>call('update_audit_task',{wait_for_user:true}),
    ()=>call('read_chat_attachment',{id:c.files.ticket,view:'image'}));
  const {id}=await c.send('停一下，再逐项批准查看凭据 '+randomUUID());
  const [pause]=(await c.wait(true)).approvals;
  await lab.api(c.path+'/approval',{id:pause.id,allow:true});
  const [read]=(await c.wait(true)).approvals;
  await lab.api(c.path+'/cancel',{});
  const turn=await c.wait();
  assert.deepEqual(steps(turn,'approval_decision').map(s=>s.approval.origin),['pause','operation']);
  assert.deepEqual((await lab.approvals(id)).map(r=>r.state),['allowed','expired']);
  assert.notEqual(read.id,pause.id);
  assert.equal(steps(turn,'material_view').length,0);
  assert.equal(turn.state,'cancelled');
});

test('stream | no replay after partial output, every proposed call closes without fabricating execution',isolated,async t=>{
  let phase:ReturnType<NonNullable<LabOptions['breakStream']>>;
  const lab=await startLab('sliding',{breakStream:()=>{const once=phase;phase=undefined;return once;}});
  t.after(lab.close);
  for(const kind of ['headers','text','arguments','output'] as const){
    await t.test(kind,async()=>{
      const c=await lab.open('full',[]);
      phase=kind==='headers'?'headers':kind==='output'?'output':'partial';
      c.script.actions.push(()=>kind==='text'||kind==='headers'?'已收到':call('update_audit_task',{goal:randomUUID()}),
        ()=>'新的答复');
      const {id}=await c.send('查看这段信息 '+randomUUID());
      const turn=await c.wait();
      if(kind==='headers'){
        assert.equal(c.script.main.length,2);
        assert.equal(turn.state,'completed');
        return;
      }
      assert.equal(c.script.main.length,1);
      assert.equal(turn.state,'error');
      assert.equal(end(turn).failure_code,'model_connection_failed');
      const proposed=steps(turn,'tool_proposed'),closed=steps(turn,'tool_preflight');
      if(kind==='output') assert.equal(proposed.length,1);
      assert.equal(steps(turn,'tool_start').length,0);
      assert.deepEqual(closed.map(r=>JSON.parse(r.detail).invocation_ref),proposed.map(r=>JSON.parse(r.detail).invocation_ref));
      for(const s of closed){
        const row=JSON.parse(s.detail);
        assert.equal(row.code,'interrupted_before_dispatch');
        assert.equal(row.dispatched,false);
        assert.equal(row.executed,false);
      }
      assert.equal(steps(turn,'task_update').length,0);
      assert.deepEqual(await c.records(id),[]);
    });
  }
});
