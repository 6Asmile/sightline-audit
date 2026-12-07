// Historical executor regressions run against the isolated fallback; current ReAct coverage is in react-agent.test.ts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readDeclaration } from '../src/chat-intake.ts';
import { test, type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { config } from '../src/config.ts';
import { PgRuns } from '../src/store.ts';
import { build, loadArtifacts } from '../src/audit-fallback-artifacts.ts';
import { legacyAuditUnit as auditUnit } from '../src/audit-fallback.ts';
import { analyze } from '../src/sessions.ts';
import { annotate, auditInputs, infer, iterate, evaluatePlugin } from '../src/operations.ts';
import { packagePath, official, type Task } from '../src/protocol.ts';
import { startWorkbench } from '../src/workbench.ts';
import { WorkbenchAuth } from '../src/auth.ts';
import { AuthSessions } from '../src/auth-sessions.ts';
import { runAgent } from '../src/runtime.ts';
import { adminPath, authPayload, testCaptcha } from './auth-fixture.ts';

test('Excel attachments preserve red numbers, cumulative time, percent, padded IDs and date epochs',async()=>{
  const workbook = (epoch:number,serial:number) => {
    const fixture = spawnSync(process.platform==='win32'?'python':'python3',['-c',[
      'import io, sys, zipfile',
      'epoch, serial = sys.argv[1:]',
      'output = io.BytesIO()',
      'with zipfile.ZipFile(output,"w") as book:',
      ' book.writestr("xl/workbook.xml",f\'<workbook><workbookPr date1904="{epoch}"/></workbook>\')',
      ' book.writestr("xl/styles.xml",\'<styleSheet><numFmts><numFmt numFmtId="164" formatCode="[Red]0"/><numFmt numFmtId="165" formatCode="00000"/></numFmts><cellXfs><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="46"/><xf numFmtId="10"/><xf numFmtId="165"/></cellXfs></styleSheet>\')',
      ' book.writestr("xl/worksheets/sheet1.xml",f\'<worksheet><sheetData><row><c r="A1" s="0"><v>{serial}</v></c><c r="B1" s="1"><v>123</v></c><c r="C1" s="2"><v>1.5</v></c><c r="D1" s="3"><v>0.125</v></c><c r="E1" s="4"><v>17</v></c></row></sheetData></worksheet>\')',
      'sys.stdout.buffer.write(output.getvalue())',
    ].join('\n'),String(epoch),String(serial)]);
    assert.equal(fixture.status,0,fixture.stderr.toString());
    return fixture.stdout;
  };
  for (const [epoch,serial] of [[0,46356],[1,44894]]) {
    const {text} = await readDeclaration('申报.xlsx',workbook(epoch,serial),0);
    assert.match(text,new RegExp('A1=2026-11-30（原值：'+serial+'）'));
    assert.match(text,/B1=123\tC1=36:00:00（原值：1.5）/);
    assert.match(text,/D1=12.50%（原值：0.125）\tE1=00017（原值：17）/);
  }
});

test('verified email recovery preserves portal boundaries and invalidates previous credentials', async (t) => {
  const { cfg } = await workspace(t);
  const outbox: { email: string; purpose: string; code: string }[] = [];
  const app = await startWorkbench(cfg, { port: 0, captchaCode: testCaptcha,
    authMailer: async (email, purpose, code) => { outbox.push({ email, purpose, code }); } });
  t.after(async () => { app.close(); await app.closed; });
  const account = { username: 'reviewer-reset', password: 'isolated-test-password' };
  const email = 'reviewer@example.test';
  const post = (path: string, body: unknown, cookie?: string) => fetch(app.url + path, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  const signup = await post('/api/auth/register', await authPayload(app.url, '/api/auth/register', account));
  assert.equal(signup.status, 201);
  const cookies = (response: Response) => response.headers.getSetCookie().map((part) => part.split(';', 1)[0]).join('; ');
  const cookie = cookies(signup);
  const getCode = '/api/auth/recovery-email/request';
  const bind = '/api/auth/recovery-email/confirm';
  assert.equal((await post(getCode, { email, password: account.password })).status, 401);
  assert.equal((await post(getCode, { email, password: 'wrong-current-password' }, cookie)).status, 400);
  const issued = await post(getCode, { email, password: account.password }, cookie);
  assert.equal(issued.status, 202);
  const { id } = await issued.json();
  const binding = outbox.at(-1)!;
  assert.equal(binding.email, email);
  assert.equal(binding.purpose, 'bind');
  assert.match(binding.code, /^\d{6}$/);
  assert.equal((await post(bind, { id, code: binding.code }, cookie)).status, 200);
  assert.equal((await post(bind, { id, code: binding.code }, cookie)).status, 400);

  const request = '/api/auth/password/reset/request';
  const confirm = '/api/auth/password/reset/confirm';
  for (const response of [
    await post(request, { username: account.username, email: 'mismatch@example.test' }),
    await post(adminPath(request), { username: account.username, email }),
  ]) {
    assert.equal(response.status, 202);
    assert.equal((await response.json()).retry_after, 60);
  }
  assert.equal(outbox.length, 1);
  const admin = { ...account, password: 'separate-admin-password' };
  const adminEmail = 'operations@example.test';
  const { invite } = await new WorkbenchAuth(cfg.data, '').issueOperatorInvite(admin.username);
  const adminRegister = '/api/admin/auth/register';
  const adminSignup = await post(adminRegister, await authPayload(app.url, adminRegister, { ...admin, invite }));
  assert.equal(adminSignup.status, 201);
  const adminCookie = cookies(adminSignup);
  const adminBinding = await post(adminPath(getCode), { email: adminEmail, password: admin.password }, adminCookie);
  assert.equal(adminBinding.status, 202);
  assert.equal((await post(adminPath(bind), { id: (await adminBinding.json()).id, code: outbox.at(-1)!.code }, adminCookie)).status, 200);
  assert.equal((await post('/api/auth/login', admin)).status, 401);
  assert.equal((await post('/api/admin/auth/login', account)).status, 401);
  const reset = await post(request, { username: account.username, email });
  assert.equal(reset.status, 202);
  const ticket = await reset.json();
  const mail = outbox.at(-1)!;
  assert.equal(mail.purpose, 'reset');
  assert.equal(ticket.code, undefined);
  const replacement = 'isolated-replacement-password';
  const fields = { id: ticket.id, code: mail.code, password: replacement, password_confirm: replacement };
  assert.equal((await post(adminPath(confirm), fields)).status, 400);
  const incorrect = mail.code === '000000' ? '111111' : '000000';
  assert.equal((await post(confirm, { ...fields, code: incorrect })).status, 400);
  const attempts = await Promise.all([post(confirm, fields), post(confirm, fields)]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 400]);
  assert.equal((await post('/api/auth/refresh', {}, cookie)).status, 401);
  const adminStatus = await fetch(app.url + '/api/admin/auth/status', { headers: { cookie: adminCookie } });
  assert.equal((await adminStatus.json()).user.recovery_email, adminEmail);
  const administratorLogin = await post('/api/admin/auth/login', admin);
  assert.equal(administratorLogin.status, 200);
  assert.equal((await administratorLogin.json()).recovery_email, adminEmail);
  assert.equal((await post('/api/auth/login', account)).status, 401);
  const login = await post('/api/auth/login', { ...account, password: replacement });
  assert.equal(login.status, 200);
  assert.equal((await login.json()).recovery_email, email);
  const changed = await post('/api/auth/password/change',
    { current_password: replacement, password: account.password, password_confirm: account.password }, cookies(login));
  assert.equal(changed.status, 200);
  assert.equal((await post('/api/auth/refresh', {}, cookies(login))).status, 401);
  assert.equal((await post('/api/auth/login', account)).status, 200);
});

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'o2-integration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cfg = config();
  cfg.data = join(root, 'state');
  cfg.model.key = 'test-fixture';
  return { root, cfg };
}

