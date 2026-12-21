import {assertDeclarationUnit} from './quantity.ts';
import {isDeepStrictEqual} from 'node:util';
import {AuditError} from '../config.ts';
import {sha256, type Task} from '../protocol.ts';
import {attachmentRef, type TaskContext} from './task-context.ts';
import {taskContract} from './task-contract.ts';
import type {userLimits} from '../chat-intent.ts';

export type Choice = {
  basis?:string;
  supporting?:string[];
  clauses?:number[];
  alternatives?:{ref:string; difference:string}[];
  open_question?:string;
};

/** A turn-local, read-only description. No grant, proposed verdict or evidence IDs from a previous run. */
export function captureHandoff(task:TaskContext, issue:string, choice:Choice, limits:ReturnType<typeof userLimits>) {
  task=task.forIssue(issue);
  const state=task.snapshot();
  const contract=taskContract(task,issue,limits);
  const source=(id:string)=>id==='message'?id:task.aliasOf(id);
  const declarations=task.declared.map(({ref,key,spans,raw,value,unit,original_unit,replaces,quantity})=>
    ({ref,key,spans:spans.map(s=>({...s,source:source(s.source)})),raw,value,unit,original_unit,replaces,...(quantity&&{quantity})}));
  const request_refs=task.requestRefs;
  // Resolve explicit references to earlier user turns and read declarations
  // without copying the conversation or unrelated attachments into the prompt.
  const cited=new Set(choice.supporting);
  const supporting_sources=state.sources.filter(s=>cited.has(s.ref)&&!request_refs.includes(s.ref)&&s.excerpt&&
    (s.kind==='message'||!limits.noFiles)).map(({ref,kind,excerpt,length})=>({ref,kind,excerpt,length}));
  return structuredClone({
    issue:state.issues.find(i=>i.id===issue)!,
    digests:contract.digests,output_format:contract.output_contract?.format,
    requests:task.messages,request_refs,...(supporting_sources.length&&{supporting_sources}),
    effective_date:state.review_date,source_refs:state.sources.map(s=>s.ref), ...task.objective, revision:state.revision, intent:task.intent,
    constraints:limits, date_source:source(state.date_source), declarations,
    interpretations:task.readings.map(r=>({...r,spans:r.spans.map(s=>({...s,source:source(s.source)}))})), hypotheses:task.hypotheses.filter(h=>h.status!=='discarded'),
    observations:state.observations, available:state.attachments, retired:state.retired_files,
    selection:choice, questions:task.unresolved,
  });
}
export type TaskHandoff=ReturnType<typeof captureHandoff>;
export type AuditHandoff=TaskHandoff & {
  materials:{id:string; page:number; role:string; origin:'catalog'|'selection'; ref?:string}[];
  role_differences?:{id:string;page:number;selected:string;alternatives:string[]}[];
  recheck?:{pages:[string,number][];operations:string[];regions:import('./incremental-verification.ts').ReviewRegion[]};
  prior?:{questions:string[]; uncovered:string[]};
};

/** Compare the actual typed values, including ordered arrays and the review date outside metadata. */
export function recordedFacts(handoff:TaskHandoff|undefined,task:Task) {
  return handoff?.declarations.flatMap(({ref,key,value})=>{
    let actual:unknown=task.metadata;
    if(key==='review_date') actual=task.review_date;
    else for(const k of key.split('.')) {
      if(!actual||typeof actual!=='object'||!Object.hasOwn(actual,k)) return [];
      actual=(actual as Record<string,unknown>)[k];
    }
    return isDeepStrictEqual(actual,value)?[[ref,key]]:[];
  });
}

