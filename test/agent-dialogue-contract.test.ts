import {reviewThenCommit} from './decision-gateway.ts';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {sha256} from '../src/protocol.ts';
import {call,returns,hasTool,parsed,texts,startLab,type Packet,type Chat} from './decision-gateway.ts';

const enabled=process.env.AUDIT_AGENT_ACCEPTANCE==='1';
const last=(p:Packet)=>returns(p).at(-1)!;
const all=(p:Packet)=>p.input.flatMap((m:Packet)=>texts(m.content??m.output).map(parsed)).filter(Boolean) as Packet[];
const status=(p:Packet)=>all(p).flatMap(item=>Array.isArray(item)?item:[item]).findLast(item=>item.task_state)!.task_state;
const events=(turn:Packet,kind:string)=>turn.steps.filter((step:Packet)=>step.kind===kind).map((s:Packet)=>parsed(s.detail));
const find=()=>call('find_audit_rules',{query:'剧场通行牌',full:true});
const audit=(c:Chat,title:string,reason?:string)=>(p:Packet)=>{
  const match=returns(p).flatMap(r=>r.matches??[]).findLast(m=>m.title===title);
  assert.ok(match?.ref);
  return call('audit_uploaded_product',{intent:'audit',files:[{id:c.files.ticket,role:'package_photos'}],ref:match.ref,
    ...(reason&&{basis:reason})});
};
const hold=()=>call('update_audit_task',{wait_for_user:true});
const commit=(p:Packet)=>call('commit_audit',{draft_id:status(p).drafts.find((d:Packet)=>d.current).id});
const inspect=()=>call('inspect_audit_draft',{});
const note='把回复压缩成一段话。';
const base='请核实剧场通行凭据的席区，并保存核对结论。';
const retain='新要求只影响交付方式，材料、审核对象和依据未变。';
test('Pi interactions | decisions follow the received request, latest review and receipts',{skip:!enabled,timeout:120000},async t=>{
  const lab=await startLab('sliding',{standardLimits:true});
  t.after(lab.close);
  const strings:Packet[]=[];
  const record=async(c:Chat,label:string,expected:number,details:Packet={})=>{
    const turn=await c.wait();
    const rows=await c.records(turn.id);
    const written=rows.filter(d=>d.run_id);
    assert.equal(written.length,expected,JSON.stringify(turn.steps.slice(-6)).slice(-1014));
    for(const row of written){
      assert.equal(row.run_id,row.id);
      assert.deepEqual(row.saved,row.chat_task);
      assert.deepEqual(row.result.prediction,row.prediction);
    }
    const proposed=events(turn,'tool_proposed');
    const byId=new Map(proposed.map((r:Packet)=>[r.invocation_ref,r] as const)) as Map<string,Packet>;
    assert.equal(byId.size,proposed.length);
    const invocations=[...events(turn,'tool_dispatch'),...events(turn,'tool_preflight')];
    const replies=events(turn,'tool_feedback').flatMap((row:Packet)=>row.outputs);
    for(const record of invocations) {
      const root=byId.get(record.invocation_ref);
      assert.ok(root&&root.call_ref===record.call_ref,JSON.stringify(record));
      assert.ok(root.arg_digest&&root.request);
    }
    assert.deepEqual(new Set(invocations.map(r=>r.invocation_ref)),new Set(byId.keys()));
    assert.equal(invocations.length,proposed.length);
    for(const feedback of replies) assert.equal(byId.get(feedback.invocation_ref)?.provider_call_ref,feedback.provider_call_ref);
    assert.ok(replies.length>0);
    const filtered=proposed.filter((v:Packet)=>!v.kind);
    for(const r of filtered) assert.ok(r.provider_call_ref&&r.invocation_ref&&r.call_ref,JSON.stringify(r));
    const seen=c.script.main.flatMap(p=>p.input.filter((m:Packet)=>m.type==='function_call').map((m:Packet)=>sha256(m.call_id)));
    assert.ok(seen.every(ref=>filtered.some((r:Packet)=>r.provider_call_ref===ref)));
    const receipt=await lab.ledger(turn.id);
    assert.equal(receipt.audit_receipts.length,expected);
    assert.ok(written.every(row=>row.aligned&&row.committed));
    strings.push({label,...details,history:turn.steps,turn:turn.id,prompt:turn.prompt,receipt,answer:turn.answer,state:turn.state,
      rows,requests:c.script.packets.length,main:c.script.main.length,child:c.script.specialist.length,
      actions:c.script.decisions,db_match:true});
    return {turn,rows};
  };
  const first=(c:Chat)=>audit(c,lab.rules.seat.title);
  const interrupt=async(c:Chat,id:string,prompt:string)=>lab.api(c.path+'/steer',{target:id,turn_id:randomUUID(),prompt,files:[]});
  async function afterDraft(){
    const c=await lab.open();
    c.script.actions.push(find,first(c),hold);
    const {id}=await c.send(base);
    await c.wait(true);
    const [row]=await c.records(id);
    assert.ok(row&&!row.run_id);
    return {c,id,row,specialist:c.script.packets.filter(p=>!hasTool(p,'find_audit_rules')).length};
  }
  await t.test('intent and tool repair retain exact wire identities for refused schema calls',async()=>{
    const c=await lab.open();
    c.script.actions.push(()=>call('read_chat_attachment',{view:'image',id:c.files.ticket,intent:'consult'}),
      ()=>call('update_audit_task',{intent:'audit',intent_basis:{quote:base}}),
      p=>{
        assert.equal(last(p).error_code,'invalid_tool_arguments');
        return call('update_audit_task',{intent:'audit',intent_basis:{source:'message',quote:base,reason:'用户明确要求保存核对结论'}});
      },p=>{
        assert.equal(last(p).intent,'audit');
        assert.equal(last(p).task_state.problem_count??0,0);
        return find();
      },first(c),commit);
    await c.send(base);
    const {turn}=await record(c,'intent',1);
    assert.equal(events(turn,'intent_reconsidered').length,1);
    const [failure]=events(turn,'tool_preflight');
    assert.ok(failure.provider_call_ref);
    assert.equal(events(turn,'tool_proposed').filter((e:Packet)=>e.provider_call_ref===failure.provider_call_ref).length,1);
  });
  await t.test('a late user update offers a scoped atomic retain request without rereading the original',async()=>{
    const {c,id,row,specialist}=await afterDraft();
    c.script.actions.push(p=>{
      const s=status(p),draft=s.drafts.find((d:Packet)=>d.id===row.id);
      assert.ok(draft.review_ref);
      assert.deepEqual(s.decision_budget.retain_and_request,[row.id]);
      assert.equal(s.decision_budget.eligible_to_request.length,0);
      return reviewThenCommit({draft_id:row.id,review_ref:draft.review_ref,retain});
    });
    await interrupt(c,id,note);
    const {turn,rows}=await record(c,'retain',1);
    assert.equal(rows.length,1);
    assert.equal(rows[0].id,row.id);
    assert.deepEqual(rows[0].result,row.result);
    assert.equal(events(turn,'draft_revalidated').length,1);
    assert.equal(c.script.packets.length-c.script.main.length,specialist);
  });
  await t.test('stale one-message review cannot acknowledge two messages, and the current handle can',async()=>{
    const {c,id,row}=await afterDraft();
    let old='';
    c.script.actions.push(p=>{old=status(p).drafts[0].review_ref;assert.ok(old);return hold();});
    await interrupt(c,id,note);await c.wait(true);
    c.script.actions.push(()=>call('update_audit_task',{review_ref:old,retain}),
      p=>{assert.equal(last(p).error_code,'revision_conflict');return inspect();},
      p=>{
        const draft=last(p)[0];
        assert.notEqual(draft.review_ref,old);
        assert.equal(draft.pending_messages.length,2);
        return reviewThenCommit({review_ref:draft.review_ref,draft_id:row.id,retain});
      });
    await interrupt(c,id,'文字用中文。');
    const {rows}=await record(c,'newer',1);
    assert.equal(rows[0].saved.retained[0].messages.length,2);
  });
  await t.test('a withdrawal after receipt of a real draft closes all submission paths',async()=>{
    const {c,id,row}=await afterDraft();
    c.script.actions.push(p=>{
      assert.ok(JSON.stringify(p.input).includes('撤销授权'));
      assert.ok(!status(p).drafts[0]?.review_ref);
      return call('commit_audit',{draft_id:row.id});
    },()=> '已停止。');
    await interrupt(c,id,'撤销授权。');
    const {rows}=await record(c,'withdrawn',0);
    assert.deepEqual(rows[0].result,row.result);
  });
  await t.test('an unconfirmed line of inquiry can be abandoned in the same explicit commit',async()=>{
    const c=await lab.open();
    c.script.actions.push(find,first(c),p=>call('update_audit_task',{investigate:{
      question:'是否有另一份补充材料？',refs:[status(p).current_message],effect:'background',gain:'核实来源'}}),
      p=>{
        const view=status(p);
        assert.equal(view.decision_budget.eligible_to_request.length,0);
        assert.deepEqual(view.decision_budget.retain_and_request,[view.drafts[0].id]);
        return reviewThenCommit({draft_id:view.drafts[0].id,retain:'未发现额外材料，现有依据已覆盖要求。'});
      });
    await c.send(base);
    const {turn,rows}=await record(c,'abandon',1);
    assert.equal(rows.length,1);
    assert.equal(events(turn,'stable_draft_preserved').length,1);
  });
  await t.test('self-correction and a user scope change are distinguishable on the parent revision',async()=>{
    const c=await lab.open();
    c.script.actions.push(find,audit(c,lab.rules.passage.title),p=>{
      assert.ok(last(p).review.questions.length);
      const choices=returns(p).flatMap(r=>r.matches??[]).filter(r=>[lab.rules.seat.title,lab.rules.passage.title].includes(r.title));
      assert.equal(choices.length,2);
      return call('find_audit_rules',{query:'',compare:choices.map(r=>r.ref),full:true});
    },p=>{
      assert.equal(last(p).comparison.length,2);
      return audit(c,lab.rules.seat.title,'原稿仅核实入场处，另一条文直接覆盖所问席位。')(p);
    },commit);
    await c.send(base);
    const {turn,rows}=await record(c,'reselection',1);
    assert.equal(rows.length,2);assert.equal(rows[0].run_id,null);
    assert.equal(rows[1].saved.review.previous.id,rows[0].id);
    assert.equal(events(turn,'rule_change')[0].trigger,'same_request');
    assert.equal(events(turn,'rule_change')[0].compared,true);
  });
  if(process.env.STAGE_TEST_OUTPUT) await writeFile(join(process.env.STAGE_TEST_OUTPUT,'pi-interactions.json'),JSON.stringify(strings));
});
