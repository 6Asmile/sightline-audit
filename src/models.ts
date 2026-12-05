import { InMemoryCredentialStore, type ImageContent, type Model, type Api } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { AuditError, defaultOcrRoute, type Config, type ModelConnection } from './config.ts';
import { resolveProviderDialect } from './models/dialect-registry.ts';
import { arrayOf, asRecord } from './models/protocol-registry.ts';
import { getOcrAdapter, type OcrResult } from './models/ocr-registry.ts';
import { completionPayload, endpoint, maximumTokensField, ModelHttpError, protocolFor, requestJson, streamFetch, upstreamSummary } from './models/transport.ts';

export { modelUrl, ModelHttpError, upstreamSummary } from './models/transport.ts';
export type ChatRole = 'vision' | 'rule';
export type ModelUsage = { input: number | null; output: number | null };

export function configuredKey(cfg: Pick<Config, 'model'>) {
  if (!cfg.model.key) throw new AuditError('model_key_missing', '审核服务暂时不可用，请联系管理员配置模型。');
  return cfg.model.key;
}

export function auditModels(cfg: Config, snapshot: { vision: string; ocr: string; ocrTask: string }): Config {
  if (cfg.model.fixed === false) return cfg;
  const route = cfg.model.ocrConnection ?? defaultOcrRoute(cfg.model);
  const useSnapshot = route.kind !== 'vision' && !getOcrAdapter(route.kind).endpointOnly;
  const ocrConnection = useSnapshot ? { ...route, id: snapshot.ocr, task: snapshot.ocrTask } : route;
  return { ...cfg, model: { ...cfg.model, ...snapshot, ocr: ocrConnection.id, ocrConnection } };
}

export async function probeChat(connection: ModelConnection, id: string, signal: AbortSignal) {
  configuredKey({ model: connection });
  try {
    const { data, status } = await requestJson(connection, endpoint(connection), signal, completionPayload(connection, id, 'Reply with OK.', 128));
    if (!protocolFor(connection).extractText(data).trim())
      throw new ModelHttpError(status, 'model_response_invalid', '聊天接口未返回可用回复。');
    return status;
  } catch (error) {
    if (error instanceof AuditError) throw error;
    throw new AuditError(signal.aborted ? 'model_timeout' : 'model_connection_failed',
      signal.aborted ? '模型连接测试超时。' : '无法读取模型接口，请核对 API 地址和网络。');
  }
}
export async function fetchModelList(connection: ModelConnection, signal: AbortSignal) {
  configuredKey({ model: connection });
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
    if (error instanceof AuditError) throw error;
    throw new AuditError(signal.aborted ? 'model_timeout' : 'model_connection_failed',
      signal.aborted ? '读取模型列表超时。' : '无法读取模型列表，可手动填写模型 ID。');
  }
}

export async function openChatModel(cfg: Pick<Config, 'model'>, role: ChatRole, modelId = cfg.model[role]) {
  const connection = cfg.model;
  const key = configuredKey(cfg);
  if (!modelId) throw new AuditError('model_not_configured', role === 'vision' ? '当前供应商未配置视觉模型。' : '当前供应商未配置文本模型。');
  const dialect = resolveProviderDialect(connection);
  const adapter = protocolFor(connection);
  const thinkingFormat = adapter.completionsCompat ? dialect.resolveThinkingFormat?.(modelId) : undefined;
  const maxTokensField = maximumTokensField(connection, modelId);
  const provider = 'audit-' + (connection.providerId ?? dialect.kind);
  const target = endpoint(connection);
  const model: Model<Api> = {
    id: modelId, name: modelId, api: adapter.piApi, provider, baseUrl: new URL(target).origin,
    input: role === 'vision' ? ['text', 'image'] : ['text'],
    reasoning: Boolean(thinkingFormat),
    ...(thinkingFormat && { thinkingLevelMap: { minimal: null, low: null, medium: null, high: null, xhigh: null } }),
    contextWindow: 32768, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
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
        return connection.extraBody ? { ...asRecord(replacement), ...connection.extraBody } : replacement;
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
  const execute = (selected: typeof route) => getOcrAdapter(selected.kind).recognize({
    route: selected, image, defaultTask: cfg.model.ocrTask, slots: cfg.model.slots, signal: requestSignal,
  });
  try {
    try { return await execute(route); }
    catch (error) {
      if (!(error instanceof ModelHttpError) || ![401, 403, 404].includes(error.status)) throw error;
      const summary = upstreamSummary(error.message, route);
      cfg.model.onHealth?.({ ...cfg.model, provider: route.provider, providerId: route.providerId, compatibleUrl: route.url }, route.id, error.code, summary);
      const fallback = route.fallback;
      if (!fallback?.key || !fallback.id || requestSignal.aborted) throw error;
      try { return await execute(fallback); }
      catch (failure) {
        if (failure instanceof AuditError) failure.message += '。原 OCR 接口：' + summary;
        throw failure;
      }
    }
  } catch (error) {
    if (error instanceof AuditError) throw error;
    if (signal?.aborted) throw new AuditError('cancelled', 'OCR 已取消。');
    if (deadline.aborted) throw new AuditError('ocr_timeout', 'OCR 请求超时。');
    if (error instanceof SyntaxError) throw new AuditError('ocr_response_invalid', 'OCR 回复格式无效。');
    throw new AuditError('ocr_transport_error', 'OCR 请求失败。');
  }
}
