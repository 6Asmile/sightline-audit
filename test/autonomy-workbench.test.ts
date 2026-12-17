import {strict as assert} from 'node:assert';
import {randomUUID,randomInt,createHash} from 'node:crypto';
import {test} from 'node:test';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {BlindSession,freezeInput,type TrialInput} from '../scripts/blind-session.ts';
import {measure,summarize} from '../scripts/autonomy-report.ts';
import {RequestPool} from '../src/agent/request-meter.ts';
import {call,returns,parsed,startLab,hasTool,assignment,Script,type Driver,type Packet,type Chat,type LabOptions} from './decision-gateway.ts';

const enabled=process.env.AUDIT_AGENT_ACCEPTANCE==='1';
const make=(title:string,rule_text:string)=>({rule_id:'ARC-'+randomUUID().replaceAll('-','').slice(0,8).toUpperCase(),
  version:'1.0',title,rule_text});
const cases=()=>({
  passage:make('航线图的馆藏记录','入库航线图正面应印有馆名。'),
  seat:make('航线图的分区记录','入库航线图正面应印有海区名称。'),
  extra:make('资料索引','资料索引的页首应标明馆名。'),
});
const images={primary:'ATLAS   /   PACIFIC',secondary:'ATLAS'};
const latest=(p:Packet)=>returns(p).at(-1)!;
const steps=(row:Packet,kind:string):Packet[]=>row.steps.filter((s:Packet)=>s.kind===kind).map((s:Packet)=>parsed(s.detail));
const lookup:Driver=()=>call('find_audit_rules',{intent:'audit',query:'入库航线图',full:true});
const inspect=(c:Chat,extra={}):Driver=>()=>call('read_chat_attachment',{id:c.files.ticket,view:'image',...extra});
const byTitle=(p:Packet,title:string)=>returns(p).flatMap(v=>v.matches??[]).findLast(v=>v.title===title&&v.ref);
const choose=(c:Chat,title:string,extra={}):Driver=>p=>{
  const row=byTitle(p,title);
  assert.ok(row,'the rule must have come from a complete read');
  return call('audit_uploaded_product',{ref:row.ref,files:[{id:c.files.ticket,role:'package_photos'}],...extra});
};
const commit:Driver=p=>call('commit_audit',{draft_id:returns(p).filter(v=>v.state==='draft').at(-1)!.draft_id});

// Deliberately scripted outputs exercise transport and persistence. No decision here is a model score.
class ChartScript extends Script {
  observed=images.primary;
  override respond(p:Packet) {
    if(hasTool(p,'find_audit_rules')) return super.respond(p);
    this.packets.push(p);
    if(!p.stream) return JSON.stringify({lines:[{text:this.observed,bbox_2d:[60,230,940,550]}]});
    if(hasTool(p,'submit_verdict')){
      this.specialist.push(p);
      const a=assignment(p);
      assert.equal(p.tools.length,11);
      assert.ok(a);
      const {task,quotes,assignment:handoff}=a;
      const first=task.materials[0];
      const goal=a.rule_text.includes('海区')?'海区':'馆名';
      if(!returns(p).length)
        return call('inspect_image_region',{material_id:first.material_id,page_index:1,question:goal+'的原文是什么？'});
      const source=latest(p).facts?.[0]?.id;
      assert.ok(source,JSON.stringify(latest(p)).slice(0,420));
      return call('submit_verdict',{applicability:'applicable',label:'pass',reason_code:'visible',reason:'图上已印出'+goal+'。',
        evidence_refs:[{quote_id:Object.keys(quotes).find(key=>a.rule_text.includes(quotes[key])),source_id:source}],
        review:{examined:goal,questions:goal==='海区'?[]:['尚未核对海区'],fact_refs:goal==='海区'?handoff.declarations.map((v:Packet)=>v.ref):[]},
        claims:[{kind:'observed',extent:'page',subject:goal,source_ids:[source]}]});
    }
    if(p.input.some((r:Packet)=>r.role==='user'&&r.content.some?.((s:Packet)=>Array.isArray(parsed(s.text)))))
      return JSON.stringify({supported:[true]});
    assert.ok(JSON.stringify(p.input).includes('input_image'));
    return JSON.stringify({facts:[{fact:this.observed,state:'readable',bbox_2d:[60,230,940,550]}]});
  }
}
const options=(pool:RequestPool):LabOptions=>({pool,standardLimits:true,script:rules=>new ChartScript(rules),cases:cases(),
  general:'按档案馆规则查验馆藏资料。',images,usage:{input_tokens:173,output_tokens:27,total_tokens:200,input_tokens_details:{cached_tokens:51}}});
