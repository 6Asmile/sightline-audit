import type {auditUnit} from '../audit.ts';
import {causeFor,problem} from './tool-problems.ts';
import {decisionText} from './decision-trace.ts';

// Failed work is not a draft. Keep the evidence coordinates and issue trail
// scoped to the original specialist, without exporting executable local ids.
export function incompleteReview({trace,prediction}:Awaited<ReturnType<typeof auditUnit>>) {
  const rows=trace.evidence_index;
  const page=(id:string)=>{
    const row=rows.find(o=>o.id===id);
    return row&&[row.material_id,row.page_index,row.bbox??row.observed_region];
  };
  const checks=trace.checks.filter(c=>c.active&&c.result.ok);
  const requests=trace.events.filter(e=>e.type==='registry_dispatch');
  const attempts=requests.filter(e=>!e.ok).slice(-6).map(e=>{
    const error=e.output as {problem?:{id:string};pending_id?:string}|undefined;
    return {tool:e.tool,code:e.code,object:error?.problem?.id,clause:(e.input as {quote_id?:string})?.quote_id};
  });
  const active=new Map<string,{problem_id?:string;tool?:string;category?:string;attempts?:number;code?:string}>();
  for(const event of trace.events) if(event.type==='repair_progress'){
    const problem=event.output as {id:string;problem_id?:string;code?:string;category?:string;attempts?:number}|undefined;
    if(!problem?.id) continue;
    if(event.code==='resolved'||event.code==='retired') active.delete(problem.id);
    else active.set(problem.id,{problem_id:problem.problem_id,tool:event.tool,category:problem.category,code:problem.code,attempts:problem.attempts});
  }
  const last=trace.events.findLast(e=>e.code==='agent_no_progress'&&e.type==='loop_guard_triggered');
  const unresolved=String((last?.output as {code?:string})?.code??attempts.at(-1)?.code??prediction.error_code);
  const guidance=problem(causeFor(unresolved),last?.tool??'audit');
  const successful=new Map(trace.grounding.map(row=>[row.source_id,row.supported]));
  return {
    state:'incomplete' as const,code:prediction.error_code,problem:unresolved,
    confirmed:rows.filter(r=>r.kind==='ocr'||successful.get(r.id)).slice(-6)
      .map(r=>({location:page(r.id),kind:r.kind,fact:decisionText(r.fact.slice(0,100))})),
    checked:checks.slice(-8).map(c=>({operation:c.operation??c.name,clause:c.quote_id,
      passed:c.result.passed,applicability:c.result.applicability,fields:c.fields,locations:c.source_ids.slice(0,4).map(page)})),
    unanswered:trace.audit_plan.filter(p=>p.status!=='done').slice(-4).map(p=>decisionText(p.description.slice(0,100))),
    disputed:rows.filter(r=>successful.get(r.id)===false).slice(-4).map(r=>page(r.id)),
    attempts,outstanding:[...active.values()].slice(-6),expected:guidance.expected,recovery:guidance.repair_options,
    reusable:{pages:[...new Set(rows.map(r=>r.material_id+':'+r.page_index))].slice(-10),
      computations:checks.filter(c=>c.binding&&c.result.passed!==null).slice(-6).map(c=>c.binding!.subject)},
    resume_requires:'核对新事实、更新材料、补查原来未读的来源或重新审视适用条款。',
  };
}
export type IncompleteReview=ReturnType<typeof incompleteReview>;
