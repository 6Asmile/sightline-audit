import type {RunBudget} from './budget.ts';
type State=ReturnType<RunBudget['snapshot']>;
export type Work={pages:number;uncovered:number;review:number;cached:number;stable:boolean;approval?:boolean;repair?:boolean};
export type Action='inspect'|'search'|'read'|'ocr'|'visual'|'incremental'|'audit'|'verify'|'commit';
type Counts={requests:number;tools:number;ms:number};
// A fresh page has to be registered by a tool before the specialist can cite
// it. Cached text saves a read request but still needs that decision round.
export function draftMinimum(pages:number,cached:number) {
  return pages===0?1:2+Number(cached===0);
}
const local={requests:0,tools:1,ms:0};
const costs=new Map<Action,(w:Work)=>Counts>([
  ['inspect',()=>local],['search',()=>local],['read',()=>local],
  ['commit',()=>({...local,ms:1000})],
  ['ocr',w=>({...local,requests:Math.max(0,w.pages-w.cached)})],
  ['visual',w=>({...local,requests:Math.max(0,w.uncovered)})],
  ['verify',w=>({...local,requests:w.review})],
  ['audit',w=>({...local,ms:5000,requests:1+Number(w.pages>0)+Math.max(0,w.pages-w.cached)+w.review})],
  ['incremental',w=>({...local,ms:5000,requests:Math.max(draftMinimum(w.pages,w.cached),1+w.uncovered+w.review)})],
]);
export function estimateAction(action:Action,w:Work,state:State) {
  const cost=costs.get(action)!(w);
  const measured=state.requests.sent-state.requests.unknown_usage;
  const sample=measured>0?Math.ceil(state.task.consumed/measured):null;
  return {...cost,action,estimated_tokens:cost.requests===0?0:sample===null?null:cost.requests*sample,
    context:state.request_tokens,window_left:state.window_left,measured};
}
export function localOptions(s:State) {
  return (s.remaining_calls??1)>0&&s.remaining_ms>0?['inspect','clarify',...(s.remaining_ms>=1000?['request_commit']:[])]:['pause'];
}