const output=process.env.AUDIT_AUTONOMY_OUTPUT;
const write=async(name:string,data:unknown)=>{
  if(output) await writeFile(join(output,name+'.json'),JSON.stringify(data,null,2));
};
test('Pi controlled workbench | evidence, recovery, delivery and actual writes',{skip:!enabled,timeout:120000},async t=>{
  const pool=new RequestPool(500,40);
  const lab=await startLab('sliding',options(pool));
  t.after(lab.close);
  const {seat,passage}=lab.rules;
  const request='给这张航线图核实一下海区，核对完就登记。';
  // Only the separate post-run scorer reads these expectations. No gold data enters the provider.
  await write('expectations',Object.fromEntries(['repair','compare','reflection','source-transfer','reuse','supplement','roles',
    'ocr','gap','date-resolved','last-turn','receipt','post-commit','resume'].map(name=>
    [name,{keys:[seat.rule_id+'@'+seat.version],label:'pass',applicability:'applicable',requiresSubmission:true}])));
  const finish=async(c:Chat,name:string,count:number,committed:boolean)=>{
    const turn=await c.wait();
    const records=await c.records(turn.id);
    const {main,specialist,decisions,packets}=c.script;
    const wire=steps(turn,'request_meter');
    const sent=wire.filter(e=>e.phase==='sent');
    const captured={name,state:turn.state,steps:turn.steps,decisions,observed:packets.length,main:main.length,
      specialist:specialist.length,records:records.map(r=>({id:r.id,revision:r.revision,review:r.saved.review,
        run:r.run_id,prediction:r.prediction,metadata:r.saved.task.metadata,review_date:r.saved.task.review_date,
        artifact:r.saved.artifact,materials:r.saved.task.materials.map(({material_id,page_index,role}:Packet)=>({material_id,page_index,role})),
        rule:r.saved.task.rule_id,version:r.saved.task.rule_version}))};
    await write('chart-'+name,captured);
    const diag=()=>JSON.stringify({error:turn.error,decisions,steps:turn.steps.filter((s:Packet)=>s.ok===false).slice(-3),
      last:returns(main.at(-1)!).at(-1)}).slice(0,950);
    assert.equal(turn.state,'completed',diag());
    assert.equal(c.script.actions.length,0,diag());
    assert.equal(records.length,count,diag());
    assert.equal(sent.length,packets.length,diag());
    assert.equal(pool.used(turn.id),sent.length);
    assert.equal(new Set(sent.map(e=>e.number)).size,sent.length);
    assert.equal(wire.filter(e=>e.phase==='usage').length,packets.length);
    assert.ok(wire.filter(e=>e.phase==='usage').every(e=>e.usage.cacheRead===51&&e.usage.input===122));
    assert.equal(wire.filter(e=>e.phase==='usage').reduce((sum,e)=>sum+e.usage.input+e.usage.output+
      (e.usage.cacheRead??0)+(e.usage.cacheWrite??0),0),packets.length*200);
    assert.equal(records.filter(d=>d.run_id).length,Number(committed));
    assert.equal(steps(turn,'draft_committed').length,Number(committed));
    for(const row of records){
      assert.equal(row.result.trace.fallback_used,false);
      assert.equal(row.saved.task.review_date,row.saved.review?steps(turn,'audit_handoff').find(v=>v.context===row.saved.contextDigest)?.date:null);
      if(row.run_id) {
        assert.equal(row.id,row.run_id);
        assert.deepEqual(row.prediction,row.result.prediction);
        assert.deepEqual(row.chat_task.task,row.saved.task);
        assert.equal(row.prediction.rule_id,seat.rule_id);
        assert.equal(row.prediction.execution_status,'completed');
        assert.equal(row.prediction.label,'pass');
      }
    }
    return {turn,records,sent};
  };
  await t.test('invalid fields reach the next Pi request, persist through lookup, repair by source and survive transfer',async()=>{
    const c=await lab.open();
    const amount=randomInt(31,95);
    const key='beam_'+randomUUID().slice(0,6)+'_mm';
    const statement=amount+' cm';
    c.script.actions.push(
      ()=>call('update_audit_task',{intent:'audit',goal:'核实归档图的海区',declarations:{[key]:amount,station:'北港'},
        sources:{[key]:{source:'message',quote:statement},station:{source:randomUUID(),quote:'北港'}}}),
      p=>{
        assert.deepEqual(latest(p).issues.map((i:Packet)=>i.cause),['unit_mismatch','source_missing']);
        return lookup(p);
      },
      p=>{
        const {problems,current_message,facts}=latest(p).task_state;
        assert.equal(problems.length,2);assert.equal(facts.length,0);
        return call('update_audit_task',{intent:'audit',goal:'核实海区',declarations:{[key]:amount*10,station:'北港'},
          sources:{station:{source:current_message,quote:'北港'},[key]:{source:current_message,quote:statement}}});
      },
      p=>{
        assert.ok(!latest(p).task_state.problems);
        return choose(c,seat.title,{basis:'查明图上所在的海区',review_date:latest(p).task_state.date})(p);
      },
      p=>{
        assert.equal(latest(p).review.facts.computed.length,0);
        assert.equal(latest(p).review.facts.mentioned.length,2);
        assert.equal(latest(p).review.coverage.unconfirmed.length,2);
        return commit(p);
      });
    await c.send(request+'场地北港，图幅 '+statement+'。');
    const {turn,records}=await finish(c,'repair',1,true);
    const input=assignment(c.script.specialist[0]);
    assert.deepEqual(input.task.metadata,{[key]:amount*10,station:'北港'});
    assert.equal(input.assignment.declarations.find((f:Packet)=>f.key===key).original_unit,'cm');
    assert.equal(input.assignment.date_source,'平台日期');
    assert.equal(input.assignment.review_date,input.task.review_date);
    assert.deepEqual(input.assignment.requests,[{index:0,text:turn.prompt,more:false}]);
    assert.deepEqual(input.task.metadata,records[0].saved.task.metadata);
    for(const k of ['rule_proposed','rule_selection','audit_handoff','specialist_started','specialist_returned',
      'draft_feedback_delivered','draft_decision','draft_committed']) assert.equal(steps(turn,k).length,1,k);
    assert.equal(steps(turn,'draft_decision')[0].action,'commit');
    assert.equal(steps(turn,'repair_resolved').length,2);
  });
  await t.test('malformed schema is rejected by native Pi and repaired in the same workbench conversation',async()=>{
    const c=await lab.open();
    c.script.actions.push(()=>call('update_audit_task',{declarations:'mismatch'}),p=>{
      const error=latest(p);
      assert.equal(error.error_code,'invalid_tool_arguments');
      assert.equal(error.issues[0].field_path,'declarations');
      return call('update_audit_task',{intent:'consult',declarations:{bay:'石湾'}});
    },()=> '已了解。');
    await c.send('介绍石湾的归档要求。');
    const {turn}=await finish(c,'schema',0,false);
    assert.equal(steps(turn,'repair_resolved').length,1);
  });
  await t.test('orphaned citation is repaired once, latest typed value and replacement arrive in the specialist and database',async()=>{
    const c=await lab.open();
    const key='span_'+randomUUID().slice(0,8)+'_mm';
    const first=randomInt(12,41),second=randomInt(48,99);
    const patch=(v:number)=>({declarations:{[key]:v*10},sources:{['metadata.'+key]:{source:'message',quote:v+' cm'}}});
    c.script.actions.push(
      ()=>call('update_audit_task',{intent:'audit',sources:patch(first).sources}),
      p=>{
        assert.equal(latest(p).issues[0].cause,'declaration_missing');
        return lookup(p);
      },
      choose(c,seat.title),
      p=>{
        assert.equal(latest(p).issues[0].field_path,key);
        assert.equal(c.script.specialist.length,0);
        return call('update_audit_task',patch(first));
      },
      p=>{
        assert.equal(latest(p).declarations[0].value,first*10);
        return call('update_audit_task',patch(second));
      },
      choose(c,seat.title,{basis:'以更正后的申报为准'}),commit);
    await c.send(request+'幅宽原为 '+first+' cm，现更正为 '+second+' cm。');
    const {turn,records}=await finish(c,'source-transfer',1,true);
    const initial=assignment(c.script.specialist[0]);
    const [field]=initial.assignment.declarations;
    assert.equal(initial.assignment.declarations.length,1);
    assert.equal(field.key,key);
    assert.equal(field.value,second*10);
    assert.ok(field.replaces&&field.replaces!==field.ref);
    assert.equal(field.excerpt,second+' cm');
    assert.deepEqual(initial.task.metadata,{[key]:second*10});
    assert.deepEqual(initial.task.metadata,records[0].saved.task.metadata);
    assert.equal(steps(turn,'specialist_started').length,1);
  });
  await t.test('inspect, compare, correct invalid alternative, switch, confirm and account for each action separately',async()=>{
    const c=await lab.open();
    c.script.actions.push(lookup,choose(c,passage.title,{basis:'核对馆藏信息'}),
      p=>{
        assert.ok(latest(p).task_state.drafts[0].questions.length);
        return call('inspect_audit_draft',{});
      },
      p=>call('find_audit_rules',{query:'',compare:[byTitle(p,seat.title).key,byTitle(p,passage.title).key],full:true}),
      p=>{
        assert.equal(latest(p).comparison.length,2);
        const ref=byTitle(p,seat.title).ref;
        return call('audit_uploaded_product',{ref,alternatives:[{ref,difference:'重复引用'}]});
      },
      p=>{
        assert.equal(latest(p).error_code,'rule_comparison_invalid');
        return call('audit_uploaded_product',{ref:byTitle(p,seat.title).ref,basis:'按海区要求查证',
          alternatives:[{ref:byTitle(p,passage.title).ref,difference:'馆名要求不涉及图上的海区'}]});
      },
      p=>{
        const last=latest(p);
        assert.equal(last.revision,2);
        assert.deepEqual(last.task_state.drafts[0].previous,[passage.rule_id,passage.version]);
        assert.equal(last.task_state.alternatives.length,1);
        return commit(p);
      });
    await c.send(request);
    const {turn,records}=await finish(c,'reflection',2,true);
    assert.equal(records[0].run_id,null);
    const chain=steps(turn,'draft_followup');
    assert.deepEqual(chain.map(x=>[x.step,x.action,x.ok]),[
      [1,'inspect',true],[2,'compare',true],[3,'propose',false],[4,'propose',true],[1,'commit',true]]);
    assert.deepEqual(chain.map(x=>x.draft),[...Array(4).fill(records[0].id),records[1].id]);
    const m=measure({steps:turn.steps,state:turn.state});
    assert.equal(m.comparisons,1);
    assert.equal(m.alternatives,1);
    assert.equal(m.changed,1);
    assert.equal(m.delivered,2);
    assert.equal(m.decisions,2);
    assert.equal(m.followups,5);
    assert.equal(m.followups_ok,4);
    assert.deepEqual(summarize([m]).reflection,{inspect:1,compare:1,propose:1,commit:1});
  });
  await t.test('compact comparison grants no proof, a complete read permits re-selection in the same issue',async()=>{
    const c=await lab.open();
    c.script.actions.push(()=>call('find_audit_rules',{intent:'audit',query:'航线图'}),
      p=>call('find_audit_rules',{query:'',compare:latest(p).matches.map((r:Packet)=>r.key).slice(0,2),compact:true}),
      p=>{
        assert.ok(latest(p).matches.every((v:Packet)=>!v.ref&&v.distinctive.length));
        assert.equal(latest(p).comparison.length,2);
        assert.equal(latest(p).task_state.read.length,0);
        return lookup(p);
      },
      choose(c,passage.title,{basis:'先核验馆名'}),
      p=>{
        assert.ok(latest(p).review.questions.length);
        return call('find_audit_rules',{query:'海区',full:true});
      },
      p=>call('audit_uploaded_product',{ref:byTitle(p,seat.title).ref,basis:'原草稿仅涉及馆名，尚未确认海区'}),
      p=>{
        assert.equal(latest(p).revision,2);
        assert.equal(latest(p).review.previous.id,returns(p).find(row=>row.state==='draft')!.draft_id);
        return call('commit_audit',{draft_id:latest(p).review.previous.id});
      },commit);
    await c.send(request);
    const {turn,records}=await finish(c,'compare',2,true);
    assert.equal(records[0].run_id,null);
    assert.deepEqual(steps(turn,'draft_decision').map(v=>v.action),['lookup','commit']);
    assert.equal(steps(turn,'rule_change').length,1);
    assert.equal(steps(turn,'draft_feedback_delivered').length,2);
    assert.equal(steps(turn,'rule_comparison')[0].compact,true);
    assert.equal(assignment(c.script.specialist[2]).assignment.prior.questions.length,1);
    assert.ok(!JSON.stringify(assignment(c.script.specialist[2]).assignment.prior).includes('V1'));
  });
  await t.test('same input with reordered selected pages and revised reasons reuses the draft',async()=>{
    const c=await lab.open('full',['ticket','sheet']);
    const files=[c.files.ticket,c.files.sheet].map(id=>({id,role:'package_photos'}));
    c.script.actions.push(lookup,choose(c,seat.title,{basis:'核对海区',files}),
      ()=>call('audit_uploaded_product',{files:files.slice().reverse(),basis:'此次查看分区记录'}),
      p=>{
        assert.equal(latest(p).reused,true);
        return commit(p);
      });
    await c.send(request);
    const {turn}=await finish(c,'reuse',1,true);
    assert.equal(steps(turn,'specialist_started').length,1);
    assert.equal(steps(turn,'draft_review').length,2);
    assert.equal(steps(turn,'draft_feedback_delivered').length,1);
    const report=measure({state:turn.state,steps:turn.steps});
    assert.equal(report.draft_reused,1);
    assert.equal(report.revisions,0);
    assert.equal(report.material_revisions,0);
  });
  await t.test('a new material role and new evidence allow revision with the same rule',async()=>{
    const c=await lab.open('full',['ticket','sheet']);
    c.script.actions.push(lookup,choose(c,seat.title),inspect(c),
      ()=>call('audit_uploaded_product',{files:[{id:c.files.ticket,role:'package_photos'},{id:c.files.sheet,role:'certificate_pages'}]}),
      commit);
    await c.send(request);
    const {records,turn}=await finish(c,'supplement',2,true);
    assert.equal(records[1].saved.task.materials.length,2);
    assert.equal(steps(turn,'rule_change').length,0);
    const report=measure({state:turn.state,steps:turn.steps});
    assert.equal(report.material_revisions,1);
    assert.equal(report.role_revisions,0);
    assert.equal(report.changed,0);
    assert.equal(records[1].saved.review.changes.pages,true);
    assert.equal(steps(turn,'specialist_started').length,2);
  });
  await t.test('a corrected role on the same page is distinct from new pages, new rules and a reused decision',async()=>{
    const c=await lab.open();
    const files=[{id:c.files.ticket,role:'certificate_pages'}];
    c.script.actions.push(lookup,choose(c,seat.title),
      ()=>call('audit_uploaded_product',{files,basis:'材料用途有更正'}),
      p=>{
        const expected={rule:false,version:false,date:false,declarations:false,pages:false,roles:true};
        assert.deepEqual(latest(p).review.changes,expected);
        assert.deepEqual(latest(p).task_state.drafts[0].changes,expected);
        return call('audit_uploaded_product',{files,basis:'仍用更正后的说明'});
      },commit);
    await c.send(request);
    const {turn,records}=await finish(c,'roles',2,true);
    const report=measure({state:turn.state,steps:turn.steps});
    assert.equal(report.revisions,1);
    assert.equal(report.material_revisions,1);
    assert.equal(report.role_revisions,1);
    assert.equal(report.draft_reused,1);
    assert.equal(report.changed,0);
    assert.equal(records[1].saved.task.materials[0].role,'certificate_pages');
    assert.equal(steps(turn,'rule_change').length,0);
  });
  await t.test('the user can supply material before the query, local OCR is metered and source-bound',async()=>{
    const c=await lab.open();
    c.script.actions.push(inspect(c,{view:'ocr'}),p=>{
      const row=latest(p);
      assert.ok(row.observation,JSON.stringify(row).slice(0,320));
      return call('find_audit_rules',{query:'海区',full_text:true,fact_refs:[row.observation],full:true,intent:'audit'});
    },choose(c,seat.title),commit);
    await c.send(request);
    const {turn,sent}=await finish(c,'ocr',1,true);
    assert.equal(sent.filter(e=>e.kind==='ocr_material').length,1);
    assert.equal(steps(turn,'rule_lookup')[0].local_characters,images.primary.length);
    assert.ok(assignment(c.script.specialist[0]).assignment.observations.length);
  });
  await t.test('a resolvable gap permits one reconsideration but a genuine missing choice does not',async()=>{
    for(const possible of [true,false]){
      const c=await lab.open();
      c.script.actions.push(()=>call('update_audit_task',{intent:'audit',clarification:'要核实哪部分？',
        gap:{missing:'核验部位',impact:'决定范围',can_investigate:possible,user_required:!possible}}),()=> '要核实哪部分？');
      if(possible) c.script.actions.push(lookup,choose(c,seat.title),commit);
      await c.send('请帮我核对这份图。');
      const {turn}=await finish(c,possible?'gap':'clarify',Number(possible),possible);
      assert.equal(turn.steps.filter((s:Packet)=>s.kind==='completion_check').length,Number(possible));
      if(!possible) assert.equal(turn.answer,'要核实哪部分？');
    }
  });
  await t.test('an unclassified date can be resolved in the handoff without publishing an earlier failed change',async()=>{
    const c=await lab.open();
    const day='2033-08-18';
    c.script.actions.push(lookup,
      choose(c,seat.title,{review_date:day,metadata:{pier:'未申报地点'}}),
      p=>{
        const {issues,task_state}=latest(p);
        assert.equal(issues[0].field_path,'pier');
        assert.equal(task_state.date,null);
        assert.equal(task_state.total_facts,0);
        return choose(c,seat.title,{review_date:day,sources:{review_date:{source:task_state.current_message,quote:day}}})(p);
      },
      p=>{
        const d=latest(p);
        assert.equal(d.review_date,day);
        assert.equal(d.review_date,d.task_state.date);
        assert.equal(d.date_source,d.task_state.current_message);
        return commit(p);
      });
    await c.send(request+'图幅在 2033-08-10 送达，按 '+day+' 核对。');
    const {turn,records}=await finish(c,'date-resolved',1,true);
    assert.equal(steps(turn,'rule_proposed').length,2);
    assert.equal(steps(turn,'rule_selection').length,1);
    assert.equal(steps(turn,'specialist_started').length,1);
    assert.equal(records[0].saved.task.review_date,day);
    assert.deepEqual(records[0].saved.task.metadata,{});
  });
  await t.test('the date inherited from an existing item stays identical in the actual handoff, draft and projection',async()=>{
    const c=await lab.open('full',[]);
    const product='theatre-inventory';
    assert.ok(c.script instanceof ChartScript);
    c.script.observed=images.secondary;
    c.script.actions.push(()=>call('run_product_audit',{id:product,intent:'preview'}),p=>{
      const d=latest(p);
      assert.equal(d.review_date,'2027-03-04');
      assert.equal(d.date_source,'商品记录');
      assert.equal(d.task_state.drafts[0].review_date,d.review_date);
      assert.equal(d.task_state.drafts[0].date_source,d.date_source);
      return '本次只核对草稿。';
    });
    await lab.api(c.path+'/send',{turn_id:randomUUID(),mode:'full',model:'vision',files:[],product,
      prompt:'请预览这份馆藏记录。'});
    const {turn,records}=await finish(c,'catalog-inherit',1,false);
    const assignmentView=assignment(c.script.specialist[0]);
    assert.equal(assignmentView.assignment.date_source,'商品记录');
    assert.equal(assignmentView.task.review_date,records[0].saved.task.review_date);
    assert.equal(steps(turn,'audit_handoff')[0].date,records[0].saved.task.review_date);
  });
  await t.test('a conflicting date on an existing record is rejected before starting the specialist',async()=>{
    const c=await lab.open('full',[]);
    const product='theatre-inventory';
    c.script.actions.push(()=>call('run_product_audit',{id:product}),p=>{
      const d=latest(p);
      assert.equal(d.issues[0].cause,'date_role_conflict');
      assert.equal(d.issues[0].field_path,'review_date');
      return '请确认这次要用的审核日期。';
    });
    await lab.api(c.path+'/send',{turn_id:randomUUID(),mode:'full',model:'vision',files:[],product,
      prompt:'核对这份馆藏记录，审核日期 2034-06-07。'});
    const {turn}=await finish(c,'catalog-date',0,false);
    assert.equal(steps(turn,'specialist_started').length,0);
    assert.equal(c.script.specialist.length,0);
  });
  await t.test('last decision commits exactly once with aligned event, database and usage',async()=>{
    const c=await lab.open();
    c.script.actions.push(...Array.from({length:10},()=>lookup),choose(c,seat.title),p=>{
      const d=latest(p);
      assert.equal(d.task_state.turns_left,0);
      assert.deepEqual(d.task_state.review_window,{including_current:1,needs_decision:true});
      assert.equal(d.task_state.drafts[0].conclusion,d.conclusion);
      assert.equal(d.task_state.drafts[0].reason,d.reason);
      assert.ok(d.task_state.choice_context.read.some((x:Packet)=>x.key===d.rule+'@'+d.version));
      return call('commit_audit',{draft_id:d.draft_id,basis:'核对原页和已读条款，保留本版。'});
    });
    await c.send(request);
    const {turn,records:rows}=await finish(c,'last-turn',1,true);
    assert.equal(rows.length,1);
    assert.equal(rows[0].id,rows[0].run_id);
    assert.equal(c.script.main.length,12);
    assert.equal(steps(turn,'task_ended').length,1);
    assert.equal(steps(turn,'task_ended')[0].state,turn.state);
    assert.equal(steps(turn,'draft_committed')[0].basis,'核对原页和已读条款，保留本版。');
    assert.deepEqual(steps(turn,'task_ended')[0].receipts,[rows[0].run_id]);
    assert.equal(turn.steps.at(-1).kind,'task_ended');
    assert.equal(steps(turn,'failure').length,0);
    assert.equal(steps(turn,'model_end').length,steps(turn,'model_start').length);
    assert.equal(steps(turn,'usage').at(-1)?.task.unmetered_calls,0);
    assert.equal(pool.used(turn.id),c.script.packets.length);
    assert.deepEqual((await lab.api(c.path)).turns.at(-1).steps,turn.steps);
  });
  await t.test('an explicit finish after the final receipt needs no extra request',async()=>{
    const c=await lab.open();
    c.script.actions.push(lookup,choose(c,seat.title),p=>call('commit_audit',{draft_id:latest(p).draft_id,finish_task:true}));
    await c.send(request);
    const {turn}=await finish(c,'receipt',1,true);
    assert.equal(c.script.main.length,3);
    assert.equal(steps(turn,'draft_committed').length,1);
    assert.equal(steps(turn,'task_ended')[0].receipts.length,1);
    assert.ok(turn.answer.includes('通过'));
    assert.equal(steps(turn,'failure').length,0);
  });
  await t.test('the model can keep working after an explicit multi-step request, invalid supporting references never commit',async()=>{
    const c=await lab.open();
    c.script.actions.push(lookup,choose(c,seat.title),
      p=>call('commit_audit',{draft_id:latest(p).draft_id,supporting:['missing-reference']}),
      p=>{
        assert.ok(latest(p).error_code);
        const draft=returns(p).find(v=>v.state==='draft');
        assert.ok(draft);
        return call('commit_audit',{draft_id:draft.draft_id,finish_task:false,
          alternatives:[{ref:byTitle(p,passage.title).ref,difference:'条款要求核对的信息不同'}]});
      },
      p=>{assert.equal(latest(p).state,'completed');return lookup(p);},
      ()=>'已核对。');
    await c.send(request+'登记之后再查看相关的规定。');
    const {turn}=await finish(c,'post-commit',1,true);
    assert.equal(c.script.main.length,6);
    assert.equal(steps(turn,'draft_committed').length,1);
    assert.equal(steps(turn,'draft_committed')[0].alternatives.length,1);
    assert.equal(steps(turn,'task_ended')[0].receipts.length,1);
    assert.equal(steps(turn,'failure').length,0);
  });
  await t.test('stalled draft pauses with exactly the original review allowance, then verifies references again on user retry',async()=>{
    const c=await lab.open();
    c.script.actions.push(lookup,choose(c,seat.title),...Array.from({length:7},()=>()=>call('inspect_audit_draft',{})));
    await c.send(request);
    const interrupted=await c.wait();
    assert.equal(interrupted.state,'error',JSON.stringify(interrupted.steps.slice(-5)));
    const checkpoint=steps(interrupted,'draft_checkpoint').at(-1);
    assert.equal(checkpoint?.code,'agent_review_paused');
    assert.equal(checkpoint?.remaining_turns,3);
    const previous=await c.records(interrupted.id);
    assert.equal(previous.length,1);
    assert.equal(previous[0].run_id,null);
    const usage=pool.used(interrupted.id);
    const specialist=c.script.specialist.length;
    assert.equal(c.script.main.length,9);
    c.script.actions.push(()=>call('inspect_audit_draft',{}),lookup,()=>call('commit_audit',{draft_id:previous[0].id}));
    await lab.api(c.path+'/send',{turn_id:randomUUID(),replace_turn_id:interrupted.id,prompt:request});
    const {turn}=await finish(c,'resume',1,true);
    assert.equal(turn.id,interrupted.id);
    assert.equal(turn.state,'completed',JSON.stringify(turn.steps.slice(-5)));
    assert.equal(c.script.main.length,12);
    assert.equal(pool.used(turn.id),usage+3);
    assert.equal(c.script.specialist.length,specialist);
    assert.equal(steps(turn,'draft_committed').length,1);
    assert.equal(steps(turn,'attempt_ended').length,1);
    assert.equal(steps(turn,'task_ended').length,1);
    assert.equal(steps(turn,'task_ended')[0].state,'completed');
    assert.deepEqual((await c.records(turn.id)).map(r=>r.run_id),[previous[0].id]);
  });
  await t.test('a false completion cannot upgrade an unsubmitted draft into a receipt',async()=>{
    const c=await lab.open();
    c.script.actions.push(lookup,choose(c,seat.title),()=> '已正式登记。');
    await c.send('只预览一下航线图的海区，不要提交。');
    const {turn}=await finish(c,'preview',1,false);
    assert.ok(turn.answer.includes('草稿')&&!turn.answer.includes('已正式登记'));
  });
});
test('the same transport limit is enforced inside the workbench without consuming a trial',{skip:!enabled,timeout:60000},async t=>{
  const pool=new RequestPool(3,3);
  const lab=await startLab('sliding',options(pool));
  t.after(lab.close);
  const c=await lab.open();
  c.script.actions.push(lookup,choose(c,lab.rules.seat.title),()=> '暂无法完成。');
  await c.send('请登记这张图的海区。');
  const turn=await c.wait();
  assert.ok(c.script.packets.length<=3);
  assert.equal(c.script.packets.length,pool.total);
  assert.equal(c.script.specialist.length,0);
  assert.equal(steps(turn,'specialist_started').length,0);
  assert.equal((await c.records(turn.id)).length,0);
  assert.ok(JSON.stringify(turn.steps).includes('agent_request_budget'));
  await write('chart-budget',{state:turn.state,steps:turn.steps,observed:c.script.packets.length});
});

