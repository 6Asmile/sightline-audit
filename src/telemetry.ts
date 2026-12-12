import { mkdirSync } from 'node:fs';
import { appendFile, readFile, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { PgRuns } from './store.ts';
import type { RunEvent } from './runtime.ts';
import { modelCost } from './costs.ts';

export type LogLevel = 'info' | 'warn' | 'error';
type EventFields = {
  level: LogLevel;
  action: string;
  message: string;
  trace_id?: string;
  unit_id?: string;
  code?: string;
  duration_ms?: number;
  input_tokens?: number | null;
  output_tokens?: number | null;
  model_id?: string;
  cost_units?: number;
  cost_rate_version?: string;
  cost_currency?:string;
  state?: 'completed' | 'error' | 'cancelled' | 'interrupted';
  entrypoint?: string;
  task_trace_id?: string;
  cache_read?: number;
  cache_write?: number;
} & Pick<RunEvent,'run_id'|'parent_id'|'protocol'|'turn'|'subagent'|'arg_digest'|'arg_fields'|'cached'|'tool_tokens'|'budget'|'compaction'|'reasoning_tokens'|'stop_reason'>;
type LogEvent = EventFields & { id: string; time: string };
type Buffered = { event: LogEvent; writeFile: boolean };
type Usage = { input:number|null; output:number|null; costs:Record<string,number>; currencies:Record<string,string>;
  cache_read:number; cache_write:number; total_input:number|null; unpriced_calls:number;
  model_calls:number; ocr_calls:number };
const emptyUsage = ():Usage => ({ input:null, output:null, cache_read:0,cache_write:0,total_input:null,unpriced_calls:0,
  costs:Object.create(null), currencies:Object.create(null), model_calls:0, ocr_calls:0 });
const finishes = ['audit.finish','build.finish','release.finish','chat.finish','annotation.finish'];
const modelActions = ['model.end','ocr.end'];
const byTime = (a:LogEvent,b:LogEvent) => a.time.localeCompare(b.time);
const percentile = (values:number[]) => values.sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1] ?? null;

