import assert from 'node:assert/strict';
import {randomInt,randomUUID} from 'node:crypto';
import test from 'node:test';
import {TaskContext} from '../src/agent/task-context.ts';
import {deliveryView,submissionState} from '../src/agent/review-decision.ts';
import {captureHandoff,forSpecialist,handoffKey} from '../src/agent/audit-handoff.ts';
import {checkNote} from '../src/agent/draft-review.ts';
import {RequestPool} from '../src/agent/request-meter.ts';
import {userLimits} from '../src/chat-intent.ts';
import {ValidationError} from '../src/agent/tool-problems.ts';
import {type Task} from '../src/protocol.ts';
import {call,returns,hasTool,Script,startLab,type Chat,type Packet} from './decision-gateway.ts';

const live={skip:process.env.AUDIT_AGENT_ACCEPTANCE!=='1'};
const lookup=()=>call('find_audit_rules',{query:'',full:true});
const last=(p:Packet)=>returns(p).at(-1)!;
const rows=(p:Packet)=>returns(p).flatMap(v=>v.matches??[]);
const draft=(c:Chat)=>(p:Packet)=>call('audit_uploaded_product',{
  ref:rows(p)[0].ref,files:[{id:c.files.ticket,role:'package_photos'}],intent:'audit'
});
const finished=(turn:Packet)=>JSON.parse(turn.steps.findLast((s:Packet)=>s.kind==='task_ended').detail);
const steps=(turn:Packet,kind:string)=>turn.steps.filter((s:Packet)=>s.kind===kind);

test('delivery and authorization agree on open work at each issue, including after restore',()=>{
  let task=new TaskContext(randomUUID(),randomUUID(),[]);
  const other=randomUUID();
  task.issues.push({id:other,title:randomUUID()});
  for(const issue of ['single',other]){
    task.stage({intent:'audit'},issue).apply();
    task.drafts.set(issue,{id:randomUUID(),issue,current:true});
  }
  const view=()=>deliveryView(task,{current:()=>true,receipt:()=>false});
  const submit=(issue:string)=>submissionState(task,issue,undefined,true,{
    missing:false,denied:false,changing:false,pending:false,supplement:false,canRetain:false,delivered:true,confirmation:false
  },view());
  for(const issue of ['single',other]){
    const peer=issue===other?'single':other;
    task.stage({unresolved:[randomUUID()]},issue).apply();
    const saved=structuredClone(task.checkpoint());
    task=new TaskContext(saved.turn,saved.requests[0],[]);
    task.restore(saved);
    assert.equal(view().items.find(r=>r.id===issue)?.status,'needs_input');
    assert.equal(submit(issue).eligible_for_submit_check,false);
    assert.equal(submit(peer).eligible_for_submit_check,true);
    task.stage({unresolved:[]},issue).apply();
    assert.equal(submit(issue).eligible_for_submit_check,true);
  }
});

test('only explicitly cited, in-scope interpretations require accounting, independent of order and wording',()=>{
  for(let n=1;n<=7;n++){
    const request=randomUUID(),t=new TaskContext(randomUUID(),request,[]);
    t.update({interpretations:Array.from({length:n+1},()=>({key:randomUUID(),meaning:randomUUID(),
      rationale:randomUUID(),citations:[{source:'message',quote:request}]}))});
    const refs=t.readings.map(x=>x.ref),selected=refs.slice(0,n);
    const hand=(supporting:string[])=>captureHandoff(t,'single',{supporting},userLimits(request));
    const h=forSpecialist(hand(selected),{review_date:t.date,metadata:{},materials:[]} as unknown as Task,false);
    assert.equal(h.interpretations.length,n+1);
    assert.equal(handoffKey(hand(selected)),handoffKey(hand([...selected].reverse())));
    assert.notEqual(handoffKey(hand(selected)),handoffKey(hand([])));
    const index=randomInt(n);
    assert.throws(()=>checkNote(h,{fact_refs:selected.filter((_,i)=>i!==index)}), (err:unknown)=>
      err instanceof ValidationError&&err.issues.some(p=>p.field_path==='review.fact_refs'&&p.available_refs?.includes(selected[index])));
    checkNote(h,{fact_refs:[...selected].reverse()});
    checkNote(forSpecialist(hand([]),{review_date:t.date,metadata:{},materials:[]} as unknown as Task,false),{});
    assert.throws(()=>checkNote(h,{fact_refs:[...selected,randomUUID()]}));
  }
});

