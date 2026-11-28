import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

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
  state?: 'completed' | 'error';
};
type LogEvent = EventFields & { id: string; time: string };

export class Telemetry {
  private readonly file: string;
  private readonly previous: string;
  constructor(directory: string) {
    const folder = join(directory, 'telemetry');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.file = join(folder, 'operations.jsonl');
    this.previous = join(folder, 'operations.previous.jsonl');
  }

  record(event: EventFields) {
    const line: LogEvent = { ...event, id: randomUUID(), time: new Date().toISOString() };
    try {
      const size = statSync(this.file, { throwIfNoEntry: false })?.size ?? 0;
      if (size >= 4 * 1024 * 1024) renameSync(this.file, this.previous);
      appendFileSync(this.file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    } catch {
      // The request still completes if the local diagnostics disk is unavailable.
      console.error(`[telemetry] ${line.level} ${line.action} ${line.code ?? ''}`.trimEnd());
    }
  }

  private read() {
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

  logs(level?: string, query = '', limit = 100, trace?: string) {
    const needle = query.toLowerCase();
    return this.read().filter((entry) => (!level || level === entry.level) && (!trace || trace === entry.trace_id) &&
      (!needle || [entry.action, entry.message, entry.code, entry.trace_id, entry.unit_id].some((field) => field?.toLowerCase().includes(needle))))
      .reverse().slice(0, limit);
  }

  traces(limit = 100) {
    const groups = Map.groupBy(this.read().filter((entry) => entry.trace_id), (entry) => entry.trace_id!);
    return [...groups.values()].reverse().slice(0, limit).map((group) => {
      const start = group[0];
      const finish = group.findLast((event) => event.state);
      return { trace_id: start.trace_id, unit_id: start.unit_id, action: start.action, time: start.time, message: start.message,
        duration_ms: finish?.duration_ms, state: finish?.state ?? 'running', count: group.length };
    });
  }

  trace(id: string) { return this.read().filter((entry) => entry.trace_id === id); }

  metrics(hours: number) {
    const step = (hours <= 24 ? 1 : 6) * 3600000;
    const now = Date.now();
    const last = Math.floor(now / step) * step;
    const start = now - hours * 3600000;
    const first = Math.floor(start / step) * step;
    const rows = this.read().filter((row) => Date.parse(row.time) >= start);
    const executions = rows.filter((row) => row.action === 'audit.finish');
    const buckets = Array.from({ length: (last - first) / step + 1 }, (_, index) => ({
      time: new Date(first + index * step).toISOString(), completed: 0, errors: 0,
    }));
    const byTime = new Map(buckets.map((bucket) => [Date.parse(bucket.time), bucket]));
    const latency: number[] = [];
    for (const row of executions) {
      const bucket = byTime.get(Math.floor(Date.parse(row.time) / step) * step);
      if (bucket) bucket[row.state === 'error' ? 'errors' : 'completed'] += 1;
      if (row.duration_ms !== undefined) latency.push(row.duration_ms);
    }
    latency.sort((a, b) => a - b);
    const p95 = latency.length ? latency[Math.ceil(latency.length * .95) - 1] : null;
    const calls = rows.filter((row) => row.action === 'model.end' || row.action === 'ocr.end');
    const tokenTotal = (key: 'input_tokens' | 'output_tokens') => {
      const known = calls.flatMap((row) => typeof row[key] === 'number' ? [row[key]] : []);
      return known.length ? known.reduce((sum, value) => sum + value, 0) : null;
    };
    return { total: executions.length, failed: executions.filter((row) => row.state === 'error').length, p95_ms: p95,
      model_calls: calls.length, usage: { input: tokenTotal('input_tokens'), output: tokenTotal('output_tokens') }, buckets };
  }
}