export class Telemetry {
  private readonly file: string;
  private readonly previous: string;
  private readonly workspace:string;
  private database?:PgRuns;
  private buffer: Buffered[] = [];
  private writing?: Promise<void>;
  private inFlight: Buffered[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private loading?: Promise<void>;
  private readonly flushers = new Set<() => void>();
  private readonly rates:()=>string|undefined;
  constructor(directory: string, rates=()=>process.env.AUDIT_COST_RATES) {
    this.rates=rates;
    this.workspace=createHash('sha256').update(directory).digest('hex');
    const folder = join(directory, 'telemetry');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.file = join(folder, 'operations.jsonl');
    this.previous = join(folder, 'operations.previous.jsonl');
  }

  attach(database:PgRuns) {
    this.database=database;
    // Recent fallback logs can be imported again after a restart. PostgreSQL deduplicates their IDs.
    this.loading = this.readLocal().then(events=>this.enqueue(events.slice(-2000).map(event=>({event,writeFile:false}))))
      .catch(()=>{}).finally(()=>{
        this.loading=undefined;
        if (this.flushers.size) this.drain();
        this.finishFlush();
      });
  }

  prune() { return this.database?.pruneTelemetry(this.workspace); }

  private enqueue(entries:Buffered[]) {
    if (!entries.length) return;
    this.buffer.push(...entries);
    while (this.buffer.length > 2000) {
      const lowPriority = this.buffer.findIndex(({event})=>event.level==='info');
      this.buffer.splice(Math.max(0,lowPriority),1);
    }
    if (this.writing) return;
    if (this.buffer.length >= 50) this.drain();
    else this.timer ??= setTimeout(()=>this.drain(),500).unref();
  }

  private drain() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.writing || !this.buffer.length) return;
    this.writing = this.writeBatches().finally(()=>{
      this.writing=undefined;
      if (this.buffer.length) this.drain();
      this.finishFlush();
    });
  }

  private async writeBatches() {
    while (this.buffer.length) {
      const batch = this.inFlight = this.buffer.splice(0,50);
      const local = batch.filter(row=>row.writeFile).map(row=>row.event);
      const [disk,database] = await Promise.allSettled([this.appendLocal(local),this.database?.writeTelemetry(this.workspace,batch.map(row=>row.event))]);
      if (disk.status==='rejected' && (!this.database || database.status==='rejected')) console.error('[telemetry] 无法保存运行记录。');
      this.inFlight = [];
    }
  }

  private finishFlush() {
    if (!this.writing && !this.loading) for (const done of this.flushers) done();
  }

  async flush() {
    this.drain();
    if (this.writing || this.loading) await new Promise<void>(resolve=>{
      const done = () => {
        clearTimeout(timer);
        this.flushers.delete(done);
        resolve();
      };
      const timer=setTimeout(done,2000).unref();
      this.flushers.add(done);
    });
  }

  private async appendLocal(events:LogEvent[]) {
    if (!events.length) return;
    const size = await stat(this.file).then(info=>info.size,error=>{
      if (error.code==='ENOENT') return 0;
      throw error;
    });
    if (size >= 4 * 1024 * 1024) await rename(this.file,this.previous);
    await appendFile(this.file,events.map(event=>JSON.stringify(event)+'\n').join(''),{mode:0o600});
  }
  runtime(scope:string,event:RunEvent,trace_id:string,unit_id?:string) {
    const isOCR=event.tool==='ocr_material' || event.tool==='OCR';
    const action=event.type==='model_start'?'model.start':event.type==='model_end'?'model.end'
      : event.type==='tool_start'? (isOCR?'ocr.start':'tool.start') : event.type==='tool_end' ? (isOCR?'ocr.end':'tool.end') : scope+'.'+event.type;
    // The configured card prices plain input and output only. A cache tariff cannot be inferred.
    const cost=event.cached || event.usage?.cacheRead || event.usage?.cacheWrite ? undefined : modelCost(event.model_id,event.usage,this.rates());
    // Keep the existing trace lookup ID (e.g. a draft) and the enclosing task ID.
    // Tool input/output, credentials, images and user text never enter telemetry.
    const {run_id,parent_id,protocol,turn,subagent,arg_digest,arg_fields,cached,tool_tokens,budget,compaction,reasoning_tokens,stop_reason}=event;
    this.record({level:event.ok===false || event.type==='failure'?'error':event.type==='ocr_fallback'?'warn':'info',action,
      message:event.type==='ocr_fallback' ? '已切换至视觉 OCR。' + (event.summary ?? '') : event.tool ?? scope,
      trace_id,unit_id,model_id:event.model_id,code:event.code,duration_ms:event.duration_ms,
      task_trace_id:event.trace_id,run_id,parent_id,protocol,turn,subagent,arg_digest,arg_fields,cached,tool_tokens,budget,compaction,reasoning_tokens,stop_reason,
      cache_read:event.usage?.cacheRead,cache_write:event.usage?.cacheWrite,
      input_tokens:event.usage?.input,output_tokens:event.usage?.output,...(cost && {cost_units:cost.units,cost_rate_version:cost.version,cost_currency:cost.currency})});
  }

  record(event: EventFields) {
    const line: LogEvent = { ...event, id: randomUUID(), time: new Date().toISOString() };
    this.enqueue([{event:line,writeFile:true}]);
  }

  private async readLocal() {
    return (await Promise.all([this.previous, this.file].map(async file => {
      let raw: string;
      try { raw = await readFile(file, 'utf8'); }
      catch { return []; }
      return raw.split('\n').filter(Boolean).flatMap((line) => {
        try { return [JSON.parse(line) as LogEvent]; }
        catch { return []; }
      });
    }))).flat();
  }

  private async localAndPending() {
    const pending = [...this.inFlight,...this.buffer].map(row=>row.event);
    const local = await this.readLocal();
    return [...new Map([...local,...pending].map(row=>[row.id,row])).values()];
  }

  private async read(trace?:string) {
    await this.flush();
    const [local,durable] = await Promise.all([this.localAndPending(),
      this.database?.readTelemetry(this.workspace,undefined,trace).catch(()=>[]) ?? []]);
    const entries = [...new Map([...local.filter(row=>!trace || row.trace_id===trace),...durable].map(row=>[row.id,row as LogEvent])).values()].sort(byTime);
    return trace ? entries : entries.slice(-5000);
  }
  async logs(level?: string, query = '', limit = 100, trace?: string) {
    const needle = query.toLowerCase();
    return (await this.read(trace)).filter((entry) => (!level || level === entry.level) &&
      (!needle || [entry.action, entry.message, entry.code, entry.trace_id, entry.unit_id,entry.task_trace_id,entry.run_id,entry.parent_id].some((field) => field?.toLowerCase().includes(needle))))
      .reverse().slice(0, limit);
  }

  async traces(limit = 100) {
    const groups = Map.groupBy((await this.read()).filter((entry) => entry.trace_id), (entry) => entry.trace_id!);
    return [...groups.values()].reverse().slice(0, limit).map((group) => {
      const start = group[0];
      const finish = group.findLast((event) => event.state);
      const task_trace_id=group.find(event=>event.parent_id && event.task_trace_id)?.task_trace_id;
      return { trace_id: start.trace_id, task_trace_id, unit_id: start.unit_id, action: start.action, time: start.time, message: start.message,
        duration_ms: finish?.duration_ms, state: finish?.state ??
          (group.some(event=>/\.(?:start|queued|running)$/.test(event.action))?'running':start.level==='error'?'error':'completed'), count: group.length,
        entrypoint: start.entrypoint ?? start.action.split('.')[0], usage:this.usage(group) };
    });
  }

  trace(id: string) { return this.read(id); }

  private accumulateUsage(target:Usage, source:Usage) {
    if (source.input !== null) target.input = (target.input ?? 0) + source.input;
    if (source.total_input !== null) target.total_input = (target.total_input ?? 0) + source.total_input;
    if (source.output !== null) target.output = (target.output ?? 0) + source.output;
    target.model_calls += source.model_calls;
    target.ocr_calls += source.ocr_calls;
    target.cache_read += source.cache_read;
    target.cache_write += source.cache_write;
    target.unpriced_calls += source.unpriced_calls;
    for (const [version,cost] of Object.entries(source.costs)) {
      target.costs[version] = (target.costs[version] ?? 0) + cost;
    }
    Object.assign(target.currencies,source.currencies);
  }

  private addCall(usage:Usage, row:LogEvent) {
    if (row.cached) return;
    if (row.action === 'model.end') usage.model_calls++;
    else if (row.action === 'ocr.end') usage.ocr_calls++;
    else return;
    if (typeof row.input_tokens === 'number') {
      usage.input = (usage.input ?? 0) + row.input_tokens;
      usage.total_input = (usage.total_input ?? 0) + row.input_tokens + (row.cache_read ?? 0) + (row.cache_write ?? 0);
    }
    if (typeof row.output_tokens === 'number') usage.output = (usage.output ?? 0) + row.output_tokens;
    usage.cache_read += row.cache_read ?? 0;
    usage.cache_write += row.cache_write ?? 0;
    const version = row.cost_rate_version;
    if (version && row.cost_units !== undefined) usage.costs[version] = (usage.costs[version] ?? 0) + row.cost_units;
    else usage.unpriced_calls++;
    if (version && row.cost_currency) usage.currencies[version] = row.cost_currency;
  }

  private usage(rows:LogEvent[]) {
    const usage = emptyUsage();
    for (const row of rows) this.addCall(usage,row);
    return usage;
  }

  async metrics(hours: number) {
    const step = (hours <= 24 ? 1 : 6) * 3600000;
    const now = Date.now();
    const last = Math.floor(now / step) * step;
    const start = now - hours * 3600000;
    const first = Math.floor(start / step) * step;
    const buckets = Array.from({ length: (last - first) / step + 1 }, (_, index) => ({
      time: new Date(first + index * step).toISOString(), completed: 0, errors: 0,
    }));
    const byTime = new Map(buckets.map(bucket=>[Date.parse(bucket.time),bucket]));
    const latency: number[] = [];
    const usage = emptyUsage();
    const sources = new Map<string,{total:number;failed:number;latency:number[];ids:Set<string>}>();
    const callsByTrace = new Map<string,Usage>();
    const childTasks = new Map<string,string>();
    const finished = new Set<string>();
    let total = 0, failed = 0, completed = 0;
    const collect = (row:LogEvent) => {
      if (modelActions.includes(row.action)) {
        this.addCall(usage,row);
        if (row.trace_id) {
          if (row.parent_id && row.task_trace_id && row.task_trace_id!==row.trace_id)
            childTasks.set(row.trace_id,row.task_trace_id);
          const calls = callsByTrace.get(row.trace_id) ?? emptyUsage();
          this.addCall(calls,row);
          callsByTrace.set(row.trace_id,calls);
        }
        return;
      }
      if (!finishes.includes(row.action)) return;
      total++;
      if (row.state === 'error') failed++;
      if (row.state === 'completed') completed++;
      const bucket = byTime.get(Math.floor(Date.parse(row.time) / step) * step);
      if (bucket && (row.state === 'completed' || row.state === 'error')) bucket[row.state === 'error' ? 'errors' : 'completed']++;
      const entrypoint = row.entrypoint ?? row.action.split('.')[0];
      const source = sources.get(entrypoint) ?? {total:0,failed:0,latency:[],ids:new Set<string>()};
      source.total++;
      if (row.state === 'error') source.failed++;
      if (row.trace_id) {
        source.ids.add(row.trace_id);
        finished.add(row.trace_id);
      }
      if (row.duration_ms !== undefined) {
        latency.push(row.duration_ms);
        source.latency.push(row.duration_ms);
      }
      sources.set(entrypoint,source);
    };
    await this.flush();
    const fallback = new Map((await this.localAndPending()).filter(row=>Date.parse(row.time)>=start).map(row=>[row.id,row]));
    try {
      if (this.database) for await (const event of this.database.metricEvents(this.workspace,start,[...finishes,...modelActions])) {
        const row = event as LogEvent;
        fallback.delete(row.id);
        collect(row);
      }
    } catch { /* Supplement the records already fetched from the rolling local log. */ }
    for (const row of fallback.values()) collect(row);
    // Child drafts have a separate trace but no independent completion event.
    // Attribute them once to the parent entrypoint, retaining standalone runs.
    for (const [child,task] of childTasks) {
      if (finished.has(child) || !finished.has(task)) continue;
      const calls = callsByTrace.get(task) ?? emptyUsage();
      this.accumulateUsage(calls,callsByTrace.get(child)!);
      callsByTrace.set(task,calls);
    }
    const bySource = [...sources.entries()].map(([entrypoint,source])=>{
      const calls = emptyUsage();
      for (const id of source.ids) {
        const recorded = callsByTrace.get(id);
        if (recorded) this.accumulateUsage(calls,recorded);
      }
      return {entrypoint,total:source.total,failed:source.failed,p95_ms:percentile(source.latency),...calls};
    });
    return {total,failed,p95_ms:percentile(latency),completed,model_calls:usage.model_calls,ocr_calls:usage.ocr_calls,
      usage,sources:bySource,buckets};
  }
}
