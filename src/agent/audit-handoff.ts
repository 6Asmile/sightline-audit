import {sha256, type Task} from '../protocol.ts';
import {attachmentRef, type TaskContext} from './task-context.ts';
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
  const state=task.snapshot();
  const declarations=task.declared.map(({ref,key,spans,raw,unit,original_unit,replaces})=>
    ({ref,key,spans,raw,unit,original_unit,replaces}));
  return structuredClone({
    issue:state.issues.find(i=>i.id===issue)!,
    requests:task.messages, ...task.objective, revision:state.revision, intent:task.intent,
    constraints:limits, date_source:state.date_source, declarations,
    interpretations:task.readings, hypotheses:task.hypotheses.filter(h=>h.status!=='discarded'),
    observations:state.observations, available:state.attachments, retired:state.retired_files,
    selection:choice, questions:task.unresolved,
  });
}
export type TaskHandoff=ReturnType<typeof captureHandoff>;
export type AuditHandoff=TaskHandoff & {
  materials:{id:string; page:number; role:string; origin:'catalog'|'selection'; ref?:string}[];
  role_differences?:{id:string;page:number;selected:string;alternatives:string[]}[];
  prior?:{questions:string[]; uncovered:string[]};
};

export function forSpecialist(snapshot:TaskHandoff, task:Task, catalog:boolean, prior?:AuditHandoff['prior']):AuditHandoff {
  const materials=task.materials.map(m=>({id:m.material_id,page:m.page_index,role:m.role,
    origin:catalog?'catalog' as const:'selection' as const,...(!catalog&&{ref:attachmentRef(m.material_id)})}));
  const relevant=(file?:string,page?:number)=>!file||materials.some(m=>m.id===file&&(!page||m.page===page));
  const observations=snapshot.observations.filter(o=>relevant(String(o.file),Number(o.page)));
  const refs=new Set(observations.map(o=>o.observation));
  const interpretations=snapshot.interpretations.filter(r=>relevant(r.file,r.page)&&
    !r.observation_refs?.some(ref=>!refs.has(ref)));
  const role_differences=materials.flatMap(m=>{
    const alternatives=interpretations.filter(r=>r.file===m.id&&(!r.page||r.page===m.page)&&r.role&&r.role!==m.role).map(r=>r.ref);
    return alternatives.length?[{id:m.id,page:m.page,selected:m.role,alternatives}]:[];
  });
  return {...snapshot,materials,prior,observations,interpretations,role_differences};
}

/** First request and post-compaction view. Full source spans remain accessible with inspect_task_context. */
export function specialistView(h:AuditHandoff) {
  const {issue,revision,goal,requested_scope,constraints,selection,materials,prior,questions,date_source}=h;
  return {issue,revision,goal,requested_scope,constraints,selection,materials,prior,questions,date_source,
    requests:h.requests.map((text,index)=>({index,text:text.slice(0,1200),more:text.length>1200})),
    declarations:h.declarations.map(({ref,key,spans,original_unit})=>({ref,key,original_unit,
      origin:spans[0].source,excerpt:spans[0].quote.slice(0,140),parts:spans.length})),
    interpretations:h.interpretations.map(({ref,key,meaning,rationale,spans,file,page,role,observation_refs,related_files,uncertain})=>
      ({ref,key,meaning,rationale,quotes:spans.map(s=>s.quote.slice(0,160)),origins:spans.map(s=>s.source),
        observation_refs,related_files,uncertain,file,page,role})),
    ...(h.role_differences?.length&&{role_differences:h.role_differences}),
    observations:h.observations.slice(-12),hypotheses:h.hypotheses,
    available_count:h.available.length,unselected:h.available.filter(a=>!materials.some(m=>m.ref===a.ref)).map(a=>a.ref)};
}

// Exclude narration, hypotheses and search order from result identity. A changed task, selection
// or verified observation can be rechecked. Rewording an explanation cannot buy another run.
export function handoffKey(h?:TaskHandoff) {
  return h && sha256(JSON.stringify([h.issue,h.constraints,h.observations.map(o=>o.observation).sort()]));
}