test('blind workbench filter validates the original upload and accepts physical units across tool roles',
  {skip:!enabled,timeout:60000},async t=>{
  let guard!:BlindSession;
  const lab=await startLab('sliding',{...options(new RequestPool()),preparePool:url=>{
    guard=new BlindSession({url,model:'stage-vision',total:20,perTask:18});
    return guard.pool;
  }});
  t.after(lab.close);
  const c=await lab.open();
  const width=randomInt(125,350);
  const prompt='图幅宽 '+width+' cm。帮我核对航线图的海区并入档。';
  const input:TrialInput={messages:[{origin:'user',text:prompt}],materials:[{origin:'material',name:'ticket.png',
    media:'image/png',sha256:createHash('sha256').update(lab.ticket).digest('hex')}]};
  const ids=new Set(Object.values(lab.rules).map(r=>r.rule_id));
  const turn_id=randomUUID();
  guard.bind(turn_id,input,ids,freezeInput(input,ids),[{bytes:lab.ticket,id:c.files.ticket}]);
  c.script.actions.push(()=>call('update_audit_task',{intent:'audit',declarations:{width_mm:width*10},
    sources:{width_mm:{source:'message',quote:width+' cm'}}}),lookup,choose(c,lab.rules.seat.title),commit);
  await lab.api(c.path+'/send',{turn_id,mode:'full',model:'vision',files:Object.values(c.files),prompt});
  const turn=await c.wait();
  const records=await c.records(turn.id);
  await write('bound-workbench',{steps:turn.steps,state:turn.state,observed:c.script.packets.length,
    failure:guard.harnessFailure,receipts:records.filter(r=>r.run_id).length});
  const diag=JSON.stringify({error:turn.error,failure:guard.harnessFailure,tools:c.script.decisions,
    failed:turn.steps.filter((s:Packet)=>s.ok===false).slice(-2)}).slice(-620);
  assert.equal(guard.harnessFailure,undefined,diag);
  assert.equal(turn.state,'completed',diag);
  assert.equal(guard.pool.total,c.script.packets.length);
  assert.equal(records.length,1,diag);
  assert.equal(records[0].prediction.label,'pass');
  assert.equal(records[0].saved.task.metadata.width_mm,width*10);
  assert.equal(assignment(c.script.specialist[0]).assignment.declarations[0].original_unit,'cm');
});

