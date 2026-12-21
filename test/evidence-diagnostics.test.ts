import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {AuditError,config} from '../src/config.ts';
import {sha256,type Task} from '../src/protocol.ts';
import {createReactTools,type ReactToolDependencies} from '../src/react-tools.ts';
import {parseDiagnostics,type EvidenceVerificationResult} from '../src/agent/evidence-diagnostics.ts';
import {refreshScope} from '../src/agent/incremental-verification.ts';
import {MaterialCache} from '../src/agent/material-cache.ts';
import type {RunEvent} from '../src/runtime.ts';
import {TaskContext} from '../src/agent/task-context.ts';
import {userLimits} from '../src/chat-intent.ts';
import {captureHandoff,forSpecialist} from '../src/agent/audit-handoff.ts';
import {printTicket} from './decision-gateway.ts';

const word='BAY '+randomUUID().slice(0,4);
const image=printTicket(word).toString('base64');
function setup() {
  const file=randomUUID(),field='k'+randomUUID().slice(0,6);
  const task:Task={audit_unit_id:randomUUID(),sample_id:randomUUID(),rule_id:'CHECK-'+randomUUID().slice(0,7).toUpperCase(),
    rule_version:'1.0',review_date:'2032-01-12',metadata:{[field]:word},materials:[1,2,3].map(page_index=>({
      page_index,material_id:file,role:'package_photos',media_type:'image/png',relative_path:'leaf.png'}))};
  const rule={rule_id:task.rule_id,version:task.rule_version,title:'仓位',rule_text:'原件须标注仓位。以所见原文为准。'};
  const events:RunEvent[]=[],lookups:Array<{layer:string;hit:boolean}>=[];
  const materialCache=new MaterialCache(randomUUID(),randomUUID(),evt=>lookups.push(evt));
  const deps:ReactToolDependencies={cfg:config({AUDIT_PACKAGE_DIR:process.env.AUDIT_PACKAGE_DIR}),task,materialCache,
    policy:{rule,ruleSourceSha:sha256(rule.rule_text),general:'',supplement:'',models:{vision:'',ocr:'',ocrTask:''},executor:'pi-agent-2'},
    artifactHash:sha256(randomUUID()),visualRequired:true,onEvent:e=>events.push(e),
    base:()=>({audit_unit_id:task.audit_unit_id,rule_id:task.rule_id,rule_version:task.rule_version,
      trace_id:randomUUID(),artifact_version:'fixture',latency_ms:1,cost_units:null}),
    image:async()=>({type:'image',mimeType:'image/png',data:image}),
    vision:async()=>({sessionId:'local',modelId:'local',turns:1,
      text:JSON.stringify({facts:[{fact:word,state:'readable',bbox_2d:[40,200,810,630]}]})}),
    ocr:async()=>{const lines=[{text:word,bbox:[.04,.2,.81,.63]}];return {content:[{lines}],lines,model:'local',usage:{input:2,output:3}};},
    confirm:async(_cfg,_image,claims)=>claims.map(()=>true)};
  const source=(i:number)=>({material_id:file,page_index:i});
  const base=(ids:string[])=>({applicability:'applicable',label:'pass',reason:'仓位相符。',reason_code:'observed',
    evidence_refs:ids.map(source_id=>({source_id,quote_id:'Q1'}))});
  return {deps,task,events,source,base,lookups,field};
}

test('diagnostic categories, unsupported legacy results and broken shape stay distinct',()=>{
  for(const code of ['text_mismatch','number_mismatch','location_mismatch','scope_mismatch','wrong_material',
    'wrong_page','insufficient_visibility','contradictory_observation','unsupported_claim','ambiguous_observation']){
    const result=parseDiagnostics({supported:[false],diagnostics:[{code,confirmed:'line',uncertain:'glyph'}]},1);
    assert.equal(result.details[0].code,code);
    assert.equal(result.details[0].confirmed,'line');
  }
  assert.equal(parseDiagnostics({supported:[false]},1).details[0].code,'unknown');
  assert.throws(()=>parseDiagnostics({supported:[true],diagnostics:[{code:'scope_mismatch'}]},1));
  for(const value of [[],{supported:[0]},{supported:['false']},{supported:[true,false]},{supported:[true],diagnostics:[]}]){
    assert.throws(()=>parseDiagnostics(value,1),{code:'evidence_invalid'});
  }
});

