import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Profiles, ProviderKind, RequestOptions } from './model-profiles.ts';
import type { ModelSlots } from './model-slots.ts';
import { detectProviderKind, getProviderDialect, resolveProviderDialect, type OcrAdapterKind } from './models/dialect-registry.ts';
import type { AuthHeaderKind, ProtocolKind } from './models/protocol-registry.ts';

export const projectDir = fileURLToPath(new URL('../', import.meta.url));

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number, max: number) {
  const raw = env[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} 超出有效范围`);
  }
  return value;
}

function webOrigins(env: NodeJS.ProcessEnv) {
  const raw = [env.AUDIT_PUBLIC_ORIGIN, env.AUDIT_PUBLIC_ORIGINS].filter(Boolean).join(',');
  if (!raw.trim()) return [] as string[];
  const list: string[] = [];
  for (const part of raw.split(',').map((item) => item.trim()).filter(Boolean)) {
    const parsed = URL.canParse(part) ? new URL(part) : null;
    const loopback = parsed && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
    if (!parsed || parsed.username || parsed.password || (parsed.protocol !== 'https:' && !loopback)) {
      throw new Error('AUDIT_PUBLIC_ORIGINS 需要有效的 HTTPS 源地址（本机可使用 http://127.0.0.1 或 http://localhost）');
    }
    if (!list.includes(parsed.origin)) list.push(parsed.origin);
  }
  return list;
}

export type OcrConnection = RequestOptions & {
  kind: OcrAdapterKind; url: string; key?: string; id: string; provider: ProviderKind; providerId?: string;
  task?: string; fallback?: OcrConnection;
};
export type OcrVision = OcrConnection & { kind: 'vision' };

export type ModelConnection = RequestOptions & {
  key?: string; compatibleUrl: string; nativeUrl: string; vision: string; rule: string; ocr: string; ocrTask: string;
  provider?: ProviderKind; providerId?: string; fixed?: boolean;
  ocrConnection?: OcrConnection;
  slots?: ModelSlots;
  onHealth?: (connection: ModelConnection, id: string, code?: string, message?: string) => void;
};

export function defaultOcrRoute(connection: ModelConnection): OcrConnection {
  const dialect = resolveProviderDialect(connection);
  const kind = connection.ocrAdapter ?? dialect.defaultOcrAdapter ?? 'vision';
  const { protocol, authHeader, headers, extraBody, fullUrl, maxTokensField, key, providerId } = connection;
  const vision: OcrVision = { kind: 'vision', url: connection.compatibleUrl, id: connection.vision, provider: dialect.kind,
    protocol, authHeader, headers, extraBody, fullUrl, maxTokensField, key, providerId };
  const id = kind === 'vision'
    ? (connection.ocr === dialect.defaultOcrId ? connection.vision : connection.ocr || connection.vision)
    : connection.ocr || dialect.defaultOcrId || '';
  return { ...vision, kind, id,
    url: kind !== 'vision' && dialect.nativeOcrBaseUrl ? connection.nativeUrl : connection.compatibleUrl,
    task: connection.ocrTask,
  };
}

export function config(env: NodeJS.ProcessEnv = process.env) {
  const compatibleUrl=env.OPENAI_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
  const nativeUrl=env.DASHSCOPE_BASE_URL || 'https://dashscope.aliyuncs.com/api/v1';
  const hostname = URL.canParse(compatibleUrl) ? new URL(compatibleUrl).hostname : '';
  const provider = detectProviderKind(hostname);
  const dialect = getProviderDialect(provider);
  const key = (provider === 'dashscope' ? env.DASHSCOPE_API_KEY || env.OPENAI_API_KEY : env.OPENAI_API_KEY)?.trim();
  const vision = env.AUDIT_VISION_MODEL || dialect.defaultVisionId || 'qwen3-vl-plus-2025-12-19';
  const ocr = env.AUDIT_OCR_MODEL || dialect.defaultOcrId || vision;
  const protocol = modelOption<ProtocolKind>(env, 'AUDIT_MODEL_PROTOCOL', ['openai_chat', 'openai_responses', 'anthropic_messages']);
  const ocrAdapter = modelOption<OcrAdapterKind | 'auto'>(env, 'AUDIT_OCR_ADAPTER', ['auto', 'vision', 'dashscope_native', 'deepseek_native']);
  const authHeader = modelOption<AuthHeaderKind>(env, 'AUDIT_MODEL_AUTH_HEADER', ['bearer', 'x-api-key']);
  const defaultCostRates=compatibleUrl.startsWith('https://dashscope.aliyuncs.com/') && nativeUrl.startsWith('https://dashscope.aliyuncs.com/') ?
    JSON.stringify({version:'dashscope-cn-beijing-20261129-lowest-tier-cny',currency:'CNY',models:{
      'qwen3-vl-plus':{input_per_million:1,output_per_million:10},
      'qwen-plus':{input_per_million:.8,output_per_million:2},
      'qwen3.5-ocr':{input_per_million:.5,output_per_million:2},
    }}) : undefined;
  const webHost = env.AUDIT_WEB_HOST?.trim() || '127.0.0.1';
  if (/[\s\x00-\x1f\x7f/]/.test(webHost)) throw new Error('AUDIT_WEB_HOST 无效');
  return {
    pack: env.AUDIT_PACKAGE_DIR ? resolve(env.AUDIT_PACKAGE_DIR) : undefined,
    data: resolve(projectDir, env.AUDIT_DATA_DIR || './var'),
    chatInitialTurns:env.AUDIT_CHAT_MAX_TURNS?undefined:12,
    chatBudget: {
      turns: positiveInt(env,'AUDIT_CHAT_MAX_TURNS',20,50),
      calls: positiveInt(env,'AUDIT_CHAT_MAX_CALLS',32,150),
      tokens: positiveInt(env,'AUDIT_CHAT_MAX_TOKENS',240000,2000000),
      timeout: positiveInt(env,'AUDIT_CHAT_TIMEOUT_SECONDS',360,1800)*1000,
    },
    modelConcurrency: positiveInt(env, 'AUDIT_MODEL_CONCURRENCY', 4, 64),
    modelTimeout: positiveInt(env, 'AUDIT_MODEL_TIMEOUT_SECONDS', 60, 1800) * 1000,
    contextCompactor: env.AUDIT_CONTEXT_COMPACTOR || 'sliding',
    memoryProvider: env.AUDIT_MEMORY_PROVIDER || 'noop',
    pluginTimeout: positiveInt(env, 'AUDIT_PLUGIN_TIMEOUT_SECONDS', 30, 1800) * 1000,
    webHost,
    webPort: positiveInt(env, 'AUDIT_WEB_PORT', 8792, 65535),
    webOrigins: webOrigins(env),
    costRates: env.AUDIT_COST_RATES ?? defaultCostRates,
    chatModels: {
      vision: env.AUDIT_CHAT_VISION_MODEL?.trim(),
      rule: env.AUDIT_CHAT_RULE_MODEL?.trim(),
    },
    modelProfiles: undefined as Profiles | undefined,
    model: {
      key, provider, compatibleUrl, nativeUrl, vision, protocol, authHeader, ocrAdapter: ocrAdapter === 'auto' ? undefined : ocrAdapter,
      rule: env.AUDIT_RULE_MODEL || dialect.defaultRuleId || 'qwen-plus-2025-07-28',
      ocr,
      ocrTask: env.AUDIT_OCR_TASK || 'advanced_recognition',
    } as ModelConnection,
  };
}

function modelOption<T extends string>(env: NodeJS.ProcessEnv, name: string, options: readonly T[]): T | undefined {
  const value = env[name]?.trim();
  if (!value) return;
  const option = options.find(item => item === value);
  if (!option) throw new AuditError('invalid_model_config', `${name} 可用值为 ${options.join('、')}`);
  return option;
}

export type Config = ReturnType<typeof config> & {
  /** Optional process-local batch ceiling, never taken from a user tool argument. */
  requestPool?:import('./agent/request-meter.ts').RequestPool;
};

export class AuditError extends Error {
  constructor(readonlyCode: string, message: string) {
    super(message);
    this.code = readonlyCode;
  }
  readonly code: string;
}
