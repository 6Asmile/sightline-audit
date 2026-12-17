import {AuditError} from '../config.ts';
import {draftMinimum,estimateAction,localOptions,type Action,type Work} from './action-cost.ts';
import {assertActionBudget,currentBudget,type RunBudget} from './budget.ts';

type State=ReturnType<RunBudget['snapshot']>;
type Log=(event:'action_cost_estimated'|'budget_reserved'|'action_budget_rejected'|'budget_released',data:Record<string,unknown>)=>void;
const defaults={review:1,repair:1,confirmation:1,commitMs:1000};
export type ReviewPolicy=typeof defaults;
export function admission(action:Action,work:Work,state:State,policy:Partial<ReviewPolicy>={}) {
  const reserveFor=(key:keyof ReviewPolicy)=>{
    const n=policy[key];
    // Configuration may add headroom, never remove the minimum continuation.
    return n!==undefined&&Number.isSafeInteger(n)?Math.max(n,defaults[key]):defaults[key];
  };
  const cost=estimateAction(action,work,state);
  const local=cost.requests===0;
  const decision=local?0:reserveFor('review');
  const extra=local?0:Math.max(work.stable&&work.repair?reserveFor('repair'):0,work.approval?reserveFor('confirmation'):0);
  const reserve={requests:decision+extra,tools:decision,ms:local?0:reserveFor('commitMs'),
    tokens:local?0:state.reserved_continuation+extra*(state.request_tokens+1024)};
  // Costs are estimates. A first inspection can need fewer pages. Speculative
  // rechecks must fit the observed remaining work plus the review window.
  const floor=action==='audit'||action==='incremental'?draftMinimum(work.pages,work.cached):Math.min(1,cost.requests);
  const requests=work.stable?cost.requests:floor;
  const error=(state.requests.remaining??Infinity)<requests+reserve.requests?'agent_request_budget':
    (state.remaining_turns??Infinity)<decision?'agent_turn_limit':
    (state.remaining_calls??Infinity)<reserve.tools?'agent_tool_budget':
    state.remaining_ms<cost.ms+reserve.ms?'session_timeout':
    !local&&state.window_left<state.reserved_output?'agent_context_budget':
    (state.remaining_tokens??Infinity)<reserve.tokens+requests*1024?'agent_token_budget':undefined;
  return {cost,reserve,minimum_requests:requests+reserve.requests,error,available:{requests:state.requests.remaining,turns:state.remaining_turns,tools:state.remaining_calls,
    tokens:state.remaining_tokens,ms:state.remaining_ms},options:localOptions(state)};
}

// Outer review holds remain in force. A paid read must also leave room to
// cite the new observation and, for visual facts, check the original image.
// Concurrent reads protect the same continuation rather than adding holds.
export async function protectObservation<T>(kind:'ocr'|'visual',read:()=>Promise<T>) {
  const budget=currentBudget();
  if(!budget||budget.limits.kind!=='audit_react') return read();
  const state=budget.snapshot();
  if(state.remaining_turns===0) throw new AuditError('agent_turn_limit','没有可用轮次引用新的观察。');
  const followUp=1+Number(kind==='visual');
  const reserve=budget.inheritedRequests+followUp;
  if(state.requests.remaining===0||(state.requests.remaining??Infinity)+state.requests.reserved<reserve+1)
    throw new AuditError('agent_request_budget','本次读图需为交卷和原图核验保留 '+followUp+' 次请求。请先核对已登记的证据。');
  const release=budget.meter.protect(reserve);
  try {return await read();} finally {release();}
}

// This runs before sending the model's request. Do not count it again as
// spare capacity. The pool has already subtracted the parent's reservation.
export function specialistWindow(state:State) {
  const n=state.requests.remaining;
  if(n===null||n>6) return;
  return '本轮发出后，本次核验还可请求 '+Math.max(0,n-1)+
    ' 次。新取证后需再决策，引用新的看图观察还需按页复核。依据充分时及时交卷，证据不足时保留疑点。';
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
    throw new AuditError(plan.error,'本次操作预计需要 '+plan.cost.requests+' 次请求，需预留 '+plan.reserve.requests+
      ' 次。剩余资源 '+JSON.stringify(plan.available)+'。请核对已有结果或暂停。');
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
