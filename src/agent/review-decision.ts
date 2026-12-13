import {estimateAction} from './action-cost.ts';
import type {TaskContext} from './task-context.ts';
import {proposalView} from './draft-branch.ts';
import type {DependencyRecord} from './audit-dependencies.ts';
import type {RunBudget} from './budget.ts';
import {strictOutput} from './output-contract.ts';

export function canDraft(t:TaskContext,issue:string) {
  const local=t.forIssue(issue);
  return !local.readOnly.has(issue)&&local.intent!=='consult'&&!strictOutput(local.outputs.get(issue));
}
export function restrictEffect(task:TaskContext,effect:string,issue='single',draftOnly=false) {
  if(effect==='read'||effect==='attachment') return false;
  const view=task.forIssue(issue);
  return !canDraft(view,issue)||view.intent==='preview'&&!draftOnly;
}
export function reviewContext(t:TaskContext,issue:string,graph:DependencyRecord|undefined,current:boolean,
  available:boolean,meter?:ReturnType<RunBudget['snapshot']>) {
  const d=t.drafts.get(issue);
  if(!d) return;
  const local=t.forIssue(issue);
  const review=proposalView(t.explorations.get(issue));
  const blockers=[
    ...(!current?['outdated']:[]),...(d.disputed?['disputed']:[]),...(review?[review.blocked?'evidence_conflict':'review_open']:[]),
    ...(!available||!canDraft(t,issue)||local.intent==='preview'?['restricted']:[]),
    ...(t.committed.has(issue)?['completed']:[]),...(local.hypotheses.some(h=>h.status==='conflict')?['conflict']:[]),
    ...(local.gap?.user_required?['clarification']:[]),
  ];
  const uncovered=(d.uncovered as {unobserved?:string[]}|undefined)?.unobserved?.length??0;
  const pages=local.snapshot().attachments.reduce((sum,f)=>sum+(f.pages??1),0);
  const work={pages,uncovered,review:review?.recheck.length??0,cached:Math.max(0,pages-uncovered),stable:current};
  const estimates=meter&&Object.fromEntries((['inspect','search','read','visual','ocr','verify','incremental','audit','commit'] as const)
    .map(action=>[action,estimateAction(action,work,meter).requests]));
  return {issue,draft:d.id,revision:d.revision,request_refs:t.requestRefs,scope:local.objective.requested_scope,estimated_requests:estimates,
    completed:[...t.committed.keys()],remaining:t.issues.filter(i=>!t.committed.has(i.id)).map(i=>i.id),
    support:graph?.nodes.find(n=>n.id==='draft')?.parents,
    verified:d.calculations,missing:d.missing,questions:d.questions,conflicts:d.conflicts,unconfirmed:d.unused,
    proposal:review,blockers,eligible_for_submit_check:!blockers.length,requests_left:meter?.requests.remaining};
}
