import type {RunBudget} from './budget.ts';
import {draftMinimum} from './action-cost.ts';

type Meter=ReturnType<RunBudget['snapshot']>;
type Draft={id:string;issue:string;revision:number;current:boolean;intent?:string;can_retain?:boolean;authorization?:string;incremental_cost?:number;delivered?:boolean;presented?:boolean;blockers?:string[];approval?:boolean;supplement?:unknown};
type Review={intent?:string;issues?:{id:string}[];drafts?:Draft[];committed?:Record<string,unknown>;available?:number;
  approval?:boolean;problem_count?:number};

// Snapshot immediately before a Pi send. The current decision consumes one
// request; actions batched into it consume tool slots, not separate turns.
export function decisionWindow(s:Meter,review:Review={},presented:ReadonlySet<string>=new Set()) {
  const requests=s.requests.remaining??Infinity;
  const tools=s.remaining_calls??Infinity;
  const window=s.window_left>=s.reserved_output;
  const tokens=s.remaining_tokens??Infinity;
  const thisTurn=window&&tokens>=s.request_tokens+s.reserved_output&&s.remaining_ms>0;
  const possible=thisTurn?Math.min(1+(s.remaining_turns??Infinity),requests,tools):0;
  const opportunities=Number.isFinite(possible)?possible:null;
  const pending=(review.issues??[]).map(i=>i.id).filter(id=>!Object.hasOwn(review.committed??{},id));
  const drafts=(review.drafts??[]).filter(d=>!Object.hasOwn(review.committed??{},d.issue))
    .map(d=>({...d,presented:presented.has(d.id)}));
  const ready=possible>0&&s.remaining_ms>=1000?drafts.filter(d=>d.delivered||d.presented):[];
  const eligible=ready.filter(d=>(d.intent??review.intent)==='audit'&&d.current&&!d.supplement&&!d.blockers?.length).map(d=>d.id);
  const retain_and_request=ready.filter(d=>d.can_retain&&(d.intent??(d.supplement?'audit':review.intent))==='audit').map(d=>d.id);
  const next_decisions=opportunities===null?null:Math.max(0,opportunities-1);
  const after_read=possible>1&&tokens>=s.request_tokens+s.reserved_output+s.reserved_continuation&&s.remaining_ms>1000;
  const minimum=draftMinimum(review.available??0,0);
  // Compare the cost of editing a given draft with the current decision
  // window. One reply may request several commits, but each needs its own slot.
  const needed=eligible.length+retain_and_request.length;
  const local_slots=Math.min(tools,Math.floor(s.remaining_ms/1000));
  const local_room=Number.isFinite(local_slots)?local_slots:null;
  const unfinished=pending.filter(i=>!drafts.some(d=>d.issue===i));
  const per_issue=drafts.map(d=>{
    const amend=d.incremental_cost;
    return {issue:d.issue,draft:d.id,incremental_requests:amend,
      must_review_first:!d.delivered&&!d.presented,confirmation:!!d.approval,
      can_return_from_amendment:amend===undefined?undefined:after_read&&requests>=amend+2&&
        tools>=1+Math.max(1,needed)&&s.remaining_ms>=5000+1000*Math.max(1,needed)&&
        tokens>=s.request_tokens+s.reserved_output+s.reserved_continuation+amend*1024};
  });
  const inspect={requests:0,decisions:1,tools:1};
  const cost={inspect,search:inspect,cached_read:inspect,ocr:{...inspect,requests:1},visual:{...inspect,requests:1},
    audit:{...inspect,minimum_requests:minimum},decision:{requests:1,decisions:1,tools:0},
    approval:{requests:0,decisions:0,wait:true},commit:{requests:0,decisions:0,tools:1},receipt:{requests:0,decisions:0,tools:0}};
  const options=['pause','clarify'];
  if(eligible.length) options.push('request_commit');
  if(retain_and_request.length) options.push('retain_and_request');
  if(after_read) options.push('inspect');
  return {opportunities,next_decisions,after_read,eligible,retain_and_request,pending,options,cost,
    local_room,per_issue,unfinished,commit_slots:needed,
    simultaneous_local_capacity:needed>0&&needed<=local_slots,
    fresh_trial_and_review:after_read&&requests>=minimum+2&&s.remaining_ms>=6000,
    unresolved:review.problem_count??0,approval:!!review.approval||drafts.some(d=>d.approval),
    drafts:drafts.map(({id,issue,revision,current,delivered,presented,blockers})=>({id,issue,revision,current,delivered,presented,blockers})),
    requests:s.requests,rounds:s.rounds,tools:s.remaining_calls,remaining_ms:s.remaining_ms,window:s.window_left,
    used_tokens:s.task.consumed,unknown:s.requests.unknown_usage,remaining_tokens:s.remaining_tokens};
}

export function compactWindow(view:ReturnType<typeof decisionWindow>) {
  return {including_current:view.opportunities,future:view.next_decisions,after_read:view.after_read,
    pending:view.pending,needs_confirmation:view.approval,eligible_to_request:view.eligible,
    retain_and_request:view.retain_and_request,last_decision:view.opportunities===1,
    commit_slots:view.commit_slots,local_slots:view.local_room,unprepared:view.unfinished,
    incremental:view.per_issue.map(d=>[d.issue,d.incremental_requests,d.can_return_from_amendment]),
    costs:{read_then_decide:1,model_decision:1,local_commit:0,receipt:0,approval:0,visual:1,uncached_ocr:1},
    can_afford_new_trial_estimate:view.fresh_trial_and_review,options:view.options};
}
