import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessageEvent } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { setTimeout as delay } from 'node:timers/promises';
import { providerAccountBlocked } from './model-retry.ts';

/** Retry provider requests without replaying tools or counting extra agent turns. */
export function resilientStream(stream: StreamFn, timeoutMs: number, onRetry?: (code: string, attempt: number) => void,
  policy: 'buffered-audit' | 'before-output' = 'buffered-audit'): StreamFn {
  return (model, context, options) => {
    const out = createAssistantMessageEventStream();
    void (async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const deadline = AbortSignal.timeout(timeoutMs);
        const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
        const buffered: AssistantMessageEvent[] = [];
        let forwarded = false;
        try {
          const source = await stream(model, context, { ...options, signal, timeoutMs, maxRetries: 0 });
          for await (const event of source) {
            if (forwarded) out.push(event);
            else if (policy === 'before-output' && (event.type === 'done' ||
              (event.type === 'text_delta' && event.delta.length > 0) || event.type.startsWith('toolcall_'))) {
              for (const pending of buffered) out.push(pending);
              buffered.length = 0;
              forwarded = true;
              out.push(event);
            } else buffered.push(event);
          }
        } catch (error) {
          const causeCode = error instanceof Error && error.cause && typeof error.cause === 'object' &&
            'code' in error.cause && typeof error.cause.code === 'string' ? ` (${error.cause.code})` : '';
          buffered.push({ type: 'error', reason: 'error', error: { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
            stopReason: 'error', errorMessage: (error instanceof Error ? error.message : String(error)) + causeCode, timestamp: Date.now(),
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } });
        }
        const last = buffered.at(-1);
        const message = last?.type === 'error' ? last.error : undefined;
        const reason = message?.errorMessage ?? '';
        const disconnected = /ECONNRESET|EPIPE|UND_ERR_SOCKET|TLS.{0,60}(?:handshake|reset|disconnect)|socket hang up|fetch failed|connection (?:error|reset|closed|terminated)|network error|remote end closed/i.test(reason);
        const retryable = policy === 'before-output' ? disconnected && !deadline.aborted
          : deadline.aborted || disconnected || /429|5\d\d|timeout|timed out|network|fetch|connect|socket|terminated|rate.limit/i.test(reason);
        const retry = message && !forwarded && !options?.signal?.aborted && !providerAccountBlocked(reason) && retryable;
        if (retry && attempt < 3) {
          onRetry?.(deadline.aborted ? 'request_timeout' : 'transport_retry', attempt);
          await delay(350 * 2 ** (attempt - 1), undefined, { signal: options?.signal });
          continue;
        }
        if (last?.type === 'error' && deadline.aborted && !options?.signal?.aborted) {
          buffered[buffered.length - 1] = { ...last, reason: 'error', error: { ...last.error, stopReason: 'error', errorMessage: 'request_timeout: model request exceeded its deadline' } };
        }
        for (const event of buffered) out.push(event);
        out.end();
        return;
      }
    })().catch(error => {
      out.push({ type: 'error', reason: 'error', error: { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
        stopReason: 'error', errorMessage: error instanceof Error ? error.message : String(error), timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } });
      out.end();
    });
    return out;
  };
}
