import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {buildEmployeeAssistantSystem} from '../src/prompts/employee-assistant.ts';
import {REACT_AUDITOR_SYSTEM} from '../src/prompts/react-auditor.ts';
import {DefaultSlidingCompactor,registerCompactor} from '../src/context/compactor.ts';
import {assignment,call,returns,startLab,type Answer,type Chat,type Driver,type Packet} from './decision-gateway.ts';

const query:Driver=()=>call('find_audit_rules',{intent:'audit',query:'剧场通行牌',full:true});
const picture=(c:Chat,extra={}):Driver=>()=>call('read_chat_attachment',{intent:'audit',id:c.files.ticket,view:'image',...extra});
function pick(p:Packet,id:string) {
  const hit=returns(p).flatMap(r=>r.matches??[]).findLast(r=>r.rule===id&&r.ref);
  assert.ok(hit,'need an actual reply with a matching reference for '+id);
  return hit;
}
const draft=(c:Chat,rule:string,extra={}):Driver=>p=>call('audit_uploaded_product',{
  ref:pick(p,rule).ref,files:[{id:c.files.ticket,role:'package_photos'}],...extra});
const commit=(index=-1):Driver=>p=>{
  const d=returns(p).filter(r=>r.state==='draft').at(index);
  assert.ok(d?.draft_id,JSON.stringify(returns(p).at(-1)).slice(0,400));
  return call('commit_audit',{draft_id:d.draft_id});
};
const steps=(row:Packet,kind:string):Packet[]=>row.steps.filter((s:Packet)=>s.kind===kind).map((s:Packet)=>JSON.parse(s.detail));
const latest=(p:Packet)=>returns(p).at(-1)!;
const request='帮我把这张凭证核验好并登记。';
const acceptance=process.env.AUDIT_AGENT_ACCEPTANCE==='1';
test('Pi workbench | independent theatre materials and controlled Responses decisions', {skip:!acceptance,timeout:120000},async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const gate=lab.rules.passage.rule_id,seat=lab.rules.seat.rule_id;
  const observations:Packet[]=[],changes:Packet[]=[],contexts:Packet[]=[];
  const approve=(c:Chat,id:string,allow=true)=>lab.api(c.path+'/approval',{id,allow});
  const settle=async(c:Chat,name:string,versions:number,official?:string,stopped=false)=>{
    const turn=await c.wait();
    const {script}=c;
    const records=await c.records(turn.id);
    const diagnostic=()=>JSON.stringify({error:turn.error,answer:turn.answer,actions:script.decisions,
      steps:turn.steps.filter((s:Packet)=>s.ok===false).slice(-4),last:returns(script.main.at(-1)!).at(-1)}).slice(0,900);
    assert.equal(turn.state,stopped?'cancelled':'completed',diagnostic());
    assert.equal(script.actions.length,0,diagnostic());
    assert.equal(records.length,versions,diagnostic());
    assert.deepEqual(records.map(r=>r.revision),Array.from({length:versions},(_,i)=>i+1));
    assert.equal(records.filter(d=>d.run_id).length,Number(!!official),diagnostic());
    const receipts=steps(turn,'audit_result');
    assert.equal(receipts.length,Number(!!official));
    if(official) {
      const current=records.at(-1)!;
      assert.equal(current.id,current.run_id);
      assert.equal(current.chat_task.task.rule_id,official);
      assert.deepEqual(current.prediction,current.result.prediction);
      assert.equal(current.prediction.execution_status,'completed');
      assert.equal(current.prediction.rule_id,official);
      assert.equal(current.prediction.label,'pass');
      assert.equal(receipts[0].run_id,current.id);
      assert.ok(turn.answer.includes(official)&&turn.answer.includes('通过'));
    }
    assert.ok(script.main.every(p=>JSON.stringify(p.input).includes(buildEmployeeAssistantSystem('full').split('\n')[0])));
    for(const p of script.specialist) {
      const x=assignment(p);
      assert.ok(JSON.stringify(p.input).includes(REACT_AUDITOR_SYSTEM.split('\n')[0]));
      assert.equal(x.assignment.materials[0].id,c.files.ticket);
      assert.equal(x.assignment.materials[0].role,x.task.materials[0].role);
    }
    const querySchema=script.main[0].tools.find((f:Packet)=>f.name==='find_audit_rules');
    assert.deepEqual(querySchema.parameters.required,['query']);
    assert.equal(querySchema.strict,false);
    assert.ok(!turn.steps.some((s:Packet)=>s.kind==='fallback_triggered'));
    for(const row of records) {
      assert.equal(row.result.trace.fallback_used,false);
      assert.ok(row.result.prediction.evidence.every((e:Packet)=>e.material_id===c.files.ticket&&e.page_index===1));
    }
    const report={name,turn:turn.id,input:turn.prompt,decisions:script.decisions,main:script.main.length,
      specialist:script.specialist.length,loopback_requests:script.packets.length,
      facts:steps(turn,'task_update'),reads:steps(turn,'rule_lookup'),choices:steps(turn,'rule_selection'),
      handoffs:steps(turn,'audit_handoff'),revisions:steps(turn,'draft_review'),changes:steps(turn,'rule_change'),
      exploration:steps(turn,'draft_exploration'),receipts,reply:turn.answer,
      blocked:turn.steps.filter((s:Packet)=>s.ok===false).map((s:Packet)=>[s.tool,s.kind,s.detail]),state:turn.state};
    observations.push(report);
    if(versions>1) changes.push(report);
    for(const r of records) contexts.push({path:name,revision:r.revision,goal:r.saved.review.goal,metadata:r.saved.task.metadata,
      date:r.saved.task.review_date,received:r.saved.review.facts,materials:r.saved.review.materials,committed:!!r.run_id,
      actual_write:steps(turn,'draft_committed').find(v=>v.draft===r.id)?.written});
    return {turn,records,report};
  };
  await t.test('consultation uses no tools and never creates a draft',async()=>{
    const c=await lab.open('full',[]);
    c.script.actions.push(()=>'可以在个人中心查看。');
    await c.send('我在哪里查看最近的记录？');
    await settle(c,'consult',0);
    assert.equal(c.script.main.length,1);
    assert.deepEqual(c.script.decisions,[]);
  });
  await t.test('same message and picture, two legal tool orders and no mandatory preliminary steps',async()=>{
    for(const pictureFirst of [true,false]){
      const c=await lab.open();
      c.script.actions.push(...(pictureFirst?[picture(c),query]:[query,picture(c)]),draft(c,seat),commit());
      await c.send(request);
      const {turn}=await settle(c,pictureFirst?'material-first':'rule-first',1,seat);
      assert.equal(c.script.decisions[0],pictureFirst?'read_chat_attachment':'find_audit_rules');
      assert.equal(steps(turn,'material_view').length,1);
      assert.ok(c.script.main.some(p=>JSON.stringify(p.input).includes('input_image')));
    }
  });
  await t.test('compare real sources, choose the lower result, keep declarations and omit unrelated images',async()=>{
    const c=await lab.open('full',['score','ticket']);
    const business='核对观众席区';
    c.script.actions.push(()=>call('update_audit_task',{intent:'audit',goal:business,requested_scope:'仅通行牌',
      declarations:{hall:'北厅'},sources:{hall:{source:'message',quote:'北厅'}},
      interpretations:[{key:'entry',file:c.files.ticket,page:1,role:'package_photos',meaning:'通行牌照片',
        rationale:'员工指定',citations:[{source:'message',quote:'第二份是通行牌照片'}]}]}),
      picture(c),p=>call('find_audit_rules',{query:'剧场通行牌',fact_refs:[latest(p).observation]}),
      p=>{
        const hits=latest(p).matches;
        assert.ok(hits.findIndex((v:Packet)=>v.rule===seat)>hits.findIndex((v:Packet)=>v.rule===gate));
        return call('find_audit_rules',{query:'',compare:hits.slice(0,2).map((r:Packet)=>r.rule+'@'+r.version)});
      },p=>{
        assert.equal(latest(p).comparison.length,2);
        const chosen=pick(p,seat);
        return call('find_audit_rules',{query:chosen.rule+'@'+chosen.version,fact_refs:[latest(p).task_state.facts[0][0]]});
      },p=>{
        assert.equal(latest(p).matches.length,1);
        assert.equal(latest(p).matches[0].ref,pick(p,seat).ref);
        const other=pick(p,gate);
        return draft(c,seat,{basis:'目标是辨认席区',supporting:[latest(p).task_state.facts[0][0]],clauses:[1],
          alternatives:[{ref:other.ref,difference:'闸口条文只管入口'}]})(p);
      },commit());
    await c.send('第二份是通行牌照片。北厅，审核日期为2028年3月6日。请核对观众席区并登记。');
    const {records,report}=await settle(c,'comparison',1,seat);
    const x=assignment(c.script.specialist[0]);
    assert.equal(x.assignment.goal,business);
    assert.equal(x.assignment.selection.alternatives.length,1);
    assert.equal(x.assignment.interpretations[0].role,'package_photos');
    assert.equal(x.assignment.declarations.find((f:Packet)=>f.key==='hall').excerpt,'北厅');
    assert.equal(x.task.metadata.hall,'北厅');
    assert.equal(x.task.review_date,'2028-03-06');
    assert.equal(x.assignment.unselected.length,1);
    assert.deepEqual(x.task.metadata,records[0].chat_task.task.metadata);
    assert.equal(records[0].chat_task.task.review_date,x.task.review_date);
    assert.equal(report.reads[1].delivered.length,2);
    assert.equal(report.reads[2].delivered[0].rule,seat);
    assert.deepEqual(report.reads[0].roles,['package_photos']);
  });
  await t.test('reconsider a finished first draft, replace its rule and block superseded or duplicate commits',async()=>{
    const c=await lab.open();
    c.script.actions.push(query,draft(c,gate),p=>{
      assert.ok(latest(p).review.questions.includes('座席区域还没核对'));
      return call('find_audit_rules',{query:'座席区域',full:true});
    },picture(c),draft(c,seat,{basis:'闸口不足以解释席区'}),()=>call('inspect_audit_draft',{revision:1}),p=>{
      const [previous]=latest(p) as Packet[];
      assert.equal(previous.rule,gate);
      assert.equal(previous.current,false);
      assert.equal(previous.state,'superseded');
      return commit(0)(p);
    },p=>{
      assert.match(JSON.stringify(p.input.at(-1)),/revision_conflict/);
      const action=commit()(p) as ReturnType<typeof call>;
      return {...action,next:action};
    });
    await c.send('请核实这张凭证的席区，办完登记。');
    const {records,report,turn}=await settle(c,'reselect',2,seat);
    assert.ok(!records[0].run_id);
    assert.equal(records[1].saved.review.previous.id,records[0].id);
    assert.equal(report.changes.length,1);
    assert.deepEqual(report.exploration.map(row=>row.action),['lookup','material']);
    assert.equal(steps(turn,'draft_committed').length,1);
    const next=assignment(c.script.specialist[2]);
    assert.equal(next.task.rule_id,seat);
    assert.deepEqual(next.assignment.prior.questions,['座席区域还没核对']);
    assert.doesNotMatch(JSON.stringify(next.assignment.prior),/source_id|quote_id|verdict|evidence|label/);
    assert.notEqual(records[1].result.trace.trace_id,records[0].result.trace.trace_id);
    assert.equal(records[1].prediction.evidence[0].rule_quote,lab.rules.seat.rule_text);
  });
  await t.test('rephrasing the basis reuses a draft and an unchanged round trip cannot buy another trial',async()=>{
    const c=await lab.open();
    c.script.actions.push(query,draft(c,gate),draft(c,gate,{basis:'重新查看入场口'}),p=>{
      const [a,b]=returns(p).filter(d=>d.state==='draft');
      assert.equal(b.draft_id,a.draft_id);
      assert.equal(b.reused,true);
      return draft(c,seat)(p);
    },draft(c,gate,{basis:'再查一次'}),p=>{
      assert.match(JSON.stringify(p.input.at(-1)),/draft_unchanged/);
      return draft(c,seat)(p);
    },p=>{
      assert.equal(latest(p).reused,true);
      return commit()(p);
    });
    await c.send(request);
    const {report}=await settle(c,'no-progress',2,seat);
    assert.equal(report.changes.length,1);
    assert.equal(c.script.specialist.length,4);
  });
  await t.test('recheck material, keep initial choice and do not issue another draft',async()=>{
    const c=await lab.open();
    c.script.actions.push(query,draft(c,gate),picture(c),commit());
    await c.send('核实闸口一项即可，办好登记。');
    const {report}=await settle(c,'reaffirm',1,gate);
    assert.equal(report.changes.length,0);
    assert.equal(report.exploration[0].action,'material');
  });
  await t.test('steering while approval is pending invalidates the old draft, preserving unrelated files and date',async()=>{
    const c=await lab.open('llm');
    let stale:Answer;
    c.script.actions.push(()=>call('update_audit_task',{declarations:{hall:'西馆'},intent:'audit'}),query,draft(c,seat),p=>stale=commit()(p),
      p=>{
        assert.match(JSON.stringify(p.input.at(-1)),/东馆/);
        return call('update_audit_task',{declarations:{hall:'东馆'},intent:'audit'});
      },p=>{
        // Even replaying the exact request from before steering must fail.
        assert.ok(!returns(p).some(r=>r.state==='draft'));
        return stale;
      },p=>{
        assert.match(JSON.stringify(p.input.at(-1)),/revision_conflict/);
        return query(p);
      },draft(c,seat),commit());
    const start=await c.send('西馆，审核日期为2028-06-03。请核对这张凭证并登记。');
    await approve(c,(await c.wait(true)).approvals[0].id);
    const previous=(await c.wait(true)).approvals[0];
    await lab.api(c.path+'/steer',{target:start.id,turn_id:randomUUID(),prompt:'我写错了，改成东馆，继续核对并登记。',files:[]});
    for(let i=0;i<2;i++){
      const waiting=await c.wait(true);
      assert.notEqual(waiting.approvals[0].id,previous.id);
      await approve(c,waiting.approvals[0].id);
    }
    const {records,report}=await settle(c,'updated',2,seat);
    assert.equal(records[0].saved.task.metadata.hall,'西馆');
    assert.equal(records[1].chat_task.task.metadata.hall,'东馆');
    assert.equal(records[1].chat_task.task.review_date,'2028-06-03');
    assert.equal(records[0].saved.task.materials[0].material_id,records[1].chat_task.task.materials[0].material_id);
    assert.equal(report.changes.length,0);
    const previousFact=report.facts[0].declarations.find((r:Packet)=>r.key==='hall');
    assert.equal(report.facts[1].declarations.find((r:Packet)=>r.key==='hall').replaces,previousFact.ref);
    assert.ok(!records[1].saved.review.facts.received.includes(previousFact.ref));
    assert.equal(assignment(c.script.specialist[2]).task.metadata.hall,'东馆');
  });
  await t.test('ask for a decisive fact without inventing a receipt or repeating the question',async()=>{
    const c=await lab.open();
    const question='请确认这次预订的是哪个席区？';
    c.script.actions.push(picture(c),()=>call('update_audit_task',{intent:'audit',clarification:question}),()=>question);
    await c.send('我预订的席区和凭证相符吗？');
    const {turn}=await settle(c,'clarify',0);
    assert.equal(steps(turn,'clarification')[0].question,question);
    assert.equal(turn.answer,question);
    assert.equal(c.script.main.length,3);
  });
  await t.test('preview permits trial, refuses a real submission even if the model asks for one',async()=>{
    const c=await lab.open();
    c.script.actions.push(query,draft(c,seat,{intent:'preview'}),commit(),()=>'已写入台账。');
    await c.send('只预览，不要正式提交。');
    const {turn}=await settle(c,'preview-only',1);
    assert.match(turn.answer,/草稿/);
    assert.doesNotMatch(turn.answer,/已写入/);
    assert.equal(c.script.main.length,4);
  });
  await t.test('approval refusal cannot be bypassed through another tool, a repeat or a later stop',async()=>{
    for(const action of ['read','draft','commit','stop'] as const) {
      const c=await lab.open(action==='read'?'manual':'llm');
      let replay:Answer;
      if(action==='read') c.script.actions.push(picture(c),picture(c),query,draft(c,seat));
      if(action==='draft') c.script.actions.push(query,p=>{
        replay=draft(c,gate)(p);
        return draft(c,seat)(p);
      },()=>replay);
      if(action==='commit'||action==='stop') c.script.actions.push(query,draft(c,seat),p=>replay=commit()(p));
      if(action==='commit') c.script.actions.push(()=>replay);
      await c.send(request);
      if(action==='commit'||action==='stop') await approve(c,(await c.wait(true)).approvals[0].id);
      const pending=await c.wait(true);
      if(action==='stop') await lab.api(c.path+'/cancel',{});
      else await approve(c,pending.approvals[0].id,false);
      if(action==='read') {
        const readOnly=await c.wait(true);
        assert.equal(readOnly.turns.at(-1).steps.findLast((r:Packet)=>r.kind==='approval_wait').tool,'find_audit_rules');
        await approve(c,readOnly.approvals[0].id);
      }
      const {turn}=await settle(c,action==='stop'?'stopped':'refused-'+action,
        action==='read'||action==='draft'?0:1,undefined,action==='stop');
      assert.ok(turn.steps.some((s:Packet)=>s.kind==='approval_decision'&&!s.ok));
      assert.equal(steps(turn,'draft_committed').length,0);
      if(action==='read') assert.equal(steps(turn,'material_view').length,0);
    }
  });
  await t.test('one opportunity to reconsider, without selecting a tool on behalf of the model',async()=>{
    const c=await lab.open();
    c.script.actions.push(picture(c),()=>'我还没核完。',p=>{
      assert.equal(latest(p).task_state.review_open_request,true);
      return query(p);
    },draft(c,seat),commit());
    await c.send(request);
    const {turn}=await settle(c,'reconsider',1,seat);
    assert.equal(turn.steps.filter((s:Packet)=>s.kind==='completion_check').length,1);
    assert.deepEqual(c.script.decisions,['read_chat_attachment','find_audit_rules','audit_uploaded_product','commit_audit']);
  });
  await t.test('unknown reference and out-of-range page recover inside the same session',async()=>{
    const c=await lab.open();
    c.script.actions.push(picture(c,{id:randomUUID()}),p=>{
      assert.match(JSON.stringify(p.input.at(-1)),/chat_file_missing/);
      return picture(c,{page:2})(p);
    },p=>{
      assert.match(JSON.stringify(p.input.at(-1)),/invalid_page/);
      return picture(c)(p);
    },query,draft(c,seat),commit());
    await c.send(request);
    const {turn}=await settle(c,'read-recovery',1,seat);
    assert.equal(steps(turn,'material_view').length,1);
  });
  const output=process.env.AUDIT_ACCEPTANCE_OUTPUT;
  if(output) for(const [file,entries] of [['autonomous-paths',observations],['draft-switching',changes],['context-transfer',contexts]] as const)
    await writeFile(join(output,file+'.json'),JSON.stringify({source:'local-controlled-responses',external_calls:0,entries},null,2)+'\n');
});

