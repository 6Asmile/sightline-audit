import {strict as assert} from 'node:assert';
import {randomUUID,randomInt,createHash} from 'node:crypto';
import {test} from 'node:test';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {BlindSession,freezeInput,type TrialInput} from '../scripts/blind-session.ts';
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
  await write('expectations',Object.fromEntries(['repair','compare','reuse','supplement','ocr','gap','date-resolved'].map(name=>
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
    assert.equal(steps(turn,'specialist_started').length,2);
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
