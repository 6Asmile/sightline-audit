import {RequestMeter,activeMeter,type RequestPool,type WireEvent} from './request-meter.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ImageContent, TextContent, Usage } from '@earendil-works/pi-ai';
import { estimateTokens } from '@earendil-works/pi-coding-agent';
import { AuditError } from '../config.ts';
import {durationFloor} from './action-cost.ts';
import { modelCost } from '../costs.ts';

type Part = ImageContent | TextContent;
type Receipt = {text:string; confirm:()=>void; covered:Map<number,number>; done:boolean};
type Metered = Pick<Usage, 'input' | 'output'> & Partial<Usage>;
type Limits = {window:number; output:number; timeout:number; maxTokens?:number; maxToolCalls?:number; traceId?:string; costRates?:string; reserveReview?:boolean;
  reservePolicy?:Partial<import('./budget-policy.ts').ReviewPolicy>;previousUsage?:PreviousUsage;maxTurns?:number;kind?:string;pool?:RequestPool;onRequest?:(event:WireEvent)=>void;observeRequest?:(body:string)=>void};
const active = new AsyncLocalStorage<RunBudget>();

// Pi accounts for images separately. Its text heuristic assumes mostly ASCII.
export function estimateMessage(message: AgentMessage) {
  let extra = 0;
  const adjust = (text:string) => { extra += (Buffer.byteLength(text) - text.length) / 3; };
  if ('content' in message) {
    if (typeof message.content === 'string') adjust(message.content);
    else if (Array.isArray(message.content)) for (const part of message.content) {
      if (part.type === 'text') adjust(part.text);
      if (part.type === 'toolCall') adjust(JSON.stringify(part.arguments));
    }
  }
  if (message.role === 'system' && message.toolsAdded) adjust(JSON.stringify(message.toolsAdded));
  return 6 + Math.ceil(estimateTokens(message) + extra);
}

export const estimateContent = (content:Part[]) => estimateMessage({role:'user',content,timestamp:0});
export const estimateText = (text:string) => estimateContent([{type:'text',text}]);

/** Only content Pi previously gave the model is addressable. No file paths or tool details. */
export class ContextPages {
  private parts = new Map<string,Part>();
  private seen = new Set<string>();
  private revoked = new Set<string>();
  private tracked = new WeakMap<TextContent,Receipt>();
  private images = new WeakMap<ImageContent,{digest:string;confirm:()=>void}>();
  private fragments = new WeakMap<TextContent,{receipt:Receipt;text:string;offset:number;end:number}>();
  get size() { return this.parts.size; }
  clear() { this.invalidate(); this.seen.clear(); this.revoked.clear(); }
  invalidate() {
    this.parts.clear();
    this.tracked = new WeakMap();
    this.images = new WeakMap();
    this.fragments = new WeakMap();
    for (const id of this.seen) this.revoked.add(id);
  }
  /** Register the exact result object. Previews, equivalent JSON and unreturned reads never count. */
  track(part:TextContent, confirm:()=>void) {
    this.tracked.set(part,{text:part.text,confirm,covered:new Map(),done:false});
  }
  trackImage(part:ImageContent,confirm:()=>void) {
    this.images.set(part,{digest:createHash('sha256').update(part.mimeType+':'+part.data).digest('hex'),confirm});
  }
  delivered(id:string, content:Part[]) {
    if (this.revoked.has(id)) return;
    for (const part of content) {
      if (part.type==='image') {
        const tracker=this.images.get(part);
        if(tracker&&tracker.digest===createHash('sha256').update(part.mimeType+':'+part.data).digest('hex')){
          this.images.delete(part);
          tracker.confirm();
        }
        continue;
      }
      const fragment=this.fragments.get(part);
      const receipt=fragment?.receipt ?? this.tracked.get(part);
      if (!receipt || receipt.done || part.text!==(fragment?.text ?? receipt.text)) continue;
      if (fragment) {
        receipt.covered.set(fragment.offset,fragment.end);
        let contiguous=0;
        for (const [start,end] of [...receipt.covered].sort(([a],[b])=>a-b)) {
          if (start>contiguous) break;
          contiguous=Math.max(contiguous,end);
        }
        if (contiguous!==receipt.text.length) continue;
      }
      receipt.done=true;
      receipt.confirm();
    }
  }
  /** Never reconstruct retired attachment data from Pi's original tool transcript. */
  view(messages:AgentMessage[]) {
    return messages.map((message):AgentMessage=>{
      if (message.role!=='toolResult') return message;
      this.seen.add(message.toolCallId);
      if (!this.revoked.has(message.toolCallId)) return message;
      return {role:'toolResult',toolName:message.toolName,toolCallId:message.toolCallId,
        timestamp:message.timestamp, isError:true,
        content:[{type:'text',text:'之前的读取已失效，请按当前授权和材料重新核对。'}]};
    });
  }
  mark(id:string) { this.seen.add(id); }
  fold(part:Part, preview=0):TextContent {
    const ref = createHash('sha256').update(part.type === 'text' ? 'text:' + part.text : part.mimeType + ':' + part.data)
      .digest('hex').slice(0,24);
    this.parts.set(ref,part);
    const lead = part.type === 'text' && preview ? part.text.slice(0,preview) + '\n' : '';
    return {type:'text',text:lead + '[已折叠，调 read_context_page 读取完整内容，ref=' + ref + '，offset=0]'};
  }
  read(ref:string, offset=0): Part[] {
    const part = this.parts.get(ref);
    if (!part || !Number.isSafeInteger(offset) || offset < 0 || (part.type === 'text' ? offset >= part.text.length : !!offset))
      throw new AuditError('context_reference_invalid','当前任务中没有这段内容。');
    if (part.type === 'image') return [part];
    let end = Math.min(part.text.length, offset + 3200);
    if (end < part.text.length && /[\uD800-\uDBFF]/u.test(part.text[end - 1])) end--;
    const page:TextContent={type:'text',text:JSON.stringify({ref,offset,next:end < part.text.length ? end : null,text:part.text.slice(offset,end)})};
    const receipt=this.tracked.get(part);
    if (receipt && !receipt.done && part.text===receipt.text)
      this.fragments.set(page,{receipt,text:page.text,offset,end});
    return [page];
  }
  bound(content:Part[], limit=6000):Part[] {
    if (estimateContent(content) <= limit) return content;
    const parts:Part[] = [];
    let left = limit;
    for (const item of content) {
      if (left < 300) {
        // A multi-page result must not expand to thousands of reference markers either.
        const references = content.slice(parts.length).map(part => this.fold(part).text);
        parts.push(this.fold({type:'text',text:references.join('\n')}));
        break;
      }
      const kept = estimateContent([item]) <= left-150 ? item : this.fold(item,Math.min(1200,left-200));
      left -= estimateContent([kept]);
      parts.push(kept);
    }
    return parts;
  }
}

