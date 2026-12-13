import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {BlindSession,freezeInput,type TrialInput} from '../scripts/blind-session.ts';
import {measure,summarize,type Outcome,type Reference} from '../scripts/autonomy-report.ts';

const endpoint='http://127.0.0.1:1/model',model='offline';
const trial:TrialInput={messages:[{origin:'user',text:'请帮忙核实这份记录。'}],materials:[]};
const trialIds=new Set(['CHK-'+randomUUID().slice(0,7).toUpperCase()]);
const init=()=>new BlindSession({url:endpoint,model,total:5,perTask:4});
const first={role:'user',content:trial.messages[0].text};
const simulate=(g:BlindSession,rows:unknown[],extra={},kind='main',task='unit')=>g.pool.inspect!({
  task,kind,run:'current',url:endpoint,body:JSON.stringify({model,input:rows,...extra})});
const frozen=freezeInput(trial,trialIds);
test('only the intended source schema and frozen input cross the blind boundary',()=>{
  const g=init();
  for(const key of ['sample_id','groundTruth','original_unit','expected']) {
    assert.throws(()=>freezeInput({...trial,[key]:'hidden'},trialIds),/invalid_envelope/);
  }
  for(const text of ['expectedLabel: dummy','去看 '+[...trialIds][0]+' 的结果',JSON.stringify({input:{gold_label:1}})])
    assert.throws(()=>freezeInput({...trial,messages:[{origin:'user',text}]},trialIds),/evaluation_data/);
  assert.throws(()=>g.bind('unit',{...trial,messages:[{origin:'user',text:'新的输入'}]},trialIds,frozen,[]),/request_changed/);
  g.bind('unit',trial,trialIds,frozen,[]);
  assert.throws(()=>g.bind('unit',trial,trialIds,frozen,[]),/request_changed/);
  assert.throws(()=>simulate(g,[first,first]),/request_changed/);
  assert.equal(g.pool.total,0);
});
test('distinguish physical units from judge metadata, stop on actual contamination before debit',()=>{
  const g=init();
  g.bind('unit',trial,trialIds,frozen,[]);
  simulate(g,[{role:'developer',content:'核对资料。'},first]);
  const legal={type:'function_call_output',output:JSON.stringify({observed:{original_unit:'yd'},label:'pass'})};
  simulate(g,[first,legal]);
  simulate(g,[{role:'user',content:[{type:'input_text',text:JSON.stringify({
    assignment:{declarations:[{original_unit:'yd'}]},task:{rule_id:randomUUID(),rule_version:'2'}})}]}],{},'audit_react');
  const failure=()=>g.harnessFailure;
  assert.equal(failure(),undefined);
  assert.throws(()=>simulate(g,[first,{...legal,output:JSON.stringify({tool:[{answer_key:'x'}]})}]),/evaluation_data/);
  assert.equal(failure()?.reason,'evaluation_data');
  assert.throws(()=>simulate(g,[first]),/evaluation_data/);
  assert.equal(g.pool.total,0);
});
test('unexpected provider, injected history, modified inputs or unbound tasks stop a whole trial',()=>{
  for(const [input,extra,task,reason] of [
    [[first],{model:'another'},'unit',/unexpected_provider/],
    [[first],{previous_response_id:'foreign'},'unit',/foreign_history/],
    [[{role:'assistant',content:'spoiler'},first],{},'unit',/foreign_history/],
    [[first],{instructions:'expected_rule = x'},'unit',/evaluation_data/],
    [[first],{},'unbound',/unbound_task/],
    [[{role:'user',content:[{type:'input_image',image_url:'unexpected'}]}],{},'unit',/invalid_envelope/],
  ] as const){
    const g=init();
    g.bind('unit',trial,trialIds,frozen,[]);
    assert.throws(()=>simulate(g,[...input],extra,'main',task),reason);
    assert.throws(()=>simulate(g,[first]),reason);
    assert.equal(g.pool.total,0);
  }
});

