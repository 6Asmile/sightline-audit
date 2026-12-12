import {defineTool} from '@earendil-works/pi-coding-agent';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AuditEvidenceRegistry } from '../src/audit-evidence-registry.ts';
import { config } from '../src/config.ts';
import { applyProfiles, mergeProfiles, presets, type Profiles } from '../src/model-profiles.ts';
import { auditModels, fetchModelList, ModelHttpError, openChatModel, probeChat, recognizeImage } from '../src/models.ts';
import { evaluateEvidence } from '../src/evidence.ts';
import { detectProviderKind, registerProviderDialect } from '../src/models/dialect-registry.ts';
import { configureLocalModel } from '../src/models/local-config.ts';
import { registerOcrAdapter } from '../src/models/ocr-registry.ts';
import { asRecord, getProtocolAdapter, registerProtocolAdapter } from '../src/models/protocol-registry.ts';
import { sourceText } from '../src/ocr-verification.ts';
import { jsonl, official, packagePath, type Prediction, type Task } from '../src/protocol.ts';
import { runAgent } from '../src/runtime.ts';

const image = { type: 'image', mimeType: 'image/png', data: 'YQ==' } as const;
const fakeKey = 'adapter-fixture-key-9379';
const fixtureSignal = () => AbortSignal.timeout(2_000);

test('CLI environment chooses the existing chat, Responses and OCR adapters explicitly', () => {
  const env = { OPENAI_BASE_URL: 'https://api.openai.com/v1', AUDIT_VISION_MODEL: 'gpt-6-luna', OPENAI_API_KEY: fakeKey };
  const openai = config({ ...env, AUDIT_MODEL_PROTOCOL: 'openai_responses', AUDIT_OCR_ADAPTER: 'vision', AUDIT_MODEL_AUTH_HEADER: 'bearer' });
  assert.equal(openai.model.protocol, 'openai_responses');
  assert.equal(openai.model.ocrAdapter, 'vision');
  assert.equal(openai.model.authHeader, 'bearer');
  assert.equal(config({ ...env, AUDIT_OCR_ADAPTER: 'auto' }).model.ocrAdapter, undefined);
  assert.equal(config({ ...env, AUDIT_MODEL_PROTOCOL: 'openai_chat' }).model.protocol, 'openai_chat');
  assert.equal(config({ ...env, AUDIT_MODEL_PROTOCOL: 'anthropic_messages', AUDIT_MODEL_AUTH_HEADER: 'x-api-key' }).model.authHeader, 'x-api-key');
  for (const key of ['AUDIT_MODEL_PROTOCOL', 'AUDIT_OCR_ADAPTER', 'AUDIT_MODEL_AUTH_HEADER'])
    assert.throws(() => config({ ...env, [key]: 'unsupported' }), { code: 'invalid_model_config' });
});

async function mockServer(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void) {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    handler(req, res, Buffer.concat(chunks));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

function chatFixture(res: ServerResponse, packet: Record<string, unknown>) {
  if (!packet.stream) {
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
    return;
  }
  const chunk = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: packet.model,
    choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] };
  res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
}

async function localAgentDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'o2-model-adapters-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('reasoning off uses only the registered provider mapping and leaves the default caller unchanged', async t => {
  const packets: Record<string, unknown>[] = [];
  const root = await mockServer(t, (_request, response, body) => {
    const packet = JSON.parse(body.toString());
    packets.push(packet);
    chatFixture(response, packet);
  });
  const cfg = configureLocalModel({ endpoint: root + '/v1', key: fakeKey, provider: 'deepseek', model: 'deepseek-flash' },
    { AUDIT_DATA_DIR: await localAgentDir(t) });
  const prompt = { role: 'vision' as const, system: 'Fixture.', prompt: 'Reply OK.' };
  await runAgent(cfg, { ...prompt, reasoningMode: 'default' });
  await runAgent(cfg, { ...prompt, reasoningMode: 'off' });
  await runAgent({ ...cfg, model: { ...cfg.model, provider: 'openai' } }, { ...prompt, reasoningMode: 'off' });
  assert.equal('thinking' in packets[0], false);
  assert.deepEqual(packets[1].thinking, { type: 'disabled' });
  assert.equal('thinking' in packets[2], false);
  assert.equal('reasoning' in packets[2], false);
  assert.equal('reasoning_effort' in packets[2], false);
});

