import { AuditError, config, defaultOcrRoute, type Config, type ModelConnection } from '../config.ts';
import { detectProviderKind, listProviderDialects } from './dialect-registry.ts';
import { asRecord, listProtocolAdapters } from './protocol-registry.ts';
import { listOcrAdapters } from './ocr-registry.ts';
import { modelUrl } from './transport.ts';

export function configureLocalModel(value: unknown, env: NodeJS.ProcessEnv = process.env): Config {
  const raw = asRecord(value);
  if (!raw) throw new AuditError('bad_request', '本地模型配置应为 JSON 对象。');
  const line = (field: string) => {
    const entry = raw[field];
    if (entry === undefined) return undefined;
    if (typeof entry !== 'string' || /[\x00-\x1f\x7f]/u.test(entry))
      throw new AuditError('bad_request', '本地模型配置字段无效：' + field);
    return entry.trim() || undefined;
  };
  const endpoint = line('endpoint');
  const key = line('key');
  const vision = line('visionModel') ?? line('model');
  if (!endpoint || !key || !vision) throw new AuditError('bad_request', '本地配置需要 API 地址、Key 和视觉模型。');
  const compatibleUrl = modelUrl(endpoint);
  const providerName = line('provider');
  const provider = !providerName || providerName === 'auto' ? detectProviderKind(new URL(compatibleUrl).hostname) : providerName;
  const protocol = line('protocol');
  const ocrMode = line('ocrAdapter');
  const ocrAdapter = ocrMode === 'auto' ? undefined : ocrMode ?? (raw.nativeOcr === false ? 'vision' : undefined);
  const requestedTokensField = line('maxTokensField');
  if (requestedTokensField !== undefined && requestedTokensField !== 'max_tokens' && requestedTokensField !== 'max_completion_tokens')
    throw new AuditError('bad_request', '本地配置中的输出参数无效。');
  if (!listProviderDialects().some(dialect => dialect.kind === provider) ||
      protocol && !listProtocolAdapters().some(adapter => adapter.protocol === protocol) ||
      ocrAdapter && !listOcrAdapters().some(adapter => adapter.kind === ocrAdapter))
    throw new AuditError('bad_request', '本地配置中的供应商、协议或 OCR 模式无效。');
  const cfg = config({ ...env, OPENAI_BASE_URL: compatibleUrl, OPENAI_API_KEY: key, DASHSCOPE_API_KEY: key,
    AUDIT_VISION_MODEL: vision, AUDIT_RULE_MODEL: line('ruleModel') ?? vision });
  const model: ModelConnection = { ...cfg.model, provider, protocol, ocrAdapter, maxTokensField: requestedTokensField, ocr: line('ocrModel') ?? '' };
  const route = defaultOcrRoute(model);
  if (!ocrAdapter && route.kind !== 'vision') route.fallback = defaultOcrRoute({ ...model, ocrAdapter:'vision', ocr:'' });
  return { ...cfg, model: { ...model, ocr: route.id, ocrConnection: route } };
}