type ChatRequest = { model: string; messages: { role: string; content: string | { text?: string; type: string }[] }[]; tools?: { function: { name: string } }[] };

async function fakeDashScope(t: TestContext, handler: (request: ChatRequest) => object | undefined, ocrStatus: number|((attempt:number)=>number) = 200,ocrText=(attempt:number)=>'型号 EDU-9') {
  let ocrCalls = 0;
  const chats: ChatRequest[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.headers.authorization !== 'Bearer test-fixture') { response.writeHead(401).end(); return; }
    const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (request.url?.endsWith('/multimodal-generation/generation')) {
      ++ocrCalls;
      if (message.parameters.ocr_options.task !== 'advanced_recognition') { response.writeHead(400).end(); return; }
      const status=typeof ocrStatus==='function'?ocrStatus(ocrCalls):ocrStatus;
      if (status!==200) { response.writeHead(status).end(); return; }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ output: { choices: [{ message: { content: [{text:ocrText(ocrCalls),ocr_result:{words_info:[{text:ocrText(ocrCalls),location:[.1,.1,.8,.1,.8,.8,.1,.8]}]}}] } }] }, usage: { input_tokens: 2, output_tokens: 3 } }));
      return;
    }
    if (request.url !== '/v1/chat/completions' || message.stream !== true || message.enable_thinking !== false) {
      response.writeHead(400).end();
      return;
    }
    if (message.model === 'missing-fixture-model') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { code: 'model_not_found', message: 'The requested model does not exist' } }));
      return;
    }
    chats.push(message);
    const delta = handler(message);
    if (!delta) return;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const common = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: message.model };
    const chunk = { ...common, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: 'tool_calls' in delta ? 'tool_calls' : 'stop' }] };
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({ ...common, choices: [], usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } })}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { url: `http://127.0.0.1:${address.port}`, chats, ocrCalls: () => ocrCalls };
}

