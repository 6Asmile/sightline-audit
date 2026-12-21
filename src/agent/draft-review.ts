import {assertDeclarationUnit} from './quantity.ts';
import {AuditError} from '../config.ts';
import {selectedReadings,type AuditHandoff} from './audit-handoff.ts';
import {problem,ValidationError} from './tool-problems.ts';
import type {AuditDraft} from './audit-draft.ts';
import type {EvidenceRef} from '../audit-evidence-registry.ts';
import {sha256,type Task} from '../protocol.ts';
import type {VerifiedClaim} from './evidence-scope.ts';
import {canonicalJson} from '../react-tool-registry.ts';

// Self-report and machine-observed references are separate. Neither can authorize a submission.
export type ReviewNote={
  revision_reason?:string;
  examined?:string;
  fact_refs?:string[];
  questions?:string[];
  conflicts?:string[];
};
export type Findings={check_withdrawals?:import('./check-withdrawal.ts').WithdrawalProof[];comparisons?:import('./comparison-links.ts').LinkedComparison[];range_withdrawals?:import('./range-repairs.ts').Withdrawal[];note:ReviewNote; evidence:EvidenceRef[]; claims?:VerifiedClaim[]};
export function noteReferences(h?:AuditHandoff) {
  return new Set([...(h?.declarations??[]),...(h?.interpretations??[])].map(item=>item.ref));
}
export function checkNote(h:AuditHandoff|undefined,note:ReviewNote) {
  const valid=noteReferences(h);
  const issues=(note.fact_refs??[]).flatMap((ref,i)=>valid.has(ref)?[]:[
    problem('fact_reference_invalid','review.fact_refs.'+i,undefined,[...valid])]);
  const missing=h?selectedReadings(h).filter(ref=>!note.fact_refs?.includes(ref)):[];
  if(missing.length) issues.push(problem('scope_incomplete','review.fact_refs',undefined,missing));
  if(issues.length) throw new ValidationError('请只引用当前声明或材料解释，并核对选中的解释。',issues,'fact_reference_invalid');
}

type Previous={id:string;revision:number;rule:string;version:string;examined?:string;citations:number;pages:string[]};
type Revision=Previous & {digest:string};
// Persist the measurement and references, never a second copy of user messages.
export function measures(h:AuditHandoff){
  return h.declarations.flatMap(({ref,key,value,unit,original_unit,quantity,replaces,spans})=>quantity?[{
    ref,key,value,unit,original_unit,quantity,replaces,
    sources:spans.map(({source,quote,offset})=>({source,offset,digest:sha256(quote)})),
  }]:[]);
}
export function verifyMeasures(task:Task,review?:DraftReview) {
  if(!review?.measurements) return;
  const seen=new Set<string>();
  for(const f of review.measurements) {
    assertDeclarationUnit(f);
    const actual=f.key.split('.').reduce<unknown>((v,k)=>v&&typeof v==='object'&&Object.hasOwn(v,k)?
      (v as Record<string,unknown>)[k]:undefined,task.metadata);
    if(!review.facts.received.includes(f.ref)||seen.has(f.key)||!f.sources.length||actual!==f.value)
      throw new AuditError('handoff_inconsistent','申报量值与草稿记录不一致。');
    seen.add(f.key);
  }
}
export type DraftReview={
  measurements?:ReturnType<typeof measures>;
  dependencies?:import('./audit-dependencies.ts').DependencyRecord;
  date_source?:string;
  goal:string; scope:string; examined?:string; title:string; rule:string; version:string;
  facts:{received:string[]; computed:string[]; mentioned:string[]; unused:string[]; missing_fields:string[]; catalog_keys:string[]};
  materials:{id:string;page:number;role:string;observed:string[];cited:string[]}[];
  role_differences?:AuditHandoff['role_differences'];
  coverage?:{uncited:string[];unobserved:string[];unconfirmed:string[];newly_computed:string[];remaining_questions:string[]};
  unselected:string[];
  clauses:EvidenceRef[]; claims:VerifiedClaim[];
  questions:string[]; conflicts:string[]; hypotheses:string[];
  previous?:Previous; attempts:Revision[];
  changes?:ReturnType<typeof inputChanges>;
  calculations?:ReturnType<typeof calculations>;
  range_withdrawals?:Findings['range_withdrawals'];
  check_withdrawals?:Findings['check_withdrawals'];
  comparisons?:Findings['comparisons'];
};