export function forSpecialist(snapshot:TaskHandoff, task:Task, catalog:boolean, prior?:AuditHandoff['prior']):AuditHandoff {
  if(task.review_date&&(!catalog||snapshot.date_source!=='平台日期')&&snapshot.effective_date!==task.review_date)
    throw new AuditError('handoff_inconsistent','本次审核日期与任务记录不一致。');
  snapshot.declarations.forEach(assertDeclarationUnit);
  const received=new Set(recordedFacts(snapshot,task)?.map(([ref])=>ref));
  const missing=snapshot.declarations.filter(d=>!received.has(d.ref));
  if(missing.length) throw new AuditError('handoff_inconsistent',
    '这几项申报与当前审核内容不一致，请核对来源和值。'+missing.map(f=>f.ref).join('、'));
  const materials=task.materials.map(m=>({id:m.material_id,page:m.page_index,role:m.role,
    origin:catalog?'catalog' as const:'selection' as const,...(!catalog&&{ref:attachmentRef(m.material_id)})}));
  const relevant=(file?:string,page?:number)=>!file||materials.some(m=>m.id===file&&(!page||m.page===page));
  const observations=snapshot.observations.filter(o=>relevant(String(o.file),Number(o.page)));
  const refs=new Set(observations.map(o=>o.observation));
  // Related file IDs are references to available material, not a claim to have
  // inspected it. Export observations only for selected pages of this audit.
  const available=new Set(snapshot.available.map(a=>a.ref));
  const interpretations=snapshot.interpretations.filter(r=>relevant(r.file,r.page)&&
    !r.related_files?.some(id=>!available.has(attachmentRef(id)))&&
    !r.observation_refs?.some(ref=>!refs.has(ref)));
  const role_differences=materials.flatMap(m=>{
    const alternatives=interpretations.filter(r=>r.file===m.id&&(!r.page||r.page===m.page)&&r.role&&r.role!==m.role).map(r=>r.ref);
    return alternatives.length?[{id:m.id,page:m.page,selected:m.role,alternatives}]:[];
  });
  const date_source=catalog&&snapshot.date_source==='平台日期'?'商品记录':snapshot.date_source;
  const valid=new Set([...snapshot.source_refs,...refs,...interpretations.map(r=>r.ref),...snapshot.declarations.map(d=>d.ref)]);
  // A lookup may have relied on an unselected page. It remains in the
  // selection trace, but must not appear as a specialist's observation.
  const selection={...snapshot.selection,supporting:snapshot.selection.supporting?.filter(ref=>valid.has(ref))};
  const hypotheses=snapshot.hypotheses.filter(h=>h.refs.every(ref=>valid.has(ref)));
  return {...snapshot,date_source,materials,prior,observations,interpretations,role_differences,hypotheses,selection,
    effective_date:task.review_date};
}

/** First request and post-compaction view. Full source spans remain accessible with inspect_task_context. */
export function specialistView(h:AuditHandoff) {
  const {issue,revision,goal,requested_scope,constraints,selection,materials,prior,questions,date_source}=h;
  const dates=h.declarations.filter(f=>f.key!=='review_date'&&typeof f.value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(f.value))
    .map(f=>({metadata_field:f.key,ref:f.ref}));
  return {issue,revision,goal,requested_scope,constraints,selection,materials,prior,questions,date_source,review_date:h.effective_date,
    ...(dates.length&&{date_fields:dates}),
    scope_origin:'model_interpretation',output_format:h.output_format,recheck:h.recheck,
    request_refs:h.request_refs,...(h.supporting_sources&&{supporting_sources:h.supporting_sources}),
    requests:h.requests.map((text,index)=>({index,text:text.slice(0,1200),more:text.length>1200})),
    declarations:h.declarations.map(({ref,key,value,unit,spans,original_unit,replaces})=>({ref,key,value,unit,original_unit,replaces,
      origin:spans[0].source,excerpt:spans[0].quote.slice(0,140),parts:spans.length})),
    interpretations:h.interpretations.map(({ref,key,meaning,rationale,spans,file,page,role,observation_refs,observed_text,related_files,uncertain})=>
      ({ref,key,meaning,rationale,quotes:spans.map(s=>s.quote.slice(0,160)),origins:spans.map(s=>s.source),
        observation_refs,observed_text,related_files,uncertain,file,page,role})),
    ...(h.role_differences?.length&&{role_differences:h.role_differences}),
    observations:h.observations.slice(-12),hypotheses:h.hypotheses,
    available_count:h.available.length,unselected:h.available.filter(a=>!materials.some(m=>m.ref===a.ref)).map(a=>a.ref)};
}

// A model may keep many competing readings. Only the references it actually
// chose for this assignment need a disposition from the specialist.
export function selectedReadings(h:TaskHandoff) {
  const selected=new Set(h.selection.supporting);
  return h.interpretations.map(i=>i.ref).filter(ref=>selected.has(ref)).sort();
}

// Exclude narration, hypotheses and search order from result identity. A changed task, selection
// or verified observation can be rechecked. Rewording an explanation cannot buy another run.
export function handoffKey(h?:TaskHandoff,materials?:Task['materials']) {
  const observations=h?.observations.filter(o=>!materials||materials.some(m=>m.material_id===o.file&&m.page_index===o.page));
  if(!h) return;
  const selected=selectedReadings(h);
  return sha256(JSON.stringify([h.issue,h.constraints,h.declarations.map(d=>[d.ref,d.key,d.unit,d.quantity]),
    observations?.map(o=>o.observation).sort(),...(selected.length?[selected]:[])]));
}
