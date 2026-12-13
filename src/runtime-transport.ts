import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessageEvent } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { setTimeout as delay } from 'node:timers/promises';
import { providerAccountBlocked } from './model-retry.ts';

export function providerStatus(message:string) {
  return /(?:^|\bHTTP(?:\/[\d.]+)?\s+|\bstatus(?: code)?[=: ]+|\bAPI error\s*\()([45]\d\d)\b/iu.exec(message.trim())?.[1];
}
export function transientRequest(message:string,deadline=false) {
  if(providerAccountBlocked(message)||/invalid_request|invalid_token|invalidated|unauthorized|request_budget|permission denied|insufficient.quota/iu.test(message)) return false;
  const status=providerStatus(message);
  if(status) return /^(?:408|429|5\d\d)$/.test(status);
  return deadline||/UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)|ECONN(?:RESET|REFUSED)|EPIPE|ETIMEDOUT|EAI_AGAIN|timed? ?out|timeout|network error|fetch failed|connection (?:closed|error|reset|lost)|socket hang up|terminated|premature close|stream (?:closed|ended|disconnected)|rate.limit/iu.test(message);
}

/** Retry a single unstarted provider response. Once meaningful output arrives,
 * forward it immediately and never replay that stream or any tool invocation. */
export function resilientStream(stream:StreamFn,timeoutMs:number,onRetry?:(code:string,attempt:number)=>void,
  mayRetry:()=>boolean=()=>true):StreamFn {
  return (model,context,options)=>{
    const out=createAssistantMessageEventStream();
    const failure=(error:unknown):Extract<AssistantMessageEvent,{type:'error'}>=>({
      type:'error',reason:'error',error:{role:'assistant',content:[],api:model.api,provider:model.provider,model:model.id,
        stopReason:'error',errorMessage:error instanceof Error?error.message:String(error),timestamp:Date.now(),
        usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}
    });
    const cancelled=()=>{
      const event=failure('cancelled');
      event.reason='aborted';
      event.error.stopReason='aborted';
      return event;
    };
    void (async()=>{
      for(let attempt=1;attempt<=3;attempt++) {
        options?.signal?.throwIfAborted();
        const deadline=AbortSignal.timeout(timeoutMs);
        const signal=options?.signal?AbortSignal.any([options.signal,deadline]):deadline;
        let visible=false;
        const initial:AssistantMessageEvent[]=[];
        let terminal:Extract<AssistantMessageEvent,{type:'error'}>|undefined;
        const flush=()=>{for(const e of initial) out.push(e); initial.length=0;};
        try {
          const source=await stream(model,context,{...options,signal,timeoutMs,maxRetries:0});
          for await(const event of source) {
            if(event.type==='error') { terminal=event; break; }
            if(!visible&&(event.type==='start'||event.type==='text_start'||event.type==='thinking_start')) {
              initial.push(event);
              continue;
            }
            visible=true;
            flush();
            out.push(event);
            if(event.type==='done') return;
          }
        } catch(error) {
          terminal=failure(error);
        }
        terminal??=failure('stream ended without a final event');
        const {error}=terminal;
        const partial=visible||error.content.some(c=>c.type==='toolCall'||c.type==='text'&&!!c.text||c.type==='thinking'&&!!c.thinking);
        const retry=!partial&&!options?.signal?.aborted&&(terminal.reason!=='aborted'||deadline.aborted)&&
          !error.usage.totalTokens&&!error.usage.input&&!error.usage.output&&!error.usage.cacheRead&&!error.usage.cacheWrite&&
          transientRequest(error.errorMessage??'',deadline.aborted);
        if(retry&&attempt<3&&mayRetry()) {
          await delay(350*2**(attempt-1),undefined,{signal:options?.signal});
          if(mayRetry()&&!options?.signal?.aborted) {
            onRetry?.(deadline.aborted?'request_timeout':'transport_retry',attempt);
            continue;
          }
        }
        flush();
        if(options?.signal?.aborted) {
          terminal={...terminal,reason:'aborted',error:{...error,stopReason:'aborted'}};
        } else if(deadline.aborted) {
          terminal={...terminal,reason:'error',error:{...error,stopReason:'error',errorMessage:'request_timeout: model request exceeded its deadline'}};
        }
        out.push(terminal);
        return;
      }
    })().catch(error=>out.push(options?.signal?.aborted?cancelled():failure(error))).finally(()=>out.end());
    return out;
  };
}