test('Responses share an explicit prompt cache key across sessions and honor the profile override', async t => {
  const packets: { url?: string; body: Record<string, unknown> }[] = [];
  const root = await mockServer(t, (request, response, body) => {
    const packet = JSON.parse(body.toString());
    packets.push({ url: request.url, body: packet });
    if (request.url !== '/v1/responses') return chatFixture(response, packet);
    const item = { id: 'msg-fixture', type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'OK', annotations: [] }] };
    const events = [
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp-fixture', status: 'completed', output: [item] } },
    ];
    response.writeHead(200, { 'content-type': 'text/event-stream' })
      .end(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  });
  const cfg = configureLocalModel({ endpoint: root + '/v1', key: fakeKey, provider: 'openai',
    protocol: 'openai_responses', model: 'gpt-6-luna' }, { AUDIT_DATA_DIR: await localAgentDir(t) });
  const promptCacheKey = 'audit-prefix-1234567890abcdef';
  const request = { role: 'vision' as const, system: 'Shared fixture.', prompt: 'First task.', promptCacheKey };
  const lookup=defineTool({name:'lookup_publication',label:'查阅',description:'查询资料',
    parameters:{type:'object',properties:{query:{type:'string'},cursor:{type:'string'},
      options:{type:'object',properties:{edition:{type:'string'}},required:['edition'],additionalProperties:false}},
      required:['query'],additionalProperties:false},async execute(){throw Error('unused')}});
  const first = await runAgent(cfg, {...request,tools:[lookup]});
  const second = await runAgent(cfg, { ...request, prompt: 'Second task.' });
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(first.text, 'OK');
  assert.equal(second.text, 'OK');
  await runAgent({ ...cfg, model: { ...cfg.model, extraBody: { prompt_cache_key: 'profile-key' } } }, request);
  await runAgent({ ...cfg, model: { ...cfg.model, protocol: 'openai_chat' } }, request);
  assert.deepEqual(packets.map(({ url, body }) => [url, body.prompt_cache_key]), [
    ['/v1/responses', promptCacheKey], ['/v1/responses', promptCacheKey],
    ['/v1/responses', 'profile-key'], ['/v1/chat/completions', undefined],
  ]);
  assert.ok(!Object.hasOwn(packets[3].body, 'prompt_cache_key'));
  const functions=packets[0].body.tools as {name:string;strict?:boolean;parameters:{required:string[]}}[];
  const sent=functions.find(item=>item.name===lookup.name)!;
  assert.deepEqual(sent.parameters.required,['query']);
  assert.equal(sent.strict,false,'optional fields must stay optional in the Responses request');
});

test('registering a dialect, protocol and OCR adapter routes real Pi traffic and image OCR dispatch', async t => {
  const path = '/v1/acme/chat';
  const requests: { path?: string; header?: string | string[]; stream: unknown }[] = [];
  const root = await mockServer(t, (req, res, body) => {
    const packet = asRecord(JSON.parse(body.toString()))!;
    requests.push({ path: req.url, header: req.headers['x-acme-version'], stream: packet.stream });
    chatFixture(res, packet);
  });
  registerProtocolAdapter({ ...getProtocolAdapter('openai_chat'), protocol: 'acme_chat',
    endpointPath: '/acme/chat', defaultHeaders: { 'x-acme-version': '1' } });
  registerProviderDialect({ kind: 'custom-acme', matchHost: host => host === 'api.acme.example',
    defaultProtocol: 'acme_chat', defaultOcrAdapter: 'acme_ocr', defaultOcrId: 'acme-reader' });
  registerOcrAdapter({ kind: 'acme_ocr', async recognize(input) {
    assert.equal(input.image, image);
    assert.equal(input.route.provider, 'custom-acme');
    assert.equal(input.route.url, root + '/v1');
    const lines = [{ text: 'acme result', bbox: [.2, .3, .4, .5] }];
    return { model: input.route.id, lines, content: [{ lines }], usage: { input: null, output: null } };
  } });
  assert.equal(detectProviderKind('api.acme.example'), 'custom-acme');
  const cfg = configureLocalModel({ endpoint: root + '/v1', key: fakeKey, provider: 'custom-acme', model: 'acme-model' },
    { AUDIT_DATA_DIR: await localAgentDir(t) });
  await probeChat(cfg.model, cfg.model.rule, fixtureSignal());
  assert.equal((await runAgent(cfg, { role: 'rule', system: 'Fixture.', prompt: 'Reply OK.' })).text, 'OK');
  assert.deepEqual(requests, [{ path, header: '1', stream: undefined }, { path, header: '1', stream: true }]);
  assert.equal((await recognizeImage(cfg, image)).model, 'acme-reader');
});

