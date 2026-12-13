import type { Api, Model, OpenAICompletionsCompat } from '@earendil-works/pi-ai';
import { streamSimple as streamChat } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as streamResponses } from '@earendil-works/pi-ai/api/openai-responses';
import { streamSimple as streamMessages } from '@earendil-works/pi-ai/api/anthropic-messages';

export type ProtocolKind = 'openai_chat' | 'openai_responses' | 'anthropic_messages' | (string & {});
export type AuthHeaderKind = 'bearer' | 'x-api-key';
export type MaxTokensField = 'max_tokens' | 'max_completion_tokens';

export interface ProbePayloadInput {
  modelId: string;
  text: string;
  limit: number;
  image?: string;
  maxTokensField: MaxTokensField;
  extraBody?: Record<string, unknown>;
}
export interface ChatProtocolAdapter {
  readonly protocol: ProtocolKind;
  readonly piApi: Api;
  readonly endpointPath: string;
  readonly defaultAuthHeader: AuthHeaderKind;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly completionsCompat?: boolean;
  buildPayload(input: ProbePayloadInput): Record<string, unknown>;
  extractText(data: unknown): string;
  createStream: (model: Model<Api>, context: Parameters<typeof streamChat>[1], options?: Parameters<typeof streamChat>[2]) => ReturnType<typeof streamChat>;
}

const protocolRegistry = new Map<ProtocolKind, ChatProtocolAdapter>();
export function registerProtocolAdapter(adapter: ChatProtocolAdapter) { protocolRegistry.set(adapter.protocol, adapter); }
export function getProtocolAdapter(protocol: ProtocolKind = 'openai_chat') {
  const adapter = protocolRegistry.get(protocol);
  if (!adapter) throw new Error('Unknown model protocol: ' + protocol);
  return adapter;
}
export function listProtocolAdapters() { return [...protocolRegistry.values()]; }
export function asRecord(data: unknown): Record<string, unknown> | undefined {
  return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : undefined;
}
export function arrayOf(data: unknown): unknown[] { return Array.isArray(data) ? data : []; }
function blocks(data: unknown, type: string) {
  return arrayOf(data).map(asRecord).flatMap(row => row?.type === type && typeof row.text === 'string' ? [row.text] : []).join('\n');
}

registerProtocolAdapter({
  protocol: 'openai_chat', piApi: 'openai-completions', endpointPath: '/chat/completions',
  defaultAuthHeader: 'bearer', completionsCompat: true,
  buildPayload: ({ modelId, text, limit, image, maxTokensField, extraBody }) => ({
    model: modelId, messages: [{ role: 'user', content: image ? [{ type: 'text', text }, { type: 'image_url', image_url: { url: image } }] : text }],
    [maxTokensField]: limit, ...extraBody,
  }),
  extractText: data => arrayOf(asRecord(data)?.choices).map(row => asRecord(asRecord(row)?.message)?.content)
    .find((value): value is string => typeof value === 'string') ?? '',
  createStream: (model, context, options) => streamChat(model as Model<'openai-completions'>, context, options),
});
registerProtocolAdapter({
  protocol: 'openai_responses', piApi: 'openai-responses', endpointPath: '/responses', defaultAuthHeader: 'bearer',
  buildPayload: ({ modelId, text, limit, image, extraBody }) => ({
    model: modelId, max_output_tokens: limit,
    input: [{ role: 'user', content: [{ type: 'input_text', text }, ...(image ? [{ type: 'input_image', image_url: image, detail: 'auto' }] : [])] }],
    ...extraBody,
  }),
  extractText: data => {
    const response = asRecord(data);
    if (typeof response?.output_text === 'string') return response.output_text;
    return arrayOf(response?.output).map(item => blocks(asRecord(item)?.content, 'output_text')).filter(Boolean).join('\n');
  },
  createStream: (model, context, options) => {
    // Make Pi serialize its strictness flag. An omitted flag leaves optional tool
    // arguments at the mercy of upstream schema normalization.
    const selected=model as Model<'openai-responses'>;
    return streamResponses({...selected,compat:{supportsStrictMode:true,...selected.compat}},context,options);
  },
});
registerProtocolAdapter({
  protocol: 'anthropic_messages', piApi: 'anthropic-messages', endpointPath: '/messages', defaultAuthHeader: 'x-api-key',
  defaultHeaders: { 'anthropic-version': '2023-06-01' },
  buildPayload: ({ modelId, text, limit, image, extraBody }) => ({
    model: modelId, max_tokens: limit, messages: [{ role: 'user', content: [
      { type: 'text', text }, ...(image ? [{ type: 'image', source: {
        type: 'base64', media_type: image.slice(5, image.indexOf(';')), data: image.slice(image.indexOf(',') + 1),
      } }] : []),
    ] }], ...extraBody,
  }),
  extractText: data => blocks(asRecord(data)?.content, 'text'),
  createStream: (model, context, options) => streamMessages(model as Model<'anthropic-messages'>, context, options),
});
export type { OpenAICompletionsCompat };