test('frozen rule version reaches Pi, OCR tool runs, and output points to original material', async (t) => {
  const { root, cfg } = await workspace(t);
  let evidenceCalls = 0;
  const mock = await fakeDashScope(t, (chat) => {
    const transcript = JSON.stringify(chat.messages);
    if (transcript.includes('你是商品材料审核 Agent。')) {
      const tools = chat.messages.filter(message => message.role === 'tool');
      const name = tools.length === 0 ? 'check_applicability' : tools.length === 1 ? 'ocr_material' : 'submit_verdict';
      const args = name === 'check_applicability' ? { quote_id: 'Q1', conditions: [] } : name === 'ocr_material' ? { material_id: 'photo-1', page_index: 1 } :
        { label: 'pass', applicability: 'applicable', reason_code: 'fixture', reason: '接口夹具', evidence_refs: [{ source_id: 'O1', quote_id: 'Q1' }] };
      return { tool_calls: [{ index: 0, id: 'react_' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
    }
    if (transcript.includes('目标：测试标注')) return { content: JSON.stringify({ value: 'EDU-9', status: 'value', bbox: [0.1, 0.2, 0.4, 0.7] }) };
    if (transcript.includes('核验图像证据是否支持')) {
      if (++evidenceCalls === 1) return { content: 'fixture malformed output' };
      return { content: JSON.stringify({ grounded: false, reason: '夹具判定不支持' }) };
    }
    if (transcript.includes('键 records 为数组')) return {content:JSON.stringify({records:[]})};
    if (transcript.includes('outer_model_label') && !transcript.includes('指定规则')) {
      return { content: JSON.stringify({ carrier: 'attached_tag', model: 'readable', outer_model_label: 'absent', carrier_bbox_2d: [100, 200, 400, 700] }) };
    }
    if (!chat.messages.some((message) => message.role === 'tool')) {
      return { tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: 'ocr_material', arguments: '{"image_index":1}' } }] };
    }
    return { content: JSON.stringify({ label: 'pass', applicability: 'applicable', reason_code: 'fixture', reason: '接口夹具',
      evidence: [{ material_id: 'photo-1', page_index: 1, fact: '标签', bbox: [0.1, 0.2, 0.4, 0.7] }] }) };
  });
  cfg.model.compatibleUrl = `${mock.url}/v1`;
  cfg.model.nativeUrl = `${mock.url}/api/v1`;
  const artifactRoot = join(root, 'artifacts');
  const rules = packagePath(cfg, '01_规则包', '基础规则版本.jsonl');
  const settings = packagePath(cfg, '04_最小对接样例', 'config.json');
  const initial = await build(cfg, rules, settings, artifactRoot);
  assert.equal(initial.count, 2);
  const {measurements: first, ...firstBuild}=initial;
  const {measurements: second, ...secondBuild}=await build(cfg,rules,settings,artifactRoot);
  assert.deepEqual(secondBuild,{...firstBuild,reused:true});
  assert.ok([...first,...second].every(row=>row.build_seconds>=0));
  await writeFile(join(root, 'tag.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/u6kAAAAASUVORK5CYII=', 'base64'));
  const task: Task = { audit_unit_id: 'unit', sample_id: 'sample', rule_id: 'B001', rule_version: '3.0', review_date: '2026-06-15',
    metadata: { market: 'Q', category: '桌面灯', power_mode: '可充电', package_longest_edge_mm: 90 },
    materials: [{ material_id: 'photo-1', relative_path: 'tag.png', media_type: 'image/png', role: 'package_photos', page_index: 1 }] };
  const artifacts = loadArtifacts(artifactRoot);
  const old = await auditUnit(cfg, task, true, root, artifacts);
  const fresh = await auditUnit(cfg, { ...task, rule_version: '3.1' }, true, root, artifacts);
  assert.equal(old.prediction.label, 'pass', JSON.stringify(old));
  assert.equal(fresh.prediction.label, 'reject', JSON.stringify(fresh));
  assert.notEqual(old.prediction.artifact_version, fresh.prediction.artifact_version);
  assert.equal(old.prediction.evidence[0].material_id, 'photo-1');
  assert.equal(mock.ocrCalls(), 2);
  assert.equal(mock.chats[0].tools?.length ?? 0, 0);
  assert.deepEqual(mock.chats[2].tools?.map((tool) => tool.function.name), ['ocr_material']);
  assert.deepEqual(fresh.prediction.evidence[0].bbox, [0.1, 0.2, 0.4, 0.7]);
  assert.ok(old.trace.events.some((event) => event.type === 'tool_end' && event.ok));
  const modelPhases = old.trace.events.filter((event) => event.type === 'model_start' || event.type === 'model_end');
  assert.deepEqual(modelPhases.map((event) => event.type), ['model_start', 'model_end', 'model_start', 'model_end', 'model_start', 'model_end', 'model_start', 'model_end']);
  assert.ok(old.trace.events.some((event) => event.usage?.input === 7));
  const tasksFile = join(root, 'tasks.jsonl');
  await writeFile(tasksFile, `${JSON.stringify(task)}\n`);
  const targetFile = join(root, 'targets.jsonl');
  const annotationOut = join(root, 'annotations.jsonl');
  await writeFile(targetFile, `${JSON.stringify({ annotation_id: 'a1', audit_unit_id: 'unit', material_id: 'photo-1', page_index: 1,
    target: '测试标注', value_type: 'string_or_null', normalization: 'unicode_nfkc_strip', bbox_format: 'normalized_xyxy' })}\n`);
  const annotated = await annotate(cfg, tasksFile, targetFile, artifactRoot, annotationOut);
  assert.deepEqual(annotated, { rows: 1, errors: 0 }, annotated.errors ? await readFile(annotationOut + '.errors.jsonl', 'utf8') : undefined);
  assert.equal(JSON.parse(await readFile(annotationOut, 'utf8')).label, 'pass');
  const predictionFile = join(root, 'predictions.jsonl');
  await writeFile(predictionFile, `${JSON.stringify(old.prediction)}\n`);
  const evidence = await evaluatePlugin(cfg, 'evidence', tasksFile, predictionFile, 'unreadable-reference-path');
  assert.equal(evidence.metrics.valid_structure_count, 1);
  assert.equal(evidence.metrics.grounded_rate, 0);
  assert.equal(evidence.metrics.format_retries, 1);
  assert.equal(evidenceCalls, 2);
  cfg.model.key = undefined;
  const output = join(root, 'out.jsonl');
  assert.deepEqual(await infer(cfg, tasksFile, artifactRoot, output), { rows: 1, errors: 1 });
  assert.equal(JSON.parse(await readFile(output, 'utf8')).error_code, 'model_key_missing');
  const feedback = join(root, 'feedback.json');
  const candidate = join(root, 'candidate');
  await writeFile(feedback, JSON.stringify({ schema_version: '1.3.1', feedback_id: 'fixture', base_artifact_sha256: initial.digest, items: [] }));
  assert.equal((await iterate(cfg, artifactRoot, feedback, tasksFile, candidate)).action, 'no_change');
  assert.equal(official(cfg, 'hash', [artifactRoot]), initial.digest);
  assert.equal(loadArtifacts(candidate).resolve('B001', '3.0').entry.sha256, artifacts.resolve('B001', '3.0').entry.sha256);
});