test('actual OpenAI Chat probes and Pi streams choose max_completion_tokens, with explicit override', async t => {
  const packets: Record<string, unknown>[] = [];
  const root = await mockServer(t, (_req, res, body) => {
    const packet = asRecord(JSON.parse(body.toString()))!;
    packets.push(packet);
    chatFixture(res, packet);
  });
  const cfg = config({ OPENAI_BASE_URL: root + '/v1', OPENAI_API_KEY: fakeKey, AUDIT_DATA_DIR: await localAgentDir(t) });
  cfg.model.provider = 'openai';
  const { model } = await openChatModel(cfg, 'rule', 'gpt-6-luna');
  assert.equal(model.contextWindow, 128000);
  assert.equal(model.maxTokens, 16384);
  for (const id of ['gpt-6.1-luna', 'gpt-5', 'o3']) {
    await probeChat(cfg.model, id, fixtureSignal());
    await runAgent(cfg, { role: 'rule', modelId: id, system: 'Fixture.', prompt: 'Reply OK.' });
  }
  assert.equal(packets.length, 6);
  for (const [index, packet] of packets.entries()) {
    assert.equal(packet.max_completion_tokens, index % 2 === 0 ? 128 : 16384);
    assert.equal('max_tokens' in packet, false);
  }
  cfg.model.maxTokensField = 'max_tokens';
  await probeChat(cfg.model, 'gpt-5', fixtureSignal());
  await runAgent(cfg, { role: 'rule', modelId: 'gpt-5', system: 'Fixture.', prompt: 'Reply OK.' });
  for (const packet of packets.slice(6)) {
    assert.equal(typeof packet.max_tokens, 'number');
    assert.equal('max_completion_tokens' in packet, false);
  }
});

test('Responses and Anthropic probes use their registered request, auth and response formats', async t => {
  const packets: { url?: string; authorization?: string; apiKey?: string | string[]; version?: string | string[]; body: Record<string, unknown> }[] = [];
  const root = await mockServer(t, (req, res, body) => {
    packets.push({ url: req.url, authorization: req.headers.authorization, apiKey: req.headers['x-api-key'],
      version: req.headers['anthropic-version'], body: JSON.parse(body.toString()) });
    res.end(JSON.stringify(req.url?.endsWith('/messages') ? { content: [{ type: 'text', text: 'OK' }] } : { output_text: 'OK' }));
  });
  const cfg = config({ OPENAI_BASE_URL: root + '/v1', OPENAI_API_KEY: fakeKey });
  await probeChat({ ...cfg.model, protocol: 'openai_responses' }, 'gpt-5', fixtureSignal());
  await probeChat({ ...cfg.model, provider: 'anthropic' }, 'claude', fixtureSignal());
  assert.deepEqual(packets[0], { url: '/v1/responses', authorization: 'Bearer ' + fakeKey, apiKey: undefined, version: undefined,
    body: { model: 'gpt-5', max_output_tokens: 128, input: [{ role: 'user', content: [{ type: 'input_text', text: 'Reply with OK.' }] }] } });
  assert.equal(packets[1].url, '/v1/messages');
  assert.equal(packets[1].apiKey, fakeKey);
  assert.equal(packets[1].authorization, undefined);
  assert.equal(packets[1].version, '2023-06-01');
  assert.equal(packets[1].body.max_tokens, 128);
});