test('partial diagnosis retains positives across pages and a targeted replacement verifies only the failed area',async()=>{
  const {deps,task,base,events}=setup();
  const {registry,state}=createReactTools(deps);
  const add=(i:number,box=[40,200,810,630])=>state.evidence.addVision({
    facts:[{fact:word,state:'readable',bbox_2d:box}]},task.materials[i])[0].id;
  const ids=[add(0),add(1),add(2)];
  const calls:number[]=[];
  deps.confirm=async(_cfg,_img,claims,_signal,_events,_independent,_scope,diagnose)=>{
    const page=claims[0].page_index;
    const first=calls.length<3;
    calls.push(page);
    const bad=first&&page!==2;
    diagnose?.([bad?{code:page===1?'location_mismatch':'scope_mismatch',uncertain:'edge'}:{confirmed:'word'}]);
    return [!bad];
  };
  const trial=await registry.dispatch('submit_verdict',base(ids));
  assert.equal(trial.error_code,'evidence_not_supported');
  assert.deepEqual(calls,[1,2,3]);
  const issues=trial.diagnostics as EvidenceVerificationResult[];
  assert.deepEqual(issues.map(i=>i.code),['location_mismatch','scope_mismatch']);
  assert.deepEqual(issues.map(i=>i.source_id),[ids[0],ids[2]]);
  assert.equal(state.verdict,undefined);
  const replacement=[add(0,[30,180,900,640]),ids[1],add(2,[30,160,840,680])];
  assert.equal((await registry.dispatch('submit_verdict',base(replacement))).error_code,'claim_revision_required');
  const revised=await registry.dispatch('submit_verdict',{...base(replacement),reason:'重新定位后核实各页均有标注。',
    review:{revision_reason:'重新取得完整文字与边缘范围。'}});
  assert.equal(revised.ok,true,JSON.stringify(revised));
  assert.deepEqual(calls,[1,2,3,1,3]);
  assert.equal(events.filter(e=>e.type==='evidence_disputed').length,2);
  assert.equal(events.filter(e=>e.type==='evidence_repair_verified').length,1);
  assert.equal(state.findings!.evidence.length,3);
  assert.equal(state.grounding.filter(g=>g.source_id===ids[1]&&g.supported).length,2);
});

test('another page cannot silently replace a disputed assertion',async()=>{
  const {deps,task,base}=setup();
  const {registry,state}=createReactTools(deps);
  const ids=task.materials.map(m=>state.evidence.addVision({facts:[{fact:word,state:'readable',bbox_2d:[5,10,950,800]}]},m)[0].id);
  deps.confirm=async()=>[false];
  const denied=await registry.dispatch('submit_verdict',base([ids[0]]));
  assert.equal(denied.error_code,'evidence_not_supported');
  deps.confirm=async()=>[true];
  const unrelated=await registry.dispatch('submit_verdict',{...base([ids[2]]),reason:'查看了另一张页面。',review:{revision_reason:'换页'}});
  assert.equal(unrelated.error_code,'claim_revision_required');
  assert.equal(state.verdict,undefined);
});
test('protocol, transport and budget failures are unverified, never an invented negative',async()=>{
  for(const code of ['model_timeout','agent_request_budget','model_json_invalid']){
    const {deps,task,base}=setup();
    const {registry,state}=createReactTools(deps);
    const ids=task.materials.map(m=>state.evidence.addVision({facts:[{fact:word,state:'readable',bbox_2d:[5,10,950,800]}]},m)[0].id);
    let calls=0;
    deps.confirm=async()=>{calls++;throw new AuditError(code,'offline');};
    const result=await registry.dispatch('submit_verdict',base(ids));
    assert.equal(result.error_code,code);
    const report=result.diagnostics as EvidenceVerificationResult[];
    assert.equal(calls,1);
    assert.deepEqual(report.map(r=>r.supported),[null,null,null]);
    assert.equal(report[0].code,code==='model_json_invalid'?'response_invalid':code==='model_timeout'?'transport_failure':'verification_incomplete');
    assert.equal(report[1].code,'verification_incomplete');
    assert.equal(state.grounding.length,0);
    assert.equal(state.verdict,undefined);
  }
});

