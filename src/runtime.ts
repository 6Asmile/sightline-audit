import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { AgentEvent } from '@earendil-works/pi-agent-core';
import type { ImageContent } from '@earendil-works/pi-ai';
import { AuditError, projectDir, type Config } from './config.ts';
import { openChatModel, type ChatRole, type ModelUsage } from './models.ts';

export type RunEvent = {
  type: 'start' | 'tool_start' | 'tool_end' | 'model_start' | 'model_end' | 'finish' | 'failure';
  time: string;
  tool?: string;
  ok?: boolean;
  usage?: ModelUsage;
  code?: string;
  model_id?: string;
  duration_ms?: number;
  subagent?: string;
  summary?: string;
};

type RunOptions = {
  maxTurns?: number;
  role: ChatRole;
  modelId?: string;
  system: string;
  prompt: string;
  images?: ImageContent[];
  tools?: ToolDefinition[];
  terminalTool?: { name: string; accepted: () => boolean; onAttempt?: () => void };
  skill?: 'rule-analysis';
  skills?: string[];
  subagent?: string;
  manager?: SessionManager;
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  history?: { role: 'user' | 'assistant'; text: string }[];
  onText?: (text: string) => void;
};

function modelFailure(message: string) {
  if (/^404\b|model_not_found|model\s+(?:does not exist|not found)/i.test(message)) {
    return new AuditError('model_not_found', '当前接入点无法调用该模型。请核对模型 ID、地域与权限。');
  }
  if (/^(?:401|403)\b|invalid_api_key|permission_denied/i.test(message)) {
    return new AuditError('model_access_denied', '模型服务拒绝访问。请检查密钥与地域。');
  }
  if (/^429\b|rate_limit|insufficient_quota/i.test(message)) {
    return new AuditError('model_rate_limited', '模型服务限流或额度不足。');
  }
  return new AuditError('model_failed', '模型服务执行失败。');
}

export async function runAgent(cfg: Pick<Config, 'model' | 'modelTimeout' | 'data'>, options: RunOptions) {
  if (options.signal?.aborted) throw new AuditError('cancelled', '运行已取消');
  const agentDir = join(cfg.data, 'pi');
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  const { runtime, model } = await openChatModel(cfg, options.role, options.modelId);
  const settings = SettingsManager.inMemory();
  const tools = options.tools ?? [];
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
  const manager = options.manager ?? SessionManager.inMemory(projectDir);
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

  const emit = (event: Omit<RunEvent, 'time'>) => options.onEvent?.({ ...event, time: new Date().toISOString(),
    ...(options.subagent && {subagent:options.subagent}) });
  const deadline = AbortSignal.timeout(cfg.modelTimeout);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const abort = () => { void session.abort().catch(() => undefined); };
  let turns = 0;
  let modelStarted=0;
  const toolStarted=new Map<string,number>();
  let turnLimit = false;
  let mixedTerminalCall = false;
  const terminalTool = options.terminalTool;
  if (terminalTool) {
    const before = session.agent.beforeToolCall;
    session.agent.beforeToolCall = context => {
      if (mixedTerminalCall && context.toolCall.name === terminalTool.name)
        return Promise.resolve({block:true,reason:'提交结论须单独调用，先完成本批核验。'});
      return before?.(context) ?? Promise.resolve(undefined);
    };
  }
  let lastStop: string | undefined;
  let providerError: AuditError | undefined;
  const observe = (event: AgentEvent) => {
    if (event.type === 'message_update' && event.message.role === 'assistant' && event.assistantMessageEvent.type === 'text_delta') {
      options.onText?.(event.message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n'));
    }
    if (event.type === 'turn_start') {
      if (++turns > (options.maxTurns ?? 4)) {
        turnLimit = true;
        abort();
      } else if (!signal.aborted) {
        modelStarted=performance.now();
        emit({ type:'model_start',model_id:model.id });
      }
    }
    if (event.type==='tool_execution_start') {
      toolStarted.set(event.toolCallId,performance.now());
      emit({type:'tool_start',tool:event.toolName});
    }
    if (event.type==='tool_execution_end') {
      const started=toolStarted.get(event.toolCallId);
      toolStarted.delete(event.toolCallId);
      const summary=event.result.details?.summary;
      const code=event.result.details?.code;
      emit({type:'tool_end',tool:event.toolName,ok:!event.isError && event.result.details?.ok!==false,
        ...(typeof code==='string' && {code}),
        ...(typeof summary==='string' && summary.trim() && {summary:summary.replace(/\s+/g,' ').trim().slice(0,120)}),
        duration_ms:started===undefined?undefined:performance.now()-started,
        ...(event.toolName==='ocr_material' && !event.isError ? {usage:event.result.details?.usage,model_id:event.result.details?.model} : {})});
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      lastStop = event.message.stopReason;
      if (terminalTool) {
        const calls = event.message.content.filter(part => part.type === 'toolCall');
        const attempted = calls.some(call => call.name === terminalTool.name);
        mixedTerminalCall = calls.length > 1 && attempted;
        if (attempted) terminalTool.onAttempt?.();
      }
      providerError = lastStop === 'error' ? modelFailure(event.message.errorMessage ?? '') : undefined;
      if (lastStop !== 'aborted') cfg.model.onHealth?.(cfg.model, model.id, providerError?.code, providerError?.message);
      const usage = event.message.usage;
      const actualUsage = lastStop !== 'error' && lastStop !== 'aborted' && usage.totalTokens > 0 ? usage : undefined;
      emit({ type: 'model_end', ok: lastStop !== 'error' && lastStop !== 'aborted',
        code: providerError?.code, model_id:model.id,duration_ms:modelStarted ? performance.now()-modelStarted : undefined, usage: { input: actualUsage?.input ?? null, output: actualUsage?.output ?? null } });
    }
  };
  const unsubscribe = session.agent.subscribe(observe);
  session.setAutoCompactionEnabled(Boolean(options.manager));
  session.setAutoRetryEnabled(false);
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (modelFallbackMessage || session.model?.id !== model.id || session.model?.provider !== model.provider) {
      throw new AuditError('session_model_mismatch', '会话原模型与运行配置不一致');
    }
    emit({ type: 'start' });
    if (signal.aborted) throw new AuditError('cancelled', '运行已取消');
    await session.prompt(options.prompt, { images: options.images, expandPromptTemplates: false });
    if (providerError) throw providerError;
    if (signal.aborted || turnLimit || lastStop === 'aborted' || lastStop === 'length') {
      throw new AuditError('agent_incomplete', '模型运行未完成');
    }
    if (terminalTool?.accepted()) {
      emit({ type:'finish' });
      return {sessionId:manager.getSessionId(),modelId:model.id,text:''};
    }
    const text = session.getLastAssistantText()?.trim();
    if (!text) throw new AuditError('agent_no_text', '模型未返回文本结果');
    emit({ type: 'finish' });
    return { sessionId: manager.getSessionId(), modelId: model.id, text };
  } catch (error) {
    const failure = options.signal?.aborted ? new AuditError('cancelled', '运行已取消')
      : deadline.aborted ? new AuditError('model_timeout', '模型运行超时')
        : turnLimit ? new AuditError('agent_turn_limit', '工具调用达到本轮上限，请继续会话。')
          : error instanceof AuditError ? error : providerError ?? new AuditError('agent_failed', '模型或工具运行失败');
    emit({ type: 'failure', code: failure.code });
    throw failure;
  } finally {
    signal.removeEventListener('abort', abort);
    unsubscribe();
    session.dispose();
  }
}
