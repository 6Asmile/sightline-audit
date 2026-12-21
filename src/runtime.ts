import {sha256} from './protocol.ts';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { AgentEvent } from '@earendil-works/pi-agent-core';
import type { ImageContent } from '@earendil-works/pi-ai';
import { AuditError, projectDir, type Config } from './config.ts';
import { openChatModel, upstreamSummary, type ChatRole, type ModelUsage } from './models.ts';
import type { ReasoningMode } from './models/dialect-registry.ts';
import { NoopCompactor, assertPinnedState, type ContextCompactor, type PinnedState } from './context/compactor.ts';
import { isolatedMemory, type MemoryProvider, type MemoryScope, type MemoryEpisode } from './memory/provider.ts';
import type { ToolRegistry } from './react-tool-registry.ts';
import { providerStatus, resilientStream, transientRequest } from './runtime-transport.ts';
import { RunBudget, type PreviousUsage, estimateMessage, estimateText, isBudgetLimit } from './agent/budget.ts';
import {callIdentity} from './agent/decision-trace.ts';
import {canonicalJson} from './react-tool-registry.ts';
import {ToolDelivery} from './agent/tool-delivery.ts';
import {projectTask,reviewBoundary,reviewOpportunity,type CompletionCheck} from './agent/task-progress.ts';
import { protocolFor } from './models/transport.ts';

export type RunEvent = {
  type: 'start' | 'tool_start' | 'tool_end' | 'model_start' | 'model_end' | 'finish' | 'failure' | 'registry_dispatch' | 'context_compacted' | 'context_budget' | 'memory_recalled' | 'memory_recorded' | 'loop_guard_triggered' | 'verdict_repair' | 'fallback_triggered' | 'model_retry' | 'ocr_fallback' | 'completion_check' | 'completion_blocked' | 'request_meter' | 'budget_exhausted' | 'evidence_diagnosed' | 'evidence_disputed' | 'evidence_repair_attempted' | 'evidence_repair_verified' | 'verification_reused' | 'check_revision' | 'decision_budget' | 'tool_proposed' | 'tool_preflight' | 'repair_progress' | 'tool_feedback';
  time: string;
  trace_id?: string;
  run_id?: string;
  parent_id?: string;
  call_ref?:string;
  dispatched?:boolean;
  executed?:boolean;
  condition?:boolean|null;
  arg_digest?: string;
  issue?:string;
  arg_fields?: string[];
  protocol?: string;
  reasoning_tokens?: number;
  compaction?: {before:number;after:number;emergency:boolean;references:number};
  budget?: ReturnType<RunBudget['snapshot']>;
  tool_tokens?: {original:number; delivered:number};
  tool?: string;
  ok?: boolean;
  usage?: ModelUsage;
  code?: string;
  stop_reason?: string;
  model_id?: string;
  duration_ms?: number;
  subagent?: string;
  summary?: string;
  input?: unknown;
  output?: unknown;
  cached?: boolean;
  turn?: number;
};

export type RunOptions = {
  traceId?: string;
  requestPool?:import('./agent/request-meter.ts').RequestPool;
  observeRequest?:(body:string)=>void;
  previousUsage?:PreviousUsage;
  /** Opt in for tools that update the same task state within a single assistant turn. */
  toolExecution?: 'sequential' | 'parallel';
  maxTurns?: number;
  initialTurns?: number;
  maxToolCalls?: number;
  maxTokens?: number;
  onSession?: (session: Pick<Awaited<ReturnType<typeof createAgentSession>>['session'], 'steer' | 'followUp' | 'abort'> | undefined) => void;
  role: ChatRole;
  reasoningMode?: ReasoningMode;
  promptCacheKey?: string;
  modelId?: string;
  system: string;
  prompt: string;
  images?: ImageContent[];
  tools?: ToolDefinition[];
  toolRegistry?: ToolRegistry;
  authorizePage?:Parameters<ToolRegistry['pageReader']>[1];
  visibleTool?:(name:string)=>boolean;
  visibleField?:(name:string,key:string)=>boolean;
  contextCompactor?: ContextCompactor;
  pinned?: () => PinnedState;
  completionCheck?:CompletionCheck;
  reservePolicy?:Partial<import('./agent/budget-policy.ts').ReviewPolicy>;
  memoryProvider?: MemoryProvider;
  memoryScope?: MemoryScope;
  memoryEpisode?: () => Omit<MemoryEpisode, 'scope' | 'timestamp'>;
  sessionManager?: SessionManager;
  perRequestTimeoutMs?: number;
  allowReplay?:()=>boolean;
  sessionTimeoutMs?: number;
  onTurnBeforeModel?: (turn: number, state: ReturnType<RunBudget['snapshot']>) => string | undefined;
  terminalTool?: { required?: boolean; finalTurns?: number; name: string; accepted: () => boolean; onAttempt?: () => void;
    afterTurn?:(budget:ReturnType<RunBudget['snapshot']>)=>{pause:boolean;detail:{tool:string;code:string}}|undefined };
  skill?: 'rule-analysis';
  skills?: string[];
  subagent?: string;
  manager?: SessionManager;
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  history?: { role: 'user' | 'assistant'; text: string }[];
  onText?: (text: string) => void;
  preserveText?:()=>boolean;
};

