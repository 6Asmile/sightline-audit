import { AsyncLocalStorage } from 'node:async_hooks';
import { AuditError } from '../config.ts';

type Counts = {input:number;output:number;cacheRead?:number;cacheWrite?:number};
export type WireEvent={phase:'sent'|'response'|'usage'|'interrupted'|'blocked';kind:string;run:string;
  number?:number;task:number;total:number;status?:number;bytes?:number;usage:Counts|null;reason?:string};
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
  private historical=0;
  private attributed=0;
  private readonly holds=new Map<string,Map<symbol,number>>();
  private readonly next=new Map<string,number>();
  continuation(id:string,n:number){
    if(n===0) this.next.delete(id);
    else if(Number.isSafeInteger(n)&&n>0) this.next.set(id,Math.min(this.left(id),Math.max(this.next.get(id)??0,n)));
  }
  queued(id:string){return this.next.get(id)??0;}
  held(id:string){return Math.max(0,...this.holds.get(id)?.values()??[]);}
  protectedElsewhere(id:string) {
    let n=0;
    for(const owner of new Set([...this.holds.keys(),...this.next.keys()]))
      if(id!==owner) n+=Math.max(this.held(owner),this.queued(owner));
    return n;
  }
  // Each task has one continuation. Concurrent/recursive children protect the
  // maximum, not the sum. Other tasks cannot spend these batch slots.
  protect(id:string,count:number) {
    if(!Number.isSafeInteger(count)||count<0||this.left(id)<count)
      throw new AuditError('agent_request_budget','剩余次数不足以保留后续操作。');
    const token=Symbol();
    const claims=this.holds.get(id)??new Map<symbol,number>();
    claims.set(token,count);
    this.holds.set(id,claims);
    return ()=>{
      if(!claims.delete(token)) return;
      if(!claims.size) this.holds.delete(id);
    };
  }
  private readonly restoredLimits=new Map<string,number>();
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
  left(id:string) {return Math.min(this.maximum-this.count-this.protectedElsewhere(id),
    Math.min(this.perTask,this.restoredLimits.get(id)??Infinity)-this.used(id));}
  /** Restore the same task after a user retry, including a fresh process.
   * A still-live pool has already charged these sends. Never charge twice. */
  restore(id:string,used:number,remaining:number|null,batch=used) {
    if(!Number.isSafeInteger(used)||used<0||!Number.isSafeInteger(batch)||batch<used||remaining!==null&&(!Number.isSafeInteger(remaining)||remaining<0))
      throw new AuditError('agent_request_budget','请求用量无法核对。');
    const delta=Math.max(0,used-this.used(id));
    // One pool represents one batch. Earlier task checkpoints can overlap:
    // a batch watermark already includes other tasks' sends. Preserve sends
    // made here after restoration, independently of checkpoint arrival order.
    const historical=delta?Math.max(this.historical,batch,this.attributed+delta):this.historical;
    const next=this.count+(historical-this.historical);
    if(next+this.protectedElsewhere(id)>this.maximum||delta+this.used(id)>Math.min(this.perTask,this.restoredLimits.get(id)??Infinity))
      throw new AuditError('agent_request_budget','原任务已用完可用请求。');
    this.count=next;
    this.historical=historical;
    this.attributed+=delta;
    this.consumed.set(id,this.used(id)+delta);
    if(remaining!==null) this.restoredLimits.set(id,Math.min(this.restoredLimits.get(id)??Infinity,used+remaining));
    if(this.left(id)<=0) throw new AuditError('agent_request_budget','原任务已用完可用请求。');
  }
  reserve(id:string,retain=0,continuation=false) {
    if(!safe(retain)||this.left(id)<=Math.max(retain,this.held(id),continuation?0:this.queued(id)))
      throw new AuditError('agent_request_budget','可用请求次数不足。');
    if(continuation){
      const left=this.queued(id)-1;
      if(left>0) this.next.set(id,left); else this.next.delete(id);
    }
    this.consumed.set(id,this.used(id)+1);
    return ++this.count;
  }
}