test('model profile migration retains DeepSeek Flash and persists request and OCR settings', () => {
  const deepseek = presets.find(item => item.kind === 'deepseek')!;
  const saved: Profiles = { active: deepseek.id, ocr: 'auto', fixed: false, profiles: [{ ...deepseek, key: fakeKey }] };
  const merged = mergeProfiles({ ...saved, profiles: [{ ...deepseek, maxTokensField: 'max_tokens', ocrAdapter: 'vision' }] }, saved, true);
  assert.equal(merged.profiles[0].vision, 'deepseek-flash');
  assert.equal(merged.profiles[0].rule, 'deepseek-flash');
  assert.equal(merged.profiles[0].ocrAdapter, 'vision');
  assert.equal(merged.profiles[0].maxTokensField, 'max_tokens');
  assert.equal(merged.profiles[0].key, fakeKey);
  assert.equal(applyProfiles(config({}), merged).model.ocrConnection?.id, 'deepseek-flash');
  const defaultRoute = applyProfiles(config({}), saved).model.ocrConnection;
  assert.equal(defaultRoute?.kind, 'vision');
  assert.equal(defaultRoute?.id, 'deepseek-flash');
  const envOnly = config({ OPENAI_BASE_URL: deepseek.url, OPENAI_API_KEY: fakeKey });
  assert.equal(envOnly.model.vision, 'deepseek-flash');
  assert.equal(envOnly.model.rule, 'deepseek-flash');
  const frozen = auditModels(envOnly, { vision: 'deepseek-flash', ocr: 'qwen3.5-ocr', ocrTask: 'advanced_recognition' });
  assert.equal(frozen.model.ocrConnection?.kind, 'vision');
  assert.equal(frozen.model.ocrConnection?.id, 'deepseek-flash');
});

test('probe and runtime preserve a real HTTP 400 diagnostic and redact the configured key', async t => {
  const secretHeader = 'fixture-private-header';
  const root = await mockServer(t, (_req, res) => {
    res.writeHead(400).end(JSON.stringify({ error: { message: 'Unsupported field "thinking": ' + fakeKey + ' ' + secretHeader } }));
  });
  const cfg = config({ OPENAI_BASE_URL: root + '/v1', OPENAI_API_KEY: fakeKey, AUDIT_DATA_DIR: await localAgentDir(t) });
  cfg.model.headers = { 'x-fixture': secretHeader };
  const checkMessage = (error: Error) => {
    assert.match(error.message, /Unsupported field/u);
    assert.match(error.message, /thinking/u);
    assert.match(error.message, /\[redacted\]/u);
    assert.ok(!error.message.includes(fakeKey) && !error.message.includes(secretHeader));
    return true;
  };
  await assert.rejects(probeChat(cfg.model, 'acme-model', fixtureSignal()), error => {
    assert.ok(error instanceof ModelHttpError);
    assert.equal(error.status, 400);
    assert.equal(error.code, 'model_request_rejected');
    return checkMessage(error);
  });
  await assert.rejects(runAgent(cfg, { role: 'rule', system: 'Fixture.', prompt: 'Check a field.' }), checkMessage);
});