test('main requests keep the same frozen origin through steer and context projection',()=>{
  const id=[...trialIds][0];
  assert.throws(()=>freezeInput({...trial,materials:[{origin:'material',name:'page-'+id+'.png',
    sha256:'a'.repeat(64),media:'image/png'}]},trialIds),/evaluation_data/);
  const patch='我改一下，改看第二页。';
  const multi:TrialInput={...trial,messages:[...trial.messages,{origin:'user',text:patch}]};
  const correction={role:'user',content:'用户补充\n'+patch};
  for(const rows of [[first,{role:'user',content:'未冻结的要求'}],[{...first,content:'替换问题'}],[first],[correction]]){
    const g=init();
    g.bind('unit',multi,trialIds,freezeInput(multi,trialIds),[]);
    simulate(g,[first]);
    simulate(g,[first,{role:'user',content:[{type:'input_text',text:correction.content},
      {type:'input_text',text:JSON.stringify({task_state:{revision:2}})}]}]);
    simulate(g,[first,correction]);
    assert.equal(g.harnessFailure,undefined);
    assert.throws(()=>simulate(g,rows),/request_changed|foreign_history/);
    assert.equal(g.pool.total,0);
  }
});

const step=(kind:string,data:object={},tool?:string)=>({kind,detail:JSON.stringify(data),tool});
const candidate=()=>({rule:randomUUID(),version:String(Math.random()),ref:randomUUID()});
const primary=candidate(),alternate=candidate();
const id=randomUUID(),older=randomUUID();
const rkey=(r:typeof primary)=>r.rule+'@'+r.version;
const reference:Reference={keys:[rkey(primary)],label:'pass',applicability:'applicable',requiresSubmission:true};
function trajectory(a:typeof primary,b:typeof primary):Outcome {
  const result={...b,label:'pass',applicability:'applicable',artifact_version:'frozen'};
  const prediction={...result,trace_id:id,rule_id:b.rule,rule_version:b.version,execution_status:'completed'};
  const arow={...a,revision:1,id:older},brow={...b,revision:2,id,run:id,prediction};
  const score={applicability:'applicable',conclusion:'pass'};
  return {state:'completed',observed:2,records:[arow,brow],steps:[
    step('rule_lookup',{candidates:[rkey(b),rkey(a)],read:[rkey(a),rkey(b)],delivered:[a,b]}),
    step('rule_proposed',{ref:a.ref}),step('rule_selection',a),step('tool_start',{},'audit_uploaded_product'),step('audit_handoff'),
    step('audit_draft',{...arow,...score,draft_id:older}),step('draft_feedback_delivered',{draft:older}),
    step('draft_exploration',{drafts:[older]}),step('draft_exploration',{drafts:[older]}),
    step('rule_change',{from:[a.rule,a.version,older],to:[b.rule,b.version,id]}),step('rule_selection',b),
    step('audit_draft',{...brow,...score,draft_id:id}),step('draft_committed',{...brow,draft:id}),
    step('audit_result',{...result,run_id:id}),step('task_ended',{receipts:[id],elapsed_ms:125}),
    step('request_meter',{number:1,kind:'main',phase:'sent'}),
    step('request_meter',{number:1,kind:'main',phase:'usage',usage:{input:61,cacheRead:10,cacheWrite:1,output:9}}),
    step('request_meter',{number:2,kind:'audit_react',phase:'sent'}),
    step('request_meter',{number:2,kind:'audit_react',phase:'interrupted'}),
  ]};
}
test('count first, final, recovery and detrimental revision separately, scoring only after a real receipt',()=>{
  const win=trajectory(alternate,primary),lose=trajectory(primary,alternate);
  const outcome=measure(win,{...reference,checkedEvidence:true});
  assert.equal(outcome.strict,true);
  assert.equal(outcome.recovered,true);
  assert.equal(outcome.reexplored,1);
  assert.equal(outcome.first_right,false);
  assert.equal(outcome.final_right,true);
  assert.equal(measure(win,reference).strict,null);
  assert.equal(measure(win,{...reference,checkedEvidence:false}).strict,false);
  assert.equal(measure(win,{...reference,checkedEvidence:true,expectedArtifact:'other'}).strict,false);
  assert.equal(measure({...win,records:[]},reference).submitted,false);
  assert.equal(measure({...win,records:win.records!.concat(win.records!)},reference).inconsistent,true);
  const loss=measure(lose,reference);
  assert.equal(loss.regressed,true);
  const totals=summarize([outcome,loss,measure({...win,harnessFailure:'interrupted'},reference)]);
  assert.equal(totals.harness_failures,1);
  assert.equal(totals.strict?.rate,.5);
  assert.equal(totals.requests.requests,6);
  assert.equal(totals.requests.unknown,3);
  assert.equal(totals.requests.input,216);
  assert.equal(totals.requests.cacheRate,10/72);
  assert.equal(totals.requests.byRole.main.output,27);
  assert.equal(totals.reexploration.rate,1);
  assert.equal(totals.regressed,1);
  assert.equal(totals.recovered,1);
  assert.equal(totals.elapsed_ms.p95,125);
});
test('a missing or mismatched write cannot silently produce a clean trial',()=>{
  const run=trajectory(alternate,primary);
  const ref={...reference,checkedEvidence:true};
  assert.equal(measure(run,ref).strict,true);
  const wrong=run.records!.map(d=>({...d,metadata:{reading:'incorrect'}}));
  for(const broken of [
    {...run,records:wrong},
    {...run,records:run.records!.map(d=>({...d,artifact:'incorrect'}))},
    {...run,records:run.records!.map(d=>({...d,review_date:'2029-04-30'}))},
    {...run,steps:[...run.steps,step('audit_result',{run_id:id,label:'wrong'})]},
    {...run,steps:[...run.steps,step('task_ended',{state:'cancelled',receipts:[id]})]},
    {...run,steps:run.steps.filter(s=>s.kind!=='audit_draft')},
  ]){
    const result=measure(broken,ref);
    assert.equal(result.inconsistent,true);
    assert.equal(result.strict,false);
  }
  const activity=measure({state:'completed',steps:[step('tool_start',{},'read_chat_attachment'),
    step('tool_start',{},'OCR'),{...step('tool_end',{},'OCR'),ok:false},
    {...step('tool_end',{},'read_chat_attachment'),ok:false,detail:'cancelled'}]});
  assert.deepEqual(activity.sequence.map(s=>[s.role,s.ok,s.error]),[['main',false,'cancelled'],['auxiliary',false,undefined]]);
});

