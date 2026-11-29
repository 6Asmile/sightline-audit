import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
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
};
type LogEvent = EventFields & { id: string; time: string };

export class Telemetry {
  private readonly file: string;
  private readonly previous: string;
  private readonly workspace:string;
  private database?:PgRuns;
  private pending=Promise.resolve();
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
    this.persist(this.readLocal());
  }
  private persist(events:LogEvent[]) {
    if (!this.database || !events.length) return;
    const db=this.database;
    this.pending=this.pending.then(()=>db.writeTelemetry(this.workspace,events)).catch(()=>{});
  }
  async flush() {await this.pending;}
  runtime(scope:string,event:RunEvent,trace_id:string,unit_id?:string) {
    const isOCR=event.tool==='ocr_material' || event.tool==='OCR';
    const action=event.type==='model_start'?'model.start':event.type==='model_end'?'model.end'
      : event.type==='tool_start'? (isOCR?'ocr.start':'tool.start') : event.type==='tool_end' ? (isOCR?'ocr.end':'tool.end') : scope+'.'+event.type;
    const cost=modelCost(event.model_id,event.usage,this.rates());
    this.record({level:event.ok===false || event.type==='failure'?'error':'info',action,
      message:event.tool ?? scope,trace_id,unit_id,model_id:event.model_id,code:event.code,duration_ms:event.duration_ms,
      input_tokens:event.usage?.input,output_tokens:event.usage?.output,...(cost && {cost_units:cost.units,cost_rate_version:cost.version,cost_currency:cost.currency})});
  }

  record(event: EventFields) {
    const line: LogEvent = { ...event, id: randomUUID(), time: new Date().toISOString() };
    this.persist([line]);
    try {
      const size = statSync(this.file, { throwIfNoEntry: false })?.size ?? 0;
      if (size >= 4 * 1024 * 1024) renameSync(this.file, this.previous);
      appendFileSync(this.file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    } catch {
      // The request still completes if the local diagnostics disk is unavailable.
      console.error(`[telemetry] ${line.level} ${line.action} ${line.code ?? ''}`.trimEnd());
    }
  }

  private readLocal() {
    return [this.previous, this.file].flatMap((file) => {
      let raw: string;
      try { raw = readFileSync(file, 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
      return raw.split('\n').filter(Boolean).flatMap((line) => {
        try { return [JSON.parse(line) as LogEvent]; }
        catch { return []; }
      });
    });
  }

  private async read(since?:number,trace?:string) {
    await this.flush();
    const local=this.readLocal().filter(row=>(since===undefined || Date.parse(row.time)>=since) && (!trace || row.trace_id===trace));
    const durable:LogEvent[]=await this.database?.readTelemetry(this.workspace,since,trace).catch(()=>[]) ?? [];
    return [...new Map([...local,...durable].map(row=>[row.id,row])).values()].sort((a,b)=>a.time.localeCompare(b.time));
  }
  async logs(level?: string, query = '', limit = 100, trace?: string) {
    const needle = query.toLowerCase();
    return (await this.read(undefined,trace)).filter((entry) => (!level || level === entry.level) && (!trace || trace === entry.trace_id) &&
      (!needle || [entry.action, entry.message, entry.code, entry.trace_id, entry.unit_id].some((field) => field?.toLowerCase().includes(needle))))
      .reverse().slice(0, limit);
  }

  async traces(limit = 100) {
    const groups = Map.groupBy((await this.read()).filter((entry) => entry.trace_id), (entry) => entry.trace_id!);
    return [...groups.values()].reverse().slice(0, limit).map((group) => {
      const start = group[0];
      const finish = group.findLast((event) => event.state);
      return { trace_id: start.trace_id, unit_id: start.unit_id, action: start.action, time: start.time, message: start.message,
        duration_ms: finish?.duration_ms, state: finish?.state ??
          (group.some(event=>/\.(?:start|queued|running)$/.test(event.action))?'running':start.level==='error'?'error':'completed'), count: group.length,
        entrypoint: start.entrypoint ?? start.action.split('.')[0], usage:this.usage(group) };
    });
  }

  trace(id: string) { return this.read(undefined,id); }

  private usage(rows:LogEvent[]) {
    const calls=rows.filter(row=>row.action==='model.end' || row.action==='ocr.end');
    const sum=(key:'input_tokens'|'output_tokens')=>{
      const known=calls.flatMap(row=>typeof row[key]==='number'?[row[key]]:[]);
      return known.length?known.reduce((a,b)=>a+b,0):null;
    };
    const costs=Object.fromEntries([...Map.groupBy(calls.filter(row=>row.cost_rate_version && row.cost_units!==undefined),row=>row.cost_rate_version!).entries()]
      .map(([version,events])=>[version,events.reduce((total,row)=>total+row.cost_units!,0)]));
    const currencies=Object.fromEntries(calls.flatMap(row=>row.cost_rate_version && row.cost_currency ? [[row.cost_rate_version,row.cost_currency]]:[]));
    return { input:sum('input_tokens'), output:sum('output_tokens'), costs,currencies,
      model_calls:calls.filter(row=>row.action==='model.end').length, ocr_calls:calls.filter(row=>row.action==='ocr.end').length };
  }

  async metrics(hours: number) {
    const step = (hours <= 24 ? 1 : 6) * 3600000;
    const now = Date.now();
    const last = Math.floor(now / step) * step;
    const start = now - hours * 3600000;
    const first = Math.floor(start / step) * step;
    const rows = await this.read(start);
    const executions = rows.filter(row=>['audit.finish','build.finish','release.finish','chat.finish','annotation.finish'].includes(row.action));
    const buckets = Array.from({ length: (last - first) / step + 1 }, (_, index) => ({
      time: new Date(first + index * step).toISOString(), completed: 0, errors: 0,
    }));
    const byTime = new Map(buckets.map((bucket) => [Date.parse(bucket.time), bucket]));
    const latency: number[] = [];
    for (const row of executions) {
      const bucket = byTime.get(Math.floor(Date.parse(row.time) / step) * step);
      if (bucket && (row.state==='completed' || row.state==='error')) bucket[row.state === 'error' ? 'errors' : 'completed'] += 1;
      if (row.duration_ms !== undefined) latency.push(row.duration_ms);
    }
    latency.sort((a, b) => a - b);
    const p95 = latency.length ? latency[Math.ceil(latency.length * .95) - 1] : null;
    const usage=this.usage(rows);
    const sources=[...Map.groupBy(executions,row=>row.entrypoint ?? row.action.split('.')[0]).entries()].map(([entrypoint,events])=>{
      const ids=new Set(events.map(row=>row.trace_id));
      const times=events.flatMap(row=>row.duration_ms===undefined?[]:[row.duration_ms]).sort((a,b)=>a-b);
      return {entrypoint,total:events.length,failed:events.filter(row=>row.state==='error').length,
        p95_ms:times.length?times[Math.ceil(times.length*.95)-1]:null,...this.usage(rows.filter(row=>row.trace_id && ids.has(row.trace_id)))};
    });
    return { total: executions.length, failed: executions.filter((row) => row.state === 'error').length, p95_ms: p95,
      completed:executions.filter(row=>row.state==='completed').length, model_calls:usage.model_calls, ocr_calls:usage.ocr_calls,
      usage, sources, buckets };
  }
}