export class RequestMeter {
  private readonly pool:RequestPool;
  private readonly id:string;
  private readonly parent:boolean;
  private readonly runId:string;
  private readonly kind:string;
  private readonly reserve:number;
  private readonly options:Options;
  private readonly shared:{sent:number;reported:number;blocked:number;inFlight:number};
  // One meter is used sequentially by a model stream. Concurrent children
  // own separate request handles. Same-run OCR contributes to the run too.
  private readonly local:{unreported:number};
  private last?:number;
  private transmitted?:number;
  get requestNumber(){return this.transmitted;}
  denied?:AuditError;
  constructor(id:string,run:string,kind:string,pool=new RequestPool(),opts:Options={},parent?:RequestMeter,reserve=0) {
    this.parent=!!parent;
    this.id=parent?.id??id;
    this.pool=parent?.pool??pool;
    this.runId=run;
    this.kind=kind;
    this.options=parent?{onEvent:parent.options.onEvent,observeRequest:opts.observeRequest}:opts;
    this.reserve=Math.max(parent?.reserve??0,reserve);
    this.shared=parent?.shared??{sent:0,reported:0,blocked:0,inFlight:0};
    this.local=parent?.runId===run?parent.local:{unreported:0};
  }
  child(kind:string,run=this.runId,retain=0,observeRequest?:Options['observeRequest']){
    return new RequestMeter(this.id,run,kind,this.pool,{observeRequest},this,retain);
  }
  run<T>(f:()=>T) {return current.run(this,f);}
  get localUnknown(){return this.local.unreported;}
  protect(count:number){return this.pool.protect(this.id,count);}
  continueWith(n:number){if(!this.parent) this.pool.continuation(this.id,n);}
  get retained(){return Math.max(this.reserve,this.pool.held(this.id),this.parent?this.pool.queued(this.id):0);}
  get available(){return Math.max(0,this.pool.left(this.id)-this.retained);}
  snapshot(){
    const left=this.pool.left(this.id);
    const retained=Math.max(this.retained,this.pool.queued(this.id));
    const limited=(n:number)=>Number.isFinite(n)?n:null;
    return {sent:this.shared.sent,task_used:this.pool.used(this.id),batch_used:this.pool.total,
      batch_limit:limited(this.pool.maximum),task_limit:limited(this.pool.perTask),
      unused:limited(left),free:limited(Math.max(0,left-retained)),
      remaining:Number.isFinite(this.available)?this.available:null,reserved:this.retained,
      in_flight:this.shared.inFlight,continuation:this.pool.queued(this.id),batch_reserved_elsewhere:this.pool.protectedElsewhere(this.id),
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
    this.local.unreported--;
    this.emit({phase:'usage',number,usage:{input:usage.input,output:usage.output,
      cacheRead:usage.cacheRead,cacheWrite:usage.cacheWrite}});
  }
  async send(url:string,init:RequestInit) {
    init.signal?.throwIfAborted();
    // A test can reject an unfrozen input before it consumes a slot or leaves this process.
    this.pool.inspect?.({task:this.id,kind:this.kind,run:this.runId,url,body:init.body});
    let number:number;
    try {number=this.pool.reserve(this.id,this.reserve,!this.parent);}
    catch(e) {
      if(e instanceof AuditError) {
        this.denied=e;
        this.shared.blocked++;
        this.emit({phase:'blocked',reason:e.code});
      }
      throw e;
    }
    this.last=number;
    this.transmitted=number;
    this.shared.sent++;
    this.shared.inFlight++;
    this.local.unreported++;
    try {
      const pending=fetch(url,init);
      this.emit({phase:'sent',number,...(typeof init.body==='string'&&{bytes:Buffer.byteLength(init.body)})});
      const response=await pending;
      this.emit({phase:'response',number,status:response.status});
      if(response.ok&&typeof init.body==='string') this.options.observeRequest?.(init.body);
      return response;
    } catch(e) {
      this.emit({phase:'interrupted',number,reason:init.signal?.aborted?'aborted':'transport'});
      throw e;
    } finally { this.shared.inFlight--; }
  }
}

export function activeMeter(){return current.getStore();}
export function meteredFetch(url:string,init:RequestInit) {
  return current.getStore()?.send(url,init)??fetch(url,init);
}
