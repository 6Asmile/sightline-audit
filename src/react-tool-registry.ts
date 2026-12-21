import Ajv, { type ValidateFunction } from 'ajv';
import { createHash } from 'node:crypto';
import {sha256} from './protocol.ts';
import { currentBudget, type ContextPages } from './agent/budget.ts';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { RepairTracker } from './agent/repair-tracker.ts';
import {invocationRef} from './agent/decision-trace.ts';
import { ValidationError, inputType, problem, type ProblemOrigin } from './agent/tool-problems.ts';
import { AuditError } from './config.ts';
import type { RunEvent } from './runtime.ts';

export type ToolArgs = Record<string, unknown>;
export type ToolResult = { ok: boolean; [key: string]: unknown };
type PiCall = {id:string;update:Parameters<ToolDefinition['execute']>[3];context:Parameters<ToolDefinition['execute']>[4]};
export interface ToolContext { signal: AbortSignal; turn: number; call?:PiCall }
export interface RegisteredTool {
  label?:string; native?:boolean; name: string; description: string; parameters: Record<string, unknown>;
  timeoutMs: number; idempotent: boolean;
  /** Same local feedback for Pi pre-validation and direct dispatch. Never executes an invalid call. */
  feedback?:(args:ToolArgs,result:ToolResult,origin?:ProblemOrigin)=>ToolResult;
  execute(args: ToolArgs, context: ToolContext): Promise<ToolResult>;
}
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item)).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
}
type AttemptEnd=(result:ToolResult)=>void;
export class ToolRegistry {
  private tools = new Map<string, { tool: RegisteredTool; validate: ValidateFunction }>();
  private cache = new Map<string, Promise<ToolResult>>();
  private results = new Set<string>();
  private ajv = new Ajv.default({ strict: true, allErrors: true, allowUnionTypes: true });
  private previousKey = '';
  private repetitions = 0;
  private errors = 0;
  readonly calls: { name: string; args: ToolArgs; output: ToolResult; duration_ms: number; cached: boolean; turn: number }[] = [];
  turn = 0;
  private onEvent?: (event: RunEvent) => void;
  private readonly progress?:RepairTracker;
  issueOf?:(args:ToolArgs)=>string|undefined;
  onAttempt?:(name:string,args:ToolArgs)=>void|AttemptEnd;
  constructor(onEvent?: (event: RunEvent) => void, progress?:RepairTracker) {
    this.onEvent = onEvent;
    this.progress=progress;
  }
  register(tool: RegisteredTool) {
    if (this.tools.has(tool.name)) throw new Error('Duplicate tool: ' + tool.name);
    if (tool.parameters.type !== 'object' || tool.parameters.additionalProperties !== false) throw new Error('Tool schema must be a closed object');
    this.tools.set(tool.name, { tool, validate: this.ajv.compile(tool.parameters) });
    return this;
  }
  /** Preserve Pi's tool result (including images) and the original call ID used for approvals. */
  registerPi(definition: ToolDefinition, options:{timeoutMs:number; cache?:boolean}) {
    const {name,label,description,parameters} = definition;
    return this.register({
      name,label,description,parameters:parameters as Record<string,unknown>,native:true,
      timeoutMs:options.timeoutMs,idempotent:options.cache ?? false,
      execute:async(args,ctx) => {
        if (!ctx.call) throw new AuditError('missing_session','请在会话中执行。');
        const response = await definition.execute(ctx.call.id,args,ctx.signal,ctx.call.update,ctx.call.context);
        const details = response.details as {ok?:boolean;code?:string}|undefined;
        return {ok:details?.ok !== false, response, error_code:details?.code};
      },
    });
  }
  /** The page reader only resolves data returned in this execution. Never opens external resources. */
  pageReader(pages:ContextPages,authorize?:(id:string,ref:string,offset:number,signal?:AbortSignal)=>Promise<boolean>) {
    this.pages = pages;
    const reader = new ToolRegistry(this.onEvent,this.progress);
    reader.registerPi(defineTool({
      name:'read_context_page',label:'读取之前的内容',description:'按折叠引用读取本任务已有的内容。后续页使用返回的 next 作为 offset。',
      parameters:{type:'object',properties:{ref:{type:'string',pattern:'^[0-9a-f]{24}$'},offset:{type:'integer',minimum:0}},
        required:['ref'],additionalProperties:false},
      execute:async (id,args:{ref:string;offset?:number},signal) => {
        const ok=!authorize||await authorize(id,args.ref,args.offset??0,signal);
        signal?.throwIfAborted();
        return {content:ok?pages.read(args.ref,args.offset):[{type:'text' as const,text:'本次查阅未获授权。'}],
          details:ok?{ok}:{ok,code:'denied'}};
      },
    }),{timeoutMs:authorize?125_000:1000});
    this.contextReader=reader;
    const definition=reader.definitions()[0];
    return {...definition,execute:(...params:Parameters<typeof definition.execute>)=>{
      reader.turn=this.turn;
      reader.issueOf=this.issueOf;
      return definition.execute(...params);
    }};
  }
  private scope = new AbortController();
  private pages?: ContextPages;
  private contextReader?:ToolRegistry;
  interrupt() {
    this.scope.abort();
    this.invalidateContext();
  }
  invalidateContext() {
    this.cache.clear();
    this.results.clear();
    this.pages?.invalidate();
    this.previousKey = '';
    this.errors = this.repetitions = 0;
  }
  resume() { if (this.scope.signal.aborted) this.scope = new AbortController(); }
  get(name: string):RegisteredTool|undefined { return this.tools.get(name)?.tool??this.contextReader?.get(name); }
  listSchemas() { return [...this.tools.values()].map(({ tool }) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })); }
  private emit(event: Omit<RunEvent, 'time'>) { this.onEvent?.({ ...currentBudget()?.ids, ...event, time: new Date().toISOString() }); }
  /** Pi can reject malformed arguments before invoking execute. Mirror these failures
   * into the same task ledger without re-executing or accepting the proposed call. */
  private origin(id?:string):ProblemOrigin {
    const budget=currentBudget(), run_id=budget?.ids.run_id, turn=this.turn;
    const call_ref=id&&sha256(id);
    const meter=budget?.snapshot();
    return {turn,run_id,...(call_ref&&{call_ref,invocation_ref:invocationRef(run_id,turn,call_ref)}),
      ...(meter&&{remaining:{requests:meter.requests.remaining,turns:meter.remaining_turns,calls:meter.remaining_calls}})};
  }
  // A draft can identify its own issue. Do not inject an inferred argument
  // into the JSON schema or pass it to the tool implementation.
  private trackingArgs(args:ToolArgs) {
    const issue=this.issueOf?.(args);
    return args.issue===undefined&&issue&&issue!=='single'?{...args,issue}:args;
  }
  rejectedByPi(name:string,raw:unknown,id?:string):ToolResult|undefined {
    if(this.scope.signal.aborted) return;
    if(!this.tools.has(name)&&this.contextReader?.get(name)){
      this.contextReader.turn=this.turn;
      return this.contextReader.rejectedByPi(name,raw,id);
    }
    const entry=this.tools.get(name);
    if(!entry||(!entry.tool.feedback&&!this.progress)||entry.validate(raw)) return;
    const args=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw as ToolArgs:{};
    const invalid:ToolResult={ok:false,error_code:'invalid_tool_arguments',issues:this.schemaProblems(name,entry.validate,raw)};
    const origin=this.origin(id);
    const result=entry.tool.feedback?.(args,invalid,origin)??invalid;
    return this.progress?.after(name,this.trackingArgs(args),result,this.turn,origin)??result;
  }
  private schemaProblems(name:string,validate:ValidateFunction,raw:unknown) {
    // Ajv reports every failed alternative, including legacy input shapes.
    // Describe each invalid field once, preferring the shape exposed to Pi.
    const fields=new Map<string,ReturnType<typeof problem>>();
    for(const error of validate.errors??[]){
      if(error.keyword==='anyOf') continue;
      const parts=error.instancePath.split('/').slice(1).map(s=>s.replaceAll('~1','/').replaceAll('~0','~'));
      const key=error.params.missingProperty??error.params.additionalProperty;
      if(key) parts.push(key);
      const value=parts.reduce<unknown>((row,k)=>row&&typeof row==='object'&&Object.hasOwn(row,k)?(row as ToolArgs)[k]:undefined,raw);
      const path=parts.join('.')||name;
      if(fields.has(path)) continue;
      const allowed=error.params.allowedValues;
      const expected=Array.isArray(allowed)?allowed.join(' | '):error.params.pattern??error.params.type??
        (error.keyword==='required'?'required field':error.keyword==='additionalProperties'?'declared properties only':error.keyword);
      const issue=problem('type_mismatch',path);
      if(Array.isArray(allowed)) issue.repair_options=[String(expected).slice(0,240)];
      fields.set(path,{...issue,expected:String(expected).slice(0,240),received:inputType(value)});
    }
    return [...fields.values()];
  }
  async dispatch(name: string, rawArgs: unknown, outerSignal?: AbortSignal, call?:PiCall): Promise<ToolResult> {
    const started = performance.now();
    const entry = this.tools.get(name);
    let cached = false,executed=false;
    let finishAttempt:AttemptEnd|void=undefined;
    let result: ToolResult;
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? {...rawArgs as ToolArgs} : {};
    let key='';
    try {
    key = name + ':' + createHash('sha256').update(canonicalJson(rawArgs)).digest('hex');
    this.repetitions = key === this.previousKey ? this.repetitions + 1 : 1;
    this.previousKey = key;
    if (outerSignal?.aborted) result = {ok:false,error_code:'cancelled'};
    else if (!entry) result = { ok: false, error_code: 'unknown_tool', available_tools: this.listSchemas().map(tool => tool.name) };
    else if (!entry.validate(rawArgs)) result = { ok: false, error_code: 'invalid_tool_arguments', issues:this.schemaProblems(name,entry.validate,rawArgs), hint: 'Correct the listed JSON paths; do not repeat unchanged arguments.' };
    else {
      finishAttempt=this.onAttempt?.(name,args);
      const paused=this.progress?.before(name,this.trackingArgs(args),this.origin(call?.id));
      const controller = new AbortController();
      const signal = outerSignal ? AbortSignal.any([outerSignal, controller.signal]) : controller.signal;
      const execute = async (): Promise<ToolResult> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let aborted: (() => void) | undefined;
        try {
          return await Promise.race([
            Promise.resolve().then(() => entry.tool.execute(args, { signal, turn: this.turn, call })),
            new Promise<ToolResult>((_, reject) => {
              aborted = () => reject(new AuditError(outerSignal?.aborted ? 'cancelled' : 'tool_timeout', name + ' timed out or was cancelled'));
              signal.addEventListener('abort', aborted, { once: true });
              timer = setTimeout(() => controller.abort(), entry.tool.timeoutMs);
              if (signal.aborted) aborted();
            }),
          ]);
        } catch (error) {
          return { ok: false, ...(error instanceof ValidationError&&{issues:error.issues}), error_code: error instanceof AuditError ? error.code : 'tool_execution_failed',
            message: entry.tool.native && !(error instanceof AuditError) ? '工具执行失败，请检查输入或更换方式。' : error instanceof Error ? error.message : String(error), hint: 'Repair the arguments, choose another observation, or report the actual execution failure.' };
        } finally { if (timer) clearTimeout(timer); if (aborted) signal.removeEventListener('abort', aborted); }
      };
      const existing = entry.tool.idempotent ? this.cache.get(key) : undefined;
      cached = !paused&&Boolean(existing);
      if(paused) result=paused;
      else if (existing) result = { ...await existing, reused:true, duplicate_warning: 'Identical call already executed. Change strategy, inspect a different region, or submit with the existing evidence.' };
      else {
        executed=true;
        const pending = execute();
        if (entry.tool.idempotent) this.cache.set(key, pending);
        result = await pending;
        if (!result.ok && this.cache.get(key) === pending) this.cache.delete(key);
        if (result.ok && entry.tool.idempotent && !signal.aborted) {
          const data = entry.tool.native ? (result.response as {content:unknown}).content : result;
          const signature = name + ':' + createHash('sha256').update(canonicalJson(data)).digest('hex');
          if (this.results.has(signature)) result = {...result,duplicate_warning:'This returned the same information as a previous read. Use it or request a different detail.'};
          this.results.add(signature);
        }
      }
    }
    // Delivery and progress bookkeeping can throw after a successful native call.
    // Preserve the call identity and report that failure through the same exit.
      if(entry?.tool.feedback&&!outerSignal?.aborted) result=entry.tool.feedback(args,result,this.origin(call?.id));
      if(this.progress&&!outerSignal?.aborted) {
        // Registration of a new page or rule happens on delivery. Observe progress
        // only after bounding the actual native content, including deferred page reads.
        const budget=currentBudget();
        if(result.ok&&entry?.tool.native&&result.response&&budget&&call) {
          const response=result.response as Awaited<ReturnType<ToolDefinition['execute']>>;
          result={...result,response:{...response,content:budget.prepareTool(call.id,response.content)}};
        }
        result=this.progress.after(name,this.trackingArgs(args),result,this.turn,this.origin(call?.id));
      }
      finishAttempt?.(result);
      JSON.stringify(result);
      if(!entry?.tool.native) structuredClone(result);
    } catch(error) {
      result=error instanceof AuditError
        ?{ok:false,error_code:error.code,message:error.message}
        :{ok:false,error_code:'tool_delivery_failed',message:'工具结果未能送达，请核对当前状态。'};
      this.cache.delete(key);
    }
    const interrupted=outerSignal?.aborted||Array.isArray(result.issues)&&result.issues.some(p=>!p.retryable);
    if(interrupted) this.repetitions=0;
    this.errors = result.ok||interrupted ? 0 : this.errors + 1;
    if (this.repetitions >= 3 || this.errors >= 4) {
      result = { ...result, correction: 'Repeated calls or errors detected. Stop repeating. Inspect the source index, change tool/region, and resolve outstanding checks before submission.' };
      this.emit({ type: 'loop_guard_triggered', tool: name, code: this.errors >= 4 ? 'consecutive_tool_errors' : 'repeated_tool_call' });
      this.repetitions = 0; this.errors = 0;
    }
    const duration_ms = performance.now() - started;
    // Chat payloads may include private files and images. Keep them out of the trace.
    const input = entry?.tool.native || !key ? {} : args;
    const output = entry?.tool.native ? {ok:result.ok, error_code:result.error_code} : result;
    this.calls.push({ name, args: structuredClone(input), output: structuredClone(output), duration_ms, cached, turn: this.turn });
    this.emit({ type: 'registry_dispatch', tool: name, ok: result.ok, duration_ms, cached, input, output,
      subagent:currentBudget()?.limits.kind,call_ref:call&&sha256(call.id),dispatched:true,executed,
      ...(typeof result.passed==='boolean'||result.passed===null?{condition:result.passed}:{}),
      issue:this.issueOf?.(args),arg_fields:Object.keys(entry?.tool.parameters.properties ?? {}).filter(key=>Object.hasOwn(args,key)),
      turn:this.turn, arg_digest:key.slice(-64), ...(result.error_code && typeof result.error_code === 'string' ? {code:result.error_code} : {}) });
    return result;
  }
  definitions(terminalName?:string): ToolDefinition[] {
    return [...this.tools.values()].map(({ tool }) => defineTool({
      name: tool.name, label: tool.label ?? tool.name, description: tool.description,
      parameters: tool.parameters as ToolDefinition['parameters'],
      execute: async (_id, args: unknown, signal, update, context) => {
        const scope = this.scope.signal;
        const result = await this.dispatch(tool.name, args, signal ? AbortSignal.any([signal,scope]) : scope, {id:_id,update,context});
        const budget = currentBudget();
        const bounded = (content:Awaited<ReturnType<ToolDefinition['execute']>>['content']) =>
          budget && budget.pages===this.pages ? budget.prepareTool(_id,content) : content;
        if (tool.native && result.response) {
          const response = result.response as Awaited<ReturnType<ToolDefinition['execute']>>;
          const notice = result.correction ?? result.duplicate_warning;
          const content=notice||result.issues?[...response.content]:response.content;
          if(result.issues||notice) {
            // Some providers join text parts with a newline. Keep an object result a
            // single JSON document, including the original denial state and message.
            const extra={...(!!result.issues&&{error_code:result.error_code,issues:result.issues}),
              ...(!!notice&&{correction:'已有相同结果，请利用现有信息或换一种方法。'})};
            const first=content[0];
            let data:unknown;
            if(first?.type==='text') try {data=JSON.parse(first.text);} catch { /* text or media */ }
            if(data&&typeof data==='object'&&!Array.isArray(data))
              content[0]={type:'text',text:JSON.stringify({...data,...extra})};
            else content.push({type:'text',text:JSON.stringify(extra)});
          }
          return {...response,content:this.progress&&result.ok&&content===response.content?content:bounded(content)};
        }
        return { content: bounded([{ type: 'text', text: JSON.stringify(result) }]), details: {...result,code:result.error_code}, ...(tool.name === terminalName && result.ok && { terminate: true }) };
      },
    }));
  }
}
