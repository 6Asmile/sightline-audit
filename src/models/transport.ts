import { meteredFetch } from '../agent/request-meter.ts';
import { AuditError, type ModelConnection } from '../config.ts';
import { getProviderDialect, resolveProviderDialect } from './dialect-registry.ts';
import { getProtocolAdapter, type AuthHeaderKind } from './protocol-registry.ts';

export type Transport = Pick<ModelConnection, 'key' | 'compatibleUrl' | 'provider' | 'slots' | 'protocol' |
  'authHeader' | 'headers' | 'extraBody' | 'fullUrl' | 'maxTokensField'>;

export function modelUrl(value: string, full = false) {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  const host = url?.hostname ?? '';
  const local = host === 'localhost' || host === 'host.docker.internal' || host === '[::1]' ||
    /^(127|10)\.\d+\.\d+\.\d+$|^192\.168\.\d+\.\d+$|^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host);
  if (!url || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)))
    throw new AuditError('invalid_model_url', '公网模型地址需要 HTTPS，HTTP 仅支持本机和指定内网地址。');
  if (url.username || url.password || url.hash || (!full && url.search) ||
      [...url.searchParams.keys()].some(key => /^(?:key|token|api[-_]?key|access[-_]?token|signature)$/i.test(key)))
    throw new AuditError('invalid_model_url', '请求地址不得包含凭据、片段或基础地址查询参数。');
  return full ? url.toString() : url.toString().replace(/\/+$/, '');
}
export function protocolFor(connection: Transport) {
  return getProtocolAdapter(connection.protocol ?? resolveProviderDialect(connection).defaultProtocol);
}
export function endpoint(connection: Transport, list = false) {
  const url = modelUrl(connection.compatibleUrl, connection.fullUrl);
  const suffix = protocolFor(connection).endpointPath;
  if (!connection.fullUrl) return url + (list ? '/models' : suffix);
  if (!list) return url;
  const parsed = new URL(url);
  const path = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = (path.endsWith(suffix) ? path.slice(0, -suffix.length) : path.slice(0, path.lastIndexOf('/'))) + '/models';
  return parsed.toString();
}
export function maximumTokensField(connection: Transport, id: string) {
  return connection.maxTokensField ?? resolveProviderDialect(connection).resolveMaxTokensField?.(id) ??
    getProviderDialect().resolveMaxTokensField?.(id) ?? 'max_tokens';
}
export function completionPayload(connection: Transport, id: string, text: string, limit: number, image?: string) {
  const adapter = protocolFor(connection);
  const dialect = resolveProviderDialect(connection);
  return adapter.buildPayload({ modelId: id, text, limit, image, maxTokensField: maximumTokensField(connection, id),
    extraBody: { ...(adapter.completionsCompat ? dialect.resolveProbeExtraBody?.(id) : undefined), ...connection.extraBody } });
}
const authHeaders = new Map<AuthHeaderKind, (key: string) => [string, string]>([
  ['bearer', key => ['authorization', 'Bearer ' + key]],
  ['x-api-key', key => ['x-api-key', key]],
]);
export function requestHeaders(connection: Transport, headers?: HeadersInit, native = false) {
  const result = new Headers(headers);
  result.delete('authorization');
  result.delete('x-api-key');
  const adapter = native ? undefined : protocolFor(connection);
  for (const [name, value] of Object.entries(adapter?.defaultHeaders ?? {})) if (!result.has(name)) result.set(name, value);
  for (const [name, value] of Object.entries(connection.headers ?? {})) result.set(name, value);
  const [name, value] = authHeaders.get(native ? 'bearer' : connection.authHeader ?? adapter?.defaultAuthHeader ?? 'bearer')!(connection.key ?? '');
  result.set(name, value);
  return result;
}
export class ModelHttpError extends AuditError {
  readonly status: number;
  constructor(status: number, code: string, message: string) {
    super(code, message);
    this.status = status;
  }
}
const httpCodes = new Map([
  [400, 'model_request_rejected'], [401, 'model_access_denied'], [403, 'model_access_denied'],
  [404, 'model_not_found'], [422, 'model_request_rejected'], [429, 'model_rate_limited'],
]);
export function upstreamSummary(body: string, connection: Pick<Transport, 'key' | 'headers'>, limit = 400) {
  const secrets = [connection.key, ...Object.values(connection.headers ?? {})].filter((value): value is string => Boolean(value));
  for (const secret of secrets.sort((a, b) => b.length - a.length)) {
    for (const variant of new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]))
      body = body.replaceAll(variant, '[redacted]');
  }
  return body.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, limit);
}
async function readErrorSummary(response: Response, connection: Transport) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let body = '';
  try {
    // Leave enough lookahead to redact credentials before truncating the summary.
    const maxKey = Math.max(connection.key?.length ?? 0, ...Object.values(connection.headers ?? {}).map(value => value.length));
    while (body.length < Math.max(4096, 400 + 6 * maxKey)) {
      const { value, done } = await reader.read();
      if (done) break;
      body += decoder.decode(value, { stream: true });
    }
    return upstreamSummary(body + decoder.decode(), connection);
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}
export function modelFetch(connection: Transport, url: string, init: RequestInit) {
  return connection.slots ? connection.slots.fetch(url, init, meteredFetch) : meteredFetch(url, init);
}
export async function requestJson(connection: Transport, url: string, signal: AbortSignal, body?: Record<string, unknown> | FormData, native = false) {
  const form = body instanceof FormData;
  const response = await modelFetch(connection, url, { signal, redirect: 'error', method: body ? 'POST' : 'GET',
    headers: requestHeaders(connection, body && !form ? { 'content-type': 'application/json' } : undefined, native),
    body: form ? body : body && JSON.stringify(body) });
  if (!response.ok) {
    const summary = await readErrorSummary(response, connection);
    const code = native ? 'ocr_http_' + response.status : httpCodes.get(response.status) ?? 'model_http_' + response.status;
    throw new ModelHttpError(response.status, code, (native ? 'OCR' : '模型接口') + ' HTTP ' + response.status + (summary ? ' ' + summary : ''));
  }
  const data: unknown = await response.json();
  return { data, status: response.status };
}
export async function streamFetch(connection: Transport, target: string, init?: RequestInit) {
  const response = await modelFetch(connection, target, { ...init, redirect: 'error', headers: requestHeaders(connection, init?.headers) });
  if (response.ok) return response;
  const summary = await readErrorSummary(response, connection);
  const headers = new Headers(response.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  headers.set('content-type', 'application/json');
  return new Response(JSON.stringify({ error: { message: summary || 'HTTP ' + response.status } }), {
    status: response.status, statusText: upstreamSummary(response.statusText, connection), headers,
  });
}