test('manual mode is effective without permission words and each different read gets its own decision',live,async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open('manual');
  c.script.actions.push(()=>'May I inspect the file?',p=>{
    assert.equal(p.tool_choice,'required');
    return call('read_chat_attachment',{id:c.files.ticket,view:'info',intent:'consult'});
  },p=>{
    assert.equal(last(p).task_state.approval,true);
    return call('read_chat_attachment',{id:c.files.ticket,view:'image'});
  },()=>'Stopped.');
  const start=await c.send('Inspect the attached document '+randomUUID());
  const [first]=(await c.wait(true)).approvals;
  assert.equal(first.tool,'read_chat_attachment');
  await lab.api(c.path+'/approval',{id:first.id,allow:true});
  const [second]=(await c.wait(true)).approvals;
  assert.notEqual(first.id,second.id);
  await lab.api(c.path+'/approval',{id:second.id,allow:false});
  const turn=await c.wait();
  assert.deepEqual(steps(turn,'approval_decision').map((s:Packet)=>s.approval.outcome),['allowed','skipped']);
  assert.equal((await c.records(start.id)).length,0);
  assert.deepEqual(c.script.decisions,['read_chat_attachment','read_chat_attachment']);
  assert.equal(steps(turn,'material_view').length,0);
  // Initial answer, actual requests, then the acknowledgement of refusal.
  assert.equal(c.script.main.length,4);
});

test('a declared second matter and current edits are accepted together only after a real decision',live,async t=>{
  const lab=await startLab();
  t.after(lab.close);
  for(const allow of [false,true]){
    const c=await lab.open(),goal=randomUUID(),extra=randomUUID();
    c.script.actions.push(()=>call('update_audit_task',{goal,add_issue:extra,requested_scope:goal,intent:'consult'}),
      p=>{
        const state=last(p).task_state;
        assert.equal(state.issues.length,allow?2:1);
        assert.equal(state.goal??'',allow?goal:'');
        if(allow) assert.equal(state.issues[1].title,extra);
        return 'Done.';
      });
    const start=await c.send([goal,extra].join(' / '));
    const [card]=(await c.wait(true)).approvals;
    assert.equal(card.tool,'update_audit_task');
    await lab.api(c.path+'/approval',{id:card.id,allow});
    const turn=await c.wait();
    assert.equal(finished(turn).delivery.length,allow?2:1);
    assert.equal((await c.records(start.id)).length,0);
  }
});

test('a missing comparison names its exact path and never silently reads or picks an alternative',live,async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open(),missing=randomUUID();
  const compare=(p:Packet,ref:string)=>call('audit_uploaded_product',{...draft(c)(p).args,
    alternatives:[{ref,difference:randomUUID()}]});
  c.script.actions.push(lookup,p=>compare(p,missing),p=>{
    const result=last(p);
    assert.equal(result.error_code,'rule_reference_missing');
    assert.equal(result.issues[0].field_path,'alternatives.0.ref');
    assert.equal(c.script.specialist.length,0);
    const alt=rows(p)[1];
    return compare(p,alt.rule+'@'+alt.version);
  },p=>{
    assert.ok(last(p).draft_id);
    return call('commit_audit',{draft_id:last(p).draft_id});
  });
  const start=await c.send(randomUUID()+' 审核并登记');
  const turn=await c.wait();
  const [choice]=steps(turn,'rule_selection');
  assert.equal(JSON.parse(choice.detail).alternatives[0].ref,rows(c.script.main[1])[1].ref);
  assert.equal(steps(turn,'draft_committed').length,1);
  assert.equal((await c.records(start.id)).length,1);
});

test('a draft with unresolved work cannot be registered or announced as complete',live,async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open(),question=randomUUID();
  c.script.actions.push(()=>call('update_audit_task',{intent:'audit',unresolved:[question]}),lookup,draft(c),
    p=>call('commit_audit',{draft_id:last(p).draft_id}),()=> 'Done.');
  const start=await c.send(randomUUID()+' 完成后登记');
  const turn=await c.wait(),records=await c.records(start.id);
  assert.equal(records.length,1);
  assert.equal(records[0].committed,false);
  assert.equal(records[0].run_id,null);
  assert.equal(steps(turn,'draft_committed').length,0);
  assert.equal(finished(turn).delivery[0].status,'needs_input');
  assert.ok(turn.answer.includes(question));
});

