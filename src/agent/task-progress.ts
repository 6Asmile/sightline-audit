import type {TaskContext} from './task-context.ts';
import type {RuleBindings} from '../rule-directory.ts';
import type {userLimits} from '../chat-intent.ts';
import type {RunBudget} from './budget.ts';
import type {AgentMessage} from '@earendil-works/pi-agent-core';

export type CompletionState={
  intent?:'audit'|'preview'|'consult'; clarification?:string;
  refused:boolean; restricted:boolean; changing:boolean; completed:boolean;
  draft:boolean; material:boolean; candidates:boolean; issue:boolean; error?:string;
};
export type CompletionCheck=()=>CompletionState;

// Only model-declared audit intent can make an unfinished task eligible. Never parse the reply.
export function reviewOpportunity(s:CompletionState) {
  if(s.intent!=='audit'||s.clarification||s.refused||s.restricted||s.changing||s.completed) return;
  if(s.draft) return 'pending_draft';
  if(s.error) return 'tool_problem';
  if(s.issue||s.candidates||s.material) return 'open_evidence';
}
const short=(v:unknown,n=120)=>typeof v==='string'?v.slice(0,n):undefined;

export function taskBrief(task:TaskContext,bindings:RuleBindings,limits:ReturnType<typeof userLimits>,
  refused:Set<string>,current:(id:string)=>boolean,error?:string) {
  const s=task.snapshot();
  if(!s.intent&&!s.goal&&!s.declarations.length&&!s.candidate_rules.length&&!s.drafts.length&&
    !s.observations.length&&!s.interpretations.length&&!s.hypotheses.length&&!error&&!refused.size) return;
  return {
    revision:s.revision, intent:s.intent, goal:short(s.goal), scope:short(s.requested_scope),
    issues:s.issues.slice(-5),date:s.review_date,restricted:Object.keys(limits).filter(k=>limits[k as keyof typeof limits]),
    permitted_page:limits.page,refused:[...refused],last_error:error,
    facts:s.declarations.slice(-10).map(({ref,key,value})=>[ref,key,typeof value==='object'?'…':short(String(value),64)]),
    total_facts:s.declarations.length,
    interpretations:s.interpretations.slice(-5).map(x=>[x.ref,x.key,short(x.meaning,60),x.file,x.role]),
    materials:s.attachments.slice(-10).map(a=>[a.ref,a.pages]),available:s.attachments.length,
    views:s.observations.slice(-6).map(o=>[o.observation,o.file,o.page,o.view,o.crop]),
    candidates:s.candidate_rules.slice(-8),read:bindings.references().slice(-6),
    selections:s.selected_rules.slice(-3).map(r=>[r.ref,short(r.basis),short(r.open_question)]),
    hypotheses:s.hypotheses.filter(h=>h.status!=='discarded').slice(-3).map(h=>[short(h.topic),h.status]),
    questions:s.unresolved.slice(0,4).map(x=>short(x)),clarification:short(s.clarification),
    plan:s.plan.slice(0,4).map(x=>short(x)),
    drafts:s.drafts.slice(-4).map(d=>({id:d.id,issue:d.issue,revision:d.revision,current:!!s.review_date&&current(String(d.id)),
      rule:d.rule,version:d.version,examined:short(d.examined),unused:(d.unused as string[]|undefined)?.slice(0,8)})),
    committed:s.committed,
  };
}

// Add a bounded status to the request view of an existing tool result. Never fabricate a user turn,
// alter the saved transcript, grant authority to a document or split a Pi tool call/result pair.
export function projectTask(messages:AgentMessage[],brief:unknown,budget:RunBudget,turnsLeft:number,reconsider:boolean) {
  if(!brief&&!reconsider) return messages;
  const {remaining_calls,remaining_tokens,remaining_ms}=budget.snapshot();
  const task_state={...brief as object,turns_left:turnsLeft,remaining_calls,
    remaining_tokens:remaining_tokens===null?null:Math.floor(remaining_tokens/1000)*1000,
    seconds_left:Math.floor(remaining_ms/1000),...(reconsider&&{review_open_request:true})};
  for(let i=messages.length-1;i>=0;i--) {
    const row=messages[i];
    if(row.role==='user') break;
    if(row.role!=='toolResult') continue;
    const parts=[...row.content];
    const index=parts.findIndex(p=>p.type==='text');
    const text=parts[index];
    if(text?.type!=='text'||!text.text.startsWith('{')) continue;
    let payload;
    try {payload=JSON.parse(text.text);} catch {continue;}
    parts[index]={type:'text',text:JSON.stringify({...payload,task_state})};
    return messages.toSpliced(i,1,{...row,content:parts});
  }
  return messages;
}
