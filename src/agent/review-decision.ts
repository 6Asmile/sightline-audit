import {estimateAction} from './action-cost.ts';
import type {TaskContext} from './task-context.ts';
import {branchBlockers,proposalView} from './draft-branch.ts';
import type {DependencyRecord} from './audit-dependencies.ts';
import type {RunBudget} from './budget.ts';
import {strictOutput} from './output-contract.ts';

export function canDraft(t:TaskContext,issue:string) {
  const local=t.forIssue(issue);
  return local.intent!=='consult'&&!strictOutput(local.outputs.get(issue));
}
export function restrictEffect(task:TaskContext,effect:string,issue='single',draftOnly=false) {
  if(effect==='read'||effect==='attachment') return false;
  const view=task.forIssue(issue);
  return !canDraft(view,issue)||view.intent==='preview'&&!draftOnly;
}
// A persisted draft fulfils a preview. Permission to register it is a separate
// question. Derive this view from current objects; never persist a second ledger.
const needsInput=(issue:TaskContext)=>!!(issue.gap?.user_required||
  issue.clarification&&!issue.gap?.can_investigate||issue.unresolved.length);
export function deliveryView(task:TaskContext, evidence:{
  current:(id:string,issue:string)=>boolean;
  receipt:(id:string)=>boolean;
  excerpt?:(issue:string)=>boolean;
  answered?:(issue:string)=>boolean;
}) {
  const items=task.issues.map(({id})=>{
    const local=task.forIssue(id),draft=task.drafts.get(id),receipt=task.committed.get(id);
    const intent=local.intent;
    const current=!!draft&&draft.current!==false&&!draft.supplement&&evidence.current(String(draft.id),id);
    const blocked=needsInput(local);
    const exact=strictOutput(task.outputs.get(id));
    const ready=current&&!branchBlockers(task,id,local).length;
    const saved=intent==='preview'&&!exact&&ready&&!blocked;
    const done=receipt&&evidence.receipt(receipt)?'registered':
      saved?'draft_saved':exact&&evidence.excerpt?.(id)?'excerpt':
      intent==='consult'&&!exact&&!blocked&&evidence.answered?.(id)?'answered':undefined;
    const status=done??(blocked?'needs_input':exact?'needs_excerpt':
      intent==='preview'||intent==='audit'?
        draft?.supplement?'pending_update':ready?'needs_commit':draft?'needs_review':'needs_draft':ready&&!intent?'draft_available':'open');
    return {id,intent,status,current,done:!!done,blocked};
  });
  const pending=items.filter(i=>!i.done);
  return {items,pending,completed:!pending.length};
}
export type DeliveryView=ReturnType<typeof deliveryView>;
type Barriers={
  missing:boolean; denied:boolean; changing:boolean; pending:boolean; binding?:string; supplement:boolean;
  canRetain:boolean; confirmation:boolean; delivered:boolean;
};
// An offer is scoped to a model decision, not a permission. It is rebuilt for
// the tool and again inside the locked transaction. A still-pending proposal
// can only be abandoned with an explicit reason.
export function submissionState(t:TaskContext,issue:string,graph:DependencyRecord|undefined,current:boolean,
  gates:Barriers,delivery:DeliveryView,meter?:ReturnType<RunBudget['snapshot']>) {
  const local=t.forIssue(issue);
  const decision=reviewContext(t,issue,graph,current,!gates.denied,meter);
  const blockers=decision?.blockers??['unavailable'];
  if(gates.missing) blockers.push('missing_values');
  if(gates.pending) blockers.push('approval_pending');
  if(gates.changing) blockers.push('changing');
  if(gates.binding) blockers.push(gates.binding);
  if(gates.supplement) blockers.push('pending_update');
  const retainable=!gates.denied&&!!blockers.length&&gates.canRetain&&blockers.every(b=>gates.supplement?
    (['outdated','pending_update'].includes(b)||b==='restricted'&&local.intent==='preview'):b==='review_open');
  const state=t.committed.has(issue)?'completed':gates.denied?'revoked':!canDraft(t,issue)?'read_only':
    local.intent==='preview'?'preview':retainable?'retain_with_reason':
    blockers.includes('disputed')||blockers.includes('missing_values')?'needs_evidence':
    blockers.length?current?'revise':'outdated':!gates.delivered?'review':gates.confirmation?'confirmation':'request';
  const saved=delivery.items.some(item=>item.id===issue&&item.status==='draft_saved');
  return {...decision,blockers:saved?[]:blockers,can_retain:retainable,authorization:saved?'preview':state,
    completed:delivery.items.filter(i=>i.done).map(i=>i.id),remaining:delivery.pending.map(i=>i.id),
    delivered:gates.delivered,intent:local.intent,approval:!saved&&gates.confirmation&&!gates.denied,
    eligible_for_submit_check:!saved&&!blockers.length&&gates.delivered};
}

export function reviewContext(t:TaskContext,issue:string,graph:DependencyRecord|undefined,current:boolean,
  available:boolean,meter?:ReturnType<RunBudget['snapshot']>) {
  const d=t.drafts.get(issue);
  if(!d) return;
  const local=t.forIssue(issue);
  const review=proposalView(t.explorations.get(issue));
  const blockers=[
    ...(!current?['outdated']:[]),...branchBlockers(t,issue,local),
    ...(!available||!canDraft(t,issue)||local.intent==='preview'?['restricted']:[]),
    ...(t.committed.has(issue)?['completed']:[]),
    ...(needsInput(local)?['clarification']:[]),
  ];
  const uncovered=(d.uncovered as {unobserved?:string[]}|undefined)?.unobserved?.length??0;
  const pages=local.snapshot().attachments.reduce((sum,f)=>sum+(f.pages??1),0);
  const work={pages,uncovered,review:review?.recheck.length??0,cached:Math.max(0,pages-uncovered),stable:current};
  const estimates=meter&&Object.fromEntries((['inspect','search','read','visual','ocr','verify','incremental','audit','commit'] as const)
    .map(action=>[action,estimateAction(action,work,meter).requests]));
  return {issue,draft:d.id,revision:d.revision,request_refs:t.requestRefs,scope:local.objective.requested_scope,estimated_requests:estimates,
    support:graph?.nodes.find(n=>n.id==='draft')?.parents,
    verified:d.calculations,missing:d.missing,questions:d.questions,conflicts:d.conflicts,unconfirmed:d.unused,
    proposal:review,blockers,requests_left:meter?.requests.remaining};
}
