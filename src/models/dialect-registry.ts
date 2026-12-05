import type { MaxTokensField, OpenAICompletionsCompat, ProtocolKind } from './protocol-registry.ts';

export type ProviderKind = 'dashscope' | 'openai' | 'anthropic' | 'gemini' | 'deepseek' | 'glm' | 'kimi' |
  'doubao' | 'minimax' | 'stepfun' | 'siliconflow' | 'openrouter' | 'compatible' | (string & {});
export type OcrAdapterKind = 'dashscope_native' | 'deepseek_native' | 'vision' | (string & {});
export type ReasoningMode = 'default' | 'off';

export interface ProviderDialect {
  readonly kind: ProviderKind;
  matchHost?: (hostname: string) => boolean;
  defaultProtocol?: ProtocolKind;
  defaultOcrAdapter?: OcrAdapterKind;
  defaultOcrId?: string;
  defaultVisionId?: string;
  defaultRuleId?: string;
  nativeOcrBaseUrl?: boolean;
  resolveMaxTokensField?: (id: string) => MaxTokensField;
  resolveThinkingFormat?: (id: string) => OpenAICompletionsCompat['thinkingFormat'];
  resolveProbeExtraBody?: (id: string) => Record<string, unknown> | undefined;
  resolveReasoningExtraBody?: (id: string, mode: ReasoningMode, protocol: ProtocolKind) => Record<string, unknown> | undefined;
  resolveCompat?: (id: string, field: MaxTokensField) => OpenAICompletionsCompat;
}

const dialectRegistry = new Map<ProviderKind, ProviderDialect>();
const newOpenAiName = /^(?:o[0-9]|gpt-(?:[5-9]|\d{2,})(?=[.-]|$))/i;
const tokenField = (id: string): MaxTokensField => newOpenAiName.test(id) ? 'max_completion_tokens' : 'max_tokens';
const compatible: ProviderDialect = { kind: 'compatible', defaultProtocol: 'openai_chat', defaultOcrAdapter: 'vision', resolveMaxTokensField: tokenField };
export function registerProviderDialect(dialect: ProviderDialect) { dialectRegistry.set(dialect.kind, dialect); }
export function detectProviderKind(hostname: string): ProviderKind {
  return [...dialectRegistry.values()].find(dialect => dialect.matchHost?.(hostname))?.kind ?? 'compatible';
}
export function getProviderDialect(kind: ProviderKind = 'compatible') {
  return dialectRegistry.get(kind) ?? dialectRegistry.get('compatible') ?? compatible;
}
export function listProviderDialects() { return [...dialectRegistry.values()]; }
export function resolveProviderDialect(connection: { provider?: ProviderKind; compatibleUrl: string }) {
  const hostname = URL.canParse(connection.compatibleUrl) ? new URL(connection.compatibleUrl).hostname : '';
  return getProviderDialect(connection.provider ?? detectProviderKind(hostname));
}

const disableThinking = () => ({ thinking: { type: 'disabled' } });
// Legacy reasoner variants have a distinct thinking contract. New models keep their server defaults.
const legacyDeepSeek = (id: string) => /^(?:deepseek-chat|deepseek-reasoner)$/i.test(id);
const builtins: ProviderDialect[] = [
  compatible,
  { kind: 'openai', matchHost: host => host === 'api.openai.com',
    resolveMaxTokensField: id => /luna/i.test(id) ? 'max_completion_tokens' : tokenField(id) },
  { kind: 'deepseek', matchHost: host => host === 'api.deepseek.com', defaultOcrAdapter: 'vision', defaultOcrId: 'deepseek-ocr',
    defaultVisionId: 'deepseek-flash', defaultRuleId: 'deepseek-flash',
    resolveThinkingFormat: id => legacyDeepSeek(id) ? 'deepseek' : undefined,
    resolveProbeExtraBody: id => legacyDeepSeek(id) ? disableThinking() : undefined,
    resolveReasoningExtraBody: (_id, mode, protocol) => {
      if (mode !== 'off') return;
      if (protocol === 'openai_responses') return { reasoning: { effort: 'none' } };
      if (protocol === 'openai_chat' || protocol === 'anthropic_messages') return disableThinking();
    },
    resolveCompat: () => ({ supportsReasoningEffort: true }) },
  { kind: 'dashscope', matchHost: host => /(^|\.)(?:dashscope(?:-intl)?\.aliyuncs\.com|maas\.aliyuncs\.com)$/.test(host),
    defaultOcrAdapter: 'dashscope_native', defaultOcrId: 'qwen3.5-ocr', nativeOcrBaseUrl: true,
    resolveThinkingFormat: () => 'qwen', resolveCompat: () => ({ supportsReasoningEffort: true }) },
  { kind: 'glm', matchHost: host => ['open.bigmodel.cn', 'api.z.ai'].includes(host), resolveThinkingFormat: () => 'zai',
    resolveProbeExtraBody: disableThinking },
  { kind: 'anthropic', matchHost: host => host === 'api.anthropic.com', defaultProtocol: 'anthropic_messages' },
  { kind: 'gemini', matchHost: host => host === 'generativelanguage.googleapis.com' },
  { kind: 'doubao', matchHost: host => host.endsWith('.volces.com') },
  { kind: 'kimi', matchHost: host => ['api.moonshot.cn', 'api.moonshot.ai'].includes(host) },
  { kind: 'minimax', matchHost: host => ['api.minimaxi.com', 'api.minimax.io'].includes(host) },
  { kind: 'stepfun', matchHost: host => host === 'api.stepfun.com' },
  { kind: 'siliconflow', matchHost: host => ['api.siliconflow.cn', 'api.siliconflow.com'].includes(host) },
  { kind: 'openrouter', matchHost: host => host === 'openrouter.ai' },
];
for (const dialect of builtins) registerProviderDialect(dialect);