class Totals {
  input = 0;
  uncached_input = 0;
  cache_read = 0;
  cache_write = 0;
  output = 0;
  reasoning:number|null = null;
  cost_units:number|null = null;
  private unpriced = false;
  private unknownReasoning = false;
  private rate?:string;
  get consumed() { return this.uncached_input + this.cache_write + this.output; }
  add(model:string, usage:Metered, rates?:string) {
    const {input,output,cacheRead=0,cacheWrite=0,reasoning}=usage;
    this.input += input + cacheRead + cacheWrite;
    this.uncached_input += input;
    this.cache_read += cacheRead;
    this.cache_write += cacheWrite;
    this.output += output;
    if (reasoning === undefined) this.unknownReasoning=true;
    this.reasoning = this.unknownReasoning ? null : (this.reasoning ?? 0) + (reasoning ?? 0);
    // The existing rate card has no cache tariff. Do not assume a zero price.
    const price = modelCost(model,usage,rates);
    const rate = price && price.version + '/' + (price.currency ?? '');
    if (!price || cacheRead || cacheWrite || (this.rate && this.rate !== rate)) this.unpriced = true;
    this.rate = rate;
    this.cost_units = this.unpriced || !price ? null : (this.cost_units ?? 0) + price.units;
  }
  snapshot(unmetered_calls:number) {
    const {input,uncached_input,cache_read,cache_write,output,consumed}=this;
    const cost_units=unmetered_calls?null:this.cost_units;
    const reasoning=unmetered_calls?null:this.reasoning;
    return {input,uncached_input,cache_read,cache_write,output,reasoning,consumed,cost_units,unmetered_calls,
      ...(cost_units !== null && {rate:this.rate})};
  }
}

type UsageTotals=ReturnType<Totals['snapshot']>;
export type PreviousUsage={task:UsageTotals;requests:Pick<ReturnType<RequestMeter['snapshot']>,'sent'|'unknown_usage'|'blocked'>};