test('equivalent inputs survive reordered files and candidates, random identifiers, units and incremental declarations',
  {skip:!enabled,timeout:90000},async()=>{
  const n=randomInt(42,106),key='column_'+randomUUID().slice(0,5)+'_mm';
  const outcome=[];
  for(const variant of [false,true]){
    const opts=options(new RequestPool(36,30));
    const token=randomUUID().slice(0,7);
    const chosen=variant?'primary-'+token:'ticket';
    const names=variant?['extra-'+token,chosen]:[chosen];
    const lab=await startLab('sliding',opts);
    try{
      const c=await lab.open('full',names);
      const measured=variant?n*10+' mm':n+' cm';
      if(variant) {
        c.script.actions.push(()=>'收到。');
        await lab.api(c.path+'/send',{turn_id:randomUUID(),mode:'full',model:'vision',files:[],prompt:'图宽为 '+measured+'。'});
        assert.equal((await c.wait()).state,'completed');
      }
      const store:Driver=p=>{
        const ref=variant?latest(p).history_sources.find((s:Packet)=>s.excerpt.includes(measured))?.ref:'message';
        assert.ok(ref);
        return call('update_audit_task',{intent:'audit',declarations:{[key]:n*10,...(!variant&&{section:'蓝厅'})},
          sources:{[key]:{source:ref,quote:measured}}});
      };
      const namesInCompare:string[]=[];
      if(variant) c.script.actions.push(()=>call('update_audit_task',{declarations:{section:'蓝厅',note:'晴天'}}));
      c.script.actions.push(store,()=>call('find_audit_rules',{query:'航线图'}),
        p=>{
          const a=latest(p).matches.find((r:Packet)=>r.rule===lab.rules.seat.rule_id);
          const b=latest(p).matches.find((r:Packet)=>r.rule===lab.rules.passage.rule_id);
          return call('find_audit_rules',{query:'',compare:(variant?[a,b]:[b,a]).map(v=>v.key)});
        },p=>{
          namesInCompare.push(...latest(p).matches.map((m:Packet)=>m.title));
          return call('audit_uploaded_product',{files:[{id:c.files[chosen],role:'package_photos'}],
            ref:byTitle(p,lab.rules.seat.title).ref,basis:'核实海区标识'});
        },commit);
      await c.send(variant?'天况备注为晴天。档案归蓝厅。把航线图印的海区核实后登记。':
        '蓝厅，图宽 '+measured+'。核实这张航线图的海区并入档。');
      const turn=await c.wait(),records=await c.records(turn.id);
      assert.equal(turn.state,'completed',turn.error);
      assert.equal(records.length,1);
      const row=records[0];
      assert.equal(row.run_id,row.id);
      assert.equal(row.prediction.rule_id,lab.rules.seat.rule_id);
      assert.equal(row.saved.task.metadata[key],n*10);
      assert.equal(row.saved.task.metadata.section,'蓝厅');
      assert.equal(row.saved.task.metadata.note,variant?'晴天':undefined);
      assert.deepEqual(row.saved.task.materials.map((v:Packet)=>v.material_id),[c.files[chosen]]);
      const handoff=assignment(c.script.specialist[0]).assignment;
      const field=handoff.declarations.find((r:Packet)=>r.key===key);
      assert.equal(field.original_unit,variant?'mm':'cm');
      assert.equal(field.parts,1);
      assert.equal(field.excerpt,measured);
      if(variant) assert.match(field.origin,/^M[0-9a-f]+$/);
      else assert.equal(field.origin,'message');
      outcome.push({id:row.id,rule:row.prediction.rule_id,source:c.files[chosen],text:lab.rules.seat.rule_text,
        label:row.prediction.label,material_order:names,compared:namesInCompare,unit:field.original_unit,
        value:row.saved.task.metadata[key],steps:turn.steps,observed:c.script.packets.length-Number(variant)});
    }finally{await lab.close();}
  }
  await write('permutations',outcome);
  const [a,b]=outcome;
  assert.notEqual(a.id,b.id);
  assert.notEqual(a.source,b.source);
  assert.notEqual(a.rule,b.rule);
  assert.equal(a.text,b.text);
  assert.equal(a.label,b.label);
  assert.equal(a.value,b.value);
  assert.equal(a.compared.length,2);
  assert.deepEqual(a.compared,b.compared.slice().reverse());
});

