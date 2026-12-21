import type {RunBudget} from './budget.ts';
type State=ReturnType<RunBudget['snapshot']>;
export type Work={pages:number;uncovered:number;review:number;cached:number;stable:boolean;approval?:boolean;repair?:boolean};
export type Action='inspect'|'search'|'read'|'ocr'|'visual'|'incremental'|'audit'|'verify'|'commit';
type Counts={requests:number;tools:number;ms:number};
// remaining already excludes parent holds and charged in-flight requests.
export function finishCapacity(state:State,pages:number,decision=1) {
  const free=state.requests.remaining??Infinity;
  const review=pages;
  const balance=free-review-decision;
  return {review,decision,explore:Number.isFinite(balance)?Math.max(0,balance):null,shortfall:Math.max(0,-balance)};
}
// A fresh page has to be registered by a tool before the specialist can cite
// it. Cached text saves a read request but still needs that decision round.
export function draftMinimum(pages:number,cached:number) {
  return pages===0?1:2+Number(cached===0);
}
export const durationFloor={commit:1000,audit:5000};
const local={requests:0,tools:1,ms:0};
const costs=new Map<Action,(w:Work)=>Counts>([
  ['inspect',()=>local],['search',()=>local],['read',()=>local],
  ['commit',()=>({...local,ms:durationFloor.commit})],
  ['ocr',w=>({...local,requests:Math.max(0,w.pages-w.cached)})],
  ['visual',w=>({...local,requests:Math.max(0,w.uncovered)})],
  ['verify',w=>({...local,requests:w.review})],
  ['audit',w=>({...local,ms:durationFloor.audit,requests:1+Number(w.pages>0)+Math.max(0,w.pages-w.cached)+w.review})],
  ['incremental',w=>({...local,ms:durationFloor.audit,requests:Math.max(draftMinimum(w.pages,w.cached),1+w.uncovered+w.review)})],
]);
export function actionCost(action:Action,work:Work) {
  return costs.get(action)!(work);
}
export function estimateAction(action:Action,w:Work,state:State) {
  const cost=actionCost(action,w);
  const measured=state.requests.sent-state.requests.unknown_usage;
  const sample=measured>0?Math.ceil(state.task.consumed/measured):null;
  return {...cost,action,estimated_tokens:cost.requests===0?0:sample===null?null:cost.requests*sample,
    context:state.request_tokens,window_left:state.window_left,measured};
}