function modelFailure(message: string) {
  const status=providerStatus(message);
  if (status==='404'||/model_not_found|model\s+(?:does not exist|not found)/i.test(message)) {
    return new AuditError('model_not_found', '当前接入点无法调用该模型。请核对模型 ID、地域与权限。');
  }
  if (status==='401'||status==='403'||/invalid_api_key|permission_denied/i.test(message)) {
    return new AuditError('model_access_denied', '模型服务拒绝访问。请检查密钥与地域。');
  }
  if (status==='429'||status==='402'||/rate_limit|insufficient_quota/i.test(message)) {
    return new AuditError('model_rate_limited', '模型服务限流或额度不足。');
  }
  if(!status&&transientRequest(message)) return new AuditError('model_connection_failed','模型连接中断，请查看已完成的操作。');
  return new AuditError('model_failed', '模型服务执行失败。');
}

export async function runAgent(cfg: Pick<Config, 'model' | 'modelTimeout' | 'data'> & Partial<Pick<Config,'costRates'>>, options: RunOptions) {
  if (options.signal?.aborted) throw new AuditError('cancelled', '运行已取消');
  const agentDir = join(cfg.data, 'pi');
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  let requireAction=false;
  const { runtime, model } = await openChatModel(cfg, options.role, options.modelId, {
    reasoningMode: options.reasoningMode, promptCacheKey: options.promptCacheKey, requireAction:()=>requireAction,
  });
  const protocol=protocolFor(cfg.model).protocol;
  const settings = SettingsManager.inMemory();
  const tools = options.toolRegistry?.definitions(options.terminalTool?.name) ?? options.tools ?? [];
  const delivered=new ToolDelivery();
  const budget = new RunBudget({window:model.contextWindow, output:model.maxTokens, costRates:cfg.costRates,
    timeout:options.sessionTimeoutMs ?? cfg.modelTimeout,maxTokens:options.maxTokens,maxToolCalls:options.maxToolCalls,traceId:options.traceId,
    maxTurns:Math.min(options.initialTurns??Infinity,options.maxTurns??4),kind:options.subagent,pool:options.requestPool,previousUsage:options.previousUsage,
    onRequest:event=>emit({type:event.phase==='blocked'?'budget_exhausted':'request_meter',
      turn:turns,code:event.reason,output:event}),
    observeRequest:body=>{
      options.observeRequest?.(body);
      if(!delivered.pending) return;
      const outputs=delivered.received(body);
      if(outputs.length) emit({type:'tool_feedback',turn:turns,output:{request:budget.meter.requestNumber,outputs}});
    },
    reserveReview:!!options.completionCheck,reservePolicy:options.reservePolicy});
  const reader = tools.length ? options.toolRegistry?.pageReader(budget.pages,options.authorizePage) : undefined;
  if (reader) tools.push(reader);
  const skills = [...new Set([...(options.skill ? [options.skill] : []), ...options.skills ?? []])];
  if (skills.some(name => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)))
    throw new AuditError('invalid_skill','审核能力名称无效');
  const skillPaths = skills.map(name => join(projectDir, 'skills', name, 'SKILL.md'));
  const instructions = await Promise.all(skillPaths.map(async path => (await readFile(path,'utf8')).replace(/^---\r?\n[\s\S]*?\r?\n---\s*/, '')));
  const system = [options.system,...instructions].join('\n\n');
  const resourceLoader = new DefaultResourceLoader({
    cwd: projectDir, agentDir, settingsManager: settings,
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    additionalSkillPaths: skillPaths, systemPromptOverride: () => system,
  });
  await resourceLoader.reload();
  const manager = options.sessionManager ?? options.manager ?? SessionManager.inMemory(projectDir);
  for (const message of options.history ?? []) {
    const content = [{ type: 'text' as const, text: message.text }];
    const timestamp = Date.now();
    if (message.role === 'user') manager.appendMessage({ role: 'user', content, timestamp });
    else manager.appendMessage({
      role: 'assistant', api: model.api, provider: model.provider, model: model.id, content, timestamp, stopReason: 'stop',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
  }
  const { session, modelFallbackMessage } = await createAgentSession({
    cwd: projectDir, agentDir, modelRuntime: runtime, model, thinkingLevel: 'off',
    settingsManager: settings, resourceLoader, sessionManager: manager,
    customTools: tools, tools: tools.map((tool) => tool.name),
  });
  if (options.toolExecution) session.agent.toolExecution=options.toolExecution;

  const emit = (event: Omit<RunEvent, 'time'>) => options.onEvent?.({ ...budget.ids, protocol, ...event, time: new Date().toISOString(),
    ...(options.subagent && {subagent:options.subagent}) });
  const deadline = AbortSignal.timeout(options.sessionTimeoutMs ?? cfg.modelTimeout);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const abort = () => { void session.abort().catch(() => undefined); };
  let turns = 0;
  let lastProgress:string|undefined;
  let modelStarted=0;
  const toolStarted=new Map<string,number>();
  const takeTool=()=>{
    if(budget.calls>=(options.maxToolCalls??Infinity)) {
      budgetError=new AuditError('agent_tool_budget','已达到本次工具调用上限。');
      return false;
    }
    budget.calls++;
    return true;
  };
  const identity=(id:string)=>callIdentity(protocol,id,budget.ids.run_id,turns);
  // A failed stream may contain tool calls without a Pi execution event.
  // Keep the identity from the originating turn, even on cancellation.
  const pendingCalls=new Map<string,{ids:ReturnType<typeof identity>;tool:string;turn:number}>();
  const preflight=(id:string,tool:string,code:string,issues?:unknown)=>{
    const fields=Array.isArray(issues)?issues.slice(0,8).map(({cause,field_path})=>({
      cause,field_path:String(field_path??'').replace(/[^a-zA-Z0-9_.[\]-]/g,'').slice(0,100)
    })):[];
    pendingCalls.delete(id);
    emit({type:'tool_preflight',turn:turns,tool,call_ref:sha256(id),code,ok:false,
      output:{...identity(id),stage:'preflight',code,dispatched:false,executed:false,...(fields.length&&{issues:fields})}});
  };
  const unvalidated=new Map<string,unknown>();
  const rejected=new Map<string,string>();
  let turnLimit = false;
  let budgetError: AuditError | undefined;
  let mixedTerminalCall = false;
  const terminalTool = options.terminalTool;
  const compactor: ContextCompactor = options.contextCompactor ?? new NoopCompactor();
  const memory = options.memoryScope ? isolatedMemory(options.memoryScope, options.memoryProvider) : undefined;
  const nativeTransform = session.agent.transformContext?.bind(session.agent);
  const fixed = estimateText(system) + estimateText(JSON.stringify(tools.map(({name,description,parameters})=>({name,description,parameters}))));
  let contextCompacted = false;
  const reconsidered=new Set<string>();
  let localReply:string|undefined;
  let reviewPending:ReturnType<typeof reviewOpportunity>;
  let remainingWork:string[]=[];
  session.agent.transformContext = async (messages, activeSignal) => {
    if (activeSignal?.aborted) throw new AuditError('cancelled', '运行已取消');
    requireAction=reviewPending==='authorization';
    const pinned = options.pinned?.();
    const checked=rejected.size?messages.map(row=>{
      if(row.role!=='toolResult'||!row.isError) return row;
      const summary=rejected.get(row.toolCallId);
      return summary?{...row,content:[{type:'text' as const,text:summary}]}:row;
    }):messages;
    const view = reader ? budget.pages.view(checked) : checked;
    let result = compactor.restoreView?.(view) ?? view;
    const size = (rows:typeof messages) => rows.reduce((n,item)=>n+estimateMessage(item),rows.some(m=>m.role==='system') ? 0 : fixed);
    const start = size(result);
    if (pinned) {
      const snapshot = structuredClone(pinned);
      const live='live' in snapshot;
      const emergency = start + estimateText(JSON.stringify(live?snapshot.live??{}:[snapshot.evidence,snapshot.plan,snapshot.checks,snapshot.repair])) >= budget.capacity * .90;
      const ctx = { messages:result, pinned: structuredClone(snapshot), turn: turns, emergency, pages:reader ? budget.pages : undefined,
        nativeTransform: nativeTransform ? (rows: typeof messages) => nativeTransform(rows, activeSignal) : undefined };
      if (compactor.shouldCompact(ctx)) {
        const compressed = await compactor.compact(ctx);
        assertPinnedState(snapshot, compressed.pinned);
        result = compressed.messages;
        if (compressed.compacted) {
          contextCompacted = true;
          emit({ type: 'context_compacted', turn: turns, summary: compactor.name,
            compaction:{before:start,after:size(result),emergency,references:budget.pages.size},
            input:{tokens:start,emergency},output:{tokens:size(result),references:budget.pages.size} });
        }
      } else if (nativeTransform) result = await nativeTransform(result, activeSignal);
      // Validate the full pinned state, but only reinject the changing indexes.
      const indexes = { evidence: snapshot.evidence, plan: snapshot.plan, checks: snapshot.checks ?? [], ...(snapshot.repair!==undefined&&{repair:snapshot.repair}),
        ...(contextCompacted && { quotes: snapshot.quotes, task:snapshot.task }) };
      if(live) {
        result=projectTask(result,snapshot.live,budget,budget.turnLimit-turns,!!reviewPending,
          output=>{
            // A second text answer cannot deliver a receipt. Pi still owns
            // the decision, including clarification or changing its proposal.
            if(reviewPending==='pending_draft'&&output.opportunities===1&&output.eligible.length) requireAction=true;
            emit({type:'decision_budget',turn:turns,output});
          });
        if(reviewPending) {
          const content=reviewPending==='authorization'
            ?'逐项确认已开启。结合已获结果继续未完成的事项，直接提出所需操作。仅缺用户事实时说明缺口。'
            :reviewPending==='review_goal'
            ?'对照用户原话核对最终交付目标。查阅材料是一次操作。按需修正理解，保留用户的权限限制。'
            :reviewPending==='prepare_draft'
            ?'仍需有效草稿。检查未解决的问题，复用已有材料。'
            :reviewPending==='select_excerpt'
            ?'原文位置未确认。用 read_chat_attachment 的 recheck_line 复读有疑问的行，或用 update_audit_task 的 output.items 按顺序选取已核实的行。请勿重复未定位的答案。'
            :'正式审核还没有回执。请对照用户要求补完仍可办理的事项。确实缺少关键信息时向用户提问。';
          result=[...result,{role:'system',content:[content,...remainingWork].join(' '),timestamp:Date.now()}];
          reviewPending=undefined;
        }
      } else if (indexes.evidence.length || indexes.plan.length || indexes.checks.length || snapshot.repair || contextCompacted) {
        const summary = { role: 'user' as const, content: [{ type: 'text' as const, text: '<pinned_state>\n' + JSON.stringify(indexes) + '\n</pinned_state>' }], timestamp: Date.now() };
        // Keep the active response paired with its assistant tool call and last in the chat.
        const insert = snapshot.task && result.at(-1)?.role==='toolResult' ? result.findLastIndex(m=>m.role==='assistant') : -1;
        result = result.toSpliced(insert < 0 ? result.length : insert,0,summary);
      }
    } else if (nativeTransform) result = await nativeTransform(result, activeSignal);
    const reminder = options.onTurnBeforeModel?.(turns,budget.snapshot());
    if (reminder) result = [...result, { role: options.completionCheck?'system':'user', content: [{ type: 'text', text: reminder }], timestamp: Date.now() }];
    // Pi declares executable tools in system messages. Expose recovery only once
    // there is something to read and leave the normal tool prefix untouched.
    if (options.visibleTool||options.visibleField||reader) result=result.map(m=>m.role==='system' && m.toolsAdded
      ? {...m,toolsAdded:m.toolsAdded.filter(t=>t.name===reader?.name?budget.pages.size>0:options.visibleTool?.(t.name)??true)
        .map(t=>{
          // Retain the original Pi validator for in-flight legacy calls.
          type Variant={deprecated?:boolean};
          const fields=Object.entries((t.parameters as {properties?:Record<string,Variant&{items?:{anyOf?:Variant[]}}>}).properties??{});
          const visible=fields.filter(([key,f])=>!f.deprecated&&options.visibleField?.(t.name,key)!==false).map(([key,f])=>{
            const choices=f.items?.anyOf;
            if(!choices?.some(v=>v.deprecated))return [key,f];
            const active=choices.filter(v=>!v.deprecated);
            return [key,{...f,items:active.length===1?active[0]:{...f.items,anyOf:active}}];
          });
          return {...t,parameters:{...t.parameters,properties:Object.fromEntries(visible)}};
        })} : m);
    const tokens = size(result);
    try { budget.checkRequest(tokens); }
    catch (error) { if (error instanceof AuditError) budgetError=error; throw error; }
    emit({type:'context_budget',turn:turns,budget:budget.snapshot()});
    return result;
  };
  const finalTurns = terminalTool?.finalTurns ?? 0;
  const limitToTerminal = (turn:number) =>
    !!terminalTool && finalTurns > 0 && turn > budget.turnLimit - finalTurns;
  if (terminalTool?.required) {
    const prepare = session.agent.prepareNextTurnWithContext;
    session.agent.prepareNextTurnWithContext = async (request, activeSignal) => {
      const update = await prepare?.(request, activeSignal);
      if (!limitToTerminal(turns + 1)) return update;
      const context = update?.context ?? request.context;
      return { ...update, context: { ...context, tools: context.tools?.filter(tool => tool.name === terminalTool.name) } };
    };
    session.agent.finishTurn = (end,activeSignal) => {
      if(terminalTool.accepted()) return {action:'end'};
      if(!signal.aborted&&!activeSignal?.aborted&&!budgetError&&!providerError&&end.message.stopReason!=='error'&&
         turns<budget.turnLimit) {
        const review=terminalTool.afterTurn?.(budget.snapshot());
        if(review) {
          emit({type:'loop_guard_triggered',turn:turns,tool:review.detail.tool,code:review.pause?'agent_no_progress':'repair_stalled',
            ok:false,output:review.detail});
          if(review.pause) {
            budgetError=new AuditError('agent_no_progress','多次核对仍未解决同一问题。请核对资料、规则范围或申报信息后再继续。');
            return {action:'end'};
          }
        }
      }
      return {action:'continue'};
    };
  } else if(options.completionCheck) {
    const original=session.agent.finishTurn;
    session.agent.finishTurn=async (end,activeSignal)=>{
      const prior=await original?.(end,activeSignal);
      if(prior) return prior;
      if(signal.aborted||activeSignal?.aborted||session.agent.hasQueuedMessages()) return;
      if(end.toolResults.length) {
        const state=options.completionCheck!();
        if(options.initialTurns && state.progress!==lastProgress && !state.stalled && !state.refused &&
           !state.completed && !state.clarification && (state.intent==='audit'||state.draft||state.missingPreview)){
          // A draft first seen on the last exploration turn still needs a
          // decision. Do not extend a ready draft for unrelated searches.
          const ceiling=options.maxTurns??4;
          budget.allowContinuation(state.readyToDecide?Math.min(turns+1,ceiling):ceiling);
        }
        lastProgress=state.progress;
        const boundary=reviewBoundary(state,budget.snapshot());
        if(boundary&&boundary!=='pause'&&end.toolResults.every(row=>!row.isError)) {
          localReply=boundary==='clarification'?state.clarification:'';
          return {action:'end'};
        }
        if(boundary==='pause') {
          budgetError=new AuditError('agent_review_paused','核对没有新进展，草稿尚未提交。');
          return {action:'end'};
        }
        if(turns>=budget.turnLimit) {
          turnLimit=true;
          return {action:'end'};
        }
        return;
      }
      if(end.message.stopReason!=='stop'||end.message.content.some(c=>c.type==='toolCall'))return;
      const state=options.completionCheck!(session.getLastAssistantText());
      const reason=reviewOpportunity(state);
      // One bounded retry after the first plan. Rewording it cannot
      // manufacture progress or count as an actual authorization.
      const checkpoint=reason==='review_goal'?reason:JSON.stringify([reason,state.progress,reason==='authorization'&&state.planned,reason==='authorization'&&state.repairKey,state.remainingWork]);
      const stop=(code:string)=>{emit({type:'completion_blocked',code,turn:turns,budget:budget.snapshot()});return undefined;};
      if(!reason){
        if(!state.completed&&state.remainingWork?.some(s=>s!=='open'))
          stop(state.refused?'refused':state.waiting?'waiting':state.clarification?'clarification':'no_action');
        return;
      }
      if(!budget.canReconsider())return stop('budget');
      if(reconsidered.has(checkpoint))return stop('no_change');
      if(reconsidered.size>=3)return stop('retry_limit');
      remainingWork=state.remainingWork??[];
      // A freshly delivered draft can land at the soft window boundary.
      // Reuse at most one remaining decision within the original hard limits.
      if(turns===budget.turnLimit&&options.initialTurns&&state.readyToDecide&&!state.stalled&&reason==='pending_draft')
        budget.allowContinuation(Math.min(turns+1,options.maxTurns??4));
      if(turns>=budget.turnLimit) return stop('turns');
      reconsidered.add(checkpoint);
      reviewPending=reason;
      emit({type:'completion_check',code:reason,turn:turns,budget:budget.snapshot()});
      return {action:'continue'};
    };
  }
  if (options.perRequestTimeoutMs) {
    session.agent.streamFunction = resilientStream(session.agent.streamFunction, options.perRequestTimeoutMs,
      (code, attempt) => emit({ type: 'model_retry', code, turn:turns, summary: String(attempt) }),
      ()=>!signal.aborted&&!budgetError&&!budget.meter.denied&&budget.meter.available>0&&
        !session.agent.hasQueuedMessages()&&options.allowReplay?.()!==false);
  }
  if (reader) {
    const after = session.agent.afterToolCall;
    session.agent.afterToolCall = async (context,activeSignal) => {
      const override = await after?.(context,activeSignal);
      const content = override?.content ?? context.result.content;
      // Also catches native Pi tools and parallel responses, before they enter session history.
      const delivered = budget.prepareTool(context.toolCall.id,content);
      return {...override,content:delivered};
    };
  }
  if (terminalTool || options.maxToolCalls || options.maxTokens) {
    const before = session.agent.beforeToolCall;
    session.agent.beforeToolCall = async (context, activeSignal) => {
      unvalidated.delete(context.toolCall.id);
      takeTool();
      if (budgetError || signal.aborted || activeSignal?.aborted) {
        preflight(context.toolCall.id,context.toolCall.name,budgetError?.code??'cancelled');
        abort();
        return {block:true,reason:budgetError?.message ?? '已停止'};
      }
      if (terminalTool && limitToTerminal(turns) && context.toolCall.name !== terminalTool.name) {
        preflight(context.toolCall.id,context.toolCall.name,'terminal_window');
        return { block: true, reason: 'Only ' + terminalTool.name + ' is available for the final turns.' };
      }
      if (mixedTerminalCall && context.toolCall.name === terminalTool?.name) {
        preflight(context.toolCall.id,context.toolCall.name,'mixed_submission');
        return {block:true,reason:'提交结论须单独调用，先完成本批核验。'};
      }
      return before?.(context,activeSignal);
    };
  }
  let lastStop: string | undefined;
  let providerError: AuditError | undefined;
  const observe = (event: AgentEvent) => {
    if (event.type === 'message_update' && event.message.role === 'assistant' && event.assistantMessageEvent.type === 'text_delta') {
      options.onText?.(event.message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n'));
    }
    if (event.type === 'turn_start') {
      if (turns >= budget.turnLimit) {
        turnLimit = true;
        abort();
      } else if (!signal.aborted) {
        budget.turns=++turns;
        if (options.toolRegistry) options.toolRegistry.turn = turns;
        if (terminalTool && limitToTerminal(turns)) session.setActiveToolsByName([terminalTool.name]);
        modelStarted=performance.now();
        emit({ type:'model_start',model_id:model.id });
      }
    }
    if (event.type==='tool_execution_start') {
      pendingCalls.delete(event.toolCallId);
      toolStarted.set(event.toolCallId,performance.now());
      if(options.completionCheck||event.toolName==='read_context_page'||options.toolRegistry?.get(event.toolName)?.feedback) unvalidated.set(event.toolCallId,event.args);
      emit({type:'tool_start',tool:event.toolName,turn:turns,call_ref:sha256(event.toolCallId)});
    }
    if (event.type==='tool_execution_end') {
      const started=toolStarted.get(event.toolCallId);
      toolStarted.delete(event.toolCallId);
      const summary=event.result.details?.summary;
      let code=event.result.details?.code;
      if(unvalidated.has(event.toolCallId)&&event.isError) {
        const halted=signal.aborted||lastStop==='length';
        const invalid=halted?undefined:options.toolRegistry?.rejectedByPi(event.toolName,unvalidated.get(event.toolCallId),event.toolCallId);
        code=invalid?.error_code??(halted?(signal.aborted?'cancelled':'truncated_call'):
          options.toolRegistry?.get(event.toolName)?'invalid_tool_arguments':'unknown_tool');
        preflight(event.toolCallId,event.toolName,String(code),invalid?.issues);
        if(invalid) rejected.set(event.toolCallId,JSON.stringify(invalid));
        if(!halted&&!takeTool()) abort();
      }
      unvalidated.delete(event.toolCallId);
      const tool_tokens=budget.sizes.get(event.toolCallId);
      budget.sizes.delete(event.toolCallId);
      const ocrUsage=event.toolName==='ocr_material' && !event.isError && !event.result.details?.reused ? event.result.details?.usage : undefined;
      if (typeof ocrUsage?.input==='number' && typeof ocrUsage.output==='number')
        budget.add(event.result.details.model ?? model.id,ocrUsage);
      emit({type:'tool_end',tool:event.toolName,call_ref:sha256(event.toolCallId),
        ...(event.result.details?.passed!==undefined&&{condition:event.result.details.passed}),ok:!event.isError && event.result.details?.ok!==false,
        cached:event.result.details?.reused===true,
        turn:turns,tool_tokens,budget:budget.snapshot(),
        ...(typeof code==='string' && {code}),
        ...(typeof summary==='string' && summary.trim() && {summary:summary.replace(/\s+/g,' ').trim().slice(0,120)}),
        duration_ms:started===undefined?undefined:performance.now()-started,
        ...(ocrUsage ? {usage:ocrUsage,model_id:event.result.details?.model} : {})});
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      // Pi can emit an aborted assistant placeholder even if the next turn
      // never began. It has no provider request or billable usage.
      if(!modelStarted) return;
      const started=modelStarted;
      modelStarted=0;
      lastStop = event.message.stopReason;
      const calls = event.message.content.filter(part => part.type === 'toolCall');
      for(const [position,call] of calls.entries()) {
        const ids=identity(call.id);
        pendingCalls.set(call.id,{ids,tool:call.name,turn:turns});
        delivered.proposed(ids.provider_call_ref,ids.invocation_ref);
        emit({type:'tool_proposed',tool:call.name,turn:turns,call_ref:ids.call_ref,
          output:{...ids,request:budget.meter.requestNumber,position,batch_size:calls.length,
            issue:options.toolRegistry?.issueOf?.(call.arguments??{}),arg_digest:sha256(canonicalJson(call.arguments))}});
      }
      if (terminalTool) {
        const attempted = calls.some(call => call.name === terminalTool.name);
        mixedTerminalCall = calls.length > 1 && attempted;
        if (attempted) terminalTool.onAttempt?.();
      }
      const summary = lastStop === 'error' ? upstreamSummary(event.message.errorMessage ?? '', cfg.model, 550) : undefined;
      providerError = lastStop === 'error' ? modelFailure(summary ?? '') : undefined;
      if (providerError && summary) providerError.message += ' 上游：' + summary;
      if (lastStop !== 'aborted') cfg.model.onHealth?.(cfg.model, model.id, providerError?.code, providerError?.message);
      const usage = event.message.usage;
      const reported=usage.totalTokens>0||usage.input>0||usage.output>0||usage.cacheRead>0||usage.cacheWrite>0;
      if (reported) {
        budget.add(model.id,usage);
        budget.meter.record(usage);
      }
      if (budget.remaining < 0) {
        budgetError = new AuditError('agent_token_budget','已达到本次用量上限。');
        abort();
      }
      // Failed/aborted requests can still have billable tokens.
      const actualUsage = reported ? usage : undefined;
      emit({ type: 'model_end', ok: lastStop !== 'error' && lastStop !== 'aborted',
        turn:turns,budget:budget.snapshot(),reasoning_tokens:actualUsage?.reasoning,
        ...(summary && { summary }),
        code: providerError?.code, stop_reason: lastStop, model_id:model.id,duration_ms:performance.now()-started,
        usage: { input: actualUsage?.input ?? null, output: actualUsage?.output ?? null,
          ...(actualUsage && { cacheRead: actualUsage.cacheRead, cacheWrite: actualUsage.cacheWrite }) } });
    }
  };
  const unsubscribe = session.agent.subscribe(observe);
  session.setAutoCompactionEnabled(Boolean(options.manager) && !options.contextCompactor);
  session.setAutoRetryEnabled(false);
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (modelFallbackMessage || session.model?.id !== model.id || session.model?.provider !== model.provider) {
      throw new AuditError('session_model_mismatch', '会话原模型与运行配置不一致');
    }
    emit({ type: 'start' });
    if (signal.aborted) throw new AuditError('cancelled', '运行已取消');
    let memoryText = '';
    if (memory && options.memoryScope) {
      const items = await memory.recall({ scope: options.memoryScope, query: options.prompt, limit: 4 }, signal);
      emit({ type: 'memory_recalled', summary: memory.name, output: { count: items.length, scope: options.memoryScope } });
      if (items.length) memoryText = '\n<scoped_memory>' + JSON.stringify(items) + '</scoped_memory>';
    }
    options.onSession?.(options.initialTurns&&options.completionCheck?{
      abort:session.abort.bind(session),followUp:session.followUp.bind(session),
      // Pi drains steering before turn_start. finishTurn may be skipped or
      // observe an already empty queue, so update the budget at enqueue time.
      steer:async (...args)=>{
        const result=await session.steer(...args);
        if(result==='queued') budget.acceptUpdate(options.maxTurns??4);
        return result;
      },
    }:session);
    try {
      await budget.run(()=>session.prompt(options.prompt + memoryText, { images: options.images, expandPromptTemplates: false }));
    } finally {
      for(const {ids,tool,turn} of pendingCalls.values()) {
        const code='interrupted_before_dispatch';
        emit({type:'tool_preflight',turn,tool,call_ref:ids.call_ref,code,ok:false,dispatched:false,executed:false,
          output:{...ids,stage:'interrupted',code,dispatched:false,executed:false}});
      }
    }
    if (budgetError||budget.meter.denied) throw budgetError??budget.meter.denied;
    if (turnLimit) throw new AuditError('agent_turn_limit', `工具调用达到 ${budget.turnLimit} 轮上限`);
    if (providerError) throw providerError;
    if (signal.aborted || lastStop === 'aborted' || lastStop === 'length') {
      throw new AuditError('agent_incomplete', lastStop === 'length' ? '模型输出截断（finish_reason=length）。' : '模型运行未完成');
    }
    if (localReply!==undefined || terminalTool?.accepted()) {
      if (memory && options.memoryScope && options.memoryEpisode) {
        await memory.record({ ...options.memoryEpisode(), scope: options.memoryScope, timestamp: new Date().toISOString() }, signal);
        emit({ type: 'memory_recorded', summary: memory.name });
      }
      emit({ type:'finish',budget:budget.snapshot() });
      return {sessionId:manager.getSessionId(),modelId:model.id,text:localReply??'',turns};
    }
    const raw=session.getLastAssistantText();
    const text=options.preserveText?.()?raw:raw?.trim();
    if (!text) throw new AuditError('agent_no_text', '模型未返回文本结果');
    emit({ type: 'finish',budget:budget.snapshot() });
    return { sessionId: manager.getSessionId(), modelId: model.id, text, turns };
  } catch (error) {
    const failure = options.signal?.aborted ? new AuditError('cancelled', '运行已取消')
      : deadline.aborted ? new AuditError(options.sessionTimeoutMs ? 'session_timeout' : 'model_timeout', '模型运行超时')
        : budgetError ?? budget.meter.denied ?? (turnLimit ? new AuditError('agent_turn_limit', `工具调用达到 ${budget.turnLimit} 轮上限`)
          : error instanceof AuditError ? error : providerError ?? new AuditError('agent_failed', '模型或工具运行失败'));
    if(isBudgetLimit(failure.code)&&!budget.meter.denied)
      emit({type:'budget_exhausted',code:failure.code,turn:turns,ok:false,output:{reason:failure.code},budget:budget.snapshot()});
    emit({ type: 'failure', code: failure.code,budget:budget.snapshot() });
    throw failure;
  } finally {
    signal.removeEventListener('abort', abort);
    options.onSession?.(undefined);
    unsubscribe();
    session.dispose();
    budget.meter.continueWith(0);
    budget.pages.clear();
  }
}
