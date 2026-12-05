import { setTimeout as delay } from 'node:timers/promises';
import { AuditError } from './config.ts';

export function providerAccountBlocked(message: string) {
  return /(?:^|\bHTTP\s)(?:401|402|403)\b|invalid_api_key|authentication_error|permission_denied|insufficient_(?:quota|balance|funds|credits)|billing_(?:hard_limit(?:_reached)?|not_active)|arrearage|(?:insufficient|out of) (?:balance|credits|funds)|exceeded your current quota|余额不足|欠费/iu.test(message);
}

export function retriableModelError(error: unknown) {
  return error instanceof AuditError && (
    ['model_failed','model_rate_limited','model_timeout','ocr_timeout','ocr_transport_error'].includes(error.code) ||
    /^model_http_5\d\d$/.test(error.code) ||
    /^ocr_http_(?:408|429|5\d\d)$/.test(error.code)
  );
}

export async function retryModel<T>(run: () => Promise<T>, options: {
  signal?: AbortSignal;
  retry?: (error: unknown) => boolean;
  onRetry?: (error: unknown, attempt: number) => void;
  attempts?: number;
} = {}): Promise<T> {
  const {signal, retry=retriableModelError, onRetry, attempts=3} = options;
  for (let attempt=1; ;attempt++) {
    if (signal?.aborted) throw new AuditError('cancelled','运行已取消');
    try { return await run(); }
    catch (error) {
      if (attempt>=attempts || signal?.aborted || !retry(error)) throw error;
      onRetry?.(error,attempt);
      try { await delay(350 * 2 ** (attempt-1) + Math.floor(Math.random()*200),undefined,{signal}); }
      catch (waitError) { if (signal?.aborted) throw new AuditError('cancelled','运行已取消'); throw waitError; }
    }
  }
}