test('rebind page observations across runs. Only identical verified operations and scopes can be reused',async()=>{
  const {deps,task,base,field,source,lookups}=setup();
  let checks=0;
  deps.confirm=async()=>{checks++;return [true];};
  const sample=async(question:string,quote_id:string,cold:boolean)=>{
    const {registry,state}=createReactTools(deps);
    if(!cold) state.evidence.addVision({facts:[{fact:'unrelated',state:'readable',bbox_2d:[5,5,15,15]}]},task.materials[2]);
    const result=await registry.dispatch('inspect_image_region',{...source(1),question});
    const id=state.evidence.index().at(-1)!.id;
    assert.equal(id,cold?'V1':'V2');
    const calculation=await registry.dispatch('check_text_and_id',{source_ids:[id],operation:'exact_equals',quote_id,metadata_field:field});
    assert.equal(calculation.passed,true,JSON.stringify(calculation));
    assert.deepEqual(state.checks[0].source_ids,[id]);
    const verdict=await registry.dispatch('submit_verdict',{...base([id]),evidence_refs:[{source_id:id,quote_id}]});
    assert.equal(verdict.ok,true,JSON.stringify(verdict));
    assert.equal(state.findings!.evidence[0].source_id,id);
    return {cached:!!result.reused,ops:lookups.slice(-3).map(r=>r.hit)};
  };
  const q=randomUUID();
  assert.deepEqual((await sample(q,'Q1',true)).ops,[false,false,false]);
  assert.deepEqual((await sample(q,'Q1',false)).ops,[true,true,true]);
  assert.deepEqual((await sample(q,'Q2',false)).ops,[true,false,false]);
  deps.artifactHash=sha256(randomUUID());
  assert.deepEqual((await sample(q,'Q2',false)).ops,[true,false,false]);
  assert.deepEqual((await sample(randomUUID(),'Q2',false)).ops,[false,false,false]);
  assert.equal(checks,4);
});
test('explicit reinspection cannot be certified from a different page or a missing comparison',async()=>{
  const {deps,source,field,base}=setup();
  const question=randomUUID();
  const observe=(page:number)=>({...source(page),question});
  const args=(id:string)=>({source_ids:[id],operation:'exact_equals',quote_id:'Q1',metadata_field:field});
  const first=createReactTools(deps);
  await first.registry.dispatch('inspect_image_region',observe(1));
  await first.registry.dispatch('check_text_and_id',args('V1'));
  const trace={evidence_index:first.state.evidence.index(),checks:first.state.checks};
  deps.refresh=refreshScope({committed:false,result:{trace}},['V1','C1']);
  const {registry,state}=createReactTools(deps);
  await registry.dispatch('inspect_image_region',observe(2));
  assert.equal((await registry.dispatch('submit_verdict',base(['V1']))).error_code,'recheck_incomplete');
  assert.equal(state.verdict,undefined);
  await registry.dispatch('inspect_image_region',observe(1));
  assert.equal((await registry.dispatch('submit_verdict',base(['V2']))).error_code,'recheck_incomplete');
  assert.equal((await registry.dispatch('check_text_and_id',args('V2'))).passed,true);
  const result=await registry.dispatch('submit_verdict',base(['V2']));
  assert.ok(result.ok,JSON.stringify(result));
});

test('a targeted crop refresh leaves other regions, OCR and untouched pages on the same document reusable',async()=>{
  const {deps,source}=setup();
  const q=randomUUID();
  const requests=[{...source(1),question:q,crop_bbox:[0,.05,.7,.8]},
    {...source(1),question:q,crop_bbox:[.2,.05,.9,.8]},{...source(1),question:q},{...source(2),question:q}];
  async function exercise(){
    const {registry,state}=createReactTools(deps);
    const hits:boolean[]=[];
    for(const r of requests){
      const detail=await registry.dispatch('inspect_image_region',r);
      assert.ok(detail.ok,JSON.stringify(detail));
      hits.push(!!detail.reused);
    }
    const ocr=await registry.dispatch('ocr_material',source(1));
    assert.ok(ocr.ok);
    hits.push(!!ocr.reused);
    return {hits,trace:{evidence_index:state.evidence.index(),checks:state.checks}};
  }
  const first=await exercise();
  assert.deepEqual(first.hits,[false,false,false,false,false]);
  const old={committed:false,result:first};
  deps.refresh=refreshScope(old,[first.trace.evidence_index[0].id]);
  assert.deepEqual((await exercise()).hits,[false,true,true,true,true]);
  deps.refresh=refreshScope(old,[first.trace.evidence_index.at(-1)!.id]);
  assert.deepEqual((await exercise()).hits,[true,true,true,true,false]);
  assert.throws(()=>refreshScope(old,[randomUUID()]),{code:'evidence_invalid'});
  assert.throws(()=>refreshScope({...old,committed:true},['V1']),{code:'revision_conflict'});
});