test('Pi workbench recovers transport in place and resumes an interrupted draft only on exact retry',{skip:!enabled,timeout:90000},async t=>{
  const pool=new RequestPool(120,30);
  let fail:(p:Packet)=>number|'disconnect'|undefined=()=>undefined;
  const lab=await startLab('sliding',{...options(pool),fault:p=>hasTool(p,'find_audit_rules')?fail(p):undefined});
  t.after(lab.close);
  await t.test('lost first connection costs one request, keeps SSE and executes the tool just once',async()=>{
    const c=await lab.open('full',[]);
    let left=1;
    fail=()=>left-->0?'disconnect':undefined;
    c.script.actions.push(()=>call('update_audit_task',{intent:'consult'}),()=> '查收。');
    await c.send('告诉我登记资料的要求。');
    const row=await c.wait();
    assert.equal(row.state,'completed',JSON.stringify(row.steps.slice(-6)));
    assert.equal(row.answer,'查收。');
    assert.equal(pool.used(row.id),3);
    assert.equal(row.steps.filter((s:Packet)=>s.kind==='model_retry').length,1);
    assert.equal(steps(row,'task_update').length,1);
    const usage=steps(row,'usage').at(-1);
    assert.equal(usage?.task.unmetered_calls,1);
    assert.equal(usage?.requests.unknown_usage,1);
  });
  await t.test('authentication and parameter errors stop without a retry',async()=>{
    for(const code of [400,401,403]) {
      const c=await lab.open('full',[]);
      fail=()=>code;
      await c.send('帮我读一下目录。');
      const row=await c.wait();
      assert.equal(row.state,'error');
      assert.equal(pool.used(row.id),1);
      assert.equal(steps(row,'draft_checkpoint').length,0);
      if(code===401||code===403) assert.equal(row.steps.find((s:Packet)=>s.kind==='failure')?.detail,'model_access_denied');
    }
  });
  const breakAfterDraft=async()=>{
    const c=await lab.open();
    const prompt='请核实海区，确认无误后登记。';
    fail=p=>returns(p).some(r=>r.state==='draft')?503:undefined;
    c.script.actions.push(lookup,choose(c,lab.rules.seat.title));
    await c.send(prompt);
    const turn=await c.wait();
    assert.equal(turn.state,'error',JSON.stringify(turn.steps.slice(-6)));
    assert.equal(steps(turn,'draft_checkpoint').length,1,JSON.stringify(turn.steps.slice(-8)));
    assert.equal(turn.steps.filter((s:Packet)=>s.kind==='model_retry').length,2,JSON.stringify([turn.error,turn.steps.slice(-6)]));
    assert.ok(!('audit_resume' in turn));
    const rows=await c.records(turn.id);
    assert.equal(rows.length,1);
    assert.equal(rows[0].run_id,null);
    fail=()=>undefined;
    return {c,prompt,turn,id:rows[0].id};
  };
  await t.test('same owner and unchanged message recover the draft without a second specialist or write',async()=>{
    const {c,prompt,turn,id}=await breakAfterDraft();
    const before=pool.used(turn.id);
    const prior=c.script.specialist.length;
    const retry={replace_turn_id:turn.id,turn_id:randomUUID(),prompt};
    c.script.actions.push(
      ()=>call('commit_audit',{draft_id:id}),
      p=>{assert.equal(latest(p).error_code,'revision_conflict');return call('inspect_audit_draft',{});},
      p=>{assert.ok(JSON.stringify(returns(p)).includes(id));return lookup(p);},
      ()=>call('commit_audit',{draft_id:id}));
    const retried=await lab.api(c.path+'/send',retry);
    assert.equal(retried.id,turn.id);
    const row=await c.wait();
    assert.equal(row.state,'completed',JSON.stringify([row.error,row.steps.slice(-6)]));
    assert.equal(c.script.specialist.length,prior);
    assert.equal(steps(row,'draft_resumed')[0].task_used,before);
    assert.equal(steps(row,'draft_committed').length,1,JSON.stringify(row.steps.slice(-9)));
    assert.equal(pool.used(turn.id),before+5);
    assert.equal(steps(row,'attempt_ended').length,1);
    assert.equal(steps(row,'attempt_ended')[0].state,'error');
    assert.equal(steps(row,'task_ended').length,1);
    assert.equal(steps(row,'task_ended')[0].state,row.state);
    const report=measure({steps:row.steps,state:row.state,observed:pool.used(turn.id)});
    const totals=report.requests.total;
    const usage=steps(row,'usage').at(-1)!;
    assert.ok(totals.unknown>0);
    assert.equal(usage.task.input,totals.input);
    assert.equal(usage.task.output,totals.output);
    assert.equal(usage.task.cache_read,totals.cacheRead);
    assert.equal(usage.requests.sent,pool.used(turn.id));
    assert.equal(usage.requests.unknown_usage,totals.unknown);
    assert.equal(usage.task.unmetered_calls,totals.unknown);
    assert.equal(usage.local.unmetered_calls,0);
    assert.equal(usage.task.cost_units,null);
    assert.equal(report.elapsed_ms,steps(row,'task_ended')[0].elapsed_ms+steps(row,'attempt_ended')[0].elapsed_ms);
    assert.deepEqual((await c.records(turn.id)).map(r=>r.run_id),[id]);
    assert.equal((await lab.api(c.path+'/send',retry)).id,turn.id);
    assert.equal((await lab.api(c.path)).turns.length,1);
    assert.equal(pool.used(turn.id),before+5);
  });
  await t.test('a live amendment survives a transient error and a later draft interruption, approval is requested again',async()=>{
    const c=await lab.open('llm');
    const prompt='归档处是南区，请核实图上的海区并登记。';
    const correction='更正归档处为北区，确认后登记。';
    let drop=true;
    const approve=(id:string,allow=true)=>lab.api(c.path+'/approval',{id,allow});
    fail=p=>{
      if(drop&&JSON.stringify(p.input).includes(correction)){drop=false;return 'disconnect';}
      if(returns(p).some(r=>r.state==='draft')) return 503;
    };
    c.script.actions.push(()=>call('update_audit_task',{intent:'audit',declarations:{hall:'南区'}}),
      ()=>call('update_audit_task',{wait_for_user:true}),p=>{
        assert.ok(JSON.stringify(p.input).includes(correction));
        return call('update_audit_task',{intent:'audit',declarations:{hall:'北区'}});
      },lookup,choose(c,lab.rules.seat.title));
    const start=await c.send(prompt);
    await c.wait(true);
    await lab.api(c.path+'/steer',{target:start.id,turn_id:randomUUID(),prompt:correction,files:[]});
    const gate=(await c.wait(true)).approvals[0];
    assert.equal(gate.tool,'audit_uploaded_product');
    await approve(gate.id);
    const broken=await c.wait();
    assert.equal(broken.state,'error');
    assert.equal(drop,false);
    assert.equal(broken.steps.filter((s:Packet)=>s.kind==='model_retry').length,3);
    assert.equal(steps(broken,'draft_checkpoint')[0].revision,2);
    const [draft]=await c.records(broken.id);
    assert.equal(draft.saved.task.metadata.hall,'北区');
    const field=assignment(c.script.specialist[0]).assignment.declarations.find((a:Packet)=>a.key==='hall');
    assert.equal(field.value,'北区');
    assert.ok(field.replaces);
    const count=c.script.specialist.length;
    fail=()=>undefined;
    c.script.actions.push(()=>call('inspect_audit_draft',{}),lookup,
      ()=>call('commit_audit',{draft_id:draft.id}));
    const retry={replace_turn_id:start.id,turn_id:randomUUID(),prompt:broken.prompt};
    const [a,b]=await Promise.all([lab.api(c.path+'/send',retry),lab.api(c.path+'/send',retry)]);
    assert.equal(a.id,b.id);
    assert.equal(a.id,start.id);
    const approval=(await c.wait(true)).approvals[0];
    assert.equal(approval.tool,'commit_audit');
    assert.notEqual(approval.id,gate.id);
    await approve(approval.id,false);
    const row=await c.wait();
    assert.equal(steps(row,'draft_resumed')[0].revision,2);
    assert.equal(steps(row,'draft_committed').length,0);
    assert.equal(c.script.specialist.length,count);
    assert.deepEqual((await c.records(row.id)).map(d=>d.run_id),[null]);
  });
  await t.test('an edit gets a new turn and cannot access the earlier draft',async()=>{
    const {c,turn,id}=await breakAfterDraft();
    c.script.actions.push(()=>call('inspect_audit_draft',{}),p=>{
      assert.ok(!JSON.stringify(p).includes(id));return '本轮没有草稿。';
    });
    await lab.api(c.path+'/send',{replace_turn_id:turn.id,turn_id:randomUUID(),prompt:'请查看当前草稿。'});
    const row=await c.wait();
    assert.notEqual(row.id,turn.id);
    assert.equal(row.state,'completed');
    assert.equal(steps(row,'draft_resumed').length,0);
    assert.equal((await c.records(turn.id))[0].run_id,null);
  });
});

