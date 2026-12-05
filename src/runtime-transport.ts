import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessageEvent } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { setTimeout as delay } from 'node:timers/promises';
import { providerAccountBlocked } from './model-retry.ts';

/** Retry provider requests without replaying tools, counting extra agent turns, or leaking partial failed text. */
export function resilientStream(stream: StreamFn, timeoutMs: number, onRetry?: (code: string, attempt: number) => void): StreamFn {
  return (model, context, options) => {
    const out = createAssistantMessageEventStream();
    void (async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const deadline = AbortSignal.timeout(timeoutMs);
        const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
        const buffered: AssistantMessageEvent[] = [];
        try {
          const source = await stream(model, context, { ...options, signal, timeoutMs, maxRetries: 0 });
          for await (const event of source) buffered.push(event);
        } catch (error) {
          buffered.push({ type: 'error', reason: 'error', error: { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
            stopReason: 'error', errorMessage: error instanceof Error ? error.message : String(error), timestamp: Date.now(),
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } });
        }
        const last = buffered.at(-1);
        const message = last?.type === 'error' ? last.error : undefined;
        const reason = message?.errorMessage ?? '';
        const retry = message && !options?.signal?.aborted && !providerAccountBlocked(reason) &&
          (deadline.aborted || /429|5\d\d|timeout|timed out|network|fetch|connect|socket|terminated|rate.limit/i.test(reason));
        if (retry && attempt < 3) {
          onRetry?.(deadline.aborted ? 'request_timeout' : 'transport_retry', attempt);
          await delay(350 * 2 ** (attempt - 1), undefined, { signal: options?.signal });
          continue;
        }
        if (last?.type === 'error' && deadline.aborted && !options?.signal?.aborted) {
          buffered[buffered.length - 1] = { ...last, reason: 'error', error: { ...last.error, stopReason: 'error', errorMessage: 'request_timeout: model request exceeded its deadline after three attempts' } };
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