test('OCR updates bind to the right page and model without double billing on cache hits',async()=>{
  const {deps,source}=setup();
  async function read(i:number){
    const {registry,state}=createReactTools(deps);
    const r=await registry.dispatch('ocr_material',source(i));
    assert.equal(r.ok,true,JSON.stringify(r));
    assert.equal(state.evidence.index()[0].page_index,i);
    return r;
  }
  assert.ok((await read(1)).usage);
  assert.ok((await read(2)).usage);
  assert.equal((await read(1)).usage,undefined);
  deps.cfg.model={...deps.cfg.model,ocrTask:randomUUID()};
  assert.ok((await read(1)).usage);
  deps.materialCache=new MaterialCache(randomUUID(),randomUUID());
  assert.ok((await read(1)).usage);
});

test('single local observation inherits its registered box and replacement still requires page verification',async()=>{
  const {task,deps,base}=setup();
  const {registry,state}=createReactTools(deps);
  const add=(x:number)=>state.evidence.addVision({facts:[{fact:word,state:'readable',bbox_2d:[x,150,888,760]}]},task.materials[0])[0].id;
  const claim=(id:string)=>({...base([id]),claims:[{kind:'observed',subject:word,source_ids:[id]}]});
  const previous=add(10);
  let calls=0;
  deps.confirm=async()=>[++calls>1];
  const failed=await registry.dispatch('submit_verdict',claim(previous));
  assert.equal(failed.error_code,'evidence_not_supported',JSON.stringify(failed));
  const unrelated=state.evidence.addVision({facts:[{fact:word,state:'readable',bbox_2d:[5,810,900,900]}]},task.materials[0])[0].id;
  const moved=await registry.dispatch('submit_verdict',{...base([unrelated]),reason:'另一位置的读数',review:{revision_reason:'同页另一个区域'}});
  assert.equal(moved.error_code,'claim_revision_required');
  const id=add(30);
  assert.equal((await registry.dispatch('submit_verdict',claim(id))).error_code,'claim_revision_required');
  assert.equal(calls,1);
  const result=await registry.dispatch('submit_verdict',{...claim(id),review:{revision_reason:'重新定位原页上的同一处标记。'}});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(calls,2);
  assert.deepEqual(state.findings!.claims![0].bbox,state.evidence.image(id).bbox);
});
test('a revised description can be checked again on the same full pages without dropping sources',async()=>{
  const {task,deps,base}=setup();
  const {registry,state}=createReactTools(deps);
  const ids=task.materials.map(m=>state.evidence.addVision({facts:[
    {fact:'未见'+word,state:'absent',bbox_2d:[0,0,1000,1000]},
  ]},m)[0].id);
  const original={kind:'absent',extent:'material',subject:word,source_ids:ids};
  let calls=0;
  deps.confirm=async(_c,_i,rows)=>{calls++;return rows.map(()=>calls>ids.length);};
  const data={...base(ids),reason:'整份资料未见标记。',label:'reject'};
  const submit=(claims:object[],patch:object={})=>registry.dispatch('submit_verdict',{...data,claims,...patch});
  assert.equal((await submit([original])).error_code,'evidence_not_supported');
  const pages=ids.map(id=>({...original,extent:'page',subject:'该页未见'+word,source_ids:[id]}));
  const revision={reason:'各页分别核对，均未见标记。',review:{revision_reason:'只陈述每页可见范围。'}};
  assert.equal((await submit(pages)).error_code,'claim_revision_required');
  assert.equal((await submit(pages.slice(1),revision)).error_code,'claim_revision_required');
  assert.equal((await submit(pages,{...revision,evidence_refs:ids.map(source_id=>({source_id,quote_id:'Q2'}))})).error_code,'claim_revision_required');
  assert.equal((await submit(pages.map(c=>({...c,extent:'region',bbox:[0,0,.8,.8]})),revision)).error_code,'claim_revision_required');
  assert.equal((await submit(pages.map(c=>({...c,kind:'uncertain'})),revision)).error_code,'claim_revision_required');
  assert.equal(calls,ids.length);
  const fixed=await submit(pages,revision);
  assert.equal(fixed.accepted,true,JSON.stringify(fixed));
  assert.equal(calls,ids.length*2);
});
test('local shorthand cannot broaden absence or merge observations',async()=>{
  const {task,deps,base}=setup();
  const {registry,state}=createReactTools(deps);
  const ids=task.materials.slice(0,2).map(m=>state.evidence.addVision({facts:[{fact:word,state:'readable',bbox_2d:[5,10,950,800]}]},m)[0].id);
  for(const c of [{kind:'absent',source_ids:[ids[0]]},{kind:'observed',source_ids:ids}]){
    const result=await registry.dispatch('submit_verdict',{...base(ids),claims:[{...c,subject:word}]});
    assert.equal(result.error_code,'invalid_tool_arguments');
  }
  assert.equal(state.verdict,undefined);
});

