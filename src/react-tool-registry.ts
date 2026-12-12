import Ajv, { type ValidateFunction } from 'ajv';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { AuditError } from './config.ts';
import type { RunEvent } from './runtime.ts';

export type ToolArgs = Record<string, unknown>;
export type ToolResult = { ok: boolean; [key: string]: unknown };
export interface ToolContext { signal: AbortSignal; turn: number }
export interface RegisteredTool {
  name: string; description: string; parameters: Record<string, unknown>;
  timeoutMs: number; idempotent: boolean;
  execute(args: ToolArgs, context: ToolContext): Promise<ToolResult>;
}
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item)).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
}
export class ToolRegistry {
  private tools = new Map<string, { tool: RegisteredTool; validate: ValidateFunction }>();
  private cache = new Map<string, Promise<ToolResult>>();
  private ajv = new Ajv.default({ strict: true, allErrors: true, allowUnionTypes: true });
  private previousKey = '';
  private repetitions = 0;
  private errors = 0;
  readonly calls: { name: string; args: ToolArgs; output: ToolResult; duration_ms: number; cached: boolean; turn: number }[] = [];
  turn = 0;
  private onEvent?: (event: RunEvent) => void;
  constructor(onEvent?: (event: RunEvent) => void) { this.onEvent = onEvent; }
  register(tool: RegisteredTool) {
    if (this.tools.has(tool.name)) throw new Error('Duplicate tool: ' + tool.name);
    if (tool.parameters.type !== 'object' || tool.parameters.additionalProperties !== false) throw new Error('Tool schema must be a closed object');
    this.tools.set(tool.name, { tool, validate: this.ajv.compile(tool.parameters) });
    return this;
  }
  get(name: string) { return this.tools.get(name)?.tool; }
  listSchemas() { return [...this.tools.values()].map(({ tool }) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })); }
  private emit(event: Omit<RunEvent, 'time'>) { this.onEvent?.({ ...event, time: new Date().toISOString() }); }
  async dispatch(name: string, rawArgs: unknown, outerSignal?: AbortSignal): Promise<ToolResult> {
    const started = performance.now();
    const entry = this.tools.get(name);
    let cached = false;
    let result: ToolResult;
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs as ToolArgs : {};
    if (!entry) result = { ok: false, error_code: 'unknown_tool', available_tools: this.listSchemas().map(tool => tool.name) };
    else if (!entry.validate(rawArgs)) result = { ok: false, error_code: 'invalid_tool_arguments', errors: structuredClone(entry.validate.errors), hint: 'Correct the listed JSON paths; do not repeat unchanged arguments.' };
    else {
      const key = name + ':' + canonicalJson(args);
      this.repetitions = key === this.previousKey ? this.repetitions + 1 : 1;
      this.previousKey = key;
      const controller = new AbortController();
      const signal = outerSignal ? AbortSignal.any([outerSignal, controller.signal]) : controller.signal;
      const execute = async (): Promise<ToolResult> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let aborted: (() => void) | undefined;
        try {
          return await Promise.race([
            Promise.resolve().then(() => entry.tool.execute(args, { signal, turn: this.turn })),
            new Promise<ToolResult>((_, reject) => {
              aborted = () => reject(new AuditError(outerSignal?.aborted ? 'cancelled' : 'tool_timeout', name + ' timed out or was cancelled'));
              signal.addEventListener('abort', aborted, { once: true });
              timer = setTimeout(() => controller.abort(), entry.tool.timeoutMs);
              if (signal.aborted) aborted();
            }),
          ]);
        } catch (error) {
          return { ok: false, error_code: error instanceof AuditError ? error.code : 'tool_execution_failed',
            message: error instanceof Error ? error.message : String(error), hint: 'Repair the arguments, choose another observation, or report the actual execution failure.' };
        } finally { if (timer) clearTimeout(timer); if (aborted) signal.removeEventListener('abort', aborted); }
      };
      const existing = entry.tool.idempotent ? this.cache.get(key) : undefined;
      cached = Boolean(existing);
      if (existing) result = { ...await existing, duplicate_warning: 'Identical call already executed. Change strategy, inspect a different region, or submit with the existing evidence.' };
      else {
        const pending = execute();
        if (entry.tool.idempotent) this.cache.set(key, pending);
        result = await pending;
        if (!result.ok) this.cache.delete(key);
      }
    }
    this.errors = result.ok ? 0 : this.errors + 1;
    if (this.repetitions >= 3 || this.errors >= 4) {
      result = { ...result, correction: 'Repeated calls or errors detected. Stop repeating. Inspect the source index, change tool/region, and resolve outstanding checks before submission.' };
      this.emit({ type: 'loop_guard_triggered', tool: name, code: this.errors >= 4 ? 'consecutive_tool_errors' : 'repeated_tool_call' });
      this.repetitions = 0; this.errors = 0;
    }
    const duration_ms = performance.now() - started;
    this.calls.push({ name, args: structuredClone(args), output: structuredClone(result), duration_ms, cached, turn: this.turn });
    this.emit({ type: 'registry_dispatch', tool: name, ok: result.ok, duration_ms, cached, input: args, output: result });
    return result;
  }
  definitions(terminalName?:string): ToolDefinition[] {
    return [...this.tools.values()].map(({ tool }) => defineTool({
      name: tool.name, label: tool.name, description: tool.description,
      parameters: tool.parameters as ToolDefinition['parameters'],
      execute: async (_id, args: unknown, signal?: AbortSignal) => {
        const result = await this.dispatch(tool.name, args, signal);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result, ...(tool.name === terminalName && result.ok && { terminate: true }) };
      },
    }));
  }
}