test('admin model probes explain incomplete credentials, invalid responses, upstream errors and timeouts', async t => {
  let reply: number | 'invalid' | 'wait' = 401;
  let calls = 0;
  const root = await mockServer(t, (_req, res) => {
    calls++;
    if (reply === 'wait') return;
    if (reply === 'invalid') { res.end('<html>Unexpected gateway page</html>'); return; }
    res.writeHead(reply).end('Fixture upstream message');
  });
  const { model } = config({ OPENAI_BASE_URL: root + '/v1' });
  const missingKey = { code: 'model_key_missing', message: '请先填写该供应商的 API Key。' };
  await assert.rejects(probeChat(model, 'fixture', fixtureSignal()), missingKey);
  await assert.rejects(fetchModelList(model, fixtureSignal()), missingKey);
  model.key = fakeKey;
  await assert.rejects(probeChat(model, ' ', fixtureSignal()),
    { code: 'model_not_configured', message: '请先填写至少一个看图模型或对话模型。' });
  assert.equal(calls, 0);
  for (const [code, help] of [[400, /请求参数/u], [401, /未通过验证/u], [403, /没有调用权限/u], [404, /模型 ID 和接口地址/u]] as const) {
    reply = code;
    for (const request of [() => probeChat(model, 'fixture', fixtureSignal()), () => fetchModelList(model, fixtureSignal())])
      await assert.rejects(request, (error: Error) => {
        assert.ok(error instanceof ModelHttpError);
        assert.equal(error.status, code);
        assert.match(error.message, help);
        assert.match(error.message, /Fixture upstream message/u);
        return true;
      });
  }
  reply = 'invalid';
  await assert.rejects(fetchModelList(model, fixtureSignal()), { code: 'model_response_invalid', message: /不是有效 JSON/u });
  reply = 'wait';
  await assert.rejects(probeChat(model, 'fixture', AbortSignal.timeout(50)), { code: 'model_timeout', message: /测试连接超时/u });
});

test('custom profile advanced OCR keeps the separate native address and token override', () => {
  const cfg = config({});
  const profile = { id:'custom-ocr-route', kind:'compatible', name:'Fixture', url:'https://chat.example.test/v1',
    key:fakeKey, vision:'vision', rule:'rule', ocr:'qwen3.5-ocr', ocrAdapter:'dashscope_native',
    nativeUrl:'https://ocr.example.test/api/v1', maxTokensField:'max_completion_tokens', models:[] } as const;
  const form = { active:profile.id, ocr:'auto', fixed:false, profiles:[profile] };
  const settings = mergeProfiles(form, { ...form, profiles:[] });
  const { model } = applyProfiles(cfg, settings);
  assert.equal(model.ocrConnection?.kind, 'dashscope_native');
  assert.equal(model.ocrConnection?.url, profile.nativeUrl);
  assert.equal(model.ocrConnection?.fallback?.url, profile.url);
  assert.equal(model.maxTokensField, profile.maxTokensField);
  const vision = mergeProfiles({ ...form, profiles:[{ ...profile, ocrAdapter:'vision', key:'' }] }, settings);
  assert.equal(vision.profiles[0].key, fakeKey);
  assert.equal(vision.profiles[0].nativeUrl, profile.nativeUrl);
});

test('DeepSeek OCR sends multipart and maps document page coordinates into registered OCR evidence', async t => {
  let request: { url?: string; auth?: string; type: string; bytes: Buffer } | undefined;
  const root = await mockServer(t, (req, res, bytes) => {
    request = { url: req.url, auth: req.headers.authorization, type: req.headers['content-type'] ?? '', bytes };
    const text = '<｜ref｜>型号 AB-12<｜/ref｜><｜box｜>[[52,40,948,96]]<｜/box｜>\n' +
      '<｜ref｜>text<｜/ref｜><｜box｜>[[110,200,330,300]]<｜/box｜>\n净重 20 g\n' +
      '<｜ref｜>超界<｜/ref｜><｜box｜>[[0,0,1200,90]]<｜/box｜>';
    res.end('\n \n' + JSON.stringify({ page_count: 1, pages: [{ index: 0, text, finish_reason: 'stop' }],
      usage: { input_tokens: 14, output_tokens: 5 } }));
  });
  const cfg = configureLocalModel({ endpoint: root + '/v1', key: fakeKey, provider: 'deepseek', model: 'deepseek-flash',
    ocrAdapter: 'deepseek_native' }, {});
  const result = await recognizeImage(cfg, image);
  assert.ok(request);
  assert.equal(request.url, '/v1/tools/ocr');
  assert.equal(request.auth, 'Bearer ' + fakeKey);
  const form = await new Response(new Uint8Array(request.bytes), { headers: { 'content-type': request.type } }).formData();
  assert.deepEqual([...form.keys()].sort(), ['file', 'purpose']);
  assert.equal(form.get('purpose'), 'text_recognition');
  const file = form.get('file');
  assert.ok(file instanceof File);
  assert.equal(file.type, 'image/png');
  assert.equal(await file.text(), 'a');
  const lines = [{ text: '型号 AB-12', bbox: [.052, .04, .948, .096] }, { text: '净重 20 g', bbox: [.11, .2, .33, .3] }];
  assert.deepEqual(result, { model: 'deepseek-ocr', lines, content: [{ lines }], usage: { input: 14, output: 5 } });
  const material = { material_id: 'material-1', relative_path: 'label.pdf', media_type: 'application/pdf', role: 'label', page_index: 2 };
  const task: Task = { audit_unit_id: 'ocr-fixture', sample_id: 'ocr-sample', rule_id: 'fixture', rule_version: '1',
    review_date: '2026-01-01', metadata: {}, materials: [material] };
  const registry = new AuditEvidenceRegistry(task, []);
  const evidence = registry.addOcr(sourceText(image, result.content, task, 0), material.role);
  assert.deepEqual(evidence.map(item => ({ id: item.id, fact: item.fact, bbox: item.bbox, page: item.page_index })),
    lines.map((line, i) => ({ id: 'O' + (i + 1), fact: line.text, bbox: line.bbox, page: 2 })));
});

