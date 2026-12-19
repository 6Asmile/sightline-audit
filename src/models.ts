import { activeMeter } from './agent/request-meter.ts';
import { InMemoryCredentialStore, type ImageContent, type Model, type Api } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { AuditError, defaultOcrRoute, type Config, type ModelConnection } from './config.ts';
import { resolveProviderDialect, type ReasoningMode } from './models/dialect-registry.ts';
import { arrayOf, asRecord } from './models/protocol-registry.ts';
import { getOcrAdapter, type OcrResult } from './models/ocr-registry.ts';
import { completionPayload, endpoint, maximumTokensField, ModelHttpError, protocolFor, requestJson, streamFetch, upstreamSummary } from './models/transport.ts';

export { modelUrl, ModelHttpError, upstreamSummary } from './models/transport.ts';
export type ChatRole = 'vision' | 'rule';
export type ModelUsage = { input: number | null; output: number | null; cacheRead?: number; cacheWrite?: number };

export function configuredKey(cfg: Pick<Config, 'model'>) {
  if (!cfg.model.key) throw new AuditError('model_key_missing', '审核服务暂时不可用，请联系管理员配置模型。');
  return cfg.model.key;
}

const probeHttpHints = new Map([
  [400, '模型接口拒绝了请求参数，请检查接口格式、模型 ID 和附加参数。'],
  [401, 'API Key 未通过验证，请核对密钥是否有效并属于当前接口。'],
  [403, '当前 API Key 没有调用权限，请检查项目、模型和地域授权。'],
  [404, '找不到模型或接口，请核对模型 ID 和接口地址。'],
  [408, '模型接口等待超时，请稍后重试。'],
  [422, '模型接口无法处理请求，请检查附加参数的格式和值。'],
  [429, '模型请求受限，请检查账户额度或稍后重试。'],
  [504, '模型接口响应超时，请稍后重试。'],
]);
function modelDiagnostic(error: unknown, signal: AbortSignal, operation: string): AuditError {
  if (error instanceof ModelHttpError) {
    const hint = probeHttpHints.get(error.status);
    return hint ? new ModelHttpError(error.status, error.code, hint + ' ' + error.message) : error;
  }
  if (error instanceof AuditError) return error;
  if (signal.aborted) return new AuditError('model_timeout', operation + '超时，请检查网络后重试。');
  if (error instanceof SyntaxError)
    return new AuditError('model_response_invalid', '接口返回的内容不是有效 JSON，请核对接口地址和接口格式。');
  return new AuditError('model_connection_failed', operation + '失败，请检查网络和接口地址。');
}

export function auditModels(cfg: Config, snapshot: { vision: string; ocr: string; ocrTask: string }): Config {
  if (cfg.model.fixed === false) return cfg;
  const route = cfg.model.ocrConnection ?? defaultOcrRoute(cfg.model);
  const useSnapshot = route.kind !== 'vision' && !getOcrAdapter(route.kind).endpointOnly;
  const ocrConnection = useSnapshot ? { ...route, id: snapshot.ocr, task: snapshot.ocrTask } : route;
  return { ...cfg, model: { ...cfg.model, ...snapshot, ocr: ocrConnection.id, ocrConnection } };
}

export async function probeChat(connection: ModelConnection, id: string, signal: AbortSignal) {
  if (!connection.key?.trim()) throw new AuditError('model_key_missing', '请先填写该供应商的 API Key。');
  if (!id?.trim()) throw new AuditError('model_not_configured', '请先填写至少一个看图模型或对话模型。');
  try {
    const { data, status } = await requestJson(connection, endpoint(connection), signal, completionPayload(connection, id, 'Reply with OK.', 128));
    if (!protocolFor(connection).extractText(data).trim())
      throw new ModelHttpError(status, 'model_response_invalid', '聊天接口未返回可用回复。');
    return status;
  } catch (error) {
    throw modelDiagnostic(error, signal, '测试连接');
  }
}
export async function fetchModelList(connection: ModelConnection, signal: AbortSignal) {
  if (!connection.key?.trim()) throw new AuditError('model_key_missing', '请先填写该供应商的 API Key。');
  try {
    const { data, status } = await requestJson(connection, endpoint(connection, true), signal);
    const body = asRecord(data);
    const entries = Array.isArray(body?.data) ? arrayOf(body.data) : arrayOf(body?.models);
    const models = entries.flatMap(row => {
      const id = typeof row === 'string' ? row : asRecord(row)?.id;
      return typeof id === 'string' && id.trim() && id.length <= 170 && !/[\x00-\x1f\x7f]/.test(id) ? [id.trim()] : [];
    });
    if (!models.length) throw new ModelHttpError(status, 'model_list_empty', '该接口没有返回模型，可手动填写模型 ID。');
    return { models: [...new Set(models)].slice(0, 500), status };
  } catch (error) {
    throw modelDiagnostic(error, signal, '拉取模型列表');
  }
}