test('literal repair offers live declaration paths without silently substituting one',async()=>{
  const {deps,task,field}=setup();
  const {registry,state}=createReactTools(deps);
  const source=state.evidence.addVision({facts:[{fact:word,state:'readable',bbox_2d:[40,200,810,630]}]},task.materials[0])[0].id;
  const target={quote_id:'Q1',source_ids:[source],operation:'exact_equals'};
  for(const value of [word,[word,randomUUID()]]){
    const bad=await registry.dispatch('check_text_and_id',{...target,expected:value});
    assert.equal(bad.error_code,'rule_parameter_unbound');
    assert.deepEqual((bad.issues as {field_path:string}[]).map(x=>x.field_path),
      Array.isArray(value)?['expected.0','expected.1']:['expected']);
    assert.deepEqual((bad.issues as {available_refs:string[]}[])[0].available_refs,[field]);
    assert.equal(state.checks.length,0);
  }
  const repaired=await registry.dispatch('check_text_and_id',{...target,metadata_field:field});
  assert.equal(repaired.passed,true);
  assert.deepEqual(state.checks[0].fields,[field]);
});

test('a disputed association does not invalidate a transcription or justify changing the decision by itself',async()=>{
  const {deps,task,base,events}=setup();
  let reviewed=0;
  deps.confirm=async(_c,_img,_claims,_s,_e,_i,_scope,diagnose)=>{
    const ok=++reviewed>1;
    diagnose?.([ok?{confirmed:word}:{code:'wrong_material',confirmed:word,uncertain:randomUUID()}]);
    return [ok];
  };
  const {registry,state}=createReactTools(deps);
  const id=state.evidence.addVision({facts:[{fact:word,state:'readable',bbox_2d:[40,200,810,630]}]},task.materials[0])[0].id;
  const failed=await registry.dispatch('submit_verdict',base([id]));
  assert.equal(failed.error_code,'evidence_not_supported');
  const [detail]=failed.diagnostics as EvidenceVerificationResult[];
  assert.equal(detail.confirmed,word);
  assert.equal(detail.supported,false);
  assert.equal(detail.action,'check_material');
  assert.ok((failed.repair as {fixes:{path:string}[]}).fixes.some(f=>f.path==='claims'));
  const revision={...base([id]),label:'ambiguous',reason:'资料所指的范围尚待核实。'};
  assert.equal((await registry.dispatch('submit_verdict',revision)).error_code,'claim_revision_required');
  assert.equal(reviewed,1);
  assert.equal(state.verdict,undefined);
  const result=await registry.dispatch('submit_verdict',{...revision,
    review:{revision_reason:'保留原文，撤回先前的归属判断。'}});
  assert.equal(result.ok,true,JSON.stringify(result).slice(0,220));
  assert.equal(reviewed,2);
  const trace=events.findLast(e=>e.type==='evidence_repair_attempted')!.output;
  assert.deepEqual(trace,{reconsidered:[id],revision:true,
    disputes:[{source:id,code:'wrong_material',confirmed:true,retained:true,changed_label:true}]});
});

