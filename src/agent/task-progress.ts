import {sha256} from '../protocol.ts';
import type {RepairTracker,ProgressState} from './repair-tracker.ts';
import type {TaskContext} from './task-context.ts';
import type {RuleBindings} from '../rule-directory.ts';
import type {userLimits} from '../chat-intent.ts';
import type {RunBudget} from './budget.ts';
import type {AgentMessage} from '@earendil-works/pi-agent-core';

export type CompletionState={
  intent?:'audit'|'preview'|'consult'; clarification?:string;
  refused:boolean; restricted:boolean; changing:boolean; completed:boolean;
  reconsider?:boolean; draft:boolean; material:boolean; candidates:boolean; issue:boolean; error?:string;
};
export type CompletionCheck=()=>CompletionState;

// Only model-declared audit intent can make an unfinished task eligible. Never parse the reply.
export function reviewOpportunity(s:CompletionState) {
  if(s.intent!=='audit'||(s.clarification&&!s.reconsider)||s.refused||s.restricted||s.changing||s.completed) return;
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
  return {task:s.task,revision:s.revision,date:s.review_date,scope:sha256(JSON.stringify([s.requested_scope,s.retired_files])),
    facts,materials,sources,rules,tokens:[
      'message:'+s.revision,...sources.map(r=>'source:'+r),...materials.map(r=>'file:'+r),
      ...s.observations.map(o=>'observation:'+o.observation),...s.declarations.map(f=>'fact:'+f.ref),
      ...s.candidate_rules.map(k=>'candidate:'+k),...rules.map(k=>'read:'+k),
      ...bindings.progress(),...s.hypotheses.filter(h=>h.status==='conflict').map(h=>'conflict:'+h.refs.slice().sort().join(',')),
      ...s.drafts.map(d=>'draft:'+d.id),...Object.values(s.committed).map(id=>'receipt:'+id),
      ...[...grants].map(id=>'approval:'+id),...s.retired_files.map(id=>'retired:'+id),
    ]};
}
const short=(v:unknown,n=120)=>typeof v==='string'?v.slice(0,n):undefined;

export function taskBrief(task:TaskContext,bindings:RuleBindings,limits:ReturnType<typeof userLimits>,
  refused:Set<string>,current:(id:string)=>boolean,tracker:RepairTracker) {
  const s=task.snapshot();
  return {
    revision:s.revision,current_message:task.messageRef,date_source:s.date_source,
    source_refs:s.sources.slice(-10).map(r=>r.ref),...tracker.summary(),
    intent:s.intent, goal:short(s.goal), scope:short(s.requested_scope),
    issues:s.issues.slice(-5),date:s.review_date,restricted:Object.keys(limits).filter(k=>limits[k as keyof typeof limits]),
    permitted_page:limits.page,refused:[...refused],
    facts:s.declarations.slice(-10).map(({ref,key,value})=>[ref,key,typeof value==='object'?'…':short(String(value),64)]),
    total_facts:s.declarations.length,
    interpretations:s.interpretations.slice(-5).map(x=>[x.ref,x.key,short(x.meaning,60),x.file,x.role]),
    materials:s.attachments.slice(-10).map(a=>[a.ref,a.pages]),available:s.attachments.length,
    views:s.observations.slice(-6).map(o=>[o.observation,o.file,o.page,o.view,o.crop]),
    candidates:s.candidate_rules.slice(-8),read:bindings.references().slice(-6),
    selections:s.selected_rules.slice(-3).map(r=>[r.ref,short(r.basis),short(r.open_question)]),
    hypotheses:s.hypotheses.filter(h=>h.status!=='discarded').slice(-3).map(h=>[short(h.topic),h.status]),
    questions:s.unresolved.slice(0,4).map(x=>short(x)),clarification:short(s.clarification),gap:s.gap,
    plan:s.plan.slice(0,4).map(x=>short(x)),
    drafts:s.drafts.slice(-4).map(d=>({id:d.id,issue:d.issue,revision:d.revision,current:!!s.review_date&&current(String(d.id)),
      rule:d.rule,version:d.version,review_date:d.review_date,date_source:d.date_source,examined:short(d.examined),unused:(d.unused as string[]|undefined)?.slice(0,8)})),
    committed:s.committed,
  };
}

// Add a bounded status to the request view of an existing tool result. Never fabricate a user turn,
// alter the saved transcript, grant authority to a document or split a Pi tool call/result pair.
export function projectTask(messages:AgentMessage[],brief:unknown,budget:RunBudget,turnsLeft:number,reconsider:boolean) {
  if(!brief&&!reconsider) return messages;
  const {remaining_calls,remaining_tokens,remaining_ms,window_left,requests,reserved_continuation}=budget.snapshot();
  const task_state={...brief as object,turns_left:turnsLeft,remaining_calls,window_left,requests_left:requests.remaining,reserved_continuation,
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