test('native OCR auto mode falls back on access errors or unlocatable responses, preserving diagnostics', async t => {
  let status = 401;
  let body200 = { error: { message: 'OCR did not finish in time' } } as unknown;
  const chatPackets: Record<string, unknown>[] = [];
  const root = await mockServer(t, (req, res, body) => {
    if (req.url?.endsWith('/tools/ocr')) {
      res.writeHead(status).end(status === 200 ? JSON.stringify(body200) : 'Native OCR denied for ' + fakeKey);
      return;
    }
    const packet = asRecord(JSON.parse(body.toString()))!;
    chatPackets.push(packet);
    if (packet.stream) chatFixture(res, packet);
    else res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lines: [] }) } }] }));
  });
  const base = config({ AUDIT_DATA_DIR: await localAgentDir(t) });
  const profile = { ...presets.find(item => item.kind === 'deepseek')!, url: root + '/v1', key: fakeKey, ocrAdapter: 'deepseek_native' as const };
  const profiles = { active: profile.id, ocr: 'auto', fixed: false, profiles: [profile] };
  const cfg = applyProfiles(base, profiles);
  const health: string[] = [];
  cfg.model.onHealth = (_connection, model, code, message) => { if (model === 'deepseek-ocr' && code) health.push(message ?? ''); };
  for (status of [401, 403, 404]) assert.equal((await recognizeImage(cfg, image)).model, 'deepseek-flash');
  assert.equal(health.length, 3);
  assert.ok(health.every(message => message.includes('Native OCR denied') && message.includes('[redacted]') && !message.includes(fakeKey)));
  status = 422;
  await assert.rejects(recognizeImage(cfg, image), { code: 'ocr_http_422' });
  status = 200;
  await assert.rejects(recognizeImage(cfg, image), { code: 'ocr_response_error', message: /did not finish in time/u });
  body200 = { pages: [{ index: 0, text: '包装资料 / 正面\n\n外包装\n\n型号：EDU-753', finish_reason: 'stop' }] };
  const fallback = await recognizeImage(cfg, image);
  assert.equal(fallback.model, 'deepseek-flash');
  assert.deepEqual(fallback.lines, []);
  assert.equal(fallback.fallback?.code, 'ocr_response_invalid');
  assert.match(fallback.fallback!.message, /HTTP 200.*未含可用坐标框/u);
  assert.match(health.at(-1)!, /未含可用坐标框/u);
  await assert.rejects(recognizeImage(applyProfiles(base, { ...profiles, ocr: profile.id }), image), { code: 'ocr_response_invalid' });
  assert.equal(chatPackets.length, 4);
  await probeChat(cfg.model, 'deepseek-flash', fixtureSignal());
  await runAgent(cfg, { role: 'vision', system: 'Fixture.', prompt: 'Reply OK.' });
  assert.ok(chatPackets.every(packet => packet.model === 'deepseek-flash'));
  assert.deepEqual(chatPackets.slice(0, 4).map(packet => packet.thinking), Array.from({ length: 4 }, () => ({ type: 'disabled' })));
  assert.ok(chatPackets.slice(4).every(packet => !('thinking' in packet)));
  await probeChat({ ...cfg.model, extraBody: { thinking: { type: 'enabled' } } }, 'deepseek-flash', fixtureSignal());
  assert.deepEqual(chatPackets.at(-1)?.thinking, { type: 'enabled' });
});

