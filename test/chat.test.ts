import {questions,colloquial,incomplete,followups} from './autonomy-cases.ts';
import type { ChatStep } from '../src/chat-store.ts';
import assert from 'node:assert/strict';
import { randomUUID, scryptSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import { build, loadArtifacts } from '../src/artifacts.ts';
import { jsonl, packagePath, type Task } from '../src/protocol.ts';
import { config } from '../src/config.ts';
import { ChatStore } from '../src/chat-store.ts';
import { PgRuns } from '../src/store.ts';
import { workerHost } from '../src/worker-owner.ts';
import { startWorkbench } from '../src/workbench.ts';
import { authPayload, testCaptcha } from './auth-fixture.ts';

type FixtureMessage = { role: string; content: string | { type: string; text?: string }[] };

function messageTexts(message?: FixtureMessage) {
  return typeof message?.content === 'string' ? [message.content] :
    message?.content.flatMap(part => part.type === 'text' && part.text ? [part.text] : []) ?? [];
}

function fixtureJson<T>(text: string): T | undefined {
  try { return JSON.parse(text) as T; } catch { return undefined; }
}

function fixtureTool(name: string, args: object) {
  return { tool_calls: [{ index: 0, id: 'call_' + randomUUID(), type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] };
}

const imageFact = '包装主面四个边界都可见。';

async function* chatEvents(response: Response) {
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const match = /^event: (\w+)\ndata: (.+)$/.exec(frame);
        if (match) yield { event: match[1], value: JSON.parse(match[2]) };
      }
    }
  } finally { await reader.cancel(); }
}