test('the audit reads 13 certificate pages and retries an OCR 429 without truncating the batch',
  {skip:!process.env.AUDIT_PACKAGE_DIR},async t=>{
  const {cfg,root}=await workspace(t);
  const gateway=await fakeDashScope(t,()=>({content:'{}'}),attempt=>attempt===1?429:200,attempt=>'第 '+(attempt-1)+' 页');
  cfg.model.compatibleUrl=gateway.url+'/v1';cfg.model.nativeUrl=gateway.url;
  cfg.model.ocrTask='advanced_recognition';
  const rules=join(root,'rules.jsonl'),settings=join(root,'settings.json'),artifact=join(root,'artifacts');
  await writeFile(rules,JSON.stringify({rule_id:'PAGES',version:'1.0',title:'检查页码',rule_text:'证明文件须提交第 1 至 N 页且每页页码可核对。'})+'\n');
  await writeFile(settings,JSON.stringify({general:'按已提交的页码核对。'}));
  await build(cfg,rules,settings,artifact);
  const task:Task={audit_unit_id:'pages',sample_id:'sample',rule_id:'PAGES',rule_version:'1.0',review_date:'2026-11-29',
    metadata:{expected_page_count:13},materials:Array.from({length:13},(_,index)=>({material_id:'p'+(index+1),relative_path:'page.png',
      media_type:'image/png',role:'certificate_pages',page_index:index+1}))};
  const outcome=await auditUnit(cfg,task,true,root,loadArtifacts(artifact),undefined,{
    image:async()=>({type:'image',mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1sAAAAASUVORK5CYII='}),
  });
  assert.equal(outcome.prediction.execution_status,'completed');
  assert.equal(outcome.prediction.label,'pass');
  assert.equal(outcome.prediction.evidence.length,13);
  assert.ok(outcome.trace.events.some(event=>event.code==='retry_ocr_http_429'));
});

test('OCR pre-read failure is an execution error even if vision can return a conclusion', async (t) => {
  const { root, cfg } = await workspace(t);
  cfg.model.ocrTask = 'advanced_recognition';
  const artifactRoot = join(root, 'artifacts');
  await build(cfg, packagePath(cfg, '01_规则包', '进阶规则60条.jsonl'),
    packagePath(cfg, '04_最小对接样例', 'config.json'), artifactRoot);
  const artifacts = loadArtifacts(artifactRoot);
  const inputRoot = packagePath(cfg, '03_公开开发集', 'inputs');
  const tasks = auditInputs(cfg, join(inputRoot, 'audit_inputs.jsonl'));
  for (const rule of ['R014', 'R010', 'R005']) {
    await t.test(rule, async (subtest) => {
      const unit = tasks.find(([task]) => task.rule_id === rule && task.materials.length > 0);
      assert.ok(unit);
      const source = unit[0].materials[0];
      const mock = await fakeDashScope(subtest, () => ({ content: JSON.stringify({
        label: 'pass', applicability: 'applicable', reason_code: 'fixture', reason: '测试视觉响应',
        evidence: [{ material_id: source.material_id, page_index: source.page_index, fact: '测试字段' }],
      }) }), 401);
      cfg.model.nativeUrl = `${mock.url}/api/v1`;
      cfg.model.compatibleUrl = `${mock.url}/v1`;

      const { prediction, trace } = await auditUnit(cfg, ...unit, inputRoot, artifacts);
      assert.equal(prediction.execution_status, 'error');
      assert.equal(prediction.label, null);
      assert.equal(prediction.error_code, 'ocr_http_401');
      assert.ok(mock.ocrCalls() > 0);
      assert.equal(mock.chats.length, 0);
      const ended = trace.events.filter((event) => event.type === 'tool_end');
      assert.equal(ended.length, mock.ocrCalls());
      assert.ok(ended.every((event) => event.ok === false && event.code === 'ocr_http_401'));
    });
  }
});

test('analysis resumes a Pi transcript and runtime can cancel an in-flight request', async (t) => {
  const { cfg } = await workspace(t);
  const mock = await fakeDashScope(t, (chat) => JSON.stringify(chat.messages).includes('hang-please') ? undefined : { content: '回复' });
  cfg.model.compatibleUrl = `${mock.url}/v1`;
  const first = await analyze(cfg, '保存首轮内容');
  const second = await analyze(cfg, '继续分析', first.sessionId);
  assert.equal(first.sessionId, second.sessionId);
  assert.equal(first.piSessionId, second.piSessionId);
  assert.ok(JSON.stringify(mock.chats[1].messages).includes('保存首轮内容'));
  const run = { role:'rule' as const, system:'testing', prompt:'hang-please' };
  const controller = new AbortController();
  const cancel = setTimeout(() => controller.abort(),350);
  try {
    await assert.rejects(runAgent(cfg,{...run,signal:controller.signal}),{code:'cancelled'});
  } finally { clearTimeout(cancel); }
  await assert.rejects(runAgent(cfg,{...run,signal:AbortSignal.timeout(350)}),{code:'model_timeout'});
  await assert.rejects(runAgent(cfg, { role: 'rule', system: 'testing', prompt: '检查不存在的模型', modelId: 'missing-fixture-model' }), { code: 'model_not_found' });
});

async function workbenchClient(url: string, data: string) {
  const credentials = { username: 'o2-test', password: 'test-fixture-password' };
  const registration = '/api/admin/auth/register';
  const { invite } = await new WorkbenchAuth(data, '').issueOperatorInvite(credentials.username);
  const setup = await fetch(url + registration, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(await authPayload(url, registration, { ...credentials, invite })) });
  assert.equal(setup.status, 201);
  const cookieHeaders = setup.headers.getSetCookie();
  assert.equal(cookieHeaders.length, 2);
  const cookie = cookieHeaders[0].split(';')[0];
  assert.match(cookieHeaders[0], /_operator_access=.*Path=\/api\/admin; Max-Age=900; HttpOnly; SameSite=Strict/);
  assert.match(cookieHeaders[1], /_operator_refresh=.*Path=\/api\/admin\/auth; Max-Age=43200; HttpOnly; SameSite=Strict/);
  return { credentials, cookie, fetch(path: string, opts: RequestInit = {}) {
    const headers = new Headers(opts.headers);
    headers.set('cookie', cookie);
    return fetch(url + adminPath(path), { ...opts, headers });
  } };
}

test('local workbench serves status and denies a foreign Origin', async (t) => {
  const { cfg, root } = await workspace(t);
  const artifacts = join(root, 'workbench-artifacts');
  await build(cfg, packagePath(cfg, '01_规则包', '基础规则版本.jsonl'), packagePath(cfg, '04_最小对接样例', 'config.json'), artifacts);
  const input = packagePath(cfg, '03_公开开发集', 'inputs', 'audit_inputs.jsonl');
  const app = await startWorkbench(cfg, { port: 0, artifacts, input, captchaCode: testCaptcha });
  t.after(async () => { app.close(); await app.closed; });
  assert.match(await (await fetch(app.url)).text(), /<title>O2 审核 Agent<\/title>/);
  for (const [path, title, form, switchPath] of [
    ['/', '员工登录', 'login-form', '/register'],
    ['/login', '员工登录', 'login-form', '/register'],
    ['/register', '员工注册', 'register-form', '/login'],
    ['/admin/login', '管理员登录', 'login-form', '/admin/register'],
    ['/admin/register', '管理员注册', 'register-form', '/admin/login'],
    ['/forgot-password', '找回密码', '', '/login'],
  ]) {
    const response = await fetch(app.url + path);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, new RegExp('id="auth-title">' + title + '<'));
    assert.match(html, new RegExp('id="auth-switch"><span>[^<]*</span> <a href="' + switchPath + '"'));
    assert.match(html, /<script src="\/workbench-entry\.js" type="module"><\/script>/);
    const visible = [...html.matchAll(/<form id="(login-form|register-form|reset-request|reset-confirm)"[^>]*>/g)]
      .filter(([tag]) => !tag.endsWith(' hidden>')).map(([, id]) => id);
    assert.deepEqual(visible, form ? [form] : []);
  }
  const entry = await (await fetch(app.url + '/workbench-entry.js')).text();
  assert.match(entry, /import\('\.\/app\.js'\)/);
  assert.equal((await fetch(app.url + '/api/settings')).status, 401);
  assert.equal((await fetch(app.url + '/api/drafts')).status, 401);
  const client = await workbenchClient(app.url, cfg.data);
  const status = await (await client.fetch('/api/status')).json();
  assert.equal(status.modelReady, true);
  assert.equal(status.taskCount, 64);
  assert.equal(status.ruleCount, 2);
  assert.equal((await fetch(`${app.url}/api/analyze`, { method: 'POST', headers: { origin: 'https://example.com' } })).status, 403);
  const tasks = await (await client.fetch('/api/tasks')).json();
  const unit = tasks.find((task: Task) => task.rule_id === 'B001');
  const preflight = await client.fetch('/api/preflight', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ audit_unit_id: unit.audit_unit_id }) });
  assert.equal(preflight.status, 200, preflight.ok ? undefined : await preflight.clone().text());
  const result = await preflight.json();
  const events = await (await client.fetch(`/api/traces/${result.trace_id}`)).json();
  assert.deepEqual(events.map((event: { action: string }) => event.action), ['preflight.start', 'artifact.verify', 'material.verify', 'preflight.finish']);
  const logs = await (await client.fetch(`/api/logs?q=${result.trace_id}`)).json();
  assert.equal(logs.length, 4);
  const metrics = await (await client.fetch('/api/metrics?range=7d')).json();
  assert.equal(metrics.total, 0);
  for (const [path, code] of [
    ['/api/traces/00000000-0000-4000-8000-000000000000', 'trace_missing'],
    ['/api/task?unit=not-a-real-unit', 'task_missing'],
    ['/api/rule?id=B001&version=404', 'rule_missing'],
    ['/api/material?unit=not-a-real-unit&id=missing', 'material_missing'],
  ]) {
    const missing = await client.fetch(path);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).code, code);
  }
  assert.equal((await client.fetch('/api/material?unit=not-a-real-unit&id=missing', { method: 'HEAD' })).status, 404);
});

