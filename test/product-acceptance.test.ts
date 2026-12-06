import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import { build, loadArtifacts, type Rule } from '../src/artifacts.ts';
import { config } from '../src/config.ts';
import { auditInputs } from '../src/operations.ts';
import { atomicWrite, jsonl, official, packagePath, sha256, type Prediction } from '../src/protocol.ts';
import { startWorkbench } from '../src/workbench.ts';
import { adminPath, authPayload, testCaptcha } from './auth-fixture.ts';
import { WorkbenchAuth } from '../src/auth.ts';
import { PgRuns } from '../src/store.ts';

test('P-TASK-01–16 on public kit and isolated gateway', { skip: process.env.AUDIT_PRODUCT_ACCEPTANCE !== '1', timeout: 180_000 }, async (t) => {
  const cfg = config();
  const root = await mkdtemp(join(tmpdir(), 'o2-product-checks-'));
  cfg.data = root;
  cfg.model.key = 'public-fixture';
  const schema = 'o2_product_' + randomUUID().replaceAll('-', '');
  const db = new Pool();
  const kit = packagePath(cfg, '03_公开开发集');
  const input = join(kit, 'inputs', 'audit_inputs.jsonl');
  const supplied = join(kit, 'reference_predictions.jsonl');
  const references = join(kit, 'references', 'audit_gold.jsonl');
  const ruleFile = packagePath(cfg, '04_最小对接样例', 'rules.jsonl');
  const settingsFile = join(root, 'legacy-config.json');
  const originalSettings = JSON.parse(await readFile(packagePath(cfg, '04_最小对接样例', 'config.json'), 'utf8'));
  await atomicWrite(settingsFile, JSON.stringify({...originalSettings,executor:'pi-visual-13'}));
  const artifacts = join(root, 'baseline');
  let delayVerification = false;
  const tasks = auditInputs(cfg, input).map(([task]) => task);
  const predictions = official<Prediction[]>(cfg, 'rows', [supplied]);
  const outcomes = new Map(predictions.map((row) => [row.audit_unit_id, row]));
  const indexed = tasks.flatMap((task) => task.materials.map((material) => [material.material_id, task.audit_unit_id] as const));
  const unit = tasks.find((task) => task.rule_id === 'R060')!;
  const carrierImages = await Promise.all(tasks.filter((task) => task.rule_id === 'R060').map(async (task) =>
    [task, (await readFile(join(dirname(input), task.materials[0].relative_path))).toString('base64')] as const));
  const expectEvidence = outcomes.get(unit.audit_unit_id)!.evidence;
  assert.ok(expectEvidence.some((item) => item.bbox));
  const grounded = (prediction: Prediction) => prediction.evidence.filter(item => item.bbox);
  const serialized = (value: unknown) => JSON.stringify(value);
  let pluginCalls = 0;
  const gateway = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url?.endsWith('/multimodal-generation/generation')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ output: { choices: [{ message: { content: [{ text: 'fixture OCR' }] } }] } }));
      return;
    }
    if (delayVerification) await delay(750);
    if (res.destroyed) return;
    const history = (payload.messages as { content: string | { type: string; text?: string }[] }[]).flatMap(({ content }) =>
      typeof content === 'string' ? [content] : Array.isArray(content) ? content.filter((part) => part.type === 'text').map((part) => part.text ?? '') : []).join('\n');
    if (history.includes('核验图像证据是否支持')) {
      pluginCalls++;
      res.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'rate_limit', message: 'fixture plugin failure' } }));
      return;
    }
    let answer;
    let tool: { name: string; arguments: string } | undefined;
    if (payload.tools?.some((entry: { function: {name: string} }) => entry.function.name === 'submit_verdict')) {
      const texts = (payload.messages as {role: string; content: string | {text?:string}[]}[]).flatMap(message =>
        message.role === 'user' ? typeof message.content === 'string' ? [message.content] : message.content.map(part => part.text ?? '') : []);
      const request = texts.map(text=>{ try { return JSON.parse(text); } catch { return null; } }).find(value=>value?.task);
      const prediction = request && outcomes.get(request.task.audit_unit_id);
      if (!prediction) { res.writeHead(400).end(); return; }
      const proof = grounded(prediction);
      const pages = [...new Map(proof.map(item => [item.material_id+'@'+item.page_index,item])).values()];
      const previous = payload.messages.filter((message: {role: string})=>message.role==='tool').length;
      const next = pages[previous - 1];
      if (previous === 0) tool = {name:'check_applicability',arguments:serialized({quote_id:'Q1',conditions:[]})};
      else if (next) tool = {name:'inspect_image_region',arguments:serialized({
        material_id:next.material_id,page_index:next.page_index,
        question:serialized(proof.filter(item=>item.material_id===next.material_id && item.page_index===next.page_index)),
      })};
      else {
        const clauses = (Object.entries(request.quotes) as [string,string][]).filter(([,text])=>request.rule_text.includes(text));
        const quote = (clauses.find(([,text])=>text.includes('型号')) ?? clauses[0])?.[0];
        assert.ok(quote);
        const original = request.task.audit_unit_id === unit.audit_unit_id && !request.rule_text.includes('先确认未定义的阈值')
          && !request.focus_quotes.some((text: string)=>text.includes('未定义'));
        tool = {name:'submit_verdict',arguments:serialized({
          label:original?'reject':prediction.label,applicability:prediction.applicability,
          reason:prediction.reason,reason_code:prediction.reason_code,
          evidence_refs:pages.flatMap(page=>proof.filter(item=>item.material_id===page.material_id && item.page_index===page.page_index))
            .map((_, index)=>({source_id:'V'+(index+1),quote_id:quote})),
        })};
      }
    } else if (history.includes('只描述当前图像的可见事实')) {
      const observations = history.split('\n').map(line=>{ try { return JSON.parse(line); } catch { return null; } }).find(value=>Array.isArray(value));
      answer = { facts: (observations ?? []).map((item: Prediction['evidence'][number]) =>
        ({fact:item.fact,state:'readable',bbox_2d:item.bbox!.map(value=>Math.round(value*1000))})) };
    } else if (history.includes('独立核对源图')) {
      const claims = history.split('\n').map(line=>{ try { return JSON.parse(line); } catch { return null; } }).find(value=>Array.isArray(value));
      answer = { supported:Array(claims?.length ?? 1).fill(true) };
    } else if (history.includes('只记录图中所见。先找外包装轮廓')) {
      answer = { carrier:'unknown', model:'unknown', outer_model_label:'unknown' };
    } else if (history.includes('核对纠偏说明')) {
      answer = { decision: 'reject', reason: '原文明确未定义尺寸范围，建议自设阈值。', quote: '本规则及任务附件未定义“较小”的尺寸范围或判别方法。' };
    } else if (history.includes('逐图盘点外包装和附签两个位置')) {
      const messages = JSON.stringify(payload.messages);
      const task = carrierImages.find(([, image]) => messages.includes(image))?.[0];
      const prediction = task && outcomes.get(task.audit_unit_id);
      if (!prediction) { res.writeHead(400).end(); return; }
      const state = prediction.label === 'pass' ? 'readable' : prediction.label === 'reject' ? 'missing' : 'unreadable';
      answer = { readings: [
        { field: 'outer_model', state, image_index: 1, value: state === 'readable' ? 'EDU-753' : undefined },
        { field: 'tag_model', state: state === 'missing' ? state : 'unreadable', image_index: task.materials.length },
      ] };
    } else {
      const id = indexed.find(([material]) => history.includes(material))?.[1];
      const prediction = id && outcomes.get(id);
      if (!prediction) { res.writeHead(400).end(); return; }
      const { label, applicability, reason, reason_code, evidence } = prediction;
      answer = { label: id === unit.audit_unit_id && !history.includes('先确认未定义的阈值') ? 'reject' : label,
        applicability, reason, reason_code, evidence };
    }
    const result = { id: 'public-fixture', object: 'chat.completion.chunk', created: 1, model: payload.model,
      choices: [{ index: 0, delta: { role: 'assistant', ...(tool ? {tool_calls:[{index:0,id:'call_'+randomUUID(),type:'function',function:tool}]}
        : {content:serialized(answer)}) }, finish_reason: tool ? 'tool_calls' : 'stop' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(result)}\n\ndata: [DONE]\n\n`);
  });
  let app: Awaited<ReturnType<typeof startWorkbench>> | undefined;
  let cookie = '';
  const identity = { username: 'acceptance', password: 'isolated-public-acceptance-password' };
  const passed: Record<string, unknown> = {};
  const step = async (id: string, name: string, check: () => Promise<unknown>) => {
    await t.test(`${id} ${name}`, async () => { passed[id] = { name, evidence: await check() }; });
    assert.ok(passed[id], id);
  };
  async function call(path: string, body?: unknown, method = body ? 'POST' : 'GET', status = 200) {
    const endpoint = adminPath(path);
    if (body && path === '/api/auth/register') body = await authPayload(app!.url, endpoint, body as Record<string, unknown>);
    const response = await fetch(app!.url + endpoint, { method, headers: { cookie, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal(response.status, status, response.ok ? path : await response.clone().text());
    if (path.startsWith('/api/auth/')) cookie = response.headers.get('set-cookie')!.split(';')[0];
    return response;
  }
  const get = async (path: string, body?: unknown, method?: string, status?: number) => (await call(path, body, method, status)).json();
  const rows = () => get('/api/workflow') as Promise<Record<string, any>[]>;
  async function wait<T>(value: () => Promise<T>, ready: (value: T) => boolean) {
    for (let count = 0; count < 600; count++) {
      const current = await value();
      if (ready(current)) return current;
      await delay(50);
    }
    throw new Error('timed out polling product state');
  }
  const boot = () => startWorkbench(cfg, { input, artifacts, port: 0, captchaCode: testCaptcha, settingsFile:join(root,'workbench.env') });
  async function stop() { if (app) { app.close(); await app.closed; app = undefined; } }
  const infer = (id = unit.audit_unit_id) => get('/api/runs', { audit_unit_id: id, run_id: randomUUID() });
  const versions = () => get('/api/releases');
  try {
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    const address = gateway.address();
    assert.ok(address && typeof address === 'object');
    cfg.model.compatibleUrl = `http://127.0.0.1:${address.port}/v1`;
    cfg.model.nativeUrl = `http://127.0.0.1:${address.port}/api/v1`;
    await db.query(`CREATE SCHEMA ${schema}`);
    process.env.PGOPTIONS = `-c search_path=${schema}`;
    const base = await build(cfg, ruleFile, settingsFile, artifacts);
    app = await boot();
    const { invite } = await new WorkbenchAuth(cfg.data, '').issueOperatorInvite(identity.username);
    await get('/api/auth/register', { ...identity, invite }, 'POST', 201);
    const initialMemory = await get('/api/memory?q=R060@3.0');
    assert.equal(initialMemory.length, 1);
    assert.equal(initialMemory[0].rule_id, 'R060');
    const originalMemoryVersion = initialMemory[0].artifact_version;
    const memoryDraft = { rule_code:'R060', title:'复核标签边界', body:'保留完整包装原页。', status:'draft',
      source:{version:'3.0', artifact:originalMemoryVersion} };
    const createdDraft = await get('/api/drafts', memoryDraft, 'POST', 201);
    const draftUrl = '/api/drafts/' + createdDraft.id;
    assert.equal(createdDraft.source.artifact, originalMemoryVersion);
    await get(draftUrl, { ...memoryDraft, body:'保留原页和面标识。', revision:1 }, 'PATCH');
    await get(draftUrl, { ...memoryDraft, revision:1 }, 'PATCH', 409);
    const draftMatches = await get('/api/drafts?q=' + encodeURIComponent('面标识'));
    assert.equal(draftMatches[0].id, createdDraft.id);
    await get(draftUrl, { revision:2 }, 'DELETE');
    assert.equal((await get('/api/drafts?deleted=1'))[0].id, createdDraft.id);
    await get(draftUrl + '/restore', { revision:3 });
    const versionsOfDraft = await get(draftUrl + '/history');
    assert.deepEqual(versionsOfDraft.map((row: {revision:number}) => row.revision), [4,3,2,1]);
    assert.equal(versionsOfDraft[3].body, memoryDraft.body);
    await step('P-TASK-01', '全量导入', async () => {
      assert.equal((await get('/api/workflow/import', {})).imported, 60);
      const list = await rows();
      assert.deepEqual(list.map((row) => row.rule_id), Array.from({ length: 60 }, (_, i) => 'R' + String(i + 1).padStart(3, '0')));
      assert.ok(list.every((row) => row.version === '3.0'));
      return { rules: list.length };
    });
    await step('P-TASK-02', '重复导入', async () => {
      const { imported, reused } = await get('/api/workflow/import', {});
      assert.deepEqual([imported, reused, (await rows()).length], [0, 60, 60]);
      return { imported, reused };
    });
    await step('P-TASK-03', '坏行与合法记录并存', async () => {
      const valid = (await readFile(packagePath(cfg, '01_规则包', '进阶规则60条.jsonl'), 'utf8')).split('\n')[0];
      const mixed = await get('/api/workflow/import', { rules: `{oops\n${valid}\n{"rule_id":"R999"}\n` });
      assert.equal(mixed.reused, 1);
      assert.deepEqual(mixed.errors.map((issue: { line: number; code: string }) => [issue.line, issue.code]), [[1, 'invalid_json'], [3, 'invalid_rule']]);
      return mixed;
    });
    let firstId = '';
    await step('P-TASK-04', '单条任务对应可加载产物', async () => {
      assert.equal((await get('/api/workflow/build', { rule_id: 'R001' }, 'POST', 202)).queued, 1);
      const [row] = await wait(rows, (list) => list[0].state === 'built');
      firstId = row.id;
      const snapshot = loadArtifacts(join(root, 'competition-builds', firstId, 'artifact'));
      assert.equal(snapshot.resolve('R001', '3.0').entry.sha256, row.result.sha256);
      return { id: firstId, sha256: row.result.sha256 };
    });
    let failureId = '';
    await step('P-TASK-06', '真实失败与导入异常可追踪', async () => {
      assert.equal((await get('/api/workflow/imports')).report.errors.length, 2);
      await stop();
      const source: Rule = (await db.query(`SELECT source FROM ${schema}.competition_rules WHERE rule_id='R002'`)).rows[0].source;
      const { general, supplement } = JSON.parse(await readFile(settingsFile, 'utf8'));
      const { vision, ocr, ocrTask } = cfg.model;
      const fingerprint = sha256(JSON.stringify({ rule: source, general, supplement, vision, ocr, ocrTask }));
      failureId = randomUUID();
      await db.query(`INSERT INTO ${schema}.competition_builds(id,workspace,rule_id,signature,input,state) VALUES($1,$2,$3,$4,$5,'running')`,
        [failureId, sha256(cfg.data), 'R002', fingerprint, JSON.stringify({ rule: source, general: '', supplement, vision, ocr, ocrTask })]);
      app = await boot(); await get('/api/auth/login', identity);
      const failed = (await wait(rows, (list) => list[1].state === 'error'))[1];
      assert.equal(failed.error_code, 'invalid_build_input');
      assert.equal(failed.resumed, true);
      const trace = await get('/api/traces/' + failureId);
      assert.ok(trace.some((event: { code: string }) => event.code === failed.error_code));
      return { id: failureId, code: failed.error_code, invalidImportRows: 2 };
    });
    await step('P-TASK-10', '并发重试只创建一条有效新任务', async () => {
      const attempts = await Promise.all(Array.from({ length: 2 }, () => get('/api/workflow/build', { rule_id: 'R002' }, 'POST', 202)));
      assert.equal(attempts.reduce((sum, item) => sum + item.queued, 0), 1);
      const row = (await wait(rows, (list) => list[1].state === 'built'))[1];
      assert.notEqual(row.id, failureId);
      assert.equal(row.retry_of, failureId);
      assert.equal((await db.query(`SELECT state FROM ${schema}.competition_builds WHERE id=$1`, [failureId])).rows[0].state, 'error');
      return { old: failureId, replacement: row.id };
    });
    let builtIds: string[] = [];
    await step('P-TASK-11', '中断续跑保留任务和产物', async () => {
      await get('/api/workflow/build', {}, 'POST', 202);
      await stop();
      const before = (await db.query(`SELECT id,rule_id FROM ${schema}.competition_builds WHERE state<>'error' ORDER BY rule_id`)).rows;
      assert.equal(before.length, 60);
      const pending = (await db.query(`SELECT id FROM ${schema}.competition_builds WHERE state='queued' ORDER BY rule_id DESC LIMIT 1`)).rows[0];
      assert.ok(pending);
      await db.query(`UPDATE ${schema}.competition_builds SET state='running' WHERE id=$1`, [pending.id]);
      app = await boot(); await get('/api/auth/login', identity);
      const list = await wait(rows, (items) => items.every((row) => row.state === 'built'));
      builtIds = list.map((row) => row.id);
      assert.deepEqual(builtIds, before.map((row) => row.id));
      assert.equal(list.find((row) => row.id === pending.id)?.resumed, true);
      assert.equal(builtIds[0], firstId);
      return { total: list.length, resumed_id: pending.id };
    });
    await step('P-TASK-05', '逐条构建状态与后台一致', async () => {
      const list = await rows();
      assert.equal(list.filter((row) => row.state === 'built').length, 60);
      for (const row of list) assert.equal(loadArtifacts(join(root, 'competition-builds', row.id, 'artifact')).resolve(row.rule_id, row.version).entry.sha256, row.result.sha256);
      return { built: 60, total: list.length };
    });
    const original = await infer();
    await step('P-TASK-07', '证据定位到原材料、页和坐标', async () => {
      assert.equal(original.prediction.execution_status,'completed',JSON.stringify(original.trace));
      assert.equal(original.trace.fallback_used,false,JSON.stringify(original.trace));
      assert.equal(original.prediction.evidence.length,expectEvidence.length);
      for (const [index,item] of expectEvidence.entries()) {
        const found=original.prediction.evidence[index];
        assert.equal(found.fact,item.fact);
        assert.equal(found.material_id,item.material_id);
        assert.equal(found.page_index,item.page_index);
        assert.ok(found.rule_quote);
        assert.ok(item.bbox?.every((value,coordinate)=>Math.abs(value-found.bbox[coordinate]) <= 0.0005));
      }
      for (const item of expectEvidence) {
        const path = '/api/material?' + new URLSearchParams({ unit: unit.audit_unit_id, id: item.material_id });
        const image = await call(path);
        assert.match(image.headers.get('content-type')!, /^image\//);
        assert.ok((await image.arrayBuffer()).byteLength > 500);
        assert.equal(unit.materials.find((material) => material.material_id === item.material_id)?.page_index, item.page_index);
      }
      return { unit: unit.audit_unit_id, source_regions: expectEvidence };
    });
    await step('P-TASK-08', '原文与历史版本摘要可回查', async () => {
      const sourceModule = await fetch(app!.url + '/audit-source.js');
      assert.equal(sourceModule.status,200);
      assert.match(sourceModule.headers.get('content-type') ?? '',/javascript/);
      const detail = await get('/api/rule?' + new URLSearchParams({ id: unit.rule_id, version: unit.rule_version, artifact: original.prediction.artifact_version }));
      assert.equal(detail.sha256, original.trace.artifact_sha256);
      assert.equal(detail.body, loadArtifacts(artifacts).resolve(unit.rule_id, unit.rule_version).policy.rule.rule_text);
      const saved = await get('/api/runs/' + original.run_id);
      assert.deepEqual([saved.rule_title, saved.rule_text], [detail.title, detail.body]);
      assert.equal(Object.hasOwn(saved.prediction, 'rule_text'), false);
      return { rule: unit.rule_id, version: unit.rule_version, digest: detail.sha256 };
    });
    await step('P-TASK-09', '64 条版本对比与官方正确集合一致', async () => {
      const old = predictions.map((row, i) => i === 0 ? { ...row, applicability: 'unknown' } : row);
      const fresh = predictions.map((row, i) => i === 1 ? { ...row, label: 'ambiguous', applicability: 'unknown' } : row);
      const oldFile = join(root, 'old.jsonl'); const newFile = join(root, 'new.jsonl');
      await Promise.all([atomicWrite(oldFile, jsonl(old)), atomicWrite(newFile, jsonl(fresh))]);
      const score = (file: string) => official<{ correct_ids: string[] }>(cfg, 'quality', [input, file, references]).correct_ids;
      const a = new Set(score(oldFile)); const b = new Set(score(newFile));
      const { comparison } = await get('/api/releases/compare', { baseline: jsonl(old), candidate: jsonl(fresh) });
      assert.deepEqual(comparison.fixed_ids, [...b].filter((id) => !a.has(id)).sort());
      assert.deepEqual(comparison.new_error_ids, [...a].filter((id) => !b.has(id)).sort());
      assert.equal(comparison.unchanged_ids.length, 64 - comparison.fixed_ids.length - comparison.new_error_ids.length);
      assert.ok(comparison.fixed_ids.length && comparison.new_error_ids.length);
      const subset = await get('/api/releases/compare', { baseline: jsonl(old.slice(0,2)), candidate: jsonl(fresh.slice(0,2)) });
      assert.deepEqual(subset.comparison.fixed_ids,[old[0].audit_unit_id]);
      assert.deepEqual(subset.comparison.new_error_ids,[fresh[1].audit_unit_id]);
      return { repaired: comparison.fixed_ids.length, regressed: comparison.new_error_ids.length, unchanged: comparison.unchanged_ids.length };
    });
    const candidate = await get('/api/releases/candidate', { feedback: { schema_version: '1.3.1', feedback_id: 'public-fixture-r060', base_artifact_sha256: base.digest,
      items: [
        { packet_id: 'accept', audit_unit_id: unit.audit_unit_id, teacher_proposal: '复核原文：本规则及任务附件未定义“较小”的尺寸范围或判别方法。', teacher_source: 'public test' },
        { packet_id: 'reject', audit_unit_id: unit.audit_unit_id, teacher_proposal: '请将较小定义为 100 毫米。', teacher_source: 'public test' },
      ] } }, 'POST', 201);
    assert.equal(candidate.action, 'changed');
    assert.equal(candidate.changes.length, 1);
    const review = await get('/api/releases/feedback/' + candidate.id);
    assert.deepEqual(review.decisions.map((entry: { decision: string }) => entry.decision), ['accept', 'reject']);
    assert.equal(official(cfg, 'hash', [artifacts]), base.digest);
    assert.equal((await get('/api/releases/active', { id: candidate.id }, 'PATCH', 422)).code, 'regression_blocked');
    const check = async () => {
      const job = await get('/api/releases/check', { id: candidate.id, scope: 'focused' }, 'POST', 202);
      const done = await wait(versions, (state) => state.job?.id === job.id && state.job.state !== 'running');
      assert.equal(done.job.state, 'done', JSON.stringify(done.job));
      return get('/api/releases/report/' + job.id);
    };
    let report: any;
    await step('P-TASK-15', '关闭零调用，插件失败独立记录', async () => {
      const first = await check();
      assert.ok(pluginCalls > 0);
      assert.equal(first.plugins.find((entry: {id: string}) => entry.id === 'quality').report.errors.length, 0);
      assert.ok(first.plugins.find((entry: {id: string}) => entry.id === 'evidence').report.errors.length);
      const initialCalls = pluginCalls;
      const retried = await get('/api/releases/report/'+first.id+'/retry-plugin',{plugin:'evidence'});
      assert.ok(retried.errors.length);
      assert.ok(pluginCalls > initialCalls);
      const reloaded = await get('/api/releases/report/'+first.id+'?view=plugins');
      assert.deepEqual(reloaded.plugins.find((entry: {id:string})=>entry.id==='evidence').report,retried);
      const before = pluginCalls;
      await get('/api/releases/plugins', { id: 'evidence', enabled: false }, 'PATCH');
      report = await check();
      assert.equal(pluginCalls, before);
      assert.deepEqual(report.plugins.find((entry: {id: string}) => entry.id === 'evidence'), { id: 'evidence', enabled: false });
      assert.equal(report.plugins.find((entry: {id: string}) => entry.id === 'quality').report.errors.length, 0);
      return { unavailablePluginCalls: before, callsAfterDisable: pluginCalls - before, healthyReport: report.id };
    });
    let promoted: any;
    await step('P-TASK-13', '校验门槛与生效候选推理绑定', async () => {
      assert.equal(report.comparison.gate.promotion_eligible, true,JSON.stringify(report.comparison.gate));
      assert.ok(report.comparison.fixed_ids.includes(unit.audit_unit_id));
      assert.equal((await get('/api/releases/active', { id: candidate.id }, 'PATCH')).digest, candidate.digest);
      const memory = await get('/api/memory/history?rule=R060');
      assert.equal(memory[0].release, candidate.id);
      assert.equal(memory[0].active, true);
      assert.equal(memory.find((row: {artifact_version:string}) => row.artifact_version === originalMemoryVersion).active, false);
      const updated = await get('/api/memory?q=R060@3.0');
      assert.equal(updated[0].artifact_version, memory[0].artifact_version);
      promoted = await infer();
      assert.equal(promoted.trace.execution_mode,'react');
      assert.equal(promoted.prediction.label,outcomes.get(unit.audit_unit_id)?.label);
      assert.equal(promoted.prediction.artifact_version,updated[0].artifact_version);
      assert.equal(promoted.trace.artifact_sha256, candidate.changes[0].after_sha256);
      const historical = await get('/api/runs/' + original.run_id);
      assert.equal(historical.rule_text, loadArtifacts(artifacts).resolve(unit.rule_id, unit.rule_version).policy.rule.rule_text);
      return { candidate: candidate.id, rule_sha: promoted.trace.artifact_sha256, report: report.id };
    });
    await step('P-TASK-12', '导出行数、版本、ID、指标一致', async () => {
      const ndjson = (await (await call('/api/predictions/export')).text()).trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(ndjson.length, 1);
      assert.equal(ndjson[0].trace_id, promoted.prediction.trace_id);
      assert.equal(ndjson[0].artifact_version, promoted.prediction.artifact_version);
      const exported = await call('/api/releases/report/' + report.id + '?download=1');
      assert.match(exported.headers.get('content-disposition')!, /^attachment/);
      assert.deepEqual((await exported.json()).comparison, report.comparison);
      return { predictions: ndjson.length, metrics: report.id };
    });
    await step('P-TASK-16', '重启后规则构建、版本、审核与评估可复查', async () => {
      await stop(); app = await boot(); await get('/api/auth/login', identity);
      assert.deepEqual((await rows()).map((row) => row.id), builtIds);
      const state = await versions();
      assert.equal(state.active, candidate.id);
      assert.equal(state.plugins.evidence, false);
      assert.equal((await get('/api/runs/' + promoted.run_id)).prediction.trace_id, promoted.run_id);
      assert.equal((await get('/api/releases/report/' + report.id)).id, report.id);
      return { buildIds: builtIds.length, version: state.active, audit: promoted.run_id, report: report.id };
    });
    await step('P-TASK-14', '回滚后真实调用基线执行器与摘要', async () => {
      assert.equal((await get('/api/releases/active', { id: 'baseline' }, 'PATCH')).digest, base.digest);
      const memory = await get('/api/memory/history?rule=R060');
      assert.equal(memory[0].artifact_version, originalMemoryVersion);
      assert.equal(memory.find((row: {release:string}) => row.release === candidate.id).active, false);
      const restored = await infer();
      assert.equal(restored.trace.artifact_sha256, original.trace.artifact_sha256);
      assert.equal(restored.prediction.artifact_version, original.prediction.artifact_version);
      assert.ok((await versions()).switches.some((entry: { to: string }) => entry.to === 'baseline'));
      return { digest: base.digest, rule_sha: restored.trace.artifact_sha256 };
    });
    await t.test('待审草稿和构建产物接入同一发布门禁', async () => {
      const draftCandidateUrl = '/api/releases/draft-candidate';
      await get(draftCandidateUrl, { id:createdDraft.id, revision:4 }, 'POST', 400);
      const originalText = loadArtifacts(artifacts).resolve(unit.rule_id, unit.rule_version).policy.rule.rule_text;
      const edited = await get(draftUrl, { ...memoryDraft, status:'review', revision:4,
        body:originalText + '\n先确认未定义的阈值是否确实影响各项审核结论。' }, 'PATCH');
      await get(draftCandidateUrl, { id:createdDraft.id, revision:4 }, 'POST', 409);
      const staged = await get(draftCandidateUrl, { id:createdDraft.id, revision:edited.revision }, 'POST', 201);
      assert.equal(staged.source.revision,edited.revision);
      assert.equal((await get(draftCandidateUrl, { id:createdDraft.id, revision:edited.revision }, 'POST', 201)).id,staged.id);
      assert.equal((await get('/api/memory?q=R060@3.0'))[0].artifact_version,originalMemoryVersion);
      assert.equal((await get('/api/releases/active',{ id:staged.id },'PATCH',422)).code,'regression_blocked');
      const job = await get('/api/releases/check',{ id:staged.id, scope:'focused' },'POST',202);
      await wait(versions, state => state.job?.id === job.id && state.job.state !== 'running');
      const report = await get('/api/releases/report/' + job.id);
      assert.equal(report.comparison.gate.promotion_eligible,true);
      await get('/api/releases/active',{ id:staged.id },'PATCH');
      assert.equal((await get('/api/memory/history?rule=R060'))[0].release,staged.id);
      const unchangedRule = (await get('/api/memory?q=R001@3.0'))[0].artifact_version;
      const { revision, suppliers } = await get('/api/settings');
      const changed = structuredClone(suppliers);
      changed.profiles.find((profile: {id:string}) => profile.id === changed.active).vision = 'distinct-build-fixture';
      const updated = await get('/api/settings', { revision, values:{}, suppliers:changed }, 'PATCH');
      try { assert.equal((await get('/api/workflow/build',{rule_id:'R001'},'POST',202)).queued,1); }
      finally { await get('/api/settings', { revision:updated.revision, values:{}, suppliers }, 'PATCH'); }
      const builds = await wait(rows,list => list.some(row=>row.rule_id==='R001' && row.id!==firstId && row.state==='built'));
      const built = builds.find(row=>row.rule_id==='R001')!;
      const fromBuild = await get('/api/releases/build-candidate',{id:built.id},'POST',201);
      assert.equal(fromBuild.source.kind,'build');
      assert.equal(fromBuild.parent,staged.digest);
      assert.equal(fromBuild.changes[0].after_sha256,built.result.sha256);
      const missing=await get('/api/releases/check',{id:fromBuild.id,scope:'focused'},'POST',422);
      assert.equal(missing.code,'validation_coverage_missing');
      assert.equal((await get('/api/memory?q=R001@3.0'))[0].artifact_version,unchangedRule);
      const diff = await get('/api/releases/candidate/' + staged.id + '/diff');
      assert.equal(diff[0].before, originalText);
      assert.equal((await get('/api/releases/candidate/' + staged.id, {note:'运营校验记录'}, 'PATCH')).note, '运营校验记录');
      assert.equal((await get('/api/releases/candidate/' + fromBuild.id, {}, 'DELETE')).discarded, true);
      assert.ok(!(await versions()).candidates.some((row: { id: string }) => row.id === fromBuild.id));
      await get('/api/releases/active',{id:'baseline'},'PATCH');
    });
    await t.test('员工审核仅返回本人的执行记录', async () => {
      const path = '/api/auth/register';
      const registration = await fetch(app!.url + path, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(await authPayload(app!.url, path, { username: 'staff-reviewer', password: 'guarded-fixture-password' })),
      });
      assert.equal(registration.status, 201);
      assert.equal((await registration.json()).role, 'employee');
      const headers = { cookie: registration.headers.get('set-cookie')!.split(';')[0], 'content-type': 'application/json' };
      assert.equal((await fetch(app!.url + '/api/runs/' + promoted.run_id, { headers })).status, 404);
      const run = randomUUID();
      const response = await fetch(app!.url + '/api/runs', { method: 'POST', headers,
        body: JSON.stringify({ audit_unit_id: unit.audit_unit_id, run_id: run }) });
      assert.equal(response.status, 200);
      const own = await response.json();
      assert.equal(own.run_id, run);
      assert.equal(own.trace, undefined);
      assert.equal(own.prediction.execution_status, 'completed');
      const history = await (await fetch(app!.url + '/api/runs', { headers })).json();
      assert.deepEqual(history.map((row: { run_id: string }) => row.run_id), [run]);
      assert.equal((await fetch(app!.url + '/api/traces/' + run, { headers })).status, 403);
      const reuse = await fetch(app!.url + '/api/runs', { method: 'POST', headers,
        body: JSON.stringify({ audit_unit_id: unit.audit_unit_id, run_id: promoted.run_id }) });
      assert.equal(reuse.status, 404);
      const callEmployee = (path: string, method = 'GET', body?: unknown) => fetch(app!.url + path, {
        method, headers, body:body === undefined ? undefined : JSON.stringify(body),
      });
      const feedback = {id:randomUUID(),kind:'evidence',note:'框选位置需要复核',evidence_indexes:[0]};
      const submit = '/api/runs/'+run+'/feedback';
      assert.equal((await callEmployee(submit,'POST',{...feedback,evidence_indexes:[-1]})).status,400);
      assert.equal((await callEmployee(submit,'POST',feedback)).status,201);
      assert.equal((await callEmployee(submit,'POST',feedback)).status,201);
      const employeeFeedback = (await get('/api/rule-feedback?status=pending')).find((entry: { id:string })=>entry.id===feedback.id);
      assert.ok(employeeFeedback);
      assert.equal(employeeFeedback.audit_feedback.run_id,run);
      assert.equal(employeeFeedback.audit_feedback.evidence[0].fact,own.prediction.evidence[0].fact);
      assert.equal((await callEmployee('/api/runs/'+promoted.run_id+'/feedback','POST',feedback)).status,404);
      const create = await callEmployee('/api/chat','POST',{mode:'llm',model:'vision'});
      assert.equal(create.status,201);
      const chat = '/api/chat/'+(await create.json()).id;
      assert.equal((await callEmployee(chat,'DELETE')).status,409);
      assert.equal((await callEmployee(chat+'/organize','PATCH',{archived:true})).status,200);
      assert.equal((await callEmployee(chat,'DELETE')).status,200);
      assert.equal((await callEmployee(chat)).status,404);
      const preferences = {model:'rule',mode:'manual',dot:true,sound:false};
      const template = {id:randomUUID(),title:'包装规格复核',prompt:'核对申报规格与包装照片。'};
      const saved = await callEmployee('/api/preferences','PATCH',{preferences,templates:[template],'favorite-rules':['R060']});
      assert.equal(saved.status,200);
      await callEmployee('/api/preferences','PATCH',{migrate:true,preferences:{...preferences,model:'vision'}});
      const state = await (await callEmployee('/api/preferences')).json();
      assert.deepEqual(state.preferences,preferences);
      assert.deepEqual(state.templates,[template]);
      assert.deepEqual(state['favorite-rules'],['R060']);
      assert.equal((await callEmployee('/api/inbox/read','POST',{keys:['audit:'+run]})).status,200);
      const synced = await (await callEmployee('/api/preferences')).json();
      assert.ok(synced.inbox.includes('audit:'+run));
      const catalog = await callEmployee('/api/catalog','POST',{rows:[{audit_unit_id:'',sku:'NEW-SKU-01',product_name:'新商品',rule_id:'R060'}]});
      assert.equal(catalog.status,201);
      const [product] = await catalog.json();
      const list = await (await callEmployee('/api/catalog')).json();
      assert.equal(list[0].id,product.id);
      assert.equal(list[0].task,null);
      const batch = await callEmployee('/api/audit-batches','POST',{units:[unit.audit_unit_id,unit.audit_unit_id]});
      assert.equal(batch.status,202);
      const batchId = (await batch.json()).id;
      const refreshed = await wait(async () => (await callEmployee('/api/audit-batches/'+batchId)).json(),
        job => job.items[0]?.state === 'completed');
      assert.equal(refreshed.items.length,1);
      const testedRun = refreshed.items[0].run_id;
      const exportedBatch = await callEmployee('/api/audit-batches/'+batchId+'/export');
      assert.equal(exportedBatch.status,200);
      assert.equal(exportedBatch.headers.get('x-o2-expected-count'),'1');
      assert.equal(exportedBatch.headers.get('x-o2-exported-count'),'1');
      assert.equal(exportedBatch.headers.get('x-o2-missing-count'),'0');
      assert.equal(JSON.parse(await exportedBatch.text()).trace_id,testedRun);
      assert.equal((await callEmployee('/api/audit-batches/'+randomUUID()+'/export')).status,404);
      const { rows: owners } = await db.query('SELECT actor FROM '+schema+'.employee_audit_products WHERE id=$1',[product.id]);
      const owner = owners[0].actor as string;
      const store = new PgRuns();
      try {
        const prepared = {...unit,audit_unit_id:'product-'+product.id};
        assert.equal(await store.saveProduct(owner,product.id,prepared,null),true);
        const revision = (await store.products(owner))[0].revision;
        assert.ok(revision);
        assert.equal(await store.saveProduct(owner,product.id,{...prepared,review_date:'2026-12-01'},revision),true);
        await assert.rejects(store.saveProduct(owner,product.id,prepared,revision),{code:'revision_conflict'});
        assert.equal((await store.products(owner))[0].task?.review_date,'2026-12-01');

        const scratchBatch = randomUUID(), scratchRun = randomUUID(), scratchWorkspace = 'attempt-'+randomUUID();
        await store.createBatch(scratchWorkspace,owner,scratchBatch,[{task:unit,visual:true,artifact:'fixture',run_id:scratchRun}]);
        const first = await store.nextBatchItem(scratchWorkspace);
        await store.resetBatchItems(scratchWorkspace);
        const current = await store.nextBatchItem(scratchWorkspace);
        assert.notEqual(first.attempt_id,current.attempt_id);
        await store.finishBatchItem(scratchRun,first.attempt_id,'error');
        assert.equal((await store.batch(scratchWorkspace,owner,scratchBatch))?.items[0].state,'running');
        await store.finishBatchItem(scratchRun,current.attempt_id,'error');
        assert.equal((await store.batch(scratchWorkspace,owner,scratchBatch))?.items[0].state,'error');
        assert.equal((await store.exportBatch(scratchWorkspace,scratchBatch,owner)).expected_count,1);
        assert.deepEqual((await store.exportBatch(scratchWorkspace,scratchBatch,owner)).predictions,[]);
      } finally { await store.close(); }
      assert.equal((await callEmployee('/api/runs/'+testedRun+'/cancel','POST',{})).status,409);
      const expired = randomUUID();
      await db.query(`INSERT INTO ${schema}.audit_runs (run_id,audit_unit_id,rule_id,rule_version,state,created_at,deadline)
        VALUES ($1,$2,$3,$4,'running',now()-interval '2 minutes',now()-interval '1 minute')`,
      [expired,unit.audit_unit_id,unit.rule_id,unit.rule_version]);
      const expiredRun = await get('/api/runs/'+expired);
      assert.equal(expiredRun.state,'error');
      assert.equal(expiredRun.prediction.error_code,'audit_interrupted');
      const feedbackId = randomUUID();
      const origin = (await get('/api/memory?q=R060@3.0'))[0];
      const posted = await fetch(app!.url + '/api/rule-feedback', { method:'POST', headers, body: JSON.stringify({
        id: feedbackId, rule_id: origin.rule_id, rule_version: origin.rule_version, artifact_version: origin.artifact_version, note:'请明确未定义阈值影响哪些结论。',
      }) });
      assert.equal(posted.status, 201);
      const { draft } = await get('/api/rule-feedback/' + feedbackId, { action:'accept' }, 'PATCH', 201);
      assert.equal(draft.source.feedback_id, feedbackId);
      assert.match((await get('/api/drafts/' + draft.id)).feedback_note, /未定义阈值/);
      const revised = await get('/api/drafts/' + draft.id, { ...draft, status: 'review', body: draft.body + '\n复核时先确认未定义的阈值是否会影响本次商品结论。' }, 'PATCH');
      const staged = await get('/api/releases/draft-candidate', { id:draft.id, revision:revised.revision }, 'POST', 201);
      const job = await get('/api/releases/check', { id:staged.id, scope:'focused' }, 'POST', 202);
      const finished = await wait(versions, state => state.job?.id === job.id && state.job.state !== 'running');
      assert.equal(finished.job.state, 'done');
      await get('/api/releases/active', { id:staged.id, notify:true }, 'PATCH');
      const staffMemory = await (await fetch(app!.url + '/api/memory?q=R060', {headers})).json();
      assert.notEqual(staffMemory[0].artifact_version, origin.artifact_version);
      assert.equal((await (await fetch(app!.url + '/api/rule-updates', {headers})).json()).length, 1);
    });
    await t.test('运营清理测试审单并编辑构建来源', async () => {
      const testRun = randomUUID();
      await get('/api/runs', { audit_unit_id: unit.audit_unit_id, run_id: testRun, test_run: true });
      await get('/api/runs/' + promoted.run_id, {}, 'DELETE', 409);
      await get('/api/runs/' + testRun, {}, 'DELETE');
      await get('/api/runs/' + testRun, undefined, 'GET', 404);
      const source = await get('/api/workflow/source?id=R003');
      const changed = { id:'R003', version:source.version, title:source.title + '（修订）', body:source.rule_text, expected:source.signature };
      await get('/api/workflow/source', changed, 'PATCH');
      await get('/api/workflow/source', changed, 'PATCH', 409);
      const row = (await rows()).find(item => item.rule_id === 'R003');
      assert.equal(row?.state,null);
      await get('/api/workflow/source', {id:'R003'}, 'DELETE');
      assert.ok(!(await rows()).some(item => item.rule_id === 'R003'));
    });
    await t.test('管理端按筛选分页，审单记录可读取第 100 条之后的数据', async () => {
      await db.query(`INSERT INTO ${schema}.audit_runs (run_id, audit_unit_id, rule_id, rule_version, state, created_at)
        SELECT md5('paging-fixture-' || i)::uuid, 'paging-fixture-' || i, 'R060', '3.0', 'error',
          now() - i * interval '1 second' FROM generate_series(1, 118) i`);
      const first = await get('/api/runs?q=paging-fixture-&state=error&rule=R060&page=1&pageSize=50');
      const last = await get('/api/runs?q=paging-fixture-&state=error&rule=R060&page=6&pageSize=20');
      assert.equal(first.total, 118);
      assert.equal(first.items.length, 50);
      assert.equal(last.page, 6);
      assert.equal(last.items.length, 18);
      assert.equal(last.items[0].audit_unit_id, 'paging-fixture-101');
      assert.equal((await get('/api/runs?q=paging-fixture-&rule=R001&page=6&pageSize=20')).page, 1);
      await get('/api/runs?page=1&pageSize=1000', undefined, 'GET', 400);
      const exported = await call('/api/runs?q=paging-fixture-&state=error&rule=R060&format=jsonl');
      assert.equal((await exported.text()).trim().split('\n').length, 118);
    });
    await t.test('自定义规则从导入解析到人工确认上线，历史样本测试仍执行原门槛', async () => {
      const code = 'OPS-LABEL-61';
      const source = { rule_id: code, version: '1.0', title: '包装成分标签', rule_text: '核对包装照片上的成分声明。声明完整时判为通过。' };
      assert.equal((await get('/api/workflow/import', { rules: jsonl([source]) })).imported, 1);
      assert.equal((await get('/api/workflow/build', { rule_ids: [code] }, 'POST', 202)).queued, 1);
      const listing = () => get('/api/workflow?q=' + code + '&page=1&pageSize=20');
      const parsed = await wait(listing, report => report.items[0]?.state === 'built');
      assert.equal(parsed.items[0].result.summary.has_visual_model, true);
      const staged = await get('/api/releases/build-candidate', { id: parsed.items[0].id }, 'POST', 201);
      assert.equal((await get('/api/releases/verify',{id:staged.id,scope:'focused'},'POST',422)).code,'validation_coverage_missing');
      await get('/api/releases/active',{id:staged.id},'PATCH',422);
      const example = {...unit,rule_id:code,rule_version:source.version};
      const assets = await Promise.all(example.materials.map(async m=>({path:m.relative_path,
        data:(await readFile(join(dirname(input),m.relative_path))).toString('base64')})));
      await get('/api/releases/validation-set',{inputs:jsonl([example]),assets});
      const checked = await get('/api/releases/verify', { id: staged.id, scope: 'focused' }, 'POST', 202);
      assert.equal(checked.mode,'trial');
      await wait(() => get('/api/releases'), result => result.job?.id === checked.id && result.job.state === 'done');
      const report = await get('/api/releases/report/' + checked.id + '?page=1&pageSize=20');
      assert.equal(report.source, 'rule_validation');
      assert.equal(report.changed_rules, 1);
      assert.equal(report.comparison, undefined);
      assert.equal(report.formal_eligible,false);
      assert.equal((await get('/api/releases/active',{id:staged.id,formal:true},'PATCH',422)).code,'regression_blocked');
      await get('/api/releases/active', { id: staged.id }, 'PATCH');
      const live = await get('/api/releases?page=1&pageSize=20');
      assert.equal(live.currentRelease.title, source.title);
      assert.ok(live.currentRelease.since);
      assert.equal(live.rollback.id, staged.parent_release);
      const history = await get('/api/memory/history?rule=' + code);
      assert.equal(history[0].active, true);
      assert.equal((await get('/api/memory?page=1&pageSize=20&latest=1&favorites=' + code)).items[0].title, source.title);
      await get('/api/releases/validation-set',{source:'configured'},'PATCH');
      const revision = await get('/api/releases/corrections', { unit: unit.audit_unit_id, author: '验收运营',
        description: '引用原规则：本规则及任务附件未定义“较小”的尺寸范围或判别方法。' }, 'POST', 201);
      assert.equal(revision.parent_release, staged.id);
      const correction = await get('/api/releases/corrections/' + revision.id);
      assert.equal(correction[0].rule_id, unit.rule_id);
      assert.equal(correction[0].status, 'accept');
      assert.match(correction[0].quotations[0], /尺寸范围/);
      assert.ok(!('packet_id' in correction[0]));
      assert.equal((await get('/api/releases/active', { id: live.rollback.id }, 'PATCH')).active, staged.parent_release);
    });
    await t.test('部分商品没有人工结论时，已有人工结论仍决定能否上线',async()=>{
      const another = tasks.find(row=>row.rule_id!==unit.rule_id && row.materials.length>0)!;
      const byPath = new Set([...unit.materials,...another.materials].map(material=>material.relative_path));
      const assets = await Promise.all([...byPath].map(async path=>({path,data:(await readFile(join(dirname(input),path))).toString('base64')})));
      const known = official<Prediction[]>(cfg,'rows',[references]).find(row=>row.audit_unit_id===unit.audit_unit_id)!;
      const wrong = {...known,label:known.label==='reject'?'pass':'reject'};
      await get('/api/releases/validation-set',{inputs:jsonl([unit,another]),labels:jsonl([wrong]),assets});
      const source = (await versions()).candidates.find((row:{id:string})=>row.id===candidate.id);
      const extra = loadArtifacts(artifacts).resolve(another.rule_id,another.rule_version).entry;
      const amended = [...source.changes,{rule_id:extra.rule_id,rule_version:extra.rule_version,
        before_sha256:extra.sha256,after_sha256:extra.sha256,checks:[]}];
      const same = await db.query('SELECT workspace,state FROM '+schema+'.competition_releases');
      const state = same.rows[0].state;
      const version = state.candidates.find((row:{id:string})=>row.id===source.id);
      version.changes = amended;
      await db.query('UPDATE '+schema+'.competition_releases SET state=$2,revision=revision+1 WHERE workspace=$1',[same.rows[0].workspace,state]);
      try {
        const job = await get('/api/releases/check',{id:source.id,scope:'focused'},'POST',202);
        assert.equal(job.mode,'trial');
        await wait(versions,row=>row.job?.id===job.id && row.job.state==='done');
        const report = await get('/api/releases/report/'+job.id);
        assert.equal(report.coverage.labeled,1);
        assert.equal(report.coverage.trial,1);
        assert.deepEqual(report.coverage.mismatch_ids,[unit.audit_unit_id]);
        assert.equal(report.eligible,false);
        assert.equal((await get('/api/releases/active',{id:source.id},'PATCH',422)).code,'regression_blocked');
      } finally {
        const data = (await db.query('SELECT workspace,state FROM '+schema+'.competition_releases')).rows[0];
        data.state.candidates.find((row:{id:string})=>row.id===source.id).changes=source.changes;
        await db.query('UPDATE '+schema+'.competition_releases SET state=$2,revision=revision+1 WHERE workspace=$1',[data.workspace,data.state]);
      }
    });
    await t.test('上传单条验证材料后可以取消和继续，无需额外对照样本',async()=>{
      const original=official<Prediction[]>(cfg,'rows',[references]).find(row=>row.audit_unit_id===unit.audit_unit_id);
      assert.ok(original);
      const assets=await Promise.all(unit.materials.map(async material=>({path:material.relative_path,
        data:(await readFile(join(kit,'inputs',material.relative_path))).toString('base64')})));
      const imported=await get('/api/releases/validation-set',{inputs:jsonl([unit]),labels:jsonl([original]),assets},'POST',200);
      assert.deepEqual(imported,{count:1,tasks:1});
      delayVerification=true;
      const started=await get('/api/releases/check',{id:candidate.id,scope:'focused'},'POST',202);
      assert.equal(started.mode,'labeled');
      await get('/api/releases/cancel',{id:started.id},'POST',202);
      await wait(versions,state=>state.job?.id===started.id && state.job.state==='cancelled');
      delayVerification=false;
      const resumed=await get('/api/releases/resume',{id:started.id},'POST',202);
      assert.equal(resumed.id,started.id);
      await wait(versions,state=>state.job?.id===resumed.id && state.job.state==='done');
      const report=await get('/api/releases/report/'+resumed.id);
      assert.deepEqual(report.samples,{repair:1,protected:0});
      assert.equal(report.comparison.gate.promotion_eligible,true);
      assert.equal(report.formal_eligible,false);
    });
    const folder = process.env.AUDIT_ACCEPTANCE_OUTPUT;
    if (folder) await atomicWrite(join(folder, 'public-product-acceptance.json'), JSON.stringify(passed, null, 2) + '\n');
    assert.equal(Object.keys(passed).length, 16);
  } finally {
    await stop();
    gateway.closeAllConnections(); gateway.close();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
    await rm(root, { recursive: true, force: true });
  }
});