test('a stale revision or mismatched evidence, page or role cannot receive a strict score',()=>{
  const ref={...reference,checkedEvidence:true};
  const material={material_id:randomUUID(),page_index:1,role:'sheet'};
  const evidence=Array.from({length:9},(_,i)=>({material_id:material.material_id,page_index:1,
    fact:'行 '+i,bbox:[.1,.1,.5,.6],rule_quote:'须注明出处'}));
  const run=trajectory(alternate,primary);
  const current=run.records![1];
  Object.assign(current,{materials:[material]});
  Object.assign(current.prediction!,{audit_unit_id:randomUUID(),evidence});
  const replace=(t:Outcome,kind:string,changes:object)=>{
    const event=t.steps.filter(s=>s.kind===kind).at(-1)!;
    event.detail=JSON.stringify({...JSON.parse(event.detail!),...changes});
  };
  replace(run,'audit_draft',{evidence});
  const preview=evidence.slice(0,8).map(c=>({...c,role:material.role,name:'page.png'}));
  replace(run,'audit_result',{id:current.prediction!.audit_unit_id,evidence:preview,materials:[{...material,name:'page.png'}]});
  assert.equal(measure(run,ref).strict,true);
  for(const invalidate of [
    (t:Outcome)=>replace(t,'audit_result',{evidence:[{...preview[0],page_index:2},...preview.slice(1)]}),
    (t:Outcome)=>replace(t,'audit_result',{evidence:[{...preview[0],bbox:[.1,.1,.4,.5]},...preview.slice(1)]}),
    (t:Outcome)=>replace(t,'audit_result',{evidence:[{...preview[0],role:'other'},...preview.slice(1)]}),
    (t:Outcome)=>replace(t,'audit_result',{materials:[{...material,material_id:randomUUID()}]}),
    (t:Outcome)=>replace(t,'audit_result',{id:randomUUID()}),
    (t:Outcome)=>replace(t,'audit_draft',{evidence:evidence.slice(0,8)}),
    (t:Outcome)=>{
      const tail=[...evidence.slice(0,8),{...evidence[8],material_id:randomUUID()}];
      t.records![1].prediction!.evidence=tail;
      replace(t,'audit_draft',{evidence:tail});
    },
    (t:Outcome)=>replace(t,'audit_draft',{conclusion:'ambiguous'}),
    (t:Outcome)=>{
      const newest={id:randomUUID(),revision:3,rule:primary.rule,version:primary.version};
      t.records!.push(newest);
      t.steps.push(step('audit_draft',{...newest,draft_id:newest.id}));
    },
  ]) {
    const changed=structuredClone(run);
    invalidate(changed);
    const row=measure(changed,ref);
    assert.equal(row.inconsistent,true);
    assert.equal(row.strict,false);
  }
});