function priorRevision(draft:AuditDraft):Revision {
  const {result:{prediction:p},saved,revision,id}=draft;
  return {revision,id,rule:p.rule_id,version:p.rule_version,examined:saved.review?.examined,
    citations:p.evidence.length,pages:[...new Set(p.evidence.map(e=>e.material_id+':'+e.page_index))],
    digest:saved.contextDigest??''};
}

// Compare actual inputs, not the wording of the model's selection note.
export function checkProgress(previous:AuditDraft|undefined,digest:string|undefined) {
  if(!previous||!digest) return;
  const tried=previous.saved.review?.attempts;
  if(!tried?.some(r=>r.digest===digest)) return;
  const history=[...tried,priorRevision(previous)].map(r=>r.rule+'@'+r.version+' · '+r.revision);
  throw new AuditError('draft_unchanged','相同材料与事实已核验过。历次草稿 '+history.join('、')+
    '。当前草稿 '+previous.id+'。可核对已有发现，补充新证据或说明尚缺的信息。');
}

export function reviewForModel(review:DraftReview,ref:(id:string)=>string=id=>id) {
  const {attempts,dependencies,measurements,...data}=review;
  return {...data,materials:data.materials.map(m=>({...m,cited:m.cited.map(ref)})),
    clauses:data.clauses.map(c=>({...c,source_id:ref(c.source_id)})),
    calculations:data.calculations?.map(c=>({...c,id:ref(c.id)})),...measurements?.length&&{measures:measurements.map(({ref,key,value,unit,original_unit})=>({ref,key,value,unit,original_unit}))},history:attempts.map(({revision,rule,version})=>({revision,rule,version}))};
}

// Only send open issues and surviving declaration ids. No cross-rule judgment or proof bindings.
export function carryForward(previous:AuditDraft|undefined,h:AuditHandoff) {
  const review=previous?.saved.review;
  if(!review) return;
  const active=new Set(h.declarations.map(f=>f.ref));
  return {questions:review.questions.filter(q=>!/\b[QOVC]\d+\b/u.test(q)).slice(0,6),
    uncovered:review.facts.unused.filter(ref=>active.has(ref))};
}

// Compare the actual input pages and their roles. Reordering, narration and
// new trace IDs do not turn a material correction into a change of rule.
function inputChanges(before:Task,after:Task) {
  const pages=(task:Task)=>new Map(task.materials.map(m=>[JSON.stringify([m.material_id,m.page_index]),m.role]));
  const a=pages(before),b=pages(after);
  return {
    rule:before.rule_id!==after.rule_id,version:before.rule_version!==after.rule_version,
    date:before.review_date!==after.review_date,
    declarations:revisionDigest(before.metadata)!==revisionDigest(after.metadata),
    pages:a.size!==b.size||[...a.keys()].some(id=>!b.has(id)),
    roles:[...a].some(([id,role])=>b.has(id)&&b.get(id)!==role),
  };
}

// The specialist owns the calculation. Carry its operands back to the reviewer
// without handing a subsequent specialist an earlier rule's evidence IDs.
function calculations(checks:AuditDraft['result']['trace']['checks']) {
  return checks.filter(c=>c.name==='check_unit_math'&&c.result.operands&&typeof c.result.passed==='boolean')
    .slice(-4).map(({id,quote_id,operation,result})=>{
      const {values,bounds,target,threshold}=result.operands as {values:unknown[];bounds:unknown[];target?:unknown;threshold?:unknown};
      return {id,quote_id,operation,passed:result.passed,target,threshold,bounds,
        values:values.slice(0,8),count:values.length,normalized_bounds:result.rational_bounds,
        normalized_values:Array.isArray(result.rational_values)?result.rational_values.slice(0,8):undefined};
    });
}

