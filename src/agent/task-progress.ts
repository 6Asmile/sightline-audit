import {excerptOptions,readingHints} from './output-contract.ts';
import {declarationConflicts} from './declaration-conflicts.ts';
import type {DeliveryView} from './review-decision.ts';
import {proposalView} from './draft-branch.ts';
import {sha256} from '../protocol.ts';
import type {RepairTracker,ProgressState} from './repair-tracker.ts';
import {attachmentRef,type TaskContext} from './task-context.ts';
import type {RuleBindings} from '../rule-directory.ts';
import type {userLimits} from '../chat-intent.ts';
import {compactWindow,decisionWindow} from './decision-budget.ts';
import type {RunBudget} from './budget.ts';
import type {AgentMessage} from '@earendil-works/pi-agent-core';

export type CompletionState={
  progress?:string; repairKey?:string; remainingWork?:string[]; planned?:boolean; intent?:'audit'|'preview'|'consult'; clarification?:string;
  refused:boolean; restricted:boolean; changing:boolean; completed:boolean;
  excerptMismatch?:boolean; receiptReady?:boolean; finishRequested?:boolean; checkpointable?:boolean; stalled?:boolean;
  readyToDecide?:boolean; missingPreview?:boolean; approvalMissing?:boolean; reviewGoal?:boolean; waiting?:boolean; reconsider?:boolean; draft:boolean; material:boolean; candidates:boolean; issue:boolean; error?:string;
};
export type CompletionCheck=(answer?:string)=>CompletionState;

// Leave room to inspect a saved draft, reopen its current rule and decide. No
// budget is added on resume and no tool is selected or executed by this check.
const reviewAllowance=3;
export function reviewBoundary(s:CompletionState,meter:ReturnType<RunBudget['snapshot']>) {
  if(s.changing) return;
  const available=Math.min(meter.remaining_turns??Infinity,meter.remaining_calls??Infinity,meter.requests.remaining??Infinity);
  // Older clients omit finish_task. Leave the next decision to Pi if there is
  // still room to perform it, including follow-ups after the audit itself.
  if(s.completed){
    if(s.receiptReady&&(s.finishRequested||available===0)) return 'receipt';
    if(!available&&s.intent==='preview'&&s.draft) return 'preview';
    return;
  }
  // The question is already part of the model's task edit. Never spend an
  // extra request trying to restate it after the final available decision.
  if(!available&&s.clarification&&!s.reconsider&&!s.waiting&&!s.refused) return 'clarification';
  if(s.intent!=='audit'||!s.draft||!s.stalled||!s.checkpointable||s.refused||s.restricted||s.clarification) return;
  if(available>0&&available<=reviewAllowance&&meter.remaining_ms>0&&
     (meter.remaining_tokens??Infinity)>=meter.reserved_continuation) return 'pause';
}

