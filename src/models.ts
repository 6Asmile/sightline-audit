import { InMemoryCredentialStore, type ImageContent, type Model } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { AuditError, type Config } from './config.ts';

export type ChatRole = 'vision' | 'rule';
export type ModelUsage = { input: number | null; output: number | null };

export function configuredKey(cfg: Pick<Config, 'model'>) {
  if (!cfg.model.key) throw new AuditError('model_key_missing', '审核服务暂时不可用，请稍后重试。');
  return cfg.model.key;
}

export function modelUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) {
    throw new AuditError('invalid_model_url', '模型地址应使用 HTTPS');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new AuditError('invalid_model_url', '模型地址只能包含服务域名和 API 路径');
  }
  return url.toString().replace(/\/$/, '');
}

export async function openChatModel(cfg: Pick<Config, 'model'>, role: ChatRole, modelId = cfg.model[role]) {
  const key = configuredKey(cfg);
  const provider = 'audit-dashscope';
  const model: Model<'openai-completions'> = {
    id: modelId,
    name: modelId,
    api: 'openai-completions',
    provider,
    baseUrl: modelUrl(cfg.model.compatibleUrl),
    input: role === 'vision' ? ['text', 'image'] : ['text'],
    reasoning: true,
    thinkingLevelMap: { minimal: null, low: null, medium: null, high: null, xhigh: null },
    contextWindow: 32768,
    maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {
      maxTokensField: 'max_tokens', supportsDeveloperRole: false, supportsStore: false,
      supportsReasoningEffort: true, thinkingFormat: 'qwen',
    },
  };
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false,
  });
  runtime.registerProvider(provider, { baseUrl: model.baseUrl, api: model.api, apiKey: key, models: [model] });
  return { runtime, model: runtime.getModel(provider, modelId) ?? model };
}

export async function recognizeImage(cfg: Pick<Config, 'model' | 'modelTimeout'>, image: ImageContent, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(cfg.modelTimeout);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const key = configuredKey(cfg);
  const url = `${modelUrl(cfg.model.nativeUrl)}/services/aigc/multimodal-generation/generation`;
  try {
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: requestSignal,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model.ocr,
        input: { messages: [{ role: 'user', content: [{ image: `data:${image.mimeType};base64,${image.data}`, enable_rotate: false }] }] },
        parameters: { ocr_options: { task: cfg.model.ocrTask } },
      }),
    });
    if (!response.ok) throw new AuditError(`ocr_http_${response.status}`, `百炼 OCR 返回 HTTP ${response.status}`);
    const payload = await response.json();
    const content = payload?.output?.choices?.[0]?.message?.content;
    if (!Array.isArray(content) || !content.length) {
      throw new AuditError('ocr_response_invalid', '百炼 OCR 未返回可读结果');
    }
    const tokenCount = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null;
    const usage: ModelUsage = {
      input: tokenCount(payload.usage?.input_tokens), output: tokenCount(payload.usage?.output_tokens),
    };
    return { model: cfg.model.ocr, content, usage };
  } catch (error) {
    if (error instanceof AuditError) throw error;
    if (signal?.aborted) throw new AuditError('cancelled', 'OCR 已取消');
    if (deadline.aborted) throw new AuditError('ocr_timeout', 'OCR 请求超时');
    throw new AuditError('ocr_transport_error', 'OCR 请求失败');
  }
}