export function buildReview(h:AuditHandoff,task:Task,title:string,result:AuditDraft['result'],previous?:AuditDraft):DraftReview {
  const {trace}=result;
  const {note={},evidence=[]}=trace.fallback_used?{}:trace.findings??{};
  const checks=trace.fallback_used?[]:trace.checks.filter(c=>c.active&&c.result.ok);
  const computedNumbers=calculations(checks);
  const keys=new Set(checks.flatMap(c=>c.fields??[]));
  const received=h.declarations.map(d=>d.ref);
  const computed=h.declarations.filter(d=>[...keys].some(key=>key===d.key||
    key.startsWith(d.key+'.')||d.key.startsWith(key+'.'))).map(d=>d.ref);
  const mentioned=note.fact_refs??[];
  const index=trace.fallback_used?[]:trace.evidence_index;
  const materials=h.materials.map(m=>{
    const same=index.filter(e=>e.material_id===m.id&&e.page_index===m.page);
    const views:string[]=same.map(e=>e.observed_region?'region':e.kind);
    if(checks.some(c=>c.name==='analyze_image_geometry'&&same.some(e=>c.source_ids.includes(e.id)))) views.push('geometry');
    return {id:m.id,page:m.page,role:m.role,observed:[...new Set(views)],
      cited:same.filter(e=>evidence.some(row=>row.source_id===e.id)).map(e=>e.id)};
  });
  const coverage={
    uncited:materials.filter(m=>!m.cited.length).map(m=>m.id+':'+m.page),
    unobserved:materials.filter(m=>!m.observed.length).map(m=>m.id+':'+m.page),
    unconfirmed:received.filter(ref=>!computed.includes(ref)),
    newly_computed:computed.filter(ref=>!previous?.saved.review?.facts.computed.includes(ref)),
    remaining_questions:h.questions,
  };
  const attempts=previous?[...previous.saved.review?.attempts??[],priorRevision(previous)]:[];
  const previousStep=attempts.map(({digest,...step})=>step).at(-1);
  return {
    goal:h.goal||h.requests.at(-1)?.slice(0,360)||'',scope:h.requested_scope,examined:note.examined,
    title,rule:task.rule_id,version:task.rule_version,date_source:h.date_source,
    measurements:measures(h),
    facts:{received,computed,mentioned,unused:received.filter(f=>!computed.includes(f)&&!mentioned.includes(f)),
      missing_fields:[...new Set(checks.flatMap(c=>Array.isArray(c.result.missing)?c.result.missing.filter((k):k is string=>typeof k==='string'):[]))],
      catalog_keys:Object.keys(task.metadata).filter(k=>!h.declarations.some(f=>f.key.split('.')[0]===k))},
    materials,coverage,...(h.role_differences?.length&&{role_differences:h.role_differences}),
    unselected:h.available.filter(a=>!h.materials.some(m=>m.ref===a.ref)).map(a=>a.ref),clauses:evidence,
    claims:trace.fallback_used?[]:trace.findings?.claims??[],
    ...(!trace.fallback_used&&trace.findings?.comparisons?.length&&{comparisons:trace.findings.comparisons}),
    questions:[...new Set([...note.questions??[],...trace.audit_plan.filter(p=>p.status!=='done').map(p=>p.note||p.description)])],
    conflicts:note.conflicts??[],hypotheses:h.hypotheses.filter(x=>x.status!=='supported').map(x=>x.topic),
    previous:previousStep,attempts,
    ...(previous&&{changes:inputChanges(previous.saved.task,task)}),
    ...(computedNumbers.length&&{calculations:computedNumbers}),
    ...(!trace.fallback_used&&trace.findings?.check_withdrawals?.length&&{check_withdrawals:trace.findings.check_withdrawals}),
    ...(!trace.fallback_used&&trace.findings?.range_withdrawals?.length&&{range_withdrawals:trace.findings.range_withdrawals}),
  };
}

// Sort only unordered object keys. Array order can carry meaning.
export function revisionDigest(data:unknown) {
  return sha256(canonicalJson(data));
}
