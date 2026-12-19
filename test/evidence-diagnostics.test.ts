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