// A retry is given only the unused budget. Earlier usage is added for reporting
// alone, never subtracted again, and never attributed to this new local run.
function cumulative(current:UsageTotals,prior?:PreviousUsage) {
  if(!prior||!prior.requests.sent) return current;
  const previous=prior.task;
  const compatible=previous.rate===current.rate&&previous.cost_units!==null&&current.cost_units!==null;
  return {
    input:previous.input+current.input,output:previous.output+current.output,
    uncached_input:previous.uncached_input+current.uncached_input,
    cache_read:previous.cache_read+current.cache_read,cache_write:previous.cache_write+current.cache_write,
    consumed:previous.consumed+current.consumed,
    unmetered_calls:previous.unmetered_calls+current.unmetered_calls,
    reasoning:previous.reasoning===null||current.reasoning===null?null:previous.reasoning+current.reasoning,
    cost_units:compatible?previous.cost_units!+current.cost_units!:null,...(compatible&&{rate:current.rate}),
  };
}

/** One execution has a local meter, while descendants share a cumulative task budget. */
export class RunBudget {
  readonly local = new Totals();
  readonly meter:RequestMeter;
  readonly inheritedRequests:number;
  turns=0;
  readonly task:Totals;
  readonly limits:Limits;
  readonly end:number;
  readonly ids:{trace_id:string;run_id:string;parent_id?:string};
  readonly pages = new ContextPages();
  readonly sizes = new Map<string,{original:number; delivered:number}>();
  readonly reserve = 1024;
  private parent?:RunBudget;
  calls = 0;
  request = 0;
  private pendingResults = 0;
  private readonly holds=new Map<symbol,{tokens:number;ms:number}>();
  private get protectedTime(){return Math.max(0,...[...this.holds.values()].map(r=>r.ms));}
  protect(requests:number,tokens:number,ms:number) {
    const release=this.meter.protect(requests);
    const tag=Symbol();
    this.holds.set(tag,{tokens,ms});
    return ()=>{this.holds.delete(tag);release();};
  }
  constructor(limits:Limits) {
    const parent=this.parent=active.getStore();
    this.limits={...limits,costRates:limits.costRates ?? parent?.limits.costRates,
      previousUsage:parent?.limits.previousUsage??limits.previousUsage};
    this.task=parent?.task ?? new Totals();
    this.end=Math.min(parent?parent.end-parent.protectedTime:Infinity,Date.now()+limits.timeout);
    const run_id=randomUUID();
    this.ids={run_id,trace_id:parent?.ids.trace_id ?? limits.traceId ?? run_id,...(parent && {parent_id:parent.ids.run_id})};
    const caller=activeMeter();
    this.meter=caller?caller.child(limits.kind??'subagent',run_id,parent?.limits.reserveReview?1:0,limits.observeRequest)
      :new RequestMeter(this.ids.trace_id,run_id,limits.kind??'main',limits.pool,
        {onEvent:limits.onRequest,observeRequest:limits.observeRequest});
    this.inheritedRequests=this.meter.retained;
  }
  run<T>(fn:()=>T) { return this.meter.run(()=>active.run(this,fn)); }
  prepareTool(id:string, content:Part[]) {
    this.pages.mark(id);
    const prior=this.sizes.get(id);
    const available=this.capacity-this.pendingResults-this.request+(prior?.delivered ?? 0);
    const delivered=this.pages.bound(content,Math.min(6000,Math.max(512,available)));
    const size={original:prior?.original ?? estimateContent(content),delivered:estimateContent(delivered)};
    this.sizes.set(id,size);
    this.pendingResults+=size.delivered-(prior?.delivered ?? 0);
    this.pages.delivered(id,delivered);
    return delivered;
  }
  add(model:string,usage:Metered) {
    this.local.add(model,usage,this.limits.costRates);
    this.task.add(model,usage,this.limits.costRates);
  }
  // The caller must be able to send its active context again after a subtask returns.
  get continuationReserve() {
    const next=this.request+this.pendingResults+this.reserve;
    if(!this.limits.reserveReview||!Number.isFinite(this.remaining)) return next;
    // Leave room to reconsider and come back from a commit without starving the first trial.
    const slack=Math.max(0,this.remaining-next-this.reserve);
    return Math.max(next+Math.min(next,Math.floor(slack/4)),...[...this.holds.values()].map(r=>r.tokens));
  }
  get turnLimit(){return this.limits.maxTurns??4;}
  // An accepted correction starts a new decision, not a new allowance.
  // Drop the initial exploration cutoff. The same meter, wall clock, tool
  // counter and hard turn ceiling still apply, even after repeated updates.
  acceptUpdate(ceiling:number) {
    if(ceiling>this.turnLimit) this.limits.maxTurns=ceiling;
  }
  // Only the local decision window changes. Never replenish requests or tokens.
  allowContinuation(ceiling:number) {
    if(this.turnLimit-this.turns>2||ceiling<=this.turnLimit||!this.canReconsider()) return;
    const slots=Math.min(ceiling-this.turns,this.meter.available,(this.limits.maxToolCalls??Infinity)-this.calls);
    this.limits.maxTurns=Math.max(this.turnLimit,this.turns+Math.min(4,slots));
  }
  canReconsider() {
    return this.meter.available>0&&this.remaining>=this.request+this.reserve*2 && this.end-Date.now()>=2000 &&
      this.calls<(this.limits.maxToolCalls??Infinity);
  }
  get remaining():number {
    const own=(this.limits.maxTokens ?? Infinity) - (this.parent ? this.local : this.task).consumed;
    return Math.min(own, this.parent ? this.parent.remaining - this.parent.continuationReserve : Infinity);
  }
  get capacity() {
    // Cached input still occupies the context window. Only a previously measured
    // cache hit is deducted from cumulative usage, never a speculative future hit.
    return Math.min(this.limits.window - this.limits.output, this.remaining - this.reserve);
  }
  private get turnCount() {
    return {used:this.turns,remaining:this.limits.maxTurns===undefined?null:Math.max(0,this.limits.maxTurns-this.turns)};
  }
  private roundView() {
    let root:RunBudget=this,specialist:RunBudget|undefined;
    for(let at:RunBudget|undefined=this;at;at=at.parent) {
      root=at;
      if(at.limits.kind==='audit_react') specialist=at;
    }
    return {main:root!==specialist?root.turnCount:undefined,specialist:specialist?.turnCount};
  }
  snapshot() {
    // One source of truth for missing usage: actual sends minus received
    // usage. A blocked turn is free; an interrupted send before a retry is not.
    const previous=this.limits.previousUsage;
    const requests=this.meter.snapshot();
    const task=cumulative(this.task.snapshot(requests.unknown_usage),previous);
    if(previous){
      requests.sent+=previous.requests.sent;
      requests.unknown_usage+=previous.requests.unknown_usage;
      requests.blocked+=previous.requests.blocked;
    }
    return {
      requests,rounds:this.roundView(),remaining_turns:this.turnCount.remaining,
      tools_used:this.calls,pending_result_tokens:this.pendingResults,
      output_capacity:Math.max(0,Math.min(this.limits.output,this.limits.window-this.request,this.remaining)),
      request_tokens:this.request, window:this.limits.window, window_left:this.limits.window-this.request,
      local:this.local.snapshot(this.meter.localUnknown),task,remaining_ms:Math.max(0,this.end-Date.now()),
      remaining_calls:this.limits.maxToolCalls === undefined ? null : Math.max(0,this.limits.maxToolCalls-this.calls),
      remaining_tokens:Number.isFinite(this.remaining) ? this.remaining : null, reserved_output:this.reserve,
      reserved_continuation:this.continuationReserve,
    };
  }
  checkRequest(tokens:number) {
    this.pendingResults=0;
    this.request = tokens;
    if(this.meter.available<=0) throw new AuditError('agent_request_budget','可用请求次数不足。');
    if (tokens + this.limits.output > this.limits.window)
      throw new AuditError('agent_context_budget','当前材料超出了模型可读取的范围，请缩小核对范围。');
    if (tokens + this.reserve > this.remaining)
      throw new AuditError('agent_token_budget','本次剩余用量不足，请缩小核对范围。');
    if (Date.now() >= this.end) throw new AuditError('session_timeout','本次处理时间已用完。');
  }
}