test('employee conversations preserve history, branches, private uploads, and enforce every tool mode', {
  skip: process.env.AUDIT_CHAT_ACCEPTANCE !== '1', timeout: 60000,
}, async t => {
  const cfg = config();
  const root = await mkdtemp(join(tmpdir(), 'o2-chat-test-'));
  const schema = 'o2_chat_' + randomUUID().replaceAll('-', '');
  const db = new Pool();
  const oldOptions = process.env.PGOPTIONS;
  const calls: { model: string; messages: { role: string; content: unknown }[] }[] = [];
  let fileId = '';
  let selectionFile = '';
  let supplierArgs: Record<string,unknown> = {};
  let supplierId = '';
  let receiptEvidenceId: string | undefined;
  let requested: { name: string; arguments: Record<string, unknown> } | undefined;
  let longRead: string | undefined;
  let holdVisual = false;
  const openStream = Promise.withResolvers<void>();
  const nextChunk = Promise.withResolvers<void>();
  const streamTool = Promise.withResolvers<void>();
  const fixture = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!Array.isArray(payload.messages)) {
      response.writeHead(200,{'content-type':'application/json'});
      response.end(JSON.stringify({output:{choices:[{message:{content:[{text:'可见商品材料'}]}}]}}));
      return;
    }
    calls.push(payload);
    const messages: FixtureMessage[] = payload.messages;
    const last = messages.at(-1);
    const foundTool = last?.role === 'tool';
    const local = JSON.stringify(last?.content).includes('查找夹具');
    const openCase = JSON.stringify(last?.content).includes('开补证夹具');
    const readCase = JSON.stringify(last?.content).includes('回查补证夹具');
    const scripted = requested && JSON.stringify(last?.content).includes("业务链夹具") ? requested : undefined;
    const needsTool = scripted || openCase || readCase || local || JSON.stringify(last?.content).includes('读取夹具');
    const react = payload.tools?.some((tool: { function: { name: string } }) => tool.function.name === 'submit_verdict');
    const imageRequest = Array.isArray(last?.content) && last.content.some(part => part.type === 'image_url');
    const imageInput = imageRequest ? messageTexts(last).map(text => fixtureJson<unknown>(text)) : [];
    const claims = imageInput.find(Array.isArray);
    const observation = imageInput.find((item): item is { fact: string } =>
      !!item && typeof item === 'object' && 'fact' in item && item.fact === imageFact);
    const visualText = imageRequest && messageTexts(last).find(text => text.includes('任务数据：'));
    const sourceId = visualText && (receiptEvidenceId && visualText.includes(receiptEvidenceId)
      ? receiptEvidenceId : /"material_id":"([^"]+)"/.exec(visualText)?.[1]);
    if ((visualText || observation) && holdVisual) await Promise.race([delay(6000),once(response,'close')]);
    if (response.destroyed) return;
    const verdict = sourceId ? JSON.stringify({label:'pass',applicability:'applicable',reason_code:'verified',reason:'测试网关确认包装主视图。',
      evidence:[{material_id:sourceId,page_index:1,fact:'测试图可定位'}]}) : undefined;
    const longContent = JSON.stringify(last?.content);
    const readOffset = longRead && (longContent.includes('连续读取夹具') ? 0 : foundTool && fixtureJson<{next_offset?:number}>(messageTexts(last).join(''))?.next_offset===6000 ? 6000 : undefined);
    const translating = payload.messages.some((message:{role:string;content:unknown}) =>
      message.role==='system' && String(message.content).includes('将补拍要求准确翻成英文'));
    let reactDelta;
    if (react) {
      const input = messages.filter(message => message.role === 'user').flatMap(messageTexts)
        .map(text => fixtureJson<{ task: Task; quotes: Record<string,string>; rule_text: string }>(text))
        .find(value => value?.task?.materials && value.quotes);
      assert.ok(input, 'ReAct fixture needs structured task and frozen quotes');
      const quotes = Object.entries(input.quotes);
      const quote = (quotes.find(([,text]) => input.rule_text.includes(text)) ?? quotes[0])?.[0];
      assert.ok(quote, 'ReAct fixture needs a frozen quote ID');
      const results = messages.filter(message => message.role === 'tool').flatMap(messageTexts)
        .map(text => fixtureJson<{ applicability?: 'applicable' | 'not_applicable' | 'unknown'; facts?: { id: string }[] }>(text));
      const applicability = results.find(result => result?.applicability)?.applicability;
      const facts = results.flatMap(result => result?.facts ?? []);
      const material = input.task.materials.find(page => page.material_id === receiptEvidenceId) ?? input.task.materials[0];
      if (!applicability) reactDelta = fixtureTool('check_applicability', { quote_id: quote, conditions: [] });
      else if (applicability === 'applicable' && !facts.length && material) {
        reactDelta = fixtureTool('inspect_image_region', { material_id: material.material_id, page_index: material.page_index,
          question: JSON.stringify({ fact: imageFact }) });
      } else {
        reactDelta = fixtureTool('submit_verdict', {
          label: applicability === 'unknown' ? 'ambiguous' : 'pass', applicability,
          reason_code: applicability === 'unknown' ? 'applicability_unknown' : applicability === 'not_applicable' ? 'rule_not_applicable' : 'verified',
          reason: applicability === 'applicable' ? imageFact : '本次未进入材料核验。',
          evidence_refs: facts.map(fact => ({ source_id: fact.id, quote_id: quote })),
        });
      }
    }
    // Only the test gateway chooses a sequence. Its second request uses an invalid
    // reference so the model has to read a published clause before retrying.
    let selection;
    if (selectionFile && payload.tools?.some((t:any)=>t.function.name==='find_audit_rules')) {
      const tool=(name:string,args:unknown)=>({tool_calls:[{index:0,id:randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}}]});
      const result=messageTexts(last).join('');
      const audit=(ref:string)=>tool('audit_uploaded_product',{ref,basis:'要核实包装四边是否完整',metadata:{scenario:{has_outer_package:true}},sources:{'scenario.has_outer_package':{source:'message',quote:'外包装：是'}},files:[{id:selectionFile,role:'package_photos'}]});
      if (last?.role==='user') selection=tool('find_audit_rules',{query:'包装主视图'});
      else if (result.includes('rule_reference_missing')) selection=tool('find_audit_rules',{query:'包装主视图',full:true});
      else if (Array.isArray(fixtureJson<any>(result)?.matches)) {
        const rows=JSON.parse(result).matches;
        selection=audit(rows.find((r:any)=>r.title==='包装主视图完整性')?.ref ?? 'unread');
      } else selection={content:'核对完毕'};
    }
    if (!react && payload.tools?.some((t:any)=>t.function.name==='commit_audit')) {
      const call=(name:string,args:unknown)=>({tool_calls:[{index:0,id:randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}}]});
      const result=foundTool?fixtureJson<any>(messageTexts(last).join('')):undefined;
      if(result?.state==='draft') selection=call('commit_audit',{draft_id:result.draft_id});
      else if(!selectionFile&&requested?.name==='audit_uploaded_product') {
        const args=requested.arguments;
        if(scripted) selection=call('find_audit_rules',{query:args.rule+'@'+args.version,full:true,
          requested:{rule:args.rule,version:args.version,quote:args.rule+'@'+args.version}});
        else if(result?.matches?.[0]?.ref) selection=call(requested.name,{...args,ref:result.matches[0].ref});
      }
    }
    const delta = selection ?? reactDelta ?? (observation ? {content:JSON.stringify({
      facts: [{ fact: observation.fact, state: 'readable', bbox_2d: [100, 100, 900, 900] }],
    })} : claims ? {content:JSON.stringify({ supported: claims.map(() => true) })}
      : translating ? {content:'Please include the product declaration fields.'}
      : readOffset!==undefined && longRead ? {tool_calls:[{index:0,id:'read_'+readOffset,type:'function',
      function:{name:'read_chat_attachment',arguments:JSON.stringify({id:longRead,offset:readOffset})}}]} : needsTool && !foundTool
      ? { tool_calls: [{ index: 0, id: 'tool_fixture', type: 'function', function: {
        name: scripted ? scripted.name : openCase ? 'open_supplier_case' : readCase ? 'read_supplier_case' : local ? 'find_audit_units' : 'read_chat_attachment',
        arguments: JSON.stringify(scripted ? scripted.arguments : openCase ? supplierArgs : readCase ? {id:supplierId} : local ? { query: '' } : { id: fileId }),
      } }] }
      : { content: verdict ?? (foundTool && JSON.stringify(last?.content).includes('fixture private material') ? '已读取夹具材料' : '对话夹具回复') });
    const common = { id: 'chat-fixture', object: 'chat.completion.chunk', created: 1, model: payload.model };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (part: object, finish_reason: string | null = null) =>
      `data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: part, finish_reason }] })}\n\n`;
    if (JSON.stringify(last?.content).includes('流式查找夹具')) {
      response.flushHeaders();
      const closed = once(response, 'close');
      await Promise.race([openStream.promise, closed]);
      if (response.destroyed) return;
      response.write(frame({ role: 'assistant', content: '先核对' }));
      await Promise.race([nextChunk.promise, closed]);
      if (response.destroyed) return;
      response.write(frame({ content: '商品清单。' }));
      await Promise.race([streamTool.promise, closed]);
      if (response.destroyed) return;
    }
    response.end(frame({ role: 'assistant', ...delta }, 'tool_calls' in delta ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
  });
  let app: Awaited<ReturnType<typeof startWorkbench>> | undefined;
  const identity = { username: 'chat-reviewer', password: 'temporary-local-chat-password' };
  const legacyEmployee = { username: 'another-reviewer', password: identity.password };
  const legacyAdminPassword = 'temporary-legacy-admin-password';
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    process.env.PGOPTIONS = `-c search_path=${schema}`;
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    const address = fixture.address();
    assert.ok(address && typeof address !== 'string');
    cfg.data = root;
    cfg.model.key = 'chat-test-key';
    cfg.chatModels.rule = 'chat-rule-fixture';
    cfg.model.compatibleUrl = `http://127.0.0.1:${address.port}/v1`;
    cfg.model.nativeUrl = cfg.model.compatibleUrl;
    const legacyRecord = (username: string, password: string) => {
      const salt = randomUUID();
      return JSON.stringify({ username, display_name: username, salt, verifier: scryptSync(password, salt, 64).toString('hex') });
    };
    const ownerPath = join(root, 'workbench-account.json');
    const ownerRecord = legacyRecord(identity.username, legacyAdminPassword);
    await writeFile(ownerPath, ownerRecord);
    await mkdir(join(root, 'accounts'));
    await writeFile(join(root, 'accounts', legacyEmployee.username + '.json'), legacyRecord(legacyEmployee.username, legacyEmployee.password));
    const legacyChat = new ChatStore();
    const legacyRuns = new PgRuns();
    const legacyAdminRun = randomUUID();
    let legacyChatId: string;
    try {
      legacyChatId = (await legacyChat.create(legacyEmployee.username, '旧员工会话', 'llm', 'rule')).id;
      await legacyRuns.start(legacyAdminRun, { audit_unit_id: 'legacy-unit', sample_id: 'legacy-sample', rule_id: 'B001',
        rule_version: '3.0', review_date: '2026-06-15', metadata: {}, materials: [] }, identity.username);
    } finally { await Promise.all([legacyChat.close(), legacyRuns.close()]); }
    const artifacts = join(root,'artifacts');
    const basic = await readFile(packagePath(cfg,'01_规则包','基础规则版本.jsonl'),'utf8');
    const advanced = await readFile(packagePath(cfg,'01_规则包','进阶规则60条.jsonl'),'utf8');
    const photo = advanced.trim().split(/\r?\n/).find(line => JSON.parse(line).rule_id === 'R001');
    assert.ok(photo);
    const sourceRules = join(root,'chat-rules.jsonl');
    await writeFile(sourceRules,basic.trimEnd()+'\n'+photo+'\n');
    await build(cfg,sourceRules,packagePath(cfg,'04_最小对接样例','config.json'),artifacts);
    const input = packagePath(cfg,'03_公开开发集','inputs','audit_inputs.jsonl');
    const boot = () => startWorkbench(cfg, { port: 0, artifacts, input, settingsFile:join(root,'settings.env'), captchaCode: testCaptcha });
    const stoppedPid = spawnSync(process.execPath,['-e','']).pid;
    await db.query('UPDATE '+schema+'.audit_runs SET worker_pid=$1 WHERE run_id=$2',[stoppedPid,legacyAdminRun]);
    app = await boot();
    const recovered = await db.query('SELECT state FROM '+schema+'.audit_runs WHERE run_id=$1',[legacyAdminRun]);
    assert.equal(recovered.rows[0].state,'error');
    async function signIn(account: typeof identity, register = false) {
      const route = register ? '/api/auth/register' : '/api/auth/login';
      const response = await fetch(app!.url + route, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(await authPayload(app!.url, route, account)) });
      assert.equal(response.status, register ? 201 : 200);
      return response.headers.getSetCookie()[0].split(';', 1)[0];
    }
    let cookie = await signIn(identity, true);
    let other = await signIn(legacyEmployee);
    const legacyLogin = await fetch(app.url + '/api/admin/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: identity.username, password: legacyAdminPassword }) });
    assert.equal(legacyLogin.status, 200);
    let admin = legacyLogin.headers.getSetCookie()[0].split(';', 1)[0];
    function call(route: string, data?: unknown, headers: Record<string, string> = {}, method = data === undefined ? 'GET' : 'POST') {
      return fetch(app!.url + route, { method, headers: { cookie, 'content-type': 'application/json', ...headers },
        body: data === undefined ? undefined : JSON.stringify(data) });
    }
    async function value(route: string, data?: unknown, method?: string) {
      const response = await call(route, data, {}, method);
      assert.ok(response.ok, `${route}: ${await response.clone().text()}`);
      return response.json();
    }
    async function wait(route: string, condition: (result: any) => boolean) {
      for (let i = 0; i < 140; i++) {
        const result = await value(route);
        if (condition(result)) return result;
        await delay(55);
      }
      throw new Error('No terminal chat state');
    }
    const staffRoute = '/api/admin/employees';
    const access = { cookie:admin };
    const managedStaff = { username:'ops-fixture-employee', display_name:'新员工', password:'first-fixture-password', password_confirm:'first-fixture-password' };
    assert.equal((await call(staffRoute,managedStaff,access)).status,201);
    assert.equal((await call(staffRoute,{ username:managedStaff.username, display_name:'修改员工', enabled:false },access,'PATCH')).status,200);
    const staffList = await (await call(staffRoute + '?state=disabled', undefined, access)).json();
    assert.equal(staffList[0].display_name,'修改员工');
    assert.equal((await call(staffRoute,{ username:managedStaff.username, enabled:true },access,'PATCH')).status,200);
    assert.equal((await call(staffRoute + '/' + managedStaff.username,undefined,access)).status,200);
    const replacement = 'replacement-fixture-password';
    assert.equal((await call(staffRoute,{ username:managedStaff.username, password:replacement, password_confirm:replacement },access,'PATCH')).status,200);
    assert.equal((await call('/api/auth/login', managedStaff)).status,401);
    const managedCookie = await signIn({ ...managedStaff, password:replacement });
    assert.equal((await call(staffRoute,{username:managedStaff.username},access,'DELETE')).status,200);
    assert.equal((await (await call('/api/auth/status', undefined, {cookie:managedCookie})).json()).user,null);
    assert.equal((await call(staffRoute,managedStaff,access)).status,409);
    assert.equal((await call('/api/chat/' + legacyChatId, undefined, { cookie: other })).status, 200);
    assert.equal((await call('/api/chat/' + legacyChatId)).status, 404);
    assert.equal((await call('/api/runs/' + legacyAdminRun)).status, 404);
    const adminHistory = await call('/api/admin/runs?mine=1', undefined, { cookie: admin });
    assert.equal(adminHistory.status, 200);
    assert.equal((await adminHistory.json())[0].run_id, legacyAdminRun);
    assert.equal(await readFile(ownerPath, 'utf8'), ownerRecord);
    assert.deepEqual(await value('/api/drafts'), []);
    const draftInput = { rule_code: 'R001', title: '员工草稿', body: '核对标签和商品是否对应。', status: 'draft' };
    const employeeDraft = await value('/api/drafts', draftInput);
    const draftPath = '/api/drafts/' + employeeDraft.id;
    assert.deepEqual((await value('/api/drafts')).map((row: { id: string }) => row.id), [employeeDraft.id]);
    for (const [scope, authCookie] of [['/api', other], ['/api/admin', admin]]) {
      const headers = { cookie: authCookie };
      assert.equal((await call(scope + '/drafts/' + employeeDraft.id, undefined, headers)).status, 404);
      assert.equal((await call(scope + '/drafts/' + employeeDraft.id + '/history', undefined, headers)).status, 404);
      assert.equal((await call(scope + '/drafts/' + employeeDraft.id, { revision: employeeDraft.revision }, headers, 'DELETE')).status, 409);
    }
    const edited = await value(draftPath, { ...draftInput, revision: employeeDraft.revision, title: '员工草稿修订' }, 'PATCH');
    await value(draftPath, { revision: edited.revision }, 'DELETE');
    assert.deepEqual(await value('/api/drafts'), []);
    const [deleted] = await value('/api/drafts?deleted=1');
    assert.equal(deleted.id, employeeDraft.id);
    assert.equal((await value(draftPath + '/history')).length, 3);
    await value(draftPath + '/restore', { revision: deleted.revision });
    assert.equal((await value(draftPath)).title, '员工草稿修订');
    assert.deepEqual(await value('/api/runs/summary'), { products: 0, pass: 0, reject: 0, ambiguous: 0 });
    const ruleForFeedback = (await value('/api/memory?q=R001@3.0')).find((rule: {rule_id:string}) => rule.rule_id === 'R001');
    assert.ok(ruleForFeedback);
    const feedback = { ...ruleForFeedback, id: randomUUID(), note: '外箱与可拆吊牌都拍到了，哪张能作为依据？' };
    assert.deepEqual(await value('/api/rule-feedback'), []);
    assert.equal((await call('/api/rule-feedback', feedback)).status, 201);
    assert.equal((await call('/api/rule-feedback', feedback)).status, 201);
    assert.equal((await call('/api/rule-feedback', feedback, { cookie: other })).status, 409);
    assert.equal((await call('/api/rule-feedback', { ...feedback, id: randomUUID(), note: ' ' })).status, 400);
    assert.equal((await value('/api/rule-feedback'))[0].id, feedback.id);
    assert.deepEqual(await (await call('/api/rule-feedback?ids=' + feedback.id, undefined, {cookie:other})).json(), []);
    const inboxReply = await call('/api/admin/rule-feedback', undefined, { cookie: admin });
    assert.equal(inboxReply.status, 200);
    const inboxItems = await inboxReply.json();
    assert.equal(inboxItems.length, 1);
    assert.equal(inboxItems[0].note, feedback.note);
    assert.equal(inboxItems[0].artifact_version, ruleForFeedback.artifact_version);
    const conversation = await value('/api/chat', {});
    const route = '/api/chat/' + conversation.id;
    assert.equal((await call(route, undefined, { cookie: other })).status, 404);
    const upload = await fetch(app.url + route + '/upload?name=private.txt', { method: 'POST', headers: { cookie },
      body: Buffer.from('fixture private material') });
    assert.equal(upload.status, 201);
    fileId = (await upload.json()).id;
    assert.equal((await call('/api/chat/files/' + fileId, undefined, { cookie: other })).status, 404);
    assert.equal(await (await call('/api/chat/files/' + fileId)).text(), 'fixture private material');
    const textPreview = await call('/api/chat/files/' + fileId + '?preview=1');
    assert.match(textPreview.headers.get('content-disposition') ?? '', /^attachment/);
    // A valid 32 × 32 grayscale PNG with four visible edges, accepted by Pi's image decoder.
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAAAAABWESUoAAAAJElEQVR4nGP4SgAw0EmBCA6AUIBd86iCUQVDWQGhZI8P0EEBAOsCg1KRiCfnAAAAAElFTkSuQmCC', 'base64');
    const imageUpload = await fetch(app.url + route + '/upload?name=fixture.png', { method: 'POST', headers: { cookie }, body: pixel });
    assert.equal(imageUpload.status, 201);
    const imageFile = await imageUpload.json();
    const imageRoute = '/api/chat/files/' + imageFile.id;
    assert.equal((await call(imageRoute + '?preview=1', undefined, { cookie: other })).status, 404);
    const preview = await call(imageRoute + '?preview=1');
    assert.equal(preview.headers.get('content-type'), 'image/png');
    assert.equal(preview.headers.get('cache-control'), 'private, no-store');
    assert.match(preview.headers.get('content-disposition') ?? '', /^inline/);
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), pixel);
    assert.match((await call(imageRoute)).headers.get('content-disposition') ?? '', /^attachment/);
    const send = (prompt: string, mode: string, model = 'vision', files: string[] = []) =>
      value(route + '/send', { turn_id: randomUUID(), prompt, mode, model, files });
    const done = () => wait(route, (result) => result.turns.at(-1)?.state !== 'running');
    await t.test('chat SSE pushes deltas, steps, approvals and persisted completion with ownership checks', async () => {
      const chat = await value('/api/chat', { mode:'manual', model:'vision' });
      const path = '/api/chat/' + chat.id;
      const started = await value(path+'/send', { turn_id:randomUUID(), prompt:'流式查找夹具', mode:'manual', model:'vision', files:[] });
      assert.equal((await call(path+'/stream',undefined,{cookie:''})).status,401);
      assert.equal((await call(path+'/stream',undefined,{cookie:other})).status,404);
      const operatorChat = await (await call('/api/admin/chat',{mode:'llm',model:'vision'},{cookie:admin})).json();
      const operatorStream = await call('/api/admin/chat/'+operatorChat.id+'/stream',undefined,{cookie:admin});
      assert.match(operatorStream.headers.get('content-type') ?? '', /^text\/event-stream/u);
      for await (const frame of chatEvents(operatorStream)) {
        assert.equal(frame.event,'snapshot');
        assert.equal(frame.value.session.id,operatorChat.id);
        assert.equal(frame.value.live,false);
      }
      const stream = await call(path+'/stream');
      assert.equal(stream.status,200);
      assert.equal(stream.headers.get('content-type'),'text/event-stream; charset=utf-8');
      assert.equal(stream.headers.get('cache-control'),'private, no-store, no-transform');
      assert.equal(stream.headers.get('x-accel-buffering'),'no');
      const reader = chatEvents(stream);
      try {
        const snapshot = (await reader.next()).value;
        assert.equal(snapshot?.event,'snapshot');
        assert.equal(snapshot?.value.turn.id,started.id);
        assert.equal(snapshot?.value.turn.state,'running');
        openStream.resolve();
        assert.deepEqual((await reader.next()).value?.value,{turn_id:started.id,delta:'先核对'});
        nextChunk.resolve();
        assert.deepEqual((await reader.next()).value?.value,{turn_id:started.id,delta:'商品清单。'});
      } finally { await reader.return(undefined); }
      const reconnected = chatEvents(await call(path+'/stream'));
      try {
        assert.equal((await reconnected.next()).value?.value.turn.answer,'先核对商品清单。');
        streamTool.resolve();
        const events = [];
        for await (const frame of reconnected) {
          events.push(frame.event);
          if (frame.event==='approval' && frame.value.approvals.length)
            await value(path+'/approval',{id:frame.value.approvals[0].id,allow:true});
          if (frame.event==='done') {
            assert.equal(frame.value.turn.state,'completed');
            assert.deepEqual((await value(path)).turns.at(-1),frame.value.turn);
          }
        }
        assert.ok(events.includes('step') && events.includes('approval') && events.includes('delta'));
        assert.equal(events.at(-1),'done');
      } finally { await reconnected.return(undefined); }
    });
    await send('读取夹具', 'full', 'vision', [fileId, imageFile.id]);
    const first = (await done()).turns[0];
    assert.equal(first.answer, '已读取夹具材料');
    assert.ok(first.steps.some((entry: {tool: string}) => entry.tool === 'read_chat_attachment'));
    assert.ok(calls.some((packet) => JSON.stringify(packet.messages).includes('fixture private material')));

    await send('读取夹具，请确认', 'llm', 'rule', [fileId]);
    const waiting = await wait(route, (result) => result.approvals.length === 1);
    assert.equal(waiting.approvals[0].tool, 'read_chat_attachment');
    assert.equal(calls.at(-1)?.model, cfg.chatModels.rule);
    assert.ok(JSON.stringify(calls.at(-1)?.messages).includes('已读取夹具材料'));
    assert.equal((await call(route + '/approval', { id: waiting.approvals[0].id, allow: true }, { cookie: other })).status, 404);
    await value(route + '/approval', { id: waiting.approvals[0].id, allow: false });
    assert.equal((await done()).turns[1].answer, '对话夹具回复');
    assert.ok(!JSON.stringify(calls.at(-1)?.messages.at(-1)).includes('fixture private material'));

    await send('查找夹具', 'manual');
    const manual = await wait(route, (result) => result.approvals.length === 1);
    assert.equal(manual.approvals[0].tool, 'find_audit_units');
    await value(route + '/approval', { id: manual.approvals[0].id, allow: true });
    assert.equal((await done()).turns[2].state, 'completed');
    await send('查找夹具，允许自动检索', 'llm');
    assert.equal((await done()).turns[3].state, 'completed');
    const branch = await value(route + '/branch', { through: manual.turns[1].id, before: true });
    const branchRoute = '/api/chat/' + branch.id;
    assert.equal((await value(branchRoute)).turns.length, 1);
    assert.equal((await value(route)).turns.length, 4);
    assert.equal((await value(branchRoute, { title: '保留第一轮' }, 'PATCH')).title, '保留第一轮');
    const organize = branchRoute + '/organize';
    assert.equal((await call(organize, { pinned: true }, { cookie: other }, 'PATCH')).status, 404);
    assert.equal((await call(organize, { archived: 'yes' }, {}, 'PATCH')).status, 400);
    const pinned = await value(organize, { pinned: true }, 'PATCH');
    assert.ok(pinned.pinned_at);
    assert.equal(pinned.archived_at, null);
    const archived = await value(organize, { archived: true }, 'PATCH');
    assert.ok(archived.archived_at);
    assert.equal(archived.pinned_at, pinned.pinned_at);
    app.close();
    await app.closed;
    app = await boot();
    cookie = await signIn(identity);
    other = await signIn(legacyEmployee);
    const adminAgain = await call('/api/admin/auth/login',{username:identity.username,password:legacyAdminPassword});
    assert.equal(adminAgain.status,200);
    admin = adminAgain.headers.getSetCookie()[0].split(';',1)[0];
    assert.equal((await value(branchRoute)).session.title, '保留第一轮');
    assert.equal((await value(branchRoute)).turns[0].answer, '已读取夹具材料');
    assert.ok((await value(branchRoute)).turns[0].files.some(({ id }: { id: string }) => id === imageFile.id));
    const list = await value('/api/chat');
    assert.equal(list.find(({ id }: { id: string }) => id === branch.id).archived_at, archived.archived_at);
    const restored = await value(organize, { archived: false }, 'PATCH');
    assert.equal(restored.archived_at, null);

    const beforeEdit = await value(route);
    const sessionCount = (await value('/api/chat')).length;
    const originalTurn = beforeEdit.turns[1];
    const editRequest = { turn_id:randomUUID(), replace_turn_id:originalTurn.id, prompt:'读取夹具，修改后请确认' };
    assert.equal((await call(route+'/send',editRequest,{cookie:other})).status,404);
    const editedTurn = await value(route+'/send',editRequest);
    assert.equal(editedTurn.mode,originalTurn.mode);
    assert.equal(editedTurn.model,originalTurn.model);
    assert.deepEqual(editedTurn.files,originalTurn.files);
    const editPending = await wait(route,result=>result.approvals.length===1);
    assert.equal(editPending.turns[1].id,editedTurn.id);
    assert.equal(editPending.turns[1].state,'running');
    assert.equal(editPending.turns.at(-1).id,beforeEdit.turns.at(-1).id);
    assert.ok(JSON.stringify(calls.at(-1)?.messages).includes('已读取夹具材料'));
    assert.ok(!JSON.stringify(calls.at(-1)?.messages).includes('允许自动检索'));
    await value(route+'/approval',{id:editPending.approvals[0].id,allow:false});
    const afterEdit = await wait(route,result=>result.turns[1]?.state==='completed');
    assert.equal(afterEdit.session.id,conversation.id);
    assert.equal(afterEdit.turns[1].prompt,editRequest.prompt);
    assert.deepEqual(afterEdit.turns.slice(2),beforeEdit.turns.slice(2));
    assert.equal((await value('/api/chat')).length,sessionCount);
    assert.equal((await value(route+'/send',editRequest)).id,editedTurn.id);
    assert.equal((await call(route+'/send',{...editRequest,turn_id:randomUUID()})).status,409);
    const retained = await db.query(`SELECT prompt,replaced_by FROM ${schema}.o2_chat_turns WHERE id=$1`,[originalTurn.id]);
    assert.deepEqual(retained.rows,[{prompt:originalTurn.prompt,replaced_by:editedTurn.id}]);
    assert.equal(restored.pinned_at, pinned.pinned_at);
    assert.equal((await value(organize, { pinned: false }, 'PATCH')).pinned_at, null);
    const units = await value('/api/tasks');
    const unit = units.find((u: {rule_id:string}) => u.rule_id === 'B001');
    const taskDetails = await value('/api/task?unit='+unit.audit_unit_id);
    const source = taskDetails.materials[0];
    const approvalPath = '/api/audit-approvals';
    const decision = { id: randomUUID(), unit: unit.audit_unit_id, decision: 'skipped' };
    const skipped = await value(approvalPath, decision);
    assert.equal(skipped.decision, 'skipped');
    assert.deepEqual(skipped.materials[0], { role: source.role, page_index: source.page_index });
    assert.equal((await value(approvalPath, decision)).id, skipped.id);
    assert.equal((await call(approvalPath, { ...decision, decision: 'allowed' })).status, 409);
    const approvalList = approvalPath + '?unit=' + encodeURIComponent(unit.audit_unit_id);
    assert.deepEqual((await value(approvalList)).map((row: { id: string }) => row.id), [skipped.id]);
    assert.deepEqual(await (await call(approvalList, undefined, { cookie: other })).json(), []);
    assert.equal((await call('/api/runs', { run_id: decision.id, audit_unit_id: decision.unit, confirmed: true })).status, 409);
    supplierArgs = {unit:unit.audit_unit_id,artifact_version:taskDetails.version,material:source.material_id,page:source.page_index,issue:'blurred',note:'外箱标签型号末位',note_en:'The last character of the model number on the carton label.'};
    await send('开补证夹具','llm');
    const opening = await wait(route,r=>r.approvals.length===1);
    assert.equal(opening.approvals[0].tool,'open_supplier_case');
    await value(route+'/approval',{id:opening.approvals[0].id,allow:true});
    const completed = await done();
    supplierId = completed.turns.at(-1).steps.find((s:{kind:string})=>s.kind==='supplier_case').detail;
    const inbox = '/api/chat/supplier';
    assert.equal((await value(inbox))[0].id,supplierId);
    let record = await value(inbox+'/'+supplierId);
    assert.equal(record.id,supplierId);
    assert.equal(record.state,'to_send');
    assert.equal(record.brief.version,unit.rule_version);
    assert.match(record.brief.letter,/What we need: The last character/);
    assert.equal((await call(inbox,{...supplierArgs,language:'bilingual',note_source:'旧中文',request_id:randomUUID()})).status,400);
    assert.equal((await (await call(inbox,undefined,{cookie:other})).json()).length,0);
    assert.equal((await call('/api/admin/chat/supplier',undefined,{cookie:admin})).status,403);
    const draft = {...supplierArgs,request_id:randomUUID()};
    assert.equal((await call(inbox,{...draft,artifact_version:'outdated'})).status,409);
    const pair = await Promise.all([value(inbox,draft),value(inbox,draft)]);
    assert.equal(pair[0].id,pair[1].id);
    assert.equal((await call(inbox,{...draft,request_id:randomUUID(),material:'wrong'})).status,400);
    const ticket = inbox+'/'+supplierId;
    const uploadReceipt = (revision:number) => fetch(app!.url+ticket+'/receipt?name=label.txt&revision='+revision,
      {method:'POST',headers:{cookie},body:'Model AX-17, lot 4B'});
    assert.equal(pair[0].id,supplierId);
    requested = {name:'mark_supplier_case_sent',arguments:{case_id:supplierId}};
    await send('请标记补拍单已发给供应商。业务链夹具','full');
    const sentApproval=(await wait(route,row=>row.approvals.length || row.turns.at(-1)?.state!=='running')).approvals[0];
    assert.equal(sentApproval?.preview?.current_state,'待发出');
    assert.equal(sentApproval?.preview?.after_state,'待供应商回件');
    await value(route+'/approval',{id:sentApproval.id,allow:true});
    await done();
    assert.equal((await value(ticket)).state,'waiting');
    const stages = (await value('/api/tasks')).find((t:any)=>t.audit_unit_id===unit.audit_unit_id);
    assert.equal(stages.supplier_case_id,supplierId);
    assert.equal(stages.workflow_status,'waiting_supplier');
    assert.equal(stages.audit_state,'pending');
    assert.equal(stages.supplier_state,'waiting_supplier');
    assert.equal(stages.material_state,'ready');
    const races = await Promise.all([uploadReceipt(2),uploadReceipt(2)]);
    assert.deepEqual(races.map(r=>r.status),[200,200]);
    const [leftReceipt,rightReceipt]=await Promise.all(races.map(r=>r.json()));
    assert.equal(leftReceipt.receipt.id,rightReceipt.receipt.id);
    record=leftReceipt;
    assert.equal((await call('/api/chat/files/'+record.receipt.id,undefined,{cookie:other})).status,404);
    assert.equal((await call(ticket+'/review?revision=3',{accept:true,note:'检查'}, {cookie:other})).status,404);
    const replacementDraft={accept:false,note:'缺少同框标识',note_en:'The product identifier is missing from the frame.'};
    assert.equal((await call(ticket+'/review?revision=3',{...replacementDraft,note_source:'旧说明'})).status,400);
    const redraft = await value(ticket+'/review?revision=3',{...replacementDraft,note_source:replacementDraft.note});
    assert.equal(redraft.state,'to_send');
    assert.equal(redraft.review_note_en,replacementDraft.note_en);
    assert.equal((await uploadReceipt(4)).status,200);
    assert.equal((await value(ticket+'/review?revision=5',{accept:true,note:'已核对同框型号'})).state,'closed');
    await send('回查补证夹具','llm');
    await done();
    assert.ok(calls.some(packet=>packet.messages.some(m=>m.role==='tool' && JSON.stringify(m.content).includes('已核对同框型号'))));
    const caseDetail = await value('/api/chat/'+supplierId);
    assert.equal(caseDetail.turns.length,6);
    assert.equal(caseDetail.turns[2].files[0].id,record.receipt.id);

    const forCancellation=await value(inbox,{...draft,request_id:randomUUID()});
    requested={name:'cancel_supplier_case',arguments:{case_id:forCancellation.id}};
    await send('请取消这张补拍单。业务链夹具','full');
    const cancelApproval=(await wait(route,row=>row.approvals.length || row.turns.at(-1)?.state!=='running')).approvals[0];
    assert.equal(cancelApproval?.rememberable,false);
    assert.match(cancelApproval?.preview?.target,new RegExp(forCancellation.id));
    await value(route+'/approval',{id:cancelApproval.id,allow:true});
    await done();
    assert.equal((await value(inbox+'/'+forCancellation.id)).state,'cancelled');

    const packed = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c',
      "import io,zipfile,sys; b=io.BytesIO(); z=zipfile.ZipFile(b,'w'); z.writestr('pack/label.png',sys.stdin.buffer.read()); z.writestr('fields.tsv','sku\\tA17'); z.writestr('other.bin','skip'); z.close(); sys.stdout.buffer.write(b.getvalue())"], {input:pixel});
    assert.equal(packed.status,0);
    const imported = await fetch(app.url + route + '/upload?name=sample.zip', {method:'POST', headers:{cookie},body:packed.stdout});
    assert.equal(imported.status,201);
    const batch = await imported.json();
    assert.equal(batch.members.length,2);
    assert.deepEqual(batch.skipped,['other.bin']);
    const label = batch.members[0];
    requested = {name:'run_product_audit',arguments:{id:unit.audit_unit_id}};
    await send('这个商品审核还缺什么？业务链夹具','full');
    const lookup = (await done()).turns.at(-1);
    assert.ok(lookup.steps.some((s: {kind:string;tool:string;ok:boolean}) => s.kind==='approval_decision' && s.tool==='run_product_audit' && !s.ok));
    assert.ok(!lookup.steps.some((s: {kind:string}) => s.kind==='audit_result'));

    async function invoke(name: string, args: Record<string,unknown>, attachments: string[] = []) {
      requested = {name,arguments:args};
      const requests: Record<string,string> = {
        audit_uploaded_product:'请按 '+args.rule+'@'+args.version+' 审核已上传的商品。'+(args.metadata&&Object.keys(args.metadata).length?JSON.stringify(args.metadata):''),
        open_supplier_case:'请创建供应商补证单',
        register_supplier_receipt:'请登记这份回件',
        recheck_supplier_receipt:'请用供应商回件复核',
        review_supplier_receipt:args.accept ? '请接纳回件并结单' : '不要结单，请退回重补',
        run_product_audit:'请审核这件商品',
      };
      await send((requests[name] ?? '请查询')+'。业务链夹具','full','vision',attachments);
      if (name==='review_supplier_receipt') {
        const detail=await wait(route,row=>row.approvals.length || row.turns.at(-1)?.state!=='running');
        const [approval]=detail.approvals;
        assert.equal(approval?.rememberable,false);
        assert.equal(approval?.preview?.current_state,'待复核');
        await value(route+'/approval',{id:approval.id,allow:true});
      }
      const turn = (await done()).turns.at(-1);
      assert.equal(turn.state,'completed');
      assert.ok(turn.steps.some((s: {tool:string}) => s.tool === name));
      return turn;
    }
    await invoke('find_audit_rules',{query:unit.rule_id});
    const hintLookup=await invoke('find_audit_rules',{query:unit.rule_id,requested:{
      rule:unit.rule_id,version:unit.rule_version,quote:randomUUID()}});
    const hintResult=hintLookup.steps.find((s:ChatStep)=>s.kind==='rule_lookup');
    assert.ok(hintResult?.ok,'an untrusted optional version must not disable read-only search');
    const observed=JSON.parse(hintResult.detail);
    assert.ok(observed.candidates.includes(unit.rule_id+'@'+unit.rule_version));
    assert.equal(observed.version_hint,'ignored');
    assert.ok(observed.versions.every((v:{sources:{source:string}[]})=>v.sources.every(s=>s.source!=='requested')));
    const firstRun = await invoke('audit_uploaded_product',{rule:unit.rule_id,version:unit.rule_version,
      artifact:taskDetails.version,metadata:{},files:[{id:label.id,role:'package_photos'}]}, [label.id]);
    const resultOf = (turn: any) => JSON.parse(turn.steps.find((s: {kind:string}) => s.kind==='audit_result').detail);
    const original = resultOf(firstRun);
    assert.equal(JSON.parse(firstRun.steps.find((s:ChatStep)=>s.kind==='rule_lookup').detail).version_hint,'verified');
    const firstDraft=JSON.parse(firstRun.steps.find((s:ChatStep)=>s.kind==='audit_draft').detail);
    assert.equal(firstDraft.draft_id,original.run_id);
    assert.equal(firstRun.steps.filter((s:ChatStep)=>s.kind==='audit_result').length,1);
    assert.ok(firstRun.answer.includes(original.reason));
    const writeTools = new Set(['create_audit_batch','manage_audit_batch','cancel_audit_run','save_catalog_product','retry_audit_run']);
    async function invokeNew(name: string, args: Record<string,unknown>, attachments: string[] = [], allow = true) {
      requested={ name, arguments:args };
      await send('请执行业务链夹具', 'full', 'vision', attachments);
      const detail=await wait(route, row=>row.approvals.length || row.turns.at(-1)?.state!=='running');
      if (detail.approvals.length) {
        assert.ok(writeTools.has(name));
        await value(route+'/approval',{id:detail.approvals[0].id,allow});
      }
      return (await done()).turns.at(-1);
    }
    const cardDetail = (turn: any, kind: string) => JSON.parse(turn.steps.find((step:{kind:string})=>step.kind===kind).detail);
    const summary = cardDetail(await invokeNew('get_my_workbench_summary',{}),'workbench_summary');
    assert.equal(typeof summary.counts.review,'number');
    assert.equal(typeof summary.today.pass,'number');
    requested={name:'submit_rule_feedback',arguments:{rule_id:ruleForFeedback.rule_id,rule_version:ruleForFeedback.rule_version,note:'会话反馈夹具'}};
    await send('请提交规则问题反馈。业务链夹具','full');
    let pending=await wait(route,row=>row.approvals.length || row.turns.at(-1)?.state!=='running');
    let approval=pending.approvals[0];
    assert.equal(approval?.rememberable,false);
    assert.match(approval?.preview?.target,/R001/);
    assert.equal(approval.preview.current_state,'这条反馈尚未提交');
    assert.match(approval.preview.after_state,/会话反馈夹具/);
    await value(route+'/approval',{id:approval.id,allow:false});
    await done();
    assert.equal((await value('/api/rule-feedback')).length,1);
    await send('请提交规则问题反馈。业务链夹具','full');
    pending=await wait(route,row=>row.approvals.length || row.turns.at(-1)?.state!=='running');
    approval=pending.approvals[0];
    await value(route+'/approval',{id:approval.id,allow:true});
    const submittedFeedback=cardDetail((await done()).turns.at(-1),'rule_feedback').entries[0];
    assert.equal(submittedFeedback.status,'pending');
    assert.equal((await value('/api/rule-feedback?ids='+submittedFeedback.id))[0].status,'pending');
    const adminFeedback = await call('/api/admin/rule-feedback',undefined,{cookie:admin});
    assert.equal(adminFeedback.status,200);
    assert.ok((await adminFeedback.json()).some((row:{id:string})=>row.id===submittedFeedback.id));

    const catalogCsv=await fetch(app.url+route+'/upload?name=catalog.csv',{
      method:'POST',headers:{cookie},body:'sku,product_name,rule_id\nAGENT-FIXTURE,会话导入商品,R001\n',
    });
    assert.equal(catalogCsv.status,201);
    const csvId=(await catalogCsv.json()).id;
    writeTools.add('import_catalog_products');
    const importedCatalog=cardDetail(await invokeNew('import_catalog_products',{file_id:csvId},[csvId]),'catalog_import');
    assert.equal(importedCatalog.total,1);
    assert.equal(importedCatalog.items[0].sku,'AGENT-FIXTURE');
    assert.equal((await value('/api/catalog')).some((row:{sku:string})=>row.sku==='AGENT-FIXTURE'),true);
    const listed=await invokeNew('list_supplier_cases',{state:'review'});
    assert.ok(listed.steps.some((step:{tool:string;ok:boolean})=>step.tool==='list_supplier_cases' && step.ok));
    const deniedBatch=await invokeNew('create_audit_batch',{unit_ids:[unit.audit_unit_id]},[],false);
    assert.ok(!deniedBatch.steps.some((step:{kind:string})=>step.kind==='audit_batch'));
    assert.ok(deniedBatch.steps.some((step:{kind:string;ok:boolean})=>step.kind==='approval_decision' && !step.ok));
    const emptyBatch=await invokeNew('create_audit_batch',{unit_ids:[]});
    assert.ok(!emptyBatch.steps.some((step:{kind:string})=>step.kind==='approval_wait'));
    assert.equal(original.label,'ambiguous'); // missing declared applicability fields
    const evidenceUrl = '/api/material?' + new URLSearchParams({unit:original.id,id:label.id,page:'1'});
    assert.deepEqual(Buffer.from(await (await call(evidenceUrl)).arrayBuffer()),pixel);
    assert.equal((await call(evidenceUrl,undefined,{cookie:other})).status,404);
    const ticketTurn = await invoke('open_supplier_case',{...supplierArgs,unit:original.id,material:label.id,page:1});
    const privateTicket = ticketTurn.steps.find((s:{kind:string})=>s.kind==='supplier_case').detail;
    await invoke('register_supplier_receipt',{case_id:privateTicket,file:imageFile.id},[imageFile.id]);
    const registered = await value(inbox+'/'+privateTicket);
    assert.equal(registered.state,'review');
    const privateDraft={...supplierArgs,unit:original.id,material:label.id,page:1,note:'同一页补充完整型号',
      language:'bilingual',note_source:'同一页补充完整型号',note_en:'Please show the full model on this page.',request_id:randomUUID()};
    assert.equal((await call(inbox,privateDraft)).status,409);
    const checked = resultOf(await invoke('recheck_supplier_receipt',{case_id:privateTicket}));
    assert.notEqual(checked.id,original.id);
    assert.equal((await call('/api/material?'+new URLSearchParams({unit:checked.id,id:registered.receipt.id,page:'1'}))).status,200);
    assert.equal((await call('/api/material?'+new URLSearchParams({unit:checked.id,id:label.id,page:'1'}))).status,404);
    await invoke('review_supplier_receipt',{case_id:privateTicket,accept:true,run_id:checked.run_id,note:'尝试结单'});
    assert.equal((await value(inbox+'/'+privateTicket)).state,'review');
    await invoke('review_supplier_receipt',{case_id:privateTicket,accept:false,note:'请补充商品申报字段'});
    assert.equal((await value(inbox+'/'+privateTicket)).state,'to_send');
    const amendedDraft=await value(inbox,privateDraft);
    assert.equal(amendedDraft.id,privateTicket);
    assert.match(amendedDraft.brief.letter,/同一页补充完整型号/);
    assert.match(amendedDraft.brief.letter,/Please show the full model on this page/);
    await invoke('read_audit_records',{run_id:original.run_id});
    const photoRule = loadArtifacts(artifacts).resolve('R001','3.0').entry;
    const catalogInput={sku:'CHAT-SKU',product_name:'会话上传商品',rule:photoRule.rule_id,version:photoRule.rule_version,
      review_date:'2026-12-01',metadata:{scenario:{has_outer_package:true}},files:[{id:imageFile.id,role:'package_photos'}]};
    const foreignCatalog=await invokeNew('save_catalog_product',{...catalogInput,files:[{id:randomUUID(),role:'package_photos'}]});
    assert.ok(!foreignCatalog.steps.some((step:{kind:string})=>step.kind==='catalog_product'));
    const inserted=await invokeNew('save_catalog_product',catalogInput,[imageFile.id]);
    const conversationProduct=inserted.steps.find((step:{kind:string})=>step.kind==='catalog_product').detail;
    assert.match(conversationProduct,/^product-/);
    const storedCatalog=(await value('/api/catalog')).find((row:{sku:string})=>row.sku==='CHAT-SKU');
    assert.equal(storedCatalog.task.audit_unit_id,conversationProduct);
    assert.equal((await call('/api/task?unit='+conversationProduct,undefined,{cookie:other})).status,404);
    const catalogAudit=await invoke('run_product_audit',{id:conversationProduct});
    const catalogProof=resultOf(catalogAudit);
    const {rows:[catalogRecord]}=await db.query(`SELECT trace FROM ${schema}.audit_runs WHERE run_id=$1`,[catalogProof.run_id]);
    const diagnosis=JSON.stringify({prediction:catalogProof,fallback_reason:catalogRecord?.trace?.fallback_reason,
      recent_events:catalogRecord?.trace?.events?.slice(-5)});
    assert.equal(catalogProof.label,'pass',diagnosis);
    assert.equal(catalogRecord?.trace?.fallback_used,false,diagnosis);
    assert.ok(catalogRecord?.trace?.grounding?.some((item: {supported: boolean}) => item.supported),diagnosis);
    const cardInput={unit:catalogProof.id,artifact_version:catalogProof.artifact_version,
      material:imageFile.id,page:1,issue:'blurred',note:'请补齐完整的商品型号。',
      conversation_id:route.split('/').at(-1),turn_id:catalogAudit.id,request_id:randomUUID()};
    assert.equal((await call(inbox,cardInput,{cookie:other})).status,404);
    const cardCase=await value(inbox,cardInput);
    assert.ok((await value(route)).turns.find((turn:{id:string})=>turn.id===catalogAudit.id).steps.some(
      (step:{kind:string;detail:string})=>step.kind==='supplier_case' && step.detail===cardCase.id));
    assert.equal((await value(inbox,cardInput)).id,cardCase.id);
    const updatedCatalogTurn=await invokeNew('save_catalog_product',{...catalogInput,product_id:storedCatalog.id,product_name:'更新的会话商品'},[imageFile.id]);
    assert.equal(updatedCatalogTurn.steps.find((step:{kind:string})=>step.kind==='catalog_product').detail,conversationProduct);
    await t.test('unlabelled request, discovery, unread reference rejected and recovered in Pi',async()=>{
      selectionFile=label.id;
      try {
        await send('这张外包装拍全了没有？请帮忙审一下。外包装：是。','full','vision',[label.id]);
        const turn=(await done()).turns.at(-1);
        assert.equal(turn.state,'completed',turn.error);
        assert.deepEqual(turn.steps.filter((s:ChatStep)=>s.kind==='tool_start').map((s:ChatStep)=>s.tool),
          ['find_audit_rules','audit_uploaded_product','find_audit_rules','audit_uploaded_product','commit_audit']);
        assert.equal(turn.steps.filter((s:ChatStep)=>s.kind==='rule_selection').length,1);
        assert.equal(resultOf(turn).label,'pass');
      } finally { selectionFile=''; }
    });
    await t.test('an explicit wait suspends the autonomous session until the user resumes it',async()=>{
      const old=requested;
      try {
        requested={name:'update_audit_task',arguments:{wait_for_user:true}};
        await send('业务链夹具，先暂停一下。','full');
        const waiting=await wait(route,r=>r.approvals.length||r.turns.at(-1)?.state!=='running');
        const pending=waiting.approvals[0];
        assert.equal(pending?.tool,'update_audit_task');
        assert.equal(pending.rememberable,false);
        assert.equal(waiting.turns.at(-1).state,'running');
        await value(route+'/approval',{id:pending.id,allow:true});
        const resumed=(await done()).turns.at(-1);
        assert.equal(resumed.state,'completed');
        assert.ok(resumed.steps.some((s:ChatStep)=>s.kind==='approval_decision'&&s.ok));
        assert.ok(!resumed.steps.some((s:ChatStep)=>s.kind==='audit_result'));
      } finally { requested=old; }
    });
    await t.test('steering cancels an outstanding approval and delivers only the new session attachment',async()=>{
      const temp=await value('/api/chat',{mode:'manual',model:'vision'});
      const path='/api/chat/'+temp.id;
      const body={turn_id:randomUUID(),prompt:'读取夹具',mode:'manual',model:'vision',files:[fileId]};
      assert.ok(!(await call(path+'/send',body)).ok);
      const turn=await send('查找夹具','manual');
      const waiting=await wait(route,r=>r.approvals.length===1);
      const change={target:turn.id,turn_id:randomUUID(),files:[batch.members[1].id],prompt:'改成只讨论，不要提交。'};
      assert.equal((await call(route+'/steer',change,{cookie:other})).status,404);
      await value(route+'/steer',change);
      const updated=(await done()).turns.at(-1);
      assert.equal(updated.id,turn.id);
      assert.ok(updated.files.some((f:{id:string})=>f.id===batch.members[1].id));
      assert.ok(updated.prompt.endsWith(change.prompt));
      assert.ok(updated.steps.some((step:ChatStep)=>step.kind==='approval_decision' && step.cancelled));
      assert.ok(JSON.stringify(calls.at(-1)?.messages.at(-1)).includes(change.prompt));
      assert.ok(!(await call(route+'/approval',{id:waiting.approvals[0].id,allow:true})).ok);
    });
    await t.test('45 natural requests reach Pi unchanged without pre-routing or an extra classifier',async()=>{
      // The gateway deliberately chooses a direct reply. This checks delivery and
      // termination, not the language model's ability to understand the examples.
      for (const group of [questions,colloquial,incomplete,followups]) {
        const fresh=await value('/api/chat',{mode:'full',model:'vision'});
        const path='/api/chat/'+fresh.id;
        let previous:string|undefined;
        for (const prompt of group) {
          const before=calls.length;
          const sent=await value(path+'/send',{turn_id:randomUUID(),prompt,mode:'full',model:'vision',files:[]});
          const detail=await wait(path,v=>v.turns.at(-1)?.state!=='running');
          const latest=detail.turns.at(-1);
          assert.equal(latest.id,sent.id);
          assert.equal(latest.state,'completed',latest.error);
          assert.equal(calls.length-before,1,prompt);
          const messages=calls.at(-1)!.messages;
          assert.deepEqual(messageTexts(messages.at(-1) as FixtureMessage),[prompt]);
          if (previous) assert.ok(messages.some(m=>m.role==='user' && messageTexts(m as FixtureMessage).join('')===previous));
          assert.equal(latest.steps.filter((s:ChatStep)=>s.kind==='tool_start' || s.kind==='audit_result').length,0);
          assert.equal(detail.approvals.length,0);
          previous=prompt;
        }
      }
    });
    const photoPolicy = {version:photoRule.artifact_version};
    const audited = resultOf(await invoke('audit_uploaded_product',{rule:photoRule.rule_id,version:photoRule.rule_version,
      artifact:photoPolicy.version,metadata:{scenario:{has_outer_package:true}},files:[{id:label.id,role:'package_photos'}]},[label.id]));
    assert.equal(audited.label,'pass',JSON.stringify(audited));
    assert.equal(audited.evidence[0].material_id,label.id);
    const opened = await invoke('open_supplier_case',{...supplierArgs,unit:audited.id,artifact_version:photoPolicy.version,material:label.id,page:1});
    const newCase = opened.steps.find((s:{kind:string})=>s.kind==='supplier_case').detail;
    await invoke('register_supplier_receipt',{case_id:newCase,file:imageFile.id},[imageFile.id]);
    const latest = resultOf(await invoke('recheck_supplier_receipt',{case_id:newCase}));
    assert.equal(latest.label,'pass',JSON.stringify(latest));
    assert.notEqual(latest.evidence[0].material_id,label.id);
    await invoke('review_supplier_receipt',{case_id:newCase,accept:true,run_id:latest.run_id,note:'已确认回件证据'});
    const closed = await value(inbox+'/'+newCase);
    assert.equal(closed.state,'closed');
    assert.equal(closed.recheck_run_id,latest.run_id);

    // Two requests start from the same product snapshot. A stale review must not replace the accepted page.
    const multiProduct = (await value('/api/catalog',{rows:[{audit_unit_id:'',sku:'MULTI-01',product_name:'双页补拍',rule_id:'R001'}]}))
      .find((row:{sku:string})=>row.sku==='MULTI-01');
    assert.ok(multiProduct);
    async function productFile(name:string) {
      const response = await fetch(app!.url+'/api/catalog/'+multiProduct.id+'/upload?name='+name,{method:'POST',headers:{cookie},body:pixel});
      assert.equal(response.status,201);
      return (await response.json()).files[0];
    }
    const [oldA,oldB] = await Promise.all([productFile('old-a.png'),productFile('old-b.png')]);
    const productId = 'product-'+multiProduct.id;
    await value('/api/catalog/'+multiProduct.id,{rule:photoRule.rule_id,version:photoRule.rule_version,review_date:'2026-11-30',
      metadata:{scenario:{has_outer_package:true}},materials:[{id:oldA.id,role:'package_photos'},{id:oldB.id,role:'package_photos'}]},'PATCH');
    const submission = {audit_unit_id:productId,run_id:randomUUID()};
    const [submitted,replayed] = await Promise.all([value('/api/runs',submission),value('/api/runs',submission)]);
    assert.equal(submitted.run_id,replayed.run_id);
    const originalRun = await value('/api/runs/'+submission.run_id);
    assert.equal(originalRun.state,'completed');
    assert.equal((await call('/api/runs',{...submission,audit_unit_id:unit.audit_unit_id})).status,409);
    const startCase = (material:string) => value(inbox,{...supplierArgs,unit:productId,artifact_version:photoPolicy.version,material,request_id:randomUUID()});
    const [firstCase,secondCase] = await Promise.all([startCase(oldA.id),startCase(oldB.id)]);
    const uploadNew = async (id:string) => {
      const response = await fetch(app!.url+inbox+'/'+id+'/receipt?name=supplier.png&revision=1',{method:'POST',headers:{cookie},body:pixel});
      assert.equal(response.status,200);
      return response.json();
    };
    const a = await uploadNew(firstCase.id);
    const b = await uploadNew(secondCase.id);
    const reviewPath = (id:string) => inbox+'/'+id+'/review?revision=2';
    receiptEvidenceId = b.receipt.id;
    await db.query(`UPDATE ${schema}.o2_supplier_cases SET recheck_host=$1,recheck_pid=$2,recheck_until=now()+interval '1 minute' WHERE id=$3`,
      [workerHost,stoppedPid,b.id]);
    const recovering=new ChatStore();
    try { await recovering.recoverLocal(); } finally { await recovering.close(); }
    const interrupted = await value(inbox+'/'+b.id);
    assert.equal(interrupted.rechecking,false);
    assert.match(interrupted.recheck_error,/复核已中断/);
    assert.equal(interrupted.receipt.id,b.receipt.id);
    const stale = await value(inbox+'/'+b.id+'/recheck?revision=2',{});
    receiptEvidenceId = a.receipt.id;
    const left = await value(inbox+'/'+a.id+'/recheck?revision=2',{});
    assert.equal((await value(reviewPath(a.id),{accept:true,note:'第一页已补齐',run_id:left.run_id})).state,'closed');
    assert.equal((await call(reviewPath(b.id),{accept:true,note:'第二页已补齐',run_id:stale.run_id})).status,409);
    receiptEvidenceId = b.receipt.id;
    const response = await call(inbox+'/'+b.id+'/recheck?revision=2&background=1',{});
    assert.equal(response.status,202);
    const ready = await wait(inbox+'/'+b.id,row=>!row.rechecking && row.recheck_run_id!==stale.run_id);
    const right = await value('/api/runs/'+ready.recheck_run_id);
    assert.deepEqual(right.materials.map((x:{material_id:string})=>x.material_id),[a.receipt.id,b.receipt.id]);
    assert.equal((await value(reviewPath(b.id),{accept:true,note:'第二页已补齐',run_id:right.run_id})).state,'closed');
    const originalRecord = await value('/api/runs/'+originalRun.run_id);
    assert.deepEqual(originalRecord.materials.map((x:{material_id:string})=>x.material_id),[oldA.id,oldB.id]);
    const currentProduct = await value('/api/task?unit='+productId);
    assert.deepEqual(currentProduct.materials.map((x:{material_id:string})=>x.material_id),[a.receipt.id,b.receipt.id]);
    const catalog = await value('/api/catalog');
    assert.equal(catalog.find((row:{id:string})=>row.id===multiProduct.id).task.last_run_id,right.run_id);
    receiptEvidenceId = undefined;

    const adminValue = async (path:string,data?:unknown,method?:string) => {
      const response = await call('/api/admin'+path.slice('/api'.length),data,{cookie:admin},method);
      assert.ok(response.ok,`${path}: ${await response.clone().text()}`);
      return response.json();
    };
    const ruleBefore = loadArtifacts(artifacts).resolve(photoRule.rule_id,photoRule.rule_version).policy.rule;
    const storedUnit = (await readFile(input,'utf8')).split(/\r?\n/).filter(Boolean)
      .map(line=>JSON.parse(line) as Task).find(row=>row.audit_unit_id===unit.audit_unit_id)!;
    const sourceMaterial = storedUnit.materials[0];
    const interruptedId = randomUUID();
    const previous = new PgRuns();
    try {
      assert.equal(await previous.start(interruptedId,storedUnit,'~employee~'+identity.username,taskDetails.version,undefined,false,1),true);
    } finally { await previous.close(); }
    const interruptedAudit = await value('/api/runs/'+interruptedId);
    assert.equal(interruptedAudit.prediction.error_code,'audit_interrupted');
    assert.equal(interruptedAudit.can_retry,true);
    const resumed = await value('/api/runs/'+interruptedId+'/retry',{});
    assert.equal(resumed.state,'completed');
    assert.notEqual(resumed.run_id,interruptedId);
    assert.equal(resumed.prediction.artifact_version,taskDetails.version);
    assert.equal((await value('/api/runs/'+interruptedId+'/retry',{})).run_id,resumed.run_id);

    const validation = {...storedUnit,rule_id:photoRule.rule_id,rule_version:photoRule.rule_version,metadata:{scenario:{has_outer_package:true}},
      materials:[{...sourceMaterial,role:'package_photos'}]};
    await adminValue('/api/releases/validation-set',{inputs:jsonl([validation]),assets:[{path:sourceMaterial.relative_path,
      data:(await readFile(join(dirname(input),sourceMaterial.relative_path))).toString('base64')}]});
    const draftRule = await adminValue('/api/drafts',{rule_code:photoRule.rule_id,title:ruleBefore.title+'（复核版）',
      body:ruleBefore.rule_text+'\n请确认包装主面全部边界都在同一张照片内。',status:'review'});
    const revised = await adminValue('/api/releases/draft-candidate',{id:draftRule.id,revision:draftRule.revision});
    const check = await adminValue('/api/releases/check',{id:revised.id,scope:'focused'});
    let published;
    for (let i=0;i<100;i++) {
      const state = await adminValue('/api/releases');
      if (state.job?.id===check.id && state.job.state!=='running') {published=state;break;}
      await delay(60);
    }
    assert.ok(published?.candidates.find((row:{id:string})=>row.id===revised.id)?.check?.eligible,JSON.stringify(published?.job));
    await adminValue('/api/releases/active',{id:revised.id},'PATCH');
    assert.notEqual((await value('/api/task?unit='+productId)).version,photoPolicy.version);
    const ordinary = await value('/api/runs',{audit_unit_id:productId,run_id:randomUUID()});
    assert.notEqual(ordinary.prediction.artifact_version,photoPolicy.version);
    assert.deepEqual(ordinary.materials.map((x:{material_id:string})=>x.material_id),[a.receipt.id,b.receipt.id]);
    assert.equal((await value('/api/runs/'+right.run_id)).prediction.artifact_version,photoPolicy.version);
    const queued = await value('/api/audit-batches',{units:[productId]});
    const batchResult = await wait('/api/audit-batches/'+queued.id,row=>['completed','error'].includes(row.items[0]?.state));
    assert.equal(batchResult.items[0].state,'completed');
    assert.equal(batchResult.items[0].prediction.artifact_version,ordinary.prediction.artifact_version);
    const dialogueAudit = resultOf(await invoke('run_product_audit',{id:productId}));
    assert.equal((await value('/api/runs/'+dialogueAudit.run_id)).prediction.artifact_version,ordinary.prediction.artifact_version);
    const unreadableBatch=await invokeNew('read_audit_batch',{batch_id:randomUUID()});
    assert.ok(!unreadableBatch.steps.some((step:{kind:string})=>step.kind==='audit_batch'));
    holdVisual=true;
    const batchByTool=await invokeNew('create_audit_batch',{unit_ids:[productId]});
    const createdId=batchByTool.steps.find((step:{kind:string})=>step.kind==='audit_batch').detail;
    assert.equal((await call('/api/audit-batches/'+createdId,undefined,{cookie:other})).status,404);
    const summaryByTool=await invokeNew('read_audit_batch',{});
    assert.equal(summaryByTool.steps.find((step:{kind:string})=>step.kind==='audit_batch').detail,createdId);
    const cancelledBatch=await invokeNew('manage_audit_batch',{batch_id:createdId,action:'cancel'});
    assert.ok(cancelledBatch.steps.some((step:{kind:string;ok:boolean})=>step.kind==='approval_decision' && step.ok));
    assert.ok((await value('/api/audit-batches/'+createdId)).cancelled_at);
    holdVisual=false;
    const retryByTool=await invokeNew('manage_audit_batch',{batch_id:createdId,action:'retry'});
    const retryId=retryByTool.steps.find((step:{kind:string})=>step.kind==='audit_batch').detail;
    assert.notEqual(retryId,createdId);
    await wait('/api/audit-batches/'+retryId,row=>row.items[0]?.state==='completed');
    holdVisual=true;
    const runId=randomUUID();
    const pendingRun=value('/api/runs',{audit_unit_id:productId,run_id:runId});
    await wait('/api/runs?state=running',rows=>rows.some((row:{run_id:string})=>row.run_id===runId));
    const cancelledRun=await invokeNew('cancel_audit_run',{run_id:runId});
    assert.ok(cancelledRun.steps.some((step:{tool:string;ok:boolean})=>step.tool==='cancel_audit_run' && step.ok));
    assert.equal((await pendingRun).prediction.error_code,'cancelled');
    holdVisual=false;
    const retriedRun=resultOf(await invokeNew('retry_audit_run',{run_id:runId}));
    assert.notEqual(retriedRun.run_id,runId);
    assert.equal(retriedRun.label,'pass');
    assert.equal((await value('/api/runs/'+runId)).prediction.error_code,'cancelled');
    const ownFinished=await invokeNew('cancel_audit_run',{run_id:submission.run_id});
    assert.ok(ownFinished.steps.some((step:{tool:string;ok:boolean})=>step.tool==='cancel_audit_run' && !step.ok));
    const newCatalogFile = await productFile('corrected-original.png');
    const updatedMaterials={rule:photoRule.rule_id,version:photoRule.rule_version,review_date:'2026-11-30',
      metadata:{scenario:{has_outer_package:true},material_context:{[newCatalogFile.id]:{is_standard_front_view:true}},
        opening_cut_lines:[{material_id:newCatalogFile.id,page_index:1,p1:[.25,0],p2:[.25,1]}]},
      materials:[{id:newCatalogFile.id,role:'package_photos'}]};
    const staleCatalogSave = await fetch(app.url+'/api/catalog/'+multiProduct.id,{method:'PATCH',
      headers:{cookie,'content-type':'application/json'},body:JSON.stringify({...updatedMaterials,revision:multiProduct.revision})});
    assert.equal(staleCatalogSave.status,409);
    assert.equal((await staleCatalogSave.json()).code,'revision_conflict');
    const currentCatalog=(await value('/api/catalog')).find((row:{id:string})=>row.id===multiProduct.id);
    assert.ok(currentCatalog.revision);
    await value('/api/catalog/'+multiProduct.id,{...updatedMaterials,revision:currentCatalog.revision},'PATCH');
    assert.deepEqual((await value('/api/task?unit='+productId)).materials.map((x:{material_id:string})=>x.material_id),[newCatalogFile.id]);
    const savedDeclaration=(await value('/api/catalog')).find((row:{id:string})=>row.id===multiProduct.id).declaration;
    assert.equal(savedDeclaration.material_context[newCatalogFile.id].is_standard_front_view,true);
    assert.deepEqual(savedDeclaration.opening_cut_lines[0].p2,[.25,1]);
    const updated = await value('/api/runs',{audit_unit_id:productId,run_id:randomUUID()});
    assert.deepEqual(updated.materials.map((x:{material_id:string})=>x.material_id),[newCatalogFile.id]);

    const uploadLong = await fetch(app.url+route+'/upload?name=two-parts.txt',{method:'POST',headers:{cookie},
      body:'x'.repeat(6000)+'fixture private material'});
    assert.equal(uploadLong.status,201);
    longRead=(await uploadLong.json()).id;
    await send('连续读取夹具','llm','rule',[longRead!]);
    const readTurn = (await done()).turns.at(-1);
    assert.equal(readTurn.steps.filter((step:{kind:string;tool?:string})=>step.kind==='tool_start' && step.tool==='read_chat_attachment').length,2);
    assert.equal(readTurn.steps.some((step:{kind:string})=>step.kind==='approval_wait'),false);
    await send('连续读取夹具，先问我','full','rule',[longRead!]);
    const readApproval=await wait(route,result=>result.approvals.length===1);
    await value(route+'/approval',{id:readApproval.approvals[0].id,allow:true});
    const confirmedRead=(await done()).turns.at(-1);
    assert.equal(confirmedRead.steps.filter((step:{kind:string})=>step.kind==='approval_wait').length,1);
    assert.equal(confirmedRead.answer,'已读取夹具材料');
    await send('连续读取夹具，但不要读取附件','full','rule',[longRead!]);
    await done();
    assert.match(JSON.stringify(calls.at(-1)?.messages.at(-1)),/按你的要求/);
    assert.doesNotMatch(JSON.stringify(calls.at(-1)?.messages.at(-1)),/fixture private material/);
    longRead=undefined;
    const executable = await fetch(app.url + route + '/upload?name=installer.exe',
      { method:'POST', headers:{cookie}, body:'format validation fixture' });
    assert.equal(executable.status,415);
    assert.match((await executable.json()).message,/可执行文件/);
    await send('解释目前的进度', 'dialogue', 'rule', [label.id]);
    const dialogue = (await done()).turns.at(-1);
    assert.equal(dialogue.state,'completed');
    assert.equal(dialogue.mode,'dialogue');
    assert.ok(dialogue.steps.every((step: {kind:string}) => step.kind !== 'tool_start'));
    const packet = calls.at(-1) as { tools?: unknown[]; messages: unknown[] };
    assert.equal(packet.tools?.length ?? 0, 0);
    assert.ok(!JSON.stringify(packet.messages.at(-1)).includes(label.id));
    const permitted = await value(approvalPath, { id: randomUUID(), unit: unit.audit_unit_id, decision: 'allowed' });
    const auditedAfterApproval = await value('/api/runs', { run_id: permitted.id, audit_unit_id: unit.audit_unit_id, confirmed: true });
    assert.equal(auditedAfterApproval.prediction.execution_status, 'completed');
    assert.equal(auditedAfterApproval.approval.id, permitted.id);
    const productRow = (await value('/api/tasks')).find((t:any)=>t.audit_unit_id === unit.audit_unit_id);
    assert.equal(productRow.workflow_status,'done');
    assert.equal(productRow.last_verdict,auditedAfterApproval.prediction.label);
    const persisted = await value('/api/runs/' + permitted.id);
    assert.deepEqual(persisted.approval, auditedAfterApproval.approval);
    assert.equal((await call('/api/runs/' + permitted.id, undefined, { cookie: other })).status, 404);
  } finally {
    if (app) { app.close(); await app.closed; }
    fixture.closeAllConnections();
    fixture.close();
    if (oldOptions === undefined) delete process.env.PGOPTIONS;
    else process.env.PGOPTIONS = oldOptions;
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
    await rm(root, { recursive: true, force: true });
  }
});
