import type {RunBudget} from './budget.ts';
import {draftMinimum} from './action-cost.ts';

type Meter=ReturnType<RunBudget['snapshot']>;
type Draft={id:string;issue:string;revision:number;current:boolean;delivered?:boolean;presented?:boolean;blockers?:string[];approval?:boolean;supplement?:unknown};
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
  const ready=review.intent==='audit'&&possible>0&&s.remaining_ms>=1000;
  const eligible=ready?drafts.filter(d=>d.current&&(d.delivered||d.presented)&&!d.supplement&&!d.blockers?.length).map(d=>d.id):[];
  const next_decisions=opportunities===null?null:Math.max(0,opportunities-1);
  const after_read=possible>1&&tokens>=s.request_tokens+s.reserved_output+s.reserved_continuation&&s.remaining_ms>1000;
  const minimum=draftMinimum(review.available??0,0);
  const inspect={requests:0,decisions:1,tools:1};
  const cost={inspect,search:inspect,cached_read:inspect,ocr:{...inspect,requests:1},visual:{...inspect,requests:1},
    audit:{...inspect,minimum_requests:minimum},decision:{requests:1,decisions:1,tools:0},
    approval:{requests:0,decisions:0,wait:true},commit:{requests:0,decisions:0,tools:1},receipt:{requests:0,decisions:0,tools:0}};
  const options=['pause','clarify'];
  if(eligible.length) options.push('request_commit');
  if(after_read) options.push('inspect');
  return {opportunities,next_decisions,after_read,eligible,pending,options,cost,
    fresh_trial_and_review:after_read&&requests>=minimum+2&&s.remaining_ms>=6000,
    unresolved:review.problem_count??0,approval:!!review.approval||drafts.some(d=>d.approval),
    drafts:drafts.map(({id,issue,revision,current,delivered,presented,blockers})=>({id,issue,revision,current,delivered,presented,blockers})),
    requests:s.requests,rounds:s.rounds,tools:s.remaining_calls,remaining_ms:s.remaining_ms,window:s.window_left,
    used_tokens:s.task.consumed,unknown:s.requests.unknown_usage,remaining_tokens:s.remaining_tokens};
}

export function compactWindow(view:ReturnType<typeof decisionWindow>) {
  return {including_current:view.opportunities,future:view.next_decisions,after_read:view.after_read,
    pending:view.pending,needs_confirmation:view.approval,eligible_to_request:view.eligible,
    costs:{read_then_decide:1,model_decision:1,local_commit:0,receipt:0},
    can_afford_new_trial_estimate:view.fresh_trial_and_review,options:view.options};
}
