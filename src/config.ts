import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectDir = fileURLToPath(new URL('../', import.meta.url));

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number, max: number) {
  const raw = env[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} 超出有效范围`);
  }
  return value;
}

export function config(env: NodeJS.ProcessEnv = process.env) {
  const compatibleUrl=env.OPENAI_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
  const nativeUrl=env.DASHSCOPE_BASE_URL || 'https://dashscope.aliyuncs.com/api/v1';
  const defaultCostRates=compatibleUrl.startsWith('https://dashscope.aliyuncs.com/') && nativeUrl.startsWith('https://dashscope.aliyuncs.com/') ?
    JSON.stringify({version:'dashscope-cn-beijing-20261129-lowest-tier-cny',currency:'CNY',models:{
      'qwen3-vl-plus':{input_per_million:1,output_per_million:10},
      'qwen-plus':{input_per_million:.8,output_per_million:2},
      'qwen3.5-ocr':{input_per_million:.5,output_per_million:2},
    }}) : undefined;
  return {
    pack: env.AUDIT_PACKAGE_DIR ? resolve(env.AUDIT_PACKAGE_DIR) : undefined,
    data: resolve(projectDir, env.AUDIT_DATA_DIR || './var'),
    modelConcurrency: positiveInt(env, 'AUDIT_MODEL_CONCURRENCY', 4, 64),
    modelTimeout: positiveInt(env, 'AUDIT_MODEL_TIMEOUT_SECONDS', 60, 1800) * 1000,
    pluginTimeout: positiveInt(env, 'AUDIT_PLUGIN_TIMEOUT_SECONDS', 30, 1800) * 1000,
    webHost: '127.0.0.1',
    webPort: positiveInt(env, 'AUDIT_WEB_PORT', 8792, 65535),
    costRates: env.AUDIT_COST_RATES ?? defaultCostRates,
    chatModels: {
      vision: env.AUDIT_CHAT_VISION_MODEL?.trim(),
      rule: env.AUDIT_CHAT_RULE_MODEL?.trim(),
    },
    model: {
      key: env.DASHSCOPE_API_KEY?.trim(),
      compatibleUrl,
      nativeUrl,
      vision: env.AUDIT_VISION_MODEL || 'qwen3-vl-plus-2025-12-19',
      rule: env.AUDIT_RULE_MODEL || 'qwen-plus-2025-07-28',
      ocr: env.AUDIT_OCR_MODEL || 'qwen3.5-ocr',
      ocrTask: env.AUDIT_OCR_TASK || 'advanced_recognition',
    },
  };
}

export type Config = ReturnType<typeof config>;

export class AuditError extends Error {
  constructor(readonlyCode: string, message: string) {
    super(message);
    this.code = readonlyCode;
  }
  readonly code: string;
}