// A literal selection can be corrected once. Only model-declared audit intent
// can reopen unfinished work. Neither path infers intent from answer wording.
export function reviewOpportunity(s:CompletionState) {
  if(s.waiting||s.refused||s.completed||s.changing) return;
  if(s.reviewGoal&&!s.clarification&&s.material) return 'review_goal';
  if(s.approvalMissing&&!s.clarification&&s.material) return 'authorization';
  if(s.intent==='consult'&&s.excerptMismatch) return 'select_excerpt';
  if(s.missingPreview&&!s.clarification&&s.material) return 'prepare_draft';
  if(s.intent!=='audit'||(s.clarification&&!s.reconsider)||s.restricted) return;
  if(s.clarification&&s.reconsider) return 'open_evidence';
  if(s.draft) return 'pending_draft';
  if(s.error) return 'tool_problem';
  if(s.issue||s.candidates||s.material) return 'open_evidence';
}
export function progressState(task:TaskContext,bindings:RuleBindings,grants:Set<string>):ProgressState {
  const s=task.snapshot();
  const materials=s.attachments.map(a=>a.ref);
  const sources=s.sources.map(s=>s.ref);
  const rules=bindings.references().map(r=>r.ref);
  const facts=Object.fromEntries(s.declarations.map(d=>[d.key,d.ref]));
  const matters=Object.fromEntries(s.issues.map(({id})=>{
    const rows=task.forIssue(id).declared;
    const revision=task.drafts.get(id)?.revision;
    return [id,{...(typeof revision==='number'&&{draftRevision:revision}),facts:Object.fromEntries(rows.map(f=>[f.key,f.ref])),
      units:Object.fromEntries(rows.filter(f=>f.quantity).map(f=>[f.key,f.quantity!.unit]))}];
  }));
  return {matters,task:s.task,revision:s.revision,date:s.review_date,scope:sha256(JSON.stringify([s.requested_scope,s.retired_files])),
    facts,materials,sources,rules,tokens:[
      'message:'+s.revision,...sources.map(r=>'source:'+r),...materials.map(r=>'file:'+r),
      ...s.observations.map(o=>'observation:'+o.observation),...s.declarations.map(f=>'fact:'+f.ref),
      // A new grounded association advances exploration. Rewording it does not.
      ...s.interpretations.map(r=>'interpretation:'+sha256(JSON.stringify([r.file,r.page,r.role,
        r.observation_refs?.slice().sort(),r.spans.map(p=>[p.source,p.offset,p.quote]).sort()]))),
      ...s.candidate_rules.map(k=>'candidate:'+k),...rules.map(k=>'read:'+k),
      ...bindings.progress(),...s.hypotheses.filter(h=>h.status==='conflict').map(h=>'conflict:'+h.refs.slice().sort().join(',')),
      ...Object.entries(matters).flatMap(([id,m])=>Object.values(m.facts).map(f=>'matter:'+id+':'+f)),
      ...s.drafts.map(d=>'draft:'+d.id),...Object.values(s.committed).map(id=>'receipt:'+id),
      ...[...grants].map(id=>'approval:'+id),...s.retired_files.map(id=>'retired:'+id),
    ]};
}
const short=(v:unknown,n=120)=>typeof v==='string'?v.slice(0,n):undefined;

// Keep unresolved questions available even after earlier tool results are folded.
// Missing coverage is context for the model, never an instruction to switch rules.
function openReview(d:Record<string,unknown>) {
  const items=(v:unknown,n=4)=>Array.isArray(v)&&v.length?v.slice(0,n).map(x=>short(x,100)):undefined;
  const coverage=d.uncovered as Record<string,unknown>|undefined;
  const roles=Array.isArray(d.role_differences)?d.role_differences.slice(0,3):undefined;
  return {previous:d.previous,changes:d.changes,calculations:d.calculations,conclusion:d.conclusion,reason:short(d.reason,180),applicability:d.applicability,questions:items(d.questions),conflicts:items(d.conflicts),missing:items(d.missing),
    unselected:items(d.unselected),role_differences:roles,uncited:items(coverage?.uncited),unobserved:items(coverage?.unobserved),
    unconfirmed:items(coverage?.unconfirmed),remaining_questions:items(coverage?.remaining_questions)};
}