test('one remaining decision may seek a receipt or declare a real gap, never write on text alone',live,async t=>{
  for(const write of [true,false]) await t.test(write?'request':'defer',async child=>{
    const pool=new RequestPool(8,8),lab=await startLab('sliding',{pool,standardLimits:true});
    child.after(lab.close);
    const c=await lab.open();
    c.script.actions.push(lookup,draft(c),p=>{
      assert.notEqual(p.tool_choice,'required');
      assert.equal(last(p).task_state.decision_budget.future,1);
      return 'Done.';
    },p=>{
      const item=last(p);
      assert.equal(p.tool_choice,'required');
      assert.ok(p.tools.length>1);
      assert.equal(item.task_state.decision_budget.future,0);
      assert.deepEqual(item.task_state.decision_budget.eligible_to_request,[item.draft_id]);
      return write?call('commit_audit',{draft_id:item.draft_id}):
        call('update_audit_task',{clarification:'请提供原始清单',gap:{missing:'清单',impact:'无法确定范围',user_required:true}});
    });
    const {id}=await c.send('核验并写入记录 '+randomUUID());
    const turn=await c.wait(),[entry]=await c.records(id);
    assert.equal(entry.committed,write);
    assert.equal(steps(turn,'draft_committed').length,Number(write));
    assert.equal(pool.used(id),8);
    assert.equal(c.script.packets.length,8);
    assert.equal(c.script.actions.length,0);
    if(write) assert.equal(entry.id,entry.run_id);
    else {
      assert.equal(finished(turn).delivery[0].status,'needs_input');
      assert.match(turn.answer,/请提供原始清单/);
    }
    assert.equal(turn.state,'completed');
  });
});

test('a document and an existing business record stay distinct when lookups are empty',live,async t=>{
  const lab=await startLab();
  t.after(lab.close);
  for(const allow of [true,false]){
    const c=await lab.open();
    const seen=(p:Packet)=>{
      const result=last(p);
      assert.equal(result.state,'empty');
      const available=result.other_targets as Packet[];
      assert.equal(available.some(v=>v.name==='audit_uploaded_product'),allow);
      assert.equal(available.some(v=>v.name==='register_supplier_receipt'),false);
    };
    c.script.actions.push(()=>call('find_audit_units',{query:randomUUID()}),p=>{
      seen(p);
      return call('discover_tools',{group:'supplier'});
    },()=>call('read_supplier_case',{list:true}),p=>{seen(p);return 'No matching records.';});
    const {id}=await c.send(randomUUID()+(allow?'':' 不要审核或读取附件'));
    await c.wait();
    assert.equal((await c.records(id)).length,0);
    assert.equal(c.script.specialist.length,0);
    assert.equal(c.script.actions.length,0);
  }
});

test('a genuine clarification is delivered without starting an operation or granting permission',live,async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open('manual');
  const q=randomUUID();
  c.script.actions.push(()=>call('update_audit_task',{intent:'consult',gap:{missing:q,impact:randomUUID(),user_required:true},clarification:q}),()=>q);
  const {id}=await c.send(randomUUID());
  const turn=await c.wait();
  assert.equal(turn.answer,q);
  assert.equal(steps(turn,'approval_wait').length,0);
  assert.equal(c.script.main.length,2);
  assert.equal(finished(turn).delivery[0].status,'needs_input');
  assert.deepEqual(await lab.approvals(id),[]);
});

test('the last tool result may deliver a preview but never becomes registration',live,async t=>{
  const pool=new RequestPool(7,7),lab=await startLab('sliding',{pool,standardLimits:true});
  t.after(lab.close);
  const c=await lab.open();
  c.script.actions.push(lookup,p=>call('audit_uploaded_product',{...draft(c)(p).args,intent:'preview'}),
    p=>call('inspect_audit_draft',{issue:last(p).issue}));
  const {id}=await c.send(randomUUID()+' 我要一份预览');
  const turn=await c.wait();
  assert.equal(turn.state,'completed');
  assert.equal(finished(turn).delivery_state,'draft_saved');
  assert.match(turn.answer,/草稿/);
  assert.equal(pool.used(id),7);
  assert.equal(c.script.actions.length,0);
  assert.equal((await c.records(id))[0].committed,false);
});

test('insufficient visual budget never consumes the reserved decision or publishes an unverified preview',live,async t=>{
  class Observer extends Script {
    denied=false;
    override respond(p:Packet){
      if(hasTool(p,'submit_verdict')&&returns(p).some(r=>r.error_code==='agent_request_budget')){
        this.packets.push(p);
        this.denied=true;
        return '无法取得所需证据。';
      }
      return super.respond(p);
    }
  }
  const pool=new RequestPool(6,6),lab=await startLab('sliding',{pool,standardLimits:true,script:r=>new Observer(r)});
  t.after(lab.close);
  const c=await lab.open();
  c.script.actions.push(lookup,p=>call('audit_uploaded_product',{...draft(c)(p).args,intent:'preview'}),()=>'已保存。');
  const {id}=await c.send(randomUUID()+' 我要一份预览');
  const turn=await c.wait();
  assert.ok((c.script as Observer).denied);
  assert.ok(pool.used(id)<=6);
  assert.equal(pool.used(id),c.script.packets.length);
  assert.equal(steps(turn,'draft_committed').length,0);
  assert.notEqual(finished(turn).delivery_state,'draft_saved');
  assert.equal((await c.records(id)).length,0);
  assert.doesNotMatch(turn.answer,/已保存/);
});