test('workbench settings keep secrets out of responses and save validated changes to a private file', async (t) => {
  const { cfg, root } = await workspace(t);
  const settingsFile = join(root, '.env');
  await writeFile(settingsFile, '# fixture\nUNMANAGED=keep\nAUDIT_MODEL_CONCURRENCY=4\nPGPASSWORD=default-fixture\n', { mode: 0o600 });
  cfg.model.key = undefined;
  const app = await startWorkbench(cfg, { settingsFile, port: 0, captchaCode: testCaptcha });
  t.after(async () => { app.close(); await app.closed; });
  const client = await workbenchClient(app.url, cfg.data);
  const initial = await (await client.fetch('/api/settings')).json();
  assert.equal(initial.configured.PGPASSWORD, true);
  assert.equal(initial.values.PGPASSWORD, undefined);
  const patch = (revision: string, values: Record<string, string>, origin = app.url) => client.fetch('/api/settings', {
    method: 'PATCH', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ revision, values }),
  });
  assert.equal((await patch(initial.revision, { AUDIT_MODEL_CONCURRENCY: '5' }, 'https://example.com')).status, 403);
  assert.equal((await patch(initial.revision, { OPENAI_BASE_URL: 'file:///tmp/something' })).status, 400);
  assert.equal((await patch(initial.revision, { PATH: '/tmp' })).status, 400);
  const pgSecret = 'fixture # value " and \' and $literal';
  const failed=await patch(initial.revision,{AUDIT_MODEL_CONCURRENCY:'8',PGPORT:'55436',PGPASSWORD:pgSecret});
  assert.equal(failed.status,503);
  assert.equal(parseEnv(await readFile(settingsFile,'utf8')).PGPASSWORD,'default-fixture');
  const updated = await patch(initial.revision, { AUDIT_MODEL_CONCURRENCY: '7', DASHSCOPE_API_KEY: 'new-fixture-key',
    AUDIT_SMTP_HOST:'smtp.example.test',AUDIT_SMTP_FROM:'audit@example.test',AUDIT_SMTP_USER:'fixture',AUDIT_SMTP_PASSWORD:pgSecret });
  assert.equal(updated.status, 200);
  const body = await updated.text();
  assert.ok(!body.includes(pgSecret) && !body.includes('new-fixture-key') && !body.includes('default-fixture'));
  assert.equal(JSON.parse(body).configured.AUDIT_SMTP_PASSWORD,true);
  assert.equal(JSON.parse(body).values.AUDIT_SMTP_PASSWORD,undefined);
  assert.equal(JSON.parse(body).configured.DASHSCOPE_API_KEY, true);
  const file = await readFile(settingsFile, 'utf8');
  assert.ok(file.startsWith('# fixture\nUNMANAGED=keep\n'));
  assert.equal(parseEnv(file).AUDIT_SMTP_PASSWORD, pgSecret);
  if (process.platform !== 'win32') assert.equal((await stat(settingsFile)).mode & 0o777, 0o600);
  assert.equal((await patch(initial.revision, { AUDIT_MODEL_CONCURRENCY: '8' })).status, 409);
  const status = await (await client.fetch('/api/status')).json();
  assert.equal(status.concurrency, 7);
  assert.equal(status.modelReady, true);
  if (process.env.PGHOST==='127.0.0.1' && process.env.PGPASSWORD) {
    const active=await patch(JSON.parse(body).revision,{PGHOST:'localhost',PGPASSWORD:process.env.PGPASSWORD});
    assert.equal(active.status,200);
    const switched=await active.json();
    assert.equal(switched.postgresRestartRequired,false);
    assert.equal(switched.values.PGHOST,'localhost');
    const health=await (await client.fetch('/api/status')).json();
    assert.equal(health.postgres.reachable,true);
  }
});