export function taskBrief(task:TaskContext,bindings:RuleBindings,limits:ReturnType<typeof userLimits>,
  refused:Set<string>,tracker:RepairTracker,delivery:DeliveryView,
  reviewState?:(id:string,issue:string,view:DeliveryView)=>{blockers:string[];delivered:boolean;approval?:boolean}) {
  const s=task.snapshot();
  const hints=!limits.noFiles&&!refused.has('read_chat_attachment')&&task.observations.size?readingHints(task,!task.outputs.size):undefined;
  return {
    ...(hints?.fields.length&&{observed_fields:hints.fields}),
    ...(hints?.locators?.length&&!task.outputs.size&&
      {line_choices:hints.locators.map(l=>[attachmentRef(l.file),l.page,l.field,l.ref])}),
    ...(hints?.repeated.length&&{same_text_on_different_pages:hints.repeated}),
    approval:limits.confirm,revision:s.revision,current_message:task.messageRef,date_source:s.date_source,
    ...(s.deliveries&&{deliveries:s.deliveries.map(v=>[v.issue,v.format,v.parts?.map(p=>p.ref)])}),
    ...(task.explorations.size&&{proposals:[...task.explorations.values()].map(proposalView)}),
    source_refs:s.sources.slice(-10).map(r=>r.ref),fact_options:task.factOptions(!limits.noFiles),...tracker.summary(),
    intent:s.intent, intent_origin:s.intent_origin, goal:short(s.goal), scope:short(s.requested_scope),
    ...(task.drafts.size&&s.revision>1&&{original_request:short(task.messages[0],320),latest_request:short(task.messages.at(-1),320)}),
    issues:s.issues,date:s.review_date,
    delivery:delivery.items.map(({id,intent,status,done})=>({id,intent,status,done})),
    ...(s.revision>1&&{changed_assignments:s.issues.flatMap(({id})=>declarationConflicts(task.forIssue(id)).map(x=>({issue:id,...x})))}),restricted:Object.keys(limits).filter(k=>limits[k as keyof typeof limits]),
    permitted_page:limits.page,refused:[...refused],
    facts:s.declarations.slice(-10).map(({ref,key,value,unit})=>[ref,key,typeof value==='object'?'…':short(String(value),64),...(unit?[unit]:[])]),
    total_facts:s.declarations.length,
    interpretations:s.interpretations.slice(-5).map(x=>[x.ref,x.key,short(x.meaning,60),x.file,x.role]),
    materials:s.attachments.slice(-10).map(a=>[a.ref,a.pages]),available:s.attachments.length,
    ...(s.intent==='consult'&&!limits.noFiles&&task.outputs.size&&{excerpt_lines:excerptOptions(task)}),
    views:s.observations.slice(-8).map(o=>[o.observation,attachmentRef(String(o.file)),o.page,o.view,o.crop]),
    candidates:s.candidate_rules.slice(-8),read:bindings.references().slice(-6),
    choice_context:bindings.decisionContext(s.selected_rules.map(r=>String(r.ref)),task.metadata,s.review_date??undefined),
    selections:s.selected_rules.slice(-3).map(r=>[r.ref,short(r.basis),short(r.open_question)]),
    alternatives:s.selected_rules.slice(-3).flatMap(r=>Array.isArray(r.alternatives)?
      r.alternatives.slice(0,4).map(a=>[r.ref,a.ref,short(a.difference,90)]):[]),
    hypotheses:s.hypotheses.filter(h=>h.status!=='discarded').slice(-3).map(h=>[short(h.topic),h.status]),
    questions:s.unresolved.slice(0,4).map(x=>short(x)),clarification:short(s.clarification),gap:s.gap,
    plan:s.plan.slice(0,4).map(x=>short(x)),
    drafts:s.drafts.filter(d=>!Object.hasOwn(s.committed,String(d.issue))).map(d=>{
      const live=delivery.items.some(i=>i.id===d.issue&&i.current);
      const unused=new Set((d.unused as string[]|undefined)??[]);
      const choice=task.selections.get(String(d.issue));
      const review=live&&!task.committed.has(String(d.issue))&&choice&&choice.rule===d.rule&&choice.version===d.version&&
        bindings.hasRead(String(choice.ref))?bindings.reviewContext(d.rule+'@'+d.version,s.declarations.filter(f=>unused.has(f.ref))):undefined;
      return {id:d.id,issue:d.issue,revision:d.revision,current:live,rule:d.rule,version:d.version,
        ...reviewState?.(String(d.id),String(d.issue),delivery),
        ...(d.disputed?{disputed:true}:{}),
        ...(d.supplement?{state:'pending_update',supplement:d.supplement,pending_messages:d.pending_messages,
          options:['inspect_audit_draft','retain_with_reason','revise']}:{}),
        ...(review&&{review_candidates:review}),
        ...((live||!!d.supplement)&&{...openReview(d),review_date:d.review_date,date_source:d.date_source,examined:short(d.examined),
          unused:(d.unused as string[]|undefined)?.slice(0,8)})};
    }),
    committed:s.committed,
  };
}