export async function openChatModel(cfg: Pick<Config, 'model'>, role: ChatRole, modelId = cfg.model[role],
  { reasoningMode = 'default', promptCacheKey, requireAction }: { reasoningMode?: ReasoningMode; promptCacheKey?: string; requireAction?:()=>boolean } = {}) {
  const connection = cfg.model;
  const key = configuredKey(cfg);
  if (!modelId) throw new AuditError('model_not_configured', role === 'vision' ? '当前供应商未配置视觉模型。' : '当前供应商未配置文本模型。');
  const dialect = resolveProviderDialect(connection);
  const adapter = protocolFor(connection);
  const reasoningBody = dialect.resolveReasoningExtraBody?.(modelId, reasoningMode, adapter.protocol);
  const cacheBody = adapter.protocol === 'openai_responses' && promptCacheKey && !Object.hasOwn(connection.extraBody ?? {}, 'prompt_cache_key')
    ? { prompt_cache_key: promptCacheKey } : undefined;
  const thinkingFormat = adapter.completionsCompat ? dialect.resolveThinkingFormat?.(modelId) : undefined;
  const maxTokensField = maximumTokensField(connection, modelId);
  const provider = 'audit-' + (connection.providerId ?? dialect.kind);
  const target = endpoint(connection);
  const model: Model<Api> = {
    id: modelId, name: modelId, api: adapter.piApi, provider, baseUrl: new URL(target).origin,
    input: role === 'vision' ? ['text', 'image'] : ['text'],
    reasoning: Boolean(thinkingFormat),
    ...(thinkingFormat && { thinkingLevelMap: { minimal: null, low: null, medium: null, high: null, xhigh: null } }),
    contextWindow: 128000, maxTokens: 16384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(adapter.completionsCompat && { compat: {
      supportsDeveloperRole: false, supportsStore: false, supportsReasoningEffort: false,
      ...(thinkingFormat && { thinkingFormat }), ...dialect.resolveCompat?.(modelId, maxTokensField), maxTokensField,
    } }),
  };
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerProvider(provider, { baseUrl: model.baseUrl, api: adapter.piApi, apiKey: key, models: [model], streamSimple: (selected, context, options) =>
    adapter.createStream(selected, context, {
      ...options,
      fetch: (_url, init) => streamFetch(connection, target, init),
      onPayload: async (payload, selectedModel) => {
        const replacement = await options?.onPayload?.(payload, selectedModel) ?? payload;
        const body=asRecord(replacement);
        // Only a stalled approval turn needs a decision. Pi still offers the full permitted tool set.
        const decision=requireAction?.()&&adapter.protocol==='openai_responses'&&
          Array.isArray(body?.tools)&&body.tools.length&&(!body.tool_choice||body.tool_choice==='auto')
          ?{tool_choice:'required'}:undefined;
        return connection.extraBody || reasoningBody || cacheBody || decision
          ? { ...asRecord(replacement), ...connection.extraBody, ...reasoningBody, ...cacheBody, ...decision } : replacement;
      },
    }),
  });
  return { runtime, model: runtime.getModel(provider, modelId) ?? model };
}

export async function recognizeImage(cfg: Pick<Config, 'model' | 'modelTimeout'>, image: ImageContent, signal?: AbortSignal): Promise<OcrResult> {
  const deadline = AbortSignal.timeout(cfg.modelTimeout);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const route = cfg.model.ocrConnection ?? defaultOcrRoute(cfg.model);
  if (!route.key || !route.id) throw new AuditError('ocr_not_configured', '请配置原生 OCR 或可接收图片的 OCR 模型。');
  const execute = async (selected: typeof route) => {
    try {
      const meter=activeMeter()?.child('ocr_material');
      const invoke=()=>getOcrAdapter(selected.kind).recognize({
        route: selected, image, defaultTask: cfg.model.ocrTask, slots: cfg.model.slots, signal: requestSignal,
      });
      const response=await (meter?meter.run(invoke):invoke());
      const usage=response.usage;
      if(typeof usage?.input==='number'&&typeof usage.output==='number') meter?.record({...usage,input:usage.input,output:usage.output});
      return response;
    } catch (error) {
      if (error instanceof SyntaxError) throw new AuditError('ocr_response_invalid', 'OCR 回复格式无效。');
      throw error;
    }
  };
  try {
    try { return await execute(route); }
    catch (error) {
      if (!(error instanceof AuditError) || route.kind === 'vision' ||
        !(error.code === 'ocr_response_invalid' || error instanceof ModelHttpError && [401, 403, 404].includes(error.status))) throw error;
      const summary = upstreamSummary(error.message, route);
      cfg.model.onHealth?.({ ...cfg.model, provider: route.provider, providerId: route.providerId, compatibleUrl: route.url }, route.id, error.code, summary);
      const fallback = route.fallback;
      if (fallback?.kind !== 'vision' || !fallback.key || !fallback.id || requestSignal.aborted) throw error;
      try { return { ...await execute(fallback), fallback: { from: route.kind, to: fallback.kind, code: error.code, message: summary } }; }
      catch (failure) {
        if (failure instanceof AuditError) failure.message += '。原 OCR 接口：' + summary;
        throw failure;
      }
    }
  } catch (error) {
    if (error instanceof AuditError) throw error;
    if (signal?.aborted) throw new AuditError('cancelled', 'OCR 已取消。');
    if (deadline.aborted) throw new AuditError('ocr_timeout', 'OCR 请求超时。');
    throw new AuditError('ocr_transport_error', 'OCR 请求失败。');
  }
}