test('login uses credentials, registration verifies its code and password policy, and roles stay isolated', async (t) => {
  t.mock.method(PgRuns.prototype, 'staffActivity', async () => new Map<string, { runs: number; last_run: string }>());
  const { cfg } = await workspace(t);
  const app = await startWorkbench(cfg, { port: 0, captchaCode: testCaptcha });
  t.after(async () => { app.close(); await app.closed; });
  const status = async () => (await (await fetch(app.url + '/api/auth/status')).json());
  const registration_password = { min: 8, max: 64 };
  const { recovery_mail: mailConfigured, ...initialStatus } = await status();
  assert.equal(typeof mailConfigured, 'boolean');
  assert.deepEqual(initialStatus, { user: null, registration_password });
  const post = (path: string, fields: Record<string, unknown>) => fetch(app.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fields) });
  const submit = async (path: string, fields: Record<string, unknown>) => post(path, await authPayload(app.url, path, fields));
  const initialEmployee = { username: 'initial-employee', password: 'temporary-employee-password', role: 'operator' };
  const first = await submit('/api/auth/register', initialEmployee);
  assert.equal(first.status, 201);
  assert.equal((await first.json()).role, 'employee');
  assert.equal((await submit('/api/admin/auth/register', { username: 'other-admin', password: 'test-password' })).status, 403);
  const client = await workbenchClient(app.url, cfg.data);
  assert.equal((await post('/api/auth/setup', client.credentials)).status, 404);
  const badPassword = await post('/api/auth/login', { ...client.credentials, password: 'incorrect-test-password' });
  assert.equal(badPassword.status, 401);
  assert.equal((await badPassword.json()).code, 'invalid_credentials');
  assert.equal((await fetch(app.url + '/api/auth/challenge?mode=login')).status, 400);
  const challenge = await (await fetch(app.url + '/api/auth/challenge?mode=register')).json();
  assert.deepEqual(Object.keys(challenge).sort(), ['id', 'image']);
  const img = await fetch(app.url + challenge.image);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await img.arrayBuffer()).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const wrong = await post('/api/auth/register', { ...client.credentials, challenge_id: challenge.id, captcha: '00000' });
  assert.equal((await wrong.json()).code, 'captcha_incorrect');
  const replay = await post('/api/auth/register', { ...client.credentials, challenge_id: challenge.id, captcha: testCaptcha() });
  assert.equal((await replay.json()).code, 'captcha_expired');
  const wrongForm = await post('/api/auth/register', { ...client.credentials, password_confirm: client.credentials.password });
  assert.equal((await wrongForm.json()).code, 'captcha_expired');
  for (const [portal, identity] of [['/api/auth/login', client.credentials], ['/api/admin/auth/login', initialEmployee]] as const) {
    const mismatch = await post(portal, identity);
    assert.equal(mismatch.status, 401);
    assert.equal(mismatch.headers.has('set-cookie'), false);
    assert.equal((await mismatch.json()).code, 'invalid_credentials');
  }
  assert.equal((await fetch(app.url + '/api/status', { headers: { cookie: client.cookie } })).status, 401);
  const login = await post('/api/admin/auth/login', client.credentials);
  assert.equal(login.status, 200);
  assert.equal((await login.json()).role, 'operator');
  const staffIdentity = { username: 'reviewer', password: '商品审核本机账号', display_name: '审核运营员工', role: 'operator' };
  for (const password of ['a'.repeat(7), 'a'.repeat(65)]) {
    const rejected = await submit('/api/auth/register', { ...staffIdentity, password });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).message, /8 至 64/);
  }
  const register = await submit('/api/auth/register', staffIdentity);
  assert.equal(register.status, 201);
  assert.deepEqual(await register.json(), { username: 'reviewer', display_name: '审核运营员工', role: 'employee' });
  const staff = { cookie: register.headers.get('set-cookie')!.split(';')[0] };
  assert.equal((await fetch(app.url + '/api/admin/employees', { headers: staff })).status, 401);
  const both = { cookie: `${staff.cookie}; ${client.cookie}` };
  assert.equal((await (await fetch(app.url + '/api/auth/status', { headers: both })).json()).user.username, staffIdentity.username);
  assert.equal((await (await fetch(app.url + '/api/admin/auth/status', { headers: both })).json()).user.username, client.credentials.username);
  for (const path of ['/api/status', '/api/settings', '/api/traces', '/api/logs', '/api/metrics', '/api/releases', '/api/workflow', '/api/employees']) {
    assert.equal((await fetch(app.url + path, { headers: staff })).status, 403, path);
  }
  assert.equal((await fetch(app.url + '/api/tasks', { headers: staff })).status, 200);
  const secondLogin = await post('/api/auth/login', staffIdentity);
  assert.equal(secondLogin.status, 200);
  const secondStaff = { cookie: secondLogin.headers.get('set-cookie')!.split(';')[0] };
  const employees = async (query = '') => {
    const response = await client.fetch('/api/employees?q=' + encodeURIComponent(query));
    assert.equal(response.status, 200);
    const result = await response.json();
    return Array.isArray(result) ? result : result.items;
  };
  const [listed] = await employees('运营员工');
  assert.deepEqual({ username: listed.username, display_name: listed.display_name, enabled: listed.enabled },
    { username: staffIdentity.username, display_name: staffIdentity.display_name, enabled: true });
  assert.equal(typeof listed.runs, 'number');
  assert.ok(listed.last_active);
  assert.deepEqual(await employees('missing'), []);
  const patch = (username: string, enabled: boolean, send = client.fetch) =>
    send('/api/employees', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, enabled }) });
  assert.equal((await patch(staffIdentity.username, false, (path, init) => fetch(app.url + path, { ...init, headers: { ...init?.headers, ...staff } }))).status, 403);
  assert.equal((await patch(client.credentials.username, false)).status, 403);
  assert.equal((await patch(staffIdentity.username, false)).status, 200);
  assert.equal((await employees(staffIdentity.username))[0].enabled, false);
  assert.equal((await fetch(app.url + '/api/tasks', { headers: staff })).status, 401);
  const blocked = await post('/api/auth/login', staffIdentity);
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).code, 'account_disabled');
  assert.equal((await patch(staffIdentity.username, true)).status, 200);
  assert.equal((await fetch(app.url + '/api/tasks', { headers: secondStaff })).status, 401);
  const restored = await post('/api/auth/login', staffIdentity);
  assert.equal(restored.status, 200);
  const restoredStaff = { cookie: restored.headers.get('set-cookie')!.split(';')[0] };
  const { invite } = await new WorkbenchAuth(cfg.data, '').issueOperatorInvite(staffIdentity.username);
  const promoted = { username: staffIdentity.username, password: 'separate-operator-password', invite };
  assert.equal((await submit('/api/admin/auth/register', promoted)).status, 201);
  assert.equal((await fetch(app.url + '/api/tasks', { headers: restoredStaff })).status, 200);
  assert.equal((await post('/api/auth/login', staffIdentity)).status, 200);
  assert.equal((await post('/api/admin/auth/login', staffIdentity)).status, 401);
  assert.equal((await post('/api/admin/auth/login', promoted)).status, 200);
  assert.equal((await employees(staffIdentity.username))[0].username, staffIdentity.username);
  const profile = await client.fetch('/api/auth/profile', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ display_name: '审核员' }) });
  assert.deepEqual(await profile.json(), { username: client.credentials.username, display_name: '审核员', role: 'operator' });
  const file = join(cfg.data, 'accounts-by-role', 'operator', client.credentials.username + '.json');
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.ok(!(await readFile(file, 'utf8')).includes(client.credentials.password));
  assert.equal((await client.fetch('/api/auth/logout', { method: 'POST' })).status, 200);
  assert.equal((await client.fetch('/api/settings')).status, 401);
});