test('vision OCR reads the shared fenced JSON format and redacts invalid response previews', async t => {
  const rows = { lines: [{ text: '型号 EDU-753', bbox_2d: [481, 293, 635, 317] }] };
  const fence = '\x60'.repeat(3);
  let content = '识别结果：\n' + fence + 'json\n' + JSON.stringify(rows) + '\n' + fence;
  const root = await mockServer(t, (_req, res) => {
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
  });
  const cfg = configureLocalModel({ endpoint: root + '/v1', key: fakeKey, provider: 'deepseek', model: 'deepseek-flash' }, {});
  assert.deepEqual((await recognizeImage(cfg, image)).lines, [{ text: '型号 EDU-753', bbox: [.481, .293, .635, .317] }]);
  for (const invalid of ['bad body ' + fakeKey + ' ' + 'x'.repeat(240), '{"items":[]}', '']) {
    content = invalid;
    await assert.rejects(recognizeImage(cfg, image), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code: string }).code, 'ocr_response_invalid');
      const preview = error.message.split('正文前 200 字：')[1];
      assert.ok(preview.length <= 200);
      assert.ok(!error.message.includes(fakeKey));
      assert.match(error.message, /结束原因：stop/u);
      assert.ok(preview.includes(invalid.startsWith('bad') ? '[redacted]' : invalid || '（空）'));
      return true;
    });
  }
});

test('vision OCR disables reasoning on the first request only for a configured dialect', async t => {
  const requests: Record<string, unknown>[] = [];
  let finish = 'stop';
  const root = await mockServer(t, (req, res, body) => {
    const packet = JSON.parse(body.toString());
    requests.push(packet);
    const content = finish === 'stop' ? '{"lines":[{"text":"EDU-753","bbox_2d":[481,293,635,317]}]}' : '';
    if (req.url?.endsWith('/responses')) {
      assert.equal(packet.max_output_tokens, 8192);
      res.end(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: content }] }],
        usage: { input_tokens: 1036, output_tokens: 50 } }));
      return;
    }
    assert.equal(packet.max_tokens, 8192);
    res.end(JSON.stringify({ choices: [{ finish_reason: finish, message: { content } }],
      usage: { prompt_tokens: 1036, completion_tokens: 50 } }));
  });
  const base = { endpoint: root + '/v1', key: fakeKey, provider: 'deepseek' as const, model: 'deepseek-flash' };
  const cfg = configureLocalModel(base, {});
  cfg.model.ocrConnection!.extraBody = { thinking: { type: 'enabled' } };
  const result = await recognizeImage(cfg, image);
  assert.equal(result.lines[0]?.text, 'EDU-753');
  assert.deepEqual(result.usage, { input: 1036, output: 50 });
  assert.deepEqual(requests.map(packet => packet.thinking), [{ type: 'disabled' }]);
  for (const provider of ['deepseek', 'openai'] as const) {
    const responses = configureLocalModel({ ...base, provider, protocol: 'openai_responses' }, {});
    assert.equal((await recognizeImage(responses, image)).lines[0]?.text, 'EDU-753');
  }
  assert.deepEqual(requests.slice(1).map(packet => packet.reasoning), [{ effort: 'none' }, undefined]);
  assert.ok(requests.slice(1).every(packet => !('thinking' in packet)));
  finish = 'length';
  await assert.rejects(recognizeImage(cfg, image), { code: 'ocr_response_invalid', message: /结束原因：length.*正文前 200 字：（空）/u });
  assert.equal(requests.length, 4);
});