test('scope repair stays in the same specialist session, keeps the original observations and rechecks the page once',async()=>{
  const {deps,task,base}=setup();
  const request=randomUUID();
  const t=new TaskContext(randomUUID(),request,[],new Date(task.review_date+'T06:00:00Z'));
  const readings=Array.from({length:4},()=>({key:randomUUID(),meaning:randomUUID(),
    citations:[{source:'message',quote:request}],rationale:randomUUID()}));
  t.update({intent:'audit',interpretations:readings});
  const selected=t.readings.slice(1).map(i=>i.ref);
  deps.handoff=forSpecialist(captureHandoff(t,'single',{supporting:selected},userLimits(request)),task,false);
  let calls=0;
  deps.confirm=async(_cfg,_image,claims)=>{calls++;return claims.map(()=>true);};
  const {registry,state}=createReactTools(deps);
  const id=state.evidence.addVision({facts:[{fact:word,state:'readable',bbox_2d:[40,200,810,630]}]},task.materials[0])[0].id;
  const partial=await registry.dispatch('submit_verdict',{...base([id]),review:{fact_refs:selected.slice(1)}});
  assert.equal(partial.error_code,'fact_reference_invalid');
  assert.equal(state.verdict,undefined);
  const [issue]=partial.issues as {field_path:string;available_refs:string[]}[];
  assert.equal(issue.field_path,'review.fact_refs');
  assert.deepEqual(issue.available_refs,[selected[0]]);
  assert.equal(calls,0);
  const retry=await registry.dispatch('submit_verdict',{...base([id]),review:{fact_refs:selected}});
  assert.equal(retry.ok,true);
  assert.equal(calls,1);
  assert.equal(state.evidence.index().length,1);
});

test('page admission coalesces sources and protects the parent without paying for an incomplete batch',async()=>{
  const {RunBudget}=await import('../src/agent/budget.ts');
  const {RequestPool}=await import('../src/agent/request-meter.ts');
  for(const credits of [1,2,3,4]){
    const {deps,task,base}=setup();
    const {registry,state}=createReactTools(deps);
    const ids=task.materials.flatMap(m=>[10,60].map(y=>state.evidence.addVision({
      facts:[{fact:word,state:'readable',bbox_2d:[5,y,950,y+30]}]},m)[0].id));
    let calls=0;
    const cfg={window:64000,output:4096,timeout:15000,maxTurns:8};
    const parent=new RunBudget({...cfg,reserveReview:true,pool:new RequestPool(credits,credits)});
    await parent.run(async()=>{
      const child=new RunBudget({...cfg,kind:'audit_react'});
      deps.confirm=async(_c,_i,claims)=>{
        assert.equal(claims.length,2);
        assert.ok(child.meter.retained>=3-calls);
        calls++;
        return claims.map(()=>true);
      };
      const result=await child.run(()=>registry.dispatch('submit_verdict',base(ids)));
      if(credits<4){
        assert.equal(result.error_code,'agent_request_budget');
        assert.ok((result.diagnostics as EvidenceVerificationResult[]).every(r=>r.supported===null));
        assert.equal(state.verdict,undefined);
        assert.equal(calls,0);
      }else{
        assert.equal(result.accepted,true);
        assert.equal(calls,3);
      }
      assert.equal(child.meter.retained,1);
    });
  }
});

test('page review receives only local observations while the final relationship still spans both originals',async()=>{
  const {deps,task,base}=setup();
  const {registry,state}=createReactTools(deps);
  const labels=[randomUUID(),randomUUID()];
  const ids=labels.map((fact,i)=>state.evidence.addVision({facts:[{fact,state:'readable',bbox_2d:[10,20,810,670]}]},task.materials[i])[0].id);
  const relationship=labels.join(' / ');
  const views:string[]=[];
  deps.confirm=async(_cfg,_img,rows,_sig,_events,_obs,view)=>{
    views.push(JSON.stringify([rows,view]));
    return rows.map(()=>true);
  };
  const claim={kind:'consistent',extent:'pages',pages:[1,2].map(i=>({material_id:task.materials[0].material_id,page_index:i})),
    source_ids:ids,subject:relationship};
  const submit=(claims:object[])=>registry.dispatch('submit_verdict',{...base(ids),claims});
  assert.equal((await submit([{...claim,source_ids:ids.slice(1)}])).error_code,'evidence_scope_mismatch');
  assert.equal((await submit([claim])).accepted,true);
  assert.equal(views.length,2);
  for(const [i,v] of views.entries()){
    assert.ok(v.includes(labels[i]));
    assert.ok(!v.includes(labels[1-i]),'another page was presented to the local reviewer');
  }
  assert.equal(state.findings!.claims![0].subject,relationship);
  assert.deepEqual(state.findings!.claims![0].covered,claim.pages);
});

