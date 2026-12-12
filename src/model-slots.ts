import { AuditError } from './config.ts';

type Waiter = { grant: (release: () => void) => void; signal?: AbortSignal; abort: () => void };

export class ModelSlots {
  private active = 0;
  private readonly waiting = new Set<Waiter>();
  private maximum: number;

  constructor(maximum: number) { this.maximum = maximum; }

  update(maximum: number) {
    this.maximum = maximum;
    this.fill();
  }

  private claim() {
    this.active++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.active--;
      this.fill();
    };
  }

  private fill() {
    for (const waiter of this.waiting) {
      if (this.active >= this.maximum) return;
      this.waiting.delete(waiter);
      waiter.signal?.removeEventListener('abort',waiter.abort);
      waiter.grant(this.claim());
    }
  }

  private async acquire(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.active < this.maximum) return this.claim();
    if (this.waiting.size >= 512) throw new AuditError('busy','模型请求正在排队，请稍后再试。');
    return new Promise<() => void>((resolve,reject)=>{
      const waiter:Waiter = {grant:resolve,signal,abort:()=>{
        this.waiting.delete(waiter);
        reject(signal?.reason);
      }};
      this.waiting.add(waiter);
      signal?.addEventListener('abort',waiter.abort,{once:true});
    });
  }

  async fetch(input: string, init: RequestInit, send:(url:string,init:RequestInit)=>Promise<Response>=fetch) {
    const signal = init.signal ?? undefined;
    const release = await this.acquire(signal);
    try {
      signal?.throwIfAborted();
      const response = await send(input,init);
      if (!response.body) {
        release();
        return response;
      }
      const reader = response.body.getReader();
      const finish = () => {
        signal?.removeEventListener('abort',aborted);
        release();
      };
      const aborted = () => {
        void reader.cancel(signal?.reason).catch(()=>{}).finally(finish);
      };
      signal?.addEventListener('abort',aborted,{once:true});
      if (signal?.aborted) aborted();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await reader.read();
            if (!next.done) return controller.enqueue(next.value);
            controller.close();
            finish();
          } catch (error) {
            controller.error(error);
            finish();
          }
        },
        async cancel(reason) {
          try { await reader.cancel(reason); }
          finally { finish(); }
        },
      });
      const wrapped = new Response(body,response);
      Object.defineProperty(wrapped,'url',{value:response.url});
      return wrapped;
    } catch (error) {
      release();
      throw error;
    }
  }
}