test('operator invites bind the account and refresh cookies rotate within their portal', async (t) => {
  const { cfg } = await workspace(t);
  const app = await startWorkbench(cfg, { port: 0, captchaCode: testCaptcha });
  t.after(async () => { app.close(); await app.closed; });
  const path = '/api/admin/auth/register';
  const identity = { username: 'ops-account', password: 'temporary-operator-password' };
  const { invite } = await new WorkbenchAuth(cfg.data, '').issueOperatorInvite(identity.username);
  const submit = async (registration: typeof identity) => fetch(app.url + path, { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(await authPayload(app.url, path, { ...registration, invite })) });
  assert.equal((await submit({ ...identity, username: 'incorrect-account' })).status, 403);
  const registered = await submit(identity);
  assert.equal(registered.status, 201);
  assert.equal((await submit(identity)).status, 409);
  const values = (response: Response) => response.headers.getSetCookie().map((header) => header.split(';', 1)[0]);
  const [access, refresh] = values(registered);
  const post = (path: string, cookie: string) => fetch(app.url + path, { method: 'POST', headers: { cookie } });
  const badge = (cookie: string) => fetch(app.url + '/api/admin/auth/status', { headers: { cookie } }).then((response) => response.json());
  assert.equal((await post('/api/auth/refresh', refresh)).status, 401);
  const rotated = await post('/api/admin/auth/refresh', refresh);
  assert.equal(rotated.status, 200);
  const [newAccess, newRefresh] = values(rotated);
  assert.notEqual(newRefresh, refresh);
  assert.equal((await badge(access)).user, null);
  assert.equal((await badge(newAccess)).user.username, identity.username);
  const replay = await post('/api/admin/auth/refresh', refresh);
  assert.equal(replay.status, 401);
  assert.equal((await replay.json()).code, 'refresh_reused');
  assert.equal((await badge(newAccess)).user, null);
  assert.equal((await post('/api/admin/auth/refresh', newRefresh)).status, 401);
});

test('access expires before refresh and logout revokes a session with only its refresh cookie', async () => {
  let now = 0;
  const sessions = new AuthSessions('test', () => now);
  const identity = { username: 'employee', role: 'employee' as const, revision: '' };
  const resolve = async () => identity;
  const pair = (headers: string[]) => headers.map((header) => header.split(';', 1)[0]);
  const [access, refresh] = pair(sessions.start(identity));
  now = 15 * 60 * 1000;
  assert.equal(await sessions.user(access, 'employee', resolve), undefined);
  const next = await sessions.renew(refresh, 'employee', resolve);
  const [newAccess, newRefresh] = pair(next.cookies);
  assert.equal(await sessions.user(newAccess, 'employee', resolve), identity);
  sessions.logout(newRefresh, 'employee');
  assert.equal(await sessions.user(newAccess, 'employee', resolve), undefined);
  await assert.rejects(sessions.renew(newRefresh, 'employee', resolve), { code: 'auth_required' });
  const [, end] = pair(sessions.start(identity));
  now += 12 * 60 * 60 * 1000;
  await assert.rejects(sessions.renew(end, 'employee', resolve), { code: 'auth_required' });
});

test('employee login limits and session capacity do not affect the administrator portal', async (t) => {
  const { cfg } = await workspace(t);
  const app = await startWorkbench(cfg, { port: 0, captchaCode: testCaptcha });
  t.after(async () => { app.close(); await app.closed; });
  const client = await workbenchClient(app.url, cfg.data);
  const login = (path: string, fields: typeof client.credentials) => fetch(app.url + path, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(fields) });
  for (let i = 0; i < 25; i++) {
    const failed = await login('/api/auth/login', { ...client.credentials, password: 'wrong-test-password' });
    assert.equal(failed.status, 401);
  }
  const limited = await login('/api/auth/login', client.credentials);
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).code, 'auth_rate_limited');
  assert.equal((await login('/api/auth/login',{...client.credentials,username:'different-employee'})).status,401);
  assert.equal((await login('/api/admin/auth/login', client.credentials)).status, 200);

  const sessions = new AuthSessions('capacity');
  const employee = { username: 'employee', role: 'employee' as const, revision: '' };
  const administrator = { username: 'administrator', role: 'operator' as const, revision: '' };
  const access = (identity: typeof employee | typeof administrator) => sessions.start(identity)[0].split(';', 1)[0];
  const adminAccess = access(administrator);
  const oldestEmployeeAccess = access(employee);
  for (let i = 0; i < 64; i++) access({...employee,username:'coworker-'+i});
  assert.equal(await sessions.user(oldestEmployeeAccess,'employee',async identity=>identity.username),employee.username);
  for (let i = 0; i < 64; i++) access(employee);
  assert.equal(await sessions.user(oldestEmployeeAccess, 'employee', async (identity) => identity), undefined);
  assert.equal(await sessions.user(adminAccess, 'operator', async (identity) => identity.username), administrator.username);
});