const limits=new Set(['agent_turn_limit','agent_request_budget','agent_tool_budget','agent_context_budget',
  'agent_token_budget','session_timeout']);
export function isBudgetLimit(code:unknown) {return typeof code==='string'&&limits.has(code);}
export function currentBudget() { return active.getStore(); }
export function assertActionBudget(kind:'audit'|'commit') {
  const budget=active.getStore();
  if (!budget) return;
  const reserveCall=kind==='audit' ? 1 : 0;
  const state=budget.snapshot();
  if (kind==='audit'&&budget.limits.reserveReview&&(budget.meter.available<2||state.remaining_turns!==null&&state.remaining_turns<1))
    throw new AuditError(budget.meter.available<2?'agent_request_budget':'agent_turn_limit','剩余次数不足以审核并查看草稿。');
  if (state.remaining_calls !== null && state.remaining_calls < reserveCall)
    throw new AuditError('agent_tool_budget','剩余操作次数不足以完成审核和提交。');
  if (state.remaining_ms < durationFloor[kind])
    throw new AuditError('session_timeout','剩余时间不足以完成这次操作。');
  if (kind==='audit'&&budget.remaining < budget.continuationReserve + budget.reserve*reserveCall)
    throw new AuditError('agent_token_budget','剩余用量不足以完成这次操作和回复。');
}