test('turns, error roots, attempted repair and validated repairs have distinct denominators',()=>{
  const issue={signature:randomUUID(),attempts:1,retryable:true};
  const e=step('task_validation_failed',{issues:[issue]});
  const r=measure({state:'completed',steps:[e,step('repair_attempted',issue),
    step('task_validation_failed',{issues:[{...issue,attempts:2}]}),
    step('repair_resolved',{...issue,reason:'new_source'}),
    step('no_progress_detected',{turn:1}),step('progress_detected',{turn:1}),step('no_progress_detected',{turn:2})]});
  const s=summarize([r]);
  assert.equal(s.attempts,1);
  assert.equal(s.repeated,1);
  assert.equal(s.self_repair.rate,0);
  assert.equal(s.no_progress.rate,.5);
  assert.equal(s.strict?.rate,null);
  assert.equal(s.change_success.rate,null);
  assert.equal(s.elapsed_ms.p95,null);
});

test('a previous failure and resumed receipt produce one result with distinct retry and repair counts',()=>{
  const row=trajectory(alternate,primary);
  row.steps.unshift(step('model_retry'),step('draft_checkpoint'),step('task_ended',{state:'error',receipts:[],elapsed_ms:91}),
    step('draft_resumed'),step('verdict_repair',{code:'evidence_scope_mismatch',change:'first',repeated:1}),
    step('verdict_repair',{code:'evidence_scope_mismatch',change:'same_support',repeated:2}),
    step('verdict_repair',{code:'accepted',change:'new_evidence'}));
  const outcome=measure(row,{...reference,checkedEvidence:true});
  assert.equal(outcome.submitted,true);
  assert.equal(outcome.inconsistent,false);
  assert.equal(outcome.verdict_returns,2);
  assert.equal(outcome.repeated_verdict,1);
  assert.equal(outcome.verdict_repaired,1);
  assert.equal(outcome.retries,1);
  assert.equal(outcome.resumes,1);
  assert.equal(outcome.checkpoints,1);
  assert.equal(outcome.elapsed_ms,216);
  assert.deepEqual(outcome.support_changes,{first:1,same_support:1,new_evidence:1});
  assert.equal(summarize([outcome]).all_receipts,1);
});

test('an interrupted attempt and its continuation count elapsed time and turns independently, with only one final state',()=>{
  for(const kind of ['task_ended','attempt_ended']){
    const row=trajectory(alternate,primary);
    row.steps.unshift(step('no_progress_detected',{turn:1}),step('draft_checkpoint'),
      step(kind,{state:'error',receipts:[],elapsed_ms:40}),
      step('draft_resumed'),step('progress_detected',{turn:1}));
    const r=measure(row,{...reference,checkedEvidence:true});
    assert.equal(r.inconsistent,false);
    assert.equal(r.strict,true);
    assert.equal(r.elapsed_ms,165);
    assert.equal(r.idle,1);
    assert.equal(r.turns,2);
  }
});