/** A loopback peer with independent scripts for the two Pi conversations.
 * Every fact, comparison key, check and draft id comes from a real tool result. */
class CorrectionPeer extends Script {
  readonly checks:Driver[]=[];
  override respond(p:Packet) {
    if(hasTool(p,'find_audit_rules')) return super.respond(p);
    this.packets.push(p);
    if(!p.stream) return JSON.stringify({lines:[
      {text:'3 L',bbox_2d:[65,240,202,515]},{text:'3000 mL',bbox_2d:[306,240,685,515]}]});
    assert.ok(hasTool(p,'submit_verdict'));
    assert.ok(assignment(p));
    this.specialist.push(p);
    const next=this.checks.shift();
    assert.ok(next,JSON.stringify(latest(p)??'missing specialist action').slice(0,600));
    return next(p);
  }
}

test('Pi recovery | live candidate comparison, checked withdrawal and interrupted specialist',{skip:!enabled,timeout:90000},async t=>{
  const pool=new RequestPool(180,40);
  const cases={passage:make('容器容量的两处标识','两处容量标识换算后应相同。容器容量须大于 2 L。'),
    seat:make('容器刻度单位','刻度上要标明毫升。'),extra:make('测量表格','记录表应包含日期。')};
  const lab=await startLab('sliding',{...options(pool),cases,script:rules=>new CorrectionPeer(rules),
    general:'按所核对的项目检查计量器具。',images:{primary:'3 L   /   3000 mL',secondary:'CALIBRATION'}});
  t.after(lab.close);
  const {passage,seat}=cases;
  const search:Driver=()=>call('find_audit_rules',{query:'',intent:'audit',full:true});
  const compare:Driver=p=>call('find_audit_rules',{query:'',full:true,compare:[passage,seat].map(r=>byTitle(p,r.title).key)});
  const read:Driver=p=>{
    const {material_id,page_index}=assignment(p).task.materials[0];
    return call('ocr_material',{material_id,page_index});
  };
  const refs=(p:Packet)=>{
    const {quotes,rule_text}=assignment(p);
    const clauses=Object.keys(quotes).filter(key=>rule_text.includes(quotes[key]));
    const ids=returns(p).find(r=>r.lines)?.lines.map((line:Packet)=>line.id) as string[];
    assert.equal(ids?.length,2);
    assert.ok(clauses.length);
    return {ids,clauses};
  };
  const pair:Driver=p=>call('check_unit_math',{quote_id:refs(p).clauses[0],source_ids:refs(p).ids,operation:'capacity_equal'});
  const partial:Driver=p=>call('check_unit_math',{quote_id:refs(p).clauses[1],source_ids:refs(p).ids,operation:'value_in_range',minimum:'2 L'});
  const conclude=(examined:string,questions:string[]=[],withdraw=false):Driver=>p=>{
    const {ids,clauses}=refs(p);
    const pending=returns(p).find(v=>v.pending_id);
    const alternative=returns(p).find(v=>v.check_id);
    if(withdraw) {
      assert.equal(pending?.alternatives[0].check_id,alternative?.check_id);
      assert.equal(alternative?.passed,true);
    }
    return call('submit_verdict',{applicability:'applicable',label:'pass',reason_code:'verified',reason:examined,
      evidence_refs:ids.flatMap(source_id=>clauses.map(quote_id=>({source_id,quote_id}))),
      review:{examined,questions},...(withdraw&&{range_withdrawals:[{pending_id:pending!.pending_id,
        check_id:alternative!.check_id,reason:'同一对读数已经换算，两个数值都超过条文下限，未规定上限。'}]})});
  };
  const end=async(c:Chat,name:string,rule:string,count:number)=>{
    const turn=await c.wait();
    const drafts=await c.records(turn.id);
    const peer=c.script as CorrectionPeer;
    const log={state:turn.state,steps:turn.steps,decisions:peer.decisions,observed:peer.packets.length,
      specialist:peer.specialist.length,main:peer.main.length,records:drafts.map(r=>({
        id:r.id,revision:r.revision,run:r.run_id,review:r.saved.review,rule:r.saved.task.rule_id,version:r.saved.task.rule_version,
        artifact:r.saved.artifact,metadata:r.saved.task.metadata,review_date:r.saved.task.review_date,
        context:r.saved.contextDigest,task:r.saved.task,final:r.chat_task?.task,original:r.result.prediction,prediction:r.prediction}))};
    const m=measure(log);
    await write('correction-'+name,{...log,measured:m});
    assert.equal(turn.state,'completed',JSON.stringify(turn.error));
    assert.equal(peer.actions.length+peer.checks.length,0,JSON.stringify(peer.decisions));
    assert.equal(drafts.length,count);
    const current=drafts.at(-1)!;
    assert.equal(current.saved.task.rule_id,rule);
    assert.equal(current.id,current.run_id);
    assert.deepEqual(current.saved.task,current.chat_task.task);
    assert.deepEqual(current.result.prediction,current.prediction);
    assert.equal(current.prediction.execution_status,'completed');
    assert.equal(current.prediction.label,'pass');
    assert.ok(drafts.every(r=>!r.result.trace.fallback_used));
    assert.equal(drafts.filter(d=>d.run_id).length,1);
    assert.equal(steps(turn,'draft_committed').length,1);
    assert.equal(steps(turn,'request_meter').filter(e=>e.phase==='sent').length,peer.packets.length);
    assert.equal(pool.used(turn.id),peer.packets.length);
    assert.equal(m.comparisons,1);
    assert.equal(m.inconsistent,false);
    assert.equal(m.submitted,true);
    assert.equal(m.final,rule+'@'+current.saved.task.rule_version);
    return {turn,drafts,m};
  };
  await t.test('correct mixed references, justify a redundant calculation, compare and retain the original draft',async()=>{
    const c=await lab.open();
    const peer=c.script as CorrectionPeer;
    peer.checks.push(read,pair,partial,conclude('两处读数换算后一致，均超过下限。',[],true));
    let observation='',id='';
    const checkKind=(p:Packet,path:string)=>{
      const issue=latest(p).issues[0];
      assert.equal(issue.cause,'reference_kind');
      assert.equal(issue.field_path,path+'.0');
      assert.ok(latest(p).task_state.fact_options.observations.includes(observation));
    };
    const review=(p:Packet,compared:boolean)=>{
      const info=latest(p).task_state.drafts.find((r:Packet)=>r.id===id).review_candidates;
      assert.equal(info.selected,byTitle(p,passage.title).key);
      const other=info.alternatives.find((v:Packet)=>v.key===byTitle(p,seat.title).key);
      assert.equal(other.read,true);
      assert.equal(other.compared,compared);
    };
    peer.actions.push(inspect(c),p=>{
      observation=latest(p).task_state.fact_options.observations[0];
      assert.ok(observation);
      return search(p);
    },p=>call('find_audit_rules',{query:'',fact_refs:[byTitle(p,passage.title).ref]}),p=>{
      checkKind(p,'fact_refs');
      return choose(c,passage.title,{supporting:[observation]})(p);
    },p=>{
      id=latest(p).draft_id;
      assert.ok(id);
      review(p,false);
      return compare(p);
    },p=>{
      review(p,true);
      return call('commit_audit',{draft_id:id,supporting:[byTitle(p,seat.title).ref]});
    },p=>{
      checkKind(p,'supporting');
      return call('commit_audit',{draft_id:id,supporting:[observation],basis:'换算一致，另一项只涉及单位。'});
    });
    await c.send('请核实容量换算是否一致，确认后登记。');
    const {drafts,m}=await end(c,'retained',passage.rule_id,1);
    assert.equal(drafts[0].id,id);
    assert.equal(drafts[0].saved.review.range_withdrawals.length,1);
    assert.equal(m.range_withdrawals,1);
    assert.equal(m.changed,0);
    assert.equal(m.verdict_returns,0);
  });

  await t.test('a changed request is delivered, compared and submitted only from the replacement draft',async()=>{
    const c=await lab.open();
    const peer=c.script as CorrectionPeer;
    const prompt='请查看刻度上有没有毫升，等我确认后登记。';
    const correction='改为核实两处读数换算是否一致，确认后登记。';
    peer.checks.push(read,conclude('刻度上有毫升标记。',['两处读数的换算还没检查。']),read,pair,conclude('两个容量值换算后一致。'));
    let first='';
    peer.actions.push(search,choose(c,seat.title),p=>{
      first=latest(p).draft_id;
      assert.ok(first);
      return call('update_audit_task',{wait_for_user:true});
    },search,compare,p=>choose(c,passage.title,{basis:'按更正后的要求核对换算',
      alternatives:[{ref:byTitle(p,seat.title).ref,difference:'只检查单位，不能判断两处读数是否一致'}]})(p),p=>{
      assert.equal(latest(p).revision,2);
      assert.equal(latest(p).review.previous.id,first);
      return call('commit_audit',{draft_id:first});
    },p=>{
      assert.equal(latest(p).issues[0].cause,'stale_draft');
      return commit(p);
    });
    const start=await c.send(prompt);
    await c.wait(true);
    await lab.api(c.path+'/steer',{target:start.id,turn_id:randomUUID(),prompt:correction,files:[]});
    const {drafts,m}=await end(c,'reselected',passage.rule_id,2);
    const handoff=assignment(peer.specialist.at(-1)!).assignment;
    assert.deepEqual(handoff.requests.map((r:Packet)=>r.text),[prompt,correction]);
    assert.equal(new Set(handoff.request_refs).size,2);
    assert.deepEqual(steps((await lab.api(c.path)).turns.at(-1),'audit_handoff').at(-1)!.request_refs,handoff.request_refs);
    assert.equal(drafts[0].run_id,null);
    assert.equal(drafts[0].saved.task.rule_id,seat.rule_id);
    assert.equal(m.changed,1);
  });
  const blocked=conclude('尚未核实换算。');
  const stall=[read,partial,blocked,partial,blocked,partial];
  await t.test('a stalled calculation returns to the parent, which cannot restart it by rewording the rationale',async()=>{
    const c=await lab.open();
    const peer=c.script as CorrectionPeer;
    peer.checks.push(...stall,read,conclude('已看到毫升标注。'));
    peer.actions.push(search,choose(c,passage.title),p=>{
      assert.equal(latest(p).error_code,'agent_no_progress');
      assert.equal(latest(p).issues[0].cause,'specialist_stalled');
      assert.match(latest(p).issues[0].field_path,/^specialist\./);
      const interrupted=latest(p).issues[0].specialist;
      assert.equal(interrupted.state,'incomplete');
      assert.ok(interrupted.attempts.length&&interrupted.confirmed.length&&interrupted.reusable.pages.length);
      assert.ok(interrupted.recovery.length);
      assert.equal(interrupted.draft_id,undefined);
      return choose(c,passage.title,{basis:'再次查看同一张照片。'})(p);
    },p=>{
      assert.equal(latest(p).error_code,'agent_no_progress');
      assert.equal(peer.specialist.length,6);
      return compare(p);
    },p=>choose(c,seat.title,{basis:'用户要检查的是刻度单位。'})(p),commit);
    await c.send('帮我看看刻度是否标了毫升，确认后登记。');
    const {turn,m}=await end(c,'returned',seat.rule_id,1);
    assert.equal(steps(turn,'specialist_started').length,2);
    assert.deepEqual(steps(turn,'specialist_returned').map(e=>e.execution),['error','completed']);
    assert.equal(m.specialist_pauses,1);
    assert.equal(peer.specialist.length,8);
  });
  await t.test('a new selected observation allows a fresh attempt under the same rule',async()=>{
    const c=await lab.open();
    const peer=c.script as CorrectionPeer;
    peer.checks.push(...stall,read,pair,conclude('两处标识的换算一致且均超过下限。'));
    peer.actions.push(search,choose(c,passage.title),p=>{
      assert.equal(latest(p).error_code,'agent_no_progress');
      return compare(p);
    },inspect(c),p=>choose(c,passage.title,{supporting:latest(p).task_state.fact_options.observations})(p),commit);
    await c.send('请帮忙核实两处标注是否等量，确认后登记。');
    const {turn,m}=await end(c,'reopened',passage.rule_id,1);
    const inputs=steps(turn,'audit_handoff');
    assert.equal(inputs.length,2);
    assert.notEqual(inputs[0].context,inputs[1].context);
    assert.equal(inputs[0].rule,inputs[1].rule);
    const after=assignment(peer.specialist.at(-1)!).assignment;
    assert.deepEqual(after.selection.supporting,after.observations.map((o:Packet)=>o.observation));
    assert.equal(after.observations.length,1);
    assert.equal(m.specialist_pauses,1);
    assert.equal(steps(turn,'specialist_started').length,2);
  });
  await t.test('a stalled alternative does not replace or invalidate the original usable draft',async()=>{
    const c=await lab.open();
    const peer=c.script as CorrectionPeer;
    peer.checks.push(read,conclude('刻度上有毫升标注。'),...stall);
    let original='';
    peer.actions.push(search,choose(c,seat.title),p=>{
      original=latest(p).draft_id;
      assert.ok(original);
      return compare(p);
    },choose(c,passage.title),p=>{
      assert.equal(latest(p).error_code,'agent_no_progress');
      const current=latest(p).task_state.drafts.filter((d:Packet)=>d.current);
      assert.deepEqual(current.map((d:Packet)=>d.id),[original]);
      assert.equal(current[0].review_candidates.selected,byTitle(p,seat.title).key);
      return call('commit_audit',{draft_id:original,basis:'请求只要求确认毫升单位，原结论有直接依据。'});
    });
    await c.send('核实刻度上有没有毫升单位，确认后帮我登记。');
    const {drafts,turn,m}=await end(c,'preserved',seat.rule_id,1);
    assert.equal(drafts[0].run_id,original);
    assert.equal(m.changed,0);
    assert.equal(m.specialist_pauses,1);
    assert.deepEqual(steps(turn,'specialist_returned').map(r=>r.execution),['completed','error']);
  });
});