test('a local failure cannot create a dispute about a different verified claim or force a fresh check of its page',async()=>{
  const {deps,task,base}=setup();
  const {registry,state}=createReactTools(deps);
  const ids=task.materials.slice(0,2).map(m=>state.evidence.addVision({facts:[
    {fact:randomUUID(),state:'readable',bbox_2d:[11,12,766,808]}]},m)[0].id);
  const claims=ids.map(id=>({kind:'attribution',extent:'page',subject:randomUUID(),source_ids:[id]}));
  const calls:string[]=[];
  deps.confirm=async(_cfg,_img,rows)=>rows.map(r=>{calls.push(r.fact);return calls.length!==2;});
  const submit=()=>registry.dispatch('submit_verdict',{...base(ids),claims});
  const failed=await submit();
  assert.equal(failed.error_code,'evidence_not_supported');
  assert.deepEqual((failed.repair as {obligations:{subject:string}[]}).obligations.map(x=>x.subject),[claims[1].subject]);
  assert.equal((await registry.dispatch('submit_verdict',{...base(ids),claims:claims.slice(0,1)})).error_code,'claim_revision_required');
  assert.equal((await submit()).accepted,true);
  assert.deepEqual(calls,[ids[0],ids[1],ids[1]].map(id=>state.evidence.image(id).fact));
});

test('compact citation errors have one actionable path and do not misdiagnose adjacent valid references',async()=>{
  const {deps,task}=setup();
  const {registry,state}=createReactTools(deps);
  const id=state.evidence.addVision({facts:[{fact:word,state:'readable',bbox_2d:[90,100,460,600]}]},task.materials[0])[0].id;
  const args={label:'pass',applicability:'applicable',reason:'核对完成',reason_code:'ok',evidence_refs:[id+'@Q1','???']};
  const direct=await registry.dispatch('submit_verdict',args);
  const pi=registry.rejectedByPi('submit_verdict',args);
  for(const result of [direct,pi!]){
    assert.equal(result.error_code,'invalid_tool_arguments');
    assert.deepEqual((result.issues as {field_path:string}[])?.map(i=>i.field_path),['evidence_refs.1']);
    assert.deepEqual((result.repair as {fixes:{path:string}[]}).fixes.map(i=>i.path),['evidence_refs.1']);
  }
  assert.equal(state.verdict,undefined);
});

test('targeted review refreshes old support once and keeps that new result during correction of a different page',async()=>{
  const {deps,source,task,base}=setup();
  const first=createReactTools(deps);
  const question=randomUUID();
  const observe=(page:number)=>({...source(page),question});
  await first.registry.dispatch('inspect_image_region',observe(1));
  assert.ok((await first.registry.dispatch('submit_verdict',base(['V1']))).accepted);
  const trace={evidence_index:first.state.evidence.index(),checks:first.state.checks};
  deps.refresh=refreshScope({committed:false,result:{trace}},['V1']);
  const {registry}=createReactTools(deps);
  const calls:number[]=[];
  deps.confirm=async(_cfg,_img,rows)=>rows.map(r=>{calls.push(r.page_index);return calls.length!==2;});
  await registry.dispatch('ocr_material',source(1));
  assert.equal((await registry.dispatch('submit_verdict',base(['O1']))).error_code,'recheck_incomplete');
  for(const m of task.materials.slice(0,2)) await registry.dispatch('inspect_image_region',observe(m.page_index));
  const submit=()=>registry.dispatch('submit_verdict',base(['V1','V2']));
  assert.equal((await submit()).error_code,'evidence_not_supported');
  assert.equal((await submit()).accepted,true);
  assert.deepEqual(calls,[1,2,2]);
});
