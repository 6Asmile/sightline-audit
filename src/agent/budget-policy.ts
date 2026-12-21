import {AuditError} from '../config.ts';
export {finishCapacity} from './action-cost.ts';
import {durationFloor,draftMinimum,finishCapacity,estimateAction,type Action,type Work} from './action-cost.ts';
import {assertActionBudget,currentBudget,type RunBudget} from './budget.ts';

type State=ReturnType<RunBudget['snapshot']>;
type Log=(event:'action_cost_estimated'|'budget_reserved'|'action_budget_rejected'|'budget_released',data:Record<string,unknown>)=>void;
const defaults={review:1,repair:1,confirmation:1,commitMs:durationFloor.commit};
export type ReviewPolicy=typeof defaults;
export function admission(action:Action,work:Work,state:State,policy:Partial<ReviewPolicy>={}) {
  const cost=estimateAction(action,work,state);
  const floor=action==='audit'||action==='incremental'?draftMinimum(work.pages,work.cached):Math.min(1,cost.requests);
  const plan=reviewCapacity(state,work,{ms:cost.ms,requests:work.stable?cost.requests:floor},policy);
  return {cost,...plan,available:{requests:state.requests.remaining,turns:state.remaining_turns,tools:state.remaining_calls,
    tokens:state.remaining_tokens,ms:state.remaining_ms}};
}

// Both the pre-send estimate and actual tool admission account for these holds.
// Only the live tool may reserve capacity.
export function reviewCapacity(state:State,work:Pick<Work,'stable'|'repair'|'approval'>,
  {requests,ms}:{requests:number;ms:number},policy:Partial<ReviewPolicy>={}) {
  const reserveFor=(key:keyof ReviewPolicy)=>{
    const n=policy[key];
    // Configuration may add headroom, never remove the minimum continuation.
    return n!==undefined&&Number.isSafeInteger(n)?Math.max(n,defaults[key]):defaults[key];
  };
  const local=requests===0;
  const decision=local?0:reserveFor('review');
  const extra=local?0:Math.max(work.stable&&work.repair?reserveFor('repair'):0,work.approval?reserveFor('confirmation'):0);
  const reserve={requests:decision+extra,tools:decision,ms:local?0:reserveFor('commitMs'),
    tokens:local?0:state.reserved_continuation+extra*(state.request_tokens+1024)};
  const error=(state.requests.remaining??Infinity)<requests+reserve.requests?'agent_request_budget':
    (state.remaining_turns??Infinity)<decision?'agent_turn_limit':
    (state.remaining_calls??Infinity)<reserve.tools?'agent_tool_budget':
    state.remaining_ms<ms+reserve.ms?'session_timeout':
    !local&&state.window_left<state.reserved_output?'agent_context_budget':
    (state.remaining_tokens??Infinity)<reserve.tokens+requests*1024?'agent_token_budget':undefined;
  return {reserve,minimum_requests:requests+reserve.requests,error};
}

// Outer review holds remain in force. A paid read must also leave room to
// cite the new observation and, for visual facts, check the original image.
// Concurrent reads protect the same continuation rather than adding holds.
export async function protectObservation<T>(kind:'ocr'|'visual',read:()=>Promise<T>) {
  const budget=currentBudget();
  if(!budget||budget.limits.kind!=='audit_react') return read();
  const state=budget.snapshot();
  if(state.remaining_turns===0) throw new AuditError('agent_turn_limit','没有可用轮次引用新的观察。');
  const capacity=finishCapacity(state,Number(kind==='visual'));
  const followUp=capacity.decision+capacity.review;
  const reserve=budget.inheritedRequests+followUp;
  if(state.requests.remaining===0||(state.requests.remaining??Infinity)+state.requests.reserved<reserve+1)
    throw new AuditError('agent_request_budget','本次读图需为交卷和原图核验保留 '+followUp+' 次请求。请先核对已登记的证据。');
  const release=budget.meter.protect(reserve);
  try {return await read();} finally {release();}
}

// This runs before sending the model's request. Do not count it again as
// spare capacity. The pool has already subtracted the parent's reservation.
export function specialistWindow(state:State,pages=0) {
  const free=state.requests.remaining;
  if(free===null||free>6+pages) return;
  const {review,explore,shortfall}=finishCapacity(state,pages);
  return '本轮后可用 '+Math.max(0,free-1)+' 次。当前观察预计复核 '+review+' 页，另可探索 '+explore+
    ' 次。'+(shortfall?'余量不足，请核对必要依据及未完成项。':!explore?'优先使用现有检查和原图依据，保留复核额度。':'');
}

export async function protectReview<T>(action:Action,work:Work,log:Log,fn:()=>Promise<T>) {
  const budget=currentBudget();
  const specialist=action==='audit'||action==='incremental';
  if(!budget?.limits.reserveReview) {
    if(specialist) assertActionBudget('audit');
    return fn();
  }
  const before=budget.snapshot(),plan=admission(action,work,before,budget.limits.reservePolicy);
  log('action_cost_estimated',{...plan,work});
  if(plan.error) {
    log('action_budget_rejected',{...plan});
    throw new AuditError(plan.error,plan.error==='agent_request_budget'
      ?'本次操作至少需要 '+plan.minimum_requests+' 次请求，其中已包含后续决策预留的 '+plan.reserve.requests+' 次。当前剩余 '+plan.available.requests+' 次。'
      :'剩余资源不足。'+JSON.stringify(plan.available));
  }
  if(specialist) {
    try {assertActionBudget('audit');}
    catch(error) {
      if(error instanceof AuditError) log('action_budget_rejected',{...plan,error:error.code});
      throw error;
    }
  }
  const {requests,tokens,ms}=plan.reserve;
  const release=budget.protect(requests,tokens,ms);
  try{
    log('budget_reserved',{...plan.reserve,action});
    return await fn();
  } finally {
    // Transfer the protected window to the parent until its next wire send.
    // A different task must not take it between draft persistence and that send.
    budget.meter.continueWith(requests);
    release();
    const after=budget.snapshot();
    log('budget_released',{action,actual_requests:after.requests.sent-before.requests.sent,
      known_tokens:after.task.consumed-before.task.consumed,unknown:after.requests.unknown_usage-before.requests.unknown_usage,
      ms:before.remaining_ms-after.remaining_ms,reserved:after.requests.reserved,continuation:after.requests.continuation});
  }
}
