import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {AuditEvidenceRegistry,type ImageSource} from '../src/audit-evidence-registry.ts';
import {coverageGaps,validateClaims,type EvidenceClaim} from '../src/agent/evidence-scope.ts';
import {config} from '../src/config.ts';
import type {Task} from '../src/protocol.ts';
import {createReactTools} from '../src/react-tools.ts';
import {TaskContext} from '../src/agent/task-context.ts';
import {captureHandoff,forSpecialist} from '../src/agent/audit-handoff.ts';
import {userLimits} from '../src/chat-intent.ts';

function independent() {
  const [first,other]=[randomUUID(),randomUUID()];
  const task:Task={audit_unit_id:randomUUID(),sample_id:randomUUID(),rule_id:randomUUID(),rule_version:'1',metadata:{},
    review_date:'2025-07-04',materials:[first,first,other].map((id,i)=>({material_id:id,page_index:i===1?2:1,
      role:i===2?'product_photos':'certificate_pages',relative_path:'chat:'+id,media_type:'application/pdf'}))};
  const subject='观众席位置',registry=new AuditEvidenceRegistry(task,[subject]);
  function add(index:number,state:ImageSource['state'],crop?:number[]) {
    return registry.addVision({facts:[{fact:'展厅东侧',bbox_2d:[120,100,230,180],state}]},task.materials[index],undefined,crop)[0];
  }
  const claim=(kind:EvidenceClaim['kind'],extent:EvidenceClaim['extent'],rows:ImageSource[],extra?:Partial<EvidenceClaim>)=>
    ({kind,extent,subject,source_ids:rows.map(s=>s.id),...extra});
  return {task,first,add,claim};
}
const mismatch={code:'evidence_scope_mismatch'};
test('the same observation cropped and page-wide has separate provenance and can prove different scopes',()=>{
  const {task,add,claim}=independent();
  const crop=[0,0,.35,.4],partial=add(0,'absent',crop),page=add(0,'absent');
  assert.notEqual(partial.id,page.id);
  assert.throws(()=>validateClaims(task,[partial],[]),mismatch);
  assert.throws(()=>validateClaims(task,[partial],[claim('absent','page',[partial])]),mismatch);
  assert.throws(()=>validateClaims(task,[partial],[claim('absent','region',[partial],{bbox:[0,0,.9,.5]})]),mismatch);
  assert.equal(validateClaims(task,[partial],[claim('absent','region',[partial],{bbox:crop})])[0].covered.length,1);
  validateClaims(task,[page],[claim('absent','page',[page])]);
  for(const state of ['unreadable','occluded'] as const) {
    const uncertain=add(1,state);
    assert.throws(()=>validateClaims(task,[uncertain],[claim('absent','page',[uncertain])]),mismatch);
    validateClaims(task,[uncertain],[claim('uncertain','page',[uncertain])]);
  }
});
test('material, role and multi-page statements need matching pages, actual visibility and cited sources',()=>{
  const {task,add,claim,first}=independent();
  const a=add(0,'readable'),b=add(1,'readable'),c=add(2,'readable');
  const both=claim('consistent','material',[a,b]);
  assert.throws(()=>validateClaims(task,[a],[claim('consistent','material',[a])]),mismatch);
  assert.throws(()=>validateClaims(task,[a],[both]),mismatch);
  const valid=validateClaims(task,[a,b],[both,claim('consistent','role',[a,b],{role:a.role})]);
  assert.deepEqual(valid[0].covered.map(p=>p.page_index),[1,2]);
  assert.throws(()=>validateClaims(task,[a,b],[claim('consistent','all',[a,b])]),mismatch);
  assert.throws(()=>validateClaims(task,[a,b],[claim('consistent','pages',[a,b],{pages:[a,b,{material_id:first,page_index:3}]})]),mismatch);
  validateClaims(task,[a,b,c],[claim('consistent','all',[a,b,c])]);
  const missing=add(1,'absent');
  validateClaims(task,[a,missing],[claim('exclusive','material',[a,missing])]);
  const ctx=new TaskContext(randomUUID(),'请核对整份材料。',[{id:first,name:'票据',size:20,media_type:'application/pdf',pages:3}],
    new Date(task.review_date+'T00:00:00Z'));
  const snapshot=captureHandoff(ctx,'single',{},userLimits(''));
  const h=forSpecialist(snapshot,task,false);
  assert.equal(h.effective_date,task.review_date);
  assert.throws(()=>forSpecialist(snapshot,{...task,review_date:'2034-05-12'},false),{code:'handoff_inconsistent'});
  assert.throws(()=>validateClaims(task,[a,b],[both],h),mismatch);
});
test('a transcription cannot prove attribution to an object on its own',()=>{
  const {task,add,claim}=independent();
  const visible=add(0,'readable'),text={...visible,id:'O1',kind:'ocr' as const};
  assert.throws(()=>validateClaims(task,[text],[claim('attribution','page',[text])]),mismatch);
  validateClaims(task,[text,visible],[claim('attribution','page',[text,visible])]);
  const claims=[claim('observed','page',[text]),claim('absent','page',[text])];
  assert.throws(()=>validateClaims(task,[text],claims),mismatch);
  const gaps=coverageGaps(task,[text],claims);
  assert.deepEqual(gaps.map(g=>g.claim),[1]);
  assert.equal(gaps[0].observed[0].kind,'ocr');
});