test('Pi compaction keeps live declarations and tool pairs, recovers authorized pages and never revives retired data',
  {skip:!acceptance,timeout:45000},async t=>{
    const name='fold-'+randomUUID();
    registerCompactor(name,()=>new DefaultSlidingCompactor(1,1));
    const lab=await startLab(name);
    t.after(lab.close);
    const c=await lab.open('full',['ticket','score']);
    const seat=lab.rules.seat.rule_id;
    let oldId='',ref='',image='';
    const outputs=(p:Packet)=>p.input.filter((m:Packet)=>m.type==='function_call_output');
    const getImage=(m:Packet)=>Array.isArray(m.output)&&m.output.find((b:Packet)=>b.type==='input_image')?.image_url;
    c.script.actions.push(picture(c,{id:c.files.score}),p=>{
      image=getImage(outputs(p)[0]);
      assert.ok(image);
      return call('update_audit_task',{goal:'席区核验',intent:'audit',declarations:{hall:'西馆'}});
    },query,picture(c),p=>{
      const folded=JSON.stringify(outputs(p)[0]);
      ref=/ref=([a-f0-9]{24})/.exec(folded)?.[1]??'';
      assert.ok(ref,folded.slice(0,320));
      assert.ok(p.tools.some((f:Packet)=>f.name==='read_context_page'));
      assert.equal(latest(p).task_state.goal,'席区核验');
      assert.equal(latest(p).task_state.facts.find((v:string[])=>v[1]==='hall')[2],'西馆');
      return call('read_context_page',{ref});
    },p=>{
      assert.equal(getImage(outputs(p).at(-1)),image);
      return query(p);
    },draft(c,seat),p=>{
      oldId=latest(p).draft_id;
      assert.ok(oldId);
      return call('update_audit_task',{retire_files:[c.files.score],declarations:{hall:'东馆'}});
    },p=>{
      const state=latest(p).task_state;
      assert.equal(state.facts.find((v:string[])=>v[1]==='hall')[2],'东馆');
      assert.equal(state.drafts[0].current,false);
      assert.equal(state.available,1);
      assert.ok(!JSON.stringify(outputs(p)).includes(image));
      assert.ok(!JSON.stringify(outputs(p)).includes('ref='+ref));
      return call('commit_audit',{draft_id:oldId});
    },p=>{
      assert.match(JSON.stringify(p.input.at(-1)),/revision_conflict/);
      return query(p);
    },draft(c,seat),commit());
    await c.send('核对通行牌席区并登记。初填西馆，现更正为东馆，另一份乐谱不用核对。');
    const turn=await c.wait();
    assert.equal(turn.state,'completed');
    assert.equal(c.script.actions.length,0);
    assert.ok(turn.steps.some((s:Packet)=>s.kind==='context_compacted'));
    for(const p of c.script.main) {
      const calls=p.input.filter((m:Packet)=>m.type==='function_call');
      assert.deepEqual(outputs(p).map((o:Packet)=>o.call_id),calls.map((m:Packet)=>m.call_id));
    }
    const rows=await c.records(turn.id);
    assert.equal(rows.length,2);
    assert.equal(rows[0].id,oldId);
    assert.ok(!rows[0].run_id);
    assert.equal(rows[1].id,rows[1].run_id);
    assert.equal(rows[1].chat_task.task.metadata.hall,'东馆');
    assert.equal(rows[1].chat_task.task.materials.length,1);
    assert.equal(rows[1].chat_task.task.materials[0].material_id,c.files.ticket);
  });