test('supplier drafts probe chat, isolate saved keys and route OCR through the chosen compatible model', async (t) => {
  const {cfg, root} = await workspace(t);
  const calls: {path:string; key:string | undefined; payload?:Record<string, unknown>}[] = [];
  const gateway = createServer(async (request,response) => {
    const body: Buffer[] = [];
    for await (const part of request) body.push(part);
    const payload = body.length ? JSON.parse(Buffer.concat(body).toString()) : undefined;
    calls.push({path:request.url ?? '',key:request.headers.authorization,payload});
    if (!['Bearer relay-test-key','Bearer alternate-test-key'].includes(request.headers.authorization ?? '')) { response.writeHead(401).end(); return; }
    if (request.url === '/v1/models') {
      response.end(JSON.stringify({data:[{id:'relay-vision'},{id:'relay-text'}]}));
    } else if (request.url === '/v1/chat/completions' && payload.stream && payload.model !== 'denied') {
      assert.equal(payload.enable_thinking,undefined);
      response.setHeader('content-type','text/event-stream');
      const chunk = {id:'relay-stream',object:'chat.completion.chunk',created:1,model:payload.model,
        choices:[{index:0,delta:{role:'assistant',content:'Alternate supplier response'},finish_reason:'stop'}]};
      response.end('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n');
    } else if (request.url === '/v1/chat/completions' && payload.model !== 'denied') {
      const image = JSON.stringify(payload).includes('image_url');
      response.end(JSON.stringify({choices:[{message:{content:image ? '{"lines":[{"text":"SKU 123","bbox_2d":[100,200,600,700]}]}' : 'OK'}}]}));
    } else response.writeHead(404).end();
  });
  gateway.listen(0,'127.0.0.1');
  await once(gateway,'listening');
  t.after(() => gateway.close());
  const address = gateway.address();
  assert.ok(address && typeof address !== 'string');
  const settingsFile = join(root,'settings.env');
  const app = await startWorkbench(cfg,{port:0,settingsFile,captchaCode:testCaptcha});
  t.after(async () => {app.close(); await app.closed;});
  assert.equal((await fetch(app.url+'/admin/?from=test',{redirect:'manual'})).headers.get('location'),'/admin?from=test');
  const client = await workbenchClient(app.url,cfg.data);
  const initial = await (await client.fetch('/api/settings')).json();
  assert.equal(initial.presets[0].id,'custom');
  assert.ok(initial.presets.length>=22);
  assert.equal(initial.suppliers.profiles.length,1);
  const draft = structuredClone(initial.suppliers);
  const relay = {id:'custom-test',kind:'compatible',name:'测试网关',url:'http://127.0.0.1:'+address.port+'/v1',
    key:'relay-test-key',vision:'relay-vision',rule:'relay-text',ocr:'',models:[]};
  const alternate = {...relay,id:'custom-alternate',name:'另一供应商',key:'alternate-test-key',rule:'alternate-text'};
  draft.profiles.push(relay,alternate);
  draft.active = draft.ocr = relay.id;
  const send = (path:string,data:unknown,method='POST') => client.fetch(path,{method,headers:{'content-type':'application/json'},body:JSON.stringify(data)});
  const probe = (action:string,suppliers = draft) => send('/api/settings/test',{service:'model',action,profile:relay.id,suppliers});
  const tested = await (await probe('probe')).json();
  assert.equal(tested.ok,true);
  assert.equal(tested.status,200);
  assert.ok(Number.isInteger(tested.latency_ms));
  const guestAssets=await fetch(app.url+'/model-settings.js');
  assert.match(guestAssets.headers.get('content-type') ?? '',/javascript/);
  assert.deepEqual(calls.map(call=>[call.path,call.payload?.model]).sort(),[
    ['/v1/chat/completions','relay-text'],['/v1/chat/completions','relay-vision'],
  ]);
  assert.equal((await (await client.fetch('/api/status')).json()).modelHealth.state,'unverified');
  assert.deepEqual((await (await probe('list')).json()).models,['relay-vision','relay-text']);
  const patch = await send('/api/settings',{revision:initial.revision,values:{},suppliers:draft},'PATCH');
  assert.equal(patch.status,200);
  const body = await patch.text();
  assert.ok(!body.includes(relay.key) && !body.includes(alternate.key));
  const saved = JSON.parse(body);
  assert.equal(saved.suppliers.profiles.find((entry:{id:string})=>entry.id===relay.id).configured,true);
  const health = async () => (await (await client.fetch('/api/status')).json()).modelHealth.state;
  assert.equal(await health(),'ready');
  const models = await (await client.fetch('/api/chat/models')).json();
  assert.ok(models.models.some((entry:{id:string})=>entry.id==='custom-test:vision:relay-vision'));
  const {WorkbenchSettings} = await import('../src/settings.ts');
  const {auditModels,recognizeImage,modelUrl} = await import('../src/models.ts');
  const {textLines} = await import('../src/annotation-box.ts');
  const reloaded = new WorkbenchSettings(settingsFile).loadModels(cfg);
  assert.equal(auditModels(reloaded,{vision:'old-frozen-id',ocr:'old-ocr',ocrTask:'old-task'}).model.vision,'relay-vision');
  const image = {type:'image',mimeType:'image/png',data:'YQ=='} as const;
  const recognized = await recognizeImage(reloaded,image);
  assert.deepEqual(textLines(image,recognized.content),[{text:'SKU 123',bbox:[.1,.2,.6,.7]}]);
  assert.equal(calls.at(-1)?.payload?.model,'relay-vision');
  const {resolveChatModel} = await import('../src/model-profiles.ts');
  const selected = resolveChatModel(reloaded, 'custom-alternate:rule:alternate-text');
  const result = await runAgent(selected.cfg,{role:selected.role,modelId:selected.id,system:'Fixture',prompt:'Check configured provider.'});
  assert.equal(result.text,'Alternate supplier response');
  assert.equal(calls.at(-1)?.key,'Bearer alternate-test-key');
  assert.equal(calls.at(-1)?.payload?.model,'alternate-text');
  for (const host of ['localhost','192.168.1.2','172.31.0.2','10.1.0.2','host.docker.internal'])
    assert.equal(modelUrl('http://'+host+'/v1'),'http://'+host+'/v1');
  assert.throws(()=>modelUrl('http://example.com/v1'),{code:'invalid_model_url'});
  const moved = structuredClone(saved.suppliers);
  moved.profiles.find((entry:{id:string})=>entry.id===relay.id).url += '/other';
  const movedProbe = await (await probe('probe',moved)).json();
  assert.equal(movedProbe.code,'bad_request');
  assert.notEqual(calls.at(-1)?.path,'/v1/other/chat/completions');
  const deny = structuredClone(saved.suppliers);
  deny.profiles.find((entry:{id:string})=>entry.id===relay.id).rule = 'denied';
  const updated = await send('/api/settings',{revision:saved.revision,values:{},suppliers:deny},'PATCH');
  assert.equal(updated.status,200);
  const failed = await (await probe('probe',(await updated.json()).suppliers)).json();
  assert.equal(failed.code,'model_not_found');
  assert.equal(failed.status,404);
  const draftProbe = await (await send('/api/settings/test',{service:'model',action:'probe',
    profile:{...relay,id:'custom-unsaved',name:'Unsaved',fullUrl:true,url:relay.url+'/chat/completions'}})).json();
  assert.equal(draftProbe.ok,true);
  assert.equal((await (await client.fetch('/api/settings')).json()).suppliers.profiles.some((row:{id:string})=>row.id==='custom-unsaved'),false);
  assert.equal(await health(),'failed');
});