// Add a bounded status to the request view of an existing tool result. Never fabricate a user turn,
// alter the saved transcript, grant authority to a document or split a Pi tool call/result pair.
export function projectTask(messages:AgentMessage[],brief:unknown,budget:RunBudget,turnsLeft:number,reconsider:boolean,
  onWindow?:(window:ReturnType<typeof decisionWindow>)=>void) {
  if(!brief&&!reconsider) return messages;
  const meter=budget.snapshot();
  const {remaining_calls,remaining_tokens,remaining_ms,window_left,requests,reserved_continuation}=meter;
  type OfferedDraft={id:string;issue:string;revision:number;current:boolean;supplement?:string;authorization?:string;
    approval?:boolean;awaiting_digest?:string};
  const task=brief as {intent?:string;drafts?:OfferedDraft[]}|undefined;
  const presented=new Set<string>();
  // The wire-side receipt remains authoritative. This provisional view lets
  // the model review the draft it is about to see in this very request.
  for(let i=messages.length-1;i>=0;i--) {
    const row=messages[i];
    if(row.role!=='toolResult') break;
    for(const part of row.content) if(part.type==='text'&&/^[{[]/.test(part.text)) {
      try {
        const payload=JSON.parse(part.text);
        for(const item of Array.isArray(payload)?payload:[payload]) if(item?.review&&item?.draft_id){
          const expected=task?.drafts?.find(d=>d.id===item.draft_id&&d.issue===item.issue&&d.revision===item.revision);
          if(expected?.awaiting_digest&&expected.awaiting_digest===sha256(JSON.stringify(item.review))) presented.add(item.draft_id);
        }
      } catch { /* folded text is not a delivered draft */ }
    }
  }
  const plan=decisionWindow({...meter,remaining_turns:turnsLeft},brief as Parameters<typeof decisionWindow>[1],presented,budget.limits.reservePolicy);
  onWindow?.(plan);
  const decisions=plan.opportunities??Infinity;
  const projection=Object.fromEntries(Object.entries(brief??{}).filter(([key,value])=>
    value!==''&&(!Array.isArray(value)||value.length||['facts','interpretations','views','read','issues','drafts','materials'].includes(key))));
  const task_state={...projection,turns_left:turnsLeft,
    ...(task?.drafts&&{drafts:task.drafts.map(({awaiting_digest,...d})=>presented.has(d.id)?
      {...d,presented:true,authorization:d.authorization==='review'?(d.approval?'confirmation':'request'):d.authorization}:d)}),
    ...(plan.pending.length&&(plan.drafts.length||plan.approval)&&{decision_budget:compactWindow(plan)}),
    ...(task?.drafts?.some(d=>plan.pending.includes(d.issue)&&(d.current||d.supplement))&&decisions<=reviewAllowance&&
      {review_window:{including_current:decisions,needs_decision:true}}),
    ...(requests.remaining!==null&&plan.pending.length&&task?.intent!=='consult'&&{
      request_plan:{after_this_request:Math.max(0,requests.remaining-1),
        fresh_draft_minimum:plan.cost.audit.minimum_requests,
        parent_review:Math.max(1,budget.limits.reservePolicy?.review??1),commit:plan.cost.commit.requests}}),
    remaining_calls,window_left,requests_left:requests.remaining,reserved_continuation,
    remaining_tokens:remaining_tokens===null?null:Math.floor(remaining_tokens/1000)*1000,
    seconds_left:Math.floor(remaining_ms/1000),...(reconsider&&{review_open_request:true})};
  const supplement={type:'text' as const,text:JSON.stringify({task_state})};
  for(let i=messages.length-1;i>=0;i--) {
    const row=messages[i];
    // Extend an existing request view, not the stored transcript or the shared system prefix.
    if(row.role==='user') {
      // Ordinary user input must be delivered unchanged. Only a live correction needs the
      // fresh projection before the next tool result. Its source is never added to task.messages.
      if(!reconsider&&Number((brief as {revision?:number})?.revision??1)<=1) return messages;
      const parts=typeof row.content==='string'?[{type:'text' as const,text:row.content}]:row.content;
      return messages.toSpliced(i,1,{...row,content:[...parts,supplement]});
    }
    if(row.role!=='toolResult') continue;
    const parts=[...row.content];
    const index=parts.findIndex(p=>p.type==='text');
    const text=parts[index];
    let payload;
    if(text?.type==='text'&&/^[{\[]/.test(text.text)) {
      try {payload=JSON.parse(text.text);} catch { /* folded text stays intact */ }
    }
    if(Array.isArray(payload)) {
      // An empty or scalar list cannot carry an extra field. Preserve the complete
      // list in the request view instead of attaching state to an older result.
      const items=payload[0]&&typeof payload[0]==='object'&&!Array.isArray(payload[0])
        ?[{...payload[0],task_state},...payload.slice(1)]:{items:payload,task_state};
      parts[index]={type:'text',text:JSON.stringify(items)};
    } else if(payload) parts[index]={type:'text',text:JSON.stringify({...payload,task_state})};
    else parts.push(supplement);
    return messages.toSpliced(i,1,{...row,content:parts});
  }
  return messages;
}
