import { AuditError } from './config.ts';

export function abortFailure(signal: AbortSignal, timeoutCode = 'model_timeout') {
  return signal.reason?.name === 'TimeoutError'
    ? new AuditError(timeoutCode, '模型运行超时。')
    : new AuditError('cancelled', '运行已取消');
}

export function createRunDeadline(duration: number) {
  const controller = new AbortController();
  let remaining = duration;
  let started = performance.now();
  let waiting = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = () => {
    started = performance.now();
    timer = setTimeout(() => controller.abort(new DOMException('模型运行超时', 'TimeoutError')), remaining);
    timer.unref();
  };
  start();
  return {
    signal: controller.signal,
    async waitForApproval<T>(wait: () => Promise<T>): Promise<T> {
      if (controller.signal.aborted) throw abortFailure(controller.signal);
      if (waiting++ === 0) {
        clearTimeout(timer);
        remaining = Math.max(0, remaining - (performance.now() - started));
      }
      try { return await wait(); }
      finally { if (--waiting === 0 && !controller.signal.aborted) start(); }
    },
    close() { clearTimeout(timer); },
  };
}