test('evidence model failures never split into format repairs and quota denial stops later groups', {skip: !process.env.AUDIT_PACKAGE_DIR}, async t => {
  let scenario = 'quota';
  let calls = 0;
  const root = await mockServer(t, (_req, res, body) => {
    calls++;
    if (scenario === 'quota' || scenario === 'request') {
      res.writeHead(scenario === 'quota' ? 429 : 400, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { code: scenario === 'quota' ? 'insufficient_quota' : 'invalid_parameter',
          message: 'Gateway error for ' + fakeKey } }));
      return;
    }
    const { model } = JSON.parse(body.toString());
    const event = { id: 'length-fixture', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: 'length' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n');
  });
  const data = await localAgentDir(t);
  const cfg = config({ OPENAI_BASE_URL: root + '/v1', OPENAI_API_KEY: fakeKey, AUDIT_DATA_DIR: data,
    AUDIT_PACKAGE_DIR: process.env.AUDIT_PACKAGE_DIR, AUDIT_MODEL_CONCURRENCY: '1', AUDIT_OCR_TASK: 'text_recognition' });
  cfg.model.provider = 'openai';
  const inputs = packagePath(cfg, '03_公开开发集', 'inputs', 'audit_inputs.jsonl');
  const reference = packagePath(cfg, '03_公开开发集', 'reference_predictions.jsonl');
  const rows = official<Prediction[]>(cfg, 'rows', [reference]).filter(row => row.evidence.length).slice(0, 2);
  const output = join(data, 'results.jsonl');
  await writeFile(output, jsonl(rows.map(row => ({ ...row,
    evidence: [1, 2, 3].map(n => ({ ...row.evidence[0], fact: '标签核查 ' + n })) }))));
  for (const [mode, expectedCalls, reason] of [
    ['quota', 1, /429.*insufficient_quota/u],
    ['request', 2, /400.*invalid_parameter/u],
    ['length', 2, /finish_reason=length/u],
  ] as const) {
    scenario = mode;
    calls = 0;
    const report = await evaluateEvidence(cfg, inputs, output);
    assert.equal(calls, expectedCalls);
    assert.equal(report.metrics.model_calls, expectedCalls);
    assert.equal(report.metrics.format_retries, 0);
    assert.equal(report.errors.length, 6);
    assert.ok(report.errors.every(({message}) => reason.test(message) && !message.includes(fakeKey)));
    if (mode === 'length') assert.ok(report.errors.every(({code}) => code === 'agent_incomplete'));
  }
});

test('local benchmark settings also accept legacy files and validate adapter overrides', () => {
  const legacy = { endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1', key: fakeKey, model: 'qwen3-vl-plus' };
  const native = configureLocalModel({ ...legacy, nativeOcr: true }, {});
  assert.equal(native.model.ocrConnection?.kind, 'dashscope_native');
  assert.equal(native.model.ocrConnection?.id, 'qwen3.5-ocr');
  assert.equal(configureLocalModel({ ...legacy, nativeOcr: false }, {}).model.ocrConnection?.kind, 'vision');
  const overrides = configureLocalModel({ ...legacy, endpoint: 'https://api.openai.com/v1', model: 'gpt-5',
    ruleModel: 'o3', protocol: 'openai_responses', maxTokensField: 'max_completion_tokens', ocrAdapter: 'vision', ocrModel: 'gpt-6.1-luna' }, {});
  assert.equal(overrides.model.provider, 'openai');
  assert.equal(overrides.model.rule, 'o3');
  assert.equal(overrides.model.protocol, 'openai_responses');
  assert.equal(overrides.model.maxTokensField, 'max_completion_tokens');
  assert.equal(overrides.model.ocrConnection?.id, 'gpt-6.1-luna');
  assert.throws(() => configureLocalModel({ ...legacy, ocrAdapter: 'unknown-ocr' }, {}), { code: 'bad_request' });
});