test('a scope error is repairable in the same registry before the original page check, without changing the public verdict',async()=>{
  const {task}=independent(),crop=[0,0,.4,.4];
  const rule={rule_id:task.rule_id,version:'1',title:'展厅说明',rule_text:'核对展厅东侧能否看到座次说明。'};
  let verified=0;
  const {registry,state}=createReactTools({cfg:config({}),task,visualRequired:true,
    policy:{rule,ruleSourceSha:'',general:'',supplement:'',executor:'pi-agent-2',models:{vision:'',ocr:'',ocrTask:''}},
    base:()=>({audit_unit_id:task.audit_unit_id,rule_id:task.rule_id,rule_version:'1',trace_id:'local',artifact_version:'local',latency_ms:1,cost_units:null}),
    image:async()=>({type:'image',mimeType:'image/png',data:'local'}),
    confirm:async(_cfg,_img,_e,_signal,_events,_states,scopes)=>{
      verified++;assert.deepEqual(scopes?.[0].observed_region,crop);
      assert.equal(scopes?.[0].scopes[0].extent,'region');return [true];
    }});
  const [s,foreign]=[0,1].map(i=>state.evidence.addVision({facts:[{fact:'未见座次说明',state:'absent',bbox_2d:[0,0,400,400]}]},task.materials[i],undefined,crop)[0]);
  const base={label:'ambiguous',applicability:'applicable',reason_code:'more_views',reason:'需要查看展厅另一侧。',
    evidence_refs:[{source_id:s.id,quote_id:'Q1'}]};
  const claim={kind:'absent',extent:'region',subject:'座次说明',source_ids:[s.id],bbox:crop};
  assert.equal((await registry.dispatch('analyze_image_geometry',{mode:'spatial_relation',relation:'left_of',
    source_ids:[s.id,foreign.id]})).error_code,'geometry_page_mismatch');
  assert.equal((await registry.dispatch('submit_verdict',base)).error_code,'evidence_scope_mismatch');
  assert.equal((await registry.dispatch('submit_verdict',{...base,review:{fact_refs:['invented']}})).error_code,'fact_reference_invalid');
  assert.equal(verified,0);
  const result=await registry.dispatch('submit_verdict',{...base,claims:[claim],review:{examined:'东侧',questions:['另一侧需要核验吗？']}});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(verified,1);
  assert.equal(state.findings?.note.examined,'东侧');
  assert.equal(state.findings?.claims?.[0].covered[0].material_id,s.material_id);
  assert.deepEqual(Object.keys(state.verdict!).sort(),['applicability','evidence','label','reason','reason_code']);
  assert.ok(!('observed_region' in state.verdict!.evidence[0]));
});
