import { AsyncLocalStorage } from 'node:async_hooks';
import { AuditError } from '../config.ts';

type Counts = {input:number;output:number;cacheRead?:number;cacheWrite?:number};
export type WireEvent={phase:'sent'|'response'|'usage'|'interrupted'|'blocked';kind:string;run:string;
  number?:number;task:number;total:number;status?:number;usage:Counts|null;reason?:string};
type Report=(event:WireEvent)=>void;
type Options={onEvent?:Report;observeRequest?:(body:string)=>void};
const current=new AsyncLocalStorage<RequestMeter>();
export type Preflight=(request:{task:string;kind:string;run:string;url:string;body:RequestInit['body']})=>void;
const safe=(n:number)=>n===Infinity||Number.isSafeInteger(n)&&n>=0;

/** A batch owns the ceiling. Reservations are synchronous, after queue admission and before fetch. */
export class RequestPool {
  readonly maximum:number;
  readonly perTask:number;
  private count=0;
  private readonly consumed=new Map<string,number>();
  readonly inspect?:Preflight;
  constructor(maximum=Infinity,perTask=Infinity,inspect?:Preflight){
    this.inspect=inspect;
    if(!safe(maximum)||!safe(perTask)) throw new RangeError('Invalid request limit');
    this.maximum=maximum;
    this.perTask=perTask;
  }
  get total(){return this.count;}
  used(id:string) {return this.consumed.get(id)??0;}
  left(id:string) {return Math.min(this.maximum-this.count,this.perTask-this.used(id));}
  reserve(id:string,retain=0) {
    if(!safe(retain)||this.left(id)<=retain)
      throw new AuditError('agent_request_budget','可用请求次数不足。');
    this.consumed.set(id,this.used(id)+1);
    return ++this.count;
  }
}

export class RequestMeter {
  private readonly pool:RequestPool;
  private readonly id:string;
  private readonly runId:string;
  private readonly kind:string;
  private readonly reserve:number;
  private readonly options:Options;
  private readonly shared:{sent:number;reported:number;blocked:number};
  private last?:number;
  denied?:AuditError;
  constructor(id:string,run:string,kind:string,pool=new RequestPool(),opts:Options={},parent?:RequestMeter,reserve=0) {
    this.id=parent?.id??id;
    this.pool=parent?.pool??pool;
    this.runId=run;
    this.kind=kind;
    this.options=parent?{onEvent:parent.options.onEvent}:opts;
    this.reserve=Math.max(parent?.reserve??0,reserve);
    this.shared=parent?.shared??{sent:0,reported:0,blocked:0};
  }
  child(kind:string,run=this.runId,retain=0){return new RequestMeter(this.id,run,kind,this.pool,{},this,retain);}
  run<T>(f:()=>T) {return current.run(this,f);}
  get available(){return Math.max(0,this.pool.left(this.id)-this.reserve);}
  snapshot(){
    return {sent:this.shared.sent,task_used:this.pool.used(this.id),batch_used:this.pool.total,
      remaining:Number.isFinite(this.available)?this.available:null,reserved:this.reserve,
      unknown_usage:this.shared.sent-this.shared.reported,blocked:this.shared.blocked};
  }
  private emit(event:Partial<WireEvent>&Pick<WireEvent,'phase'>) {
    this.options.onEvent?.({kind:this.kind,run:this.runId,task:this.pool.used(this.id),total:this.pool.total,usage:null,...event});
  }
  record(usage?:Counts) {
    if(this.last===undefined||!usage) return;
    const number=this.last;
    this.last=undefined;
    this.shared.reported++;
    this.emit({phase:'usage',number,usage:{input:usage.input,output:usage.output,
      cacheRead:usage.cacheRead,cacheWrite:usage.cacheWrite}});
  }
  async send(url:string,init:RequestInit) {
    init.signal?.throwIfAborted();
    // A test can reject an unfrozen input before it consumes a slot or leaves this process.
    this.pool.inspect?.({task:this.id,kind:this.kind,run:this.runId,url,body:init.body});
    let number:number;
    try {number=this.pool.reserve(this.id,this.reserve);}
    catch(e) {
      if(e instanceof AuditError) {
        this.denied=e;
        this.shared.blocked++;
        this.emit({phase:'blocked',reason:e.code});
      }
      throw e;
    }
    this.last=number;
    this.shared.sent++;
    try {
      const pending=fetch(url,init);
      this.emit({phase:'sent',number});
      const response=await pending;
      this.emit({phase:'response',number,status:response.status});
      if(response.ok&&typeof init.body==='string') this.options.observeRequest?.(init.body);
      return response;
    } catch(e) {
      this.emit({phase:'interrupted',number,reason:init.signal?.aborted?'aborted':'transport'});
      throw e;
    }
  }
}

export function activeMeter(){return current.getStore();}
export function meteredFetch(url:string,init:RequestInit) {
  return current.getStore()?.send(url,init)??fetch(url,init);
}
