import assert from 'node:assert/strict';
import { randomUUID, scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import { config } from '../src/config.ts';
import { ChatStore } from '../src/chat-store.ts';
import { PgRuns } from '../src/store.ts';
import { startWorkbench } from '../src/workbench.ts';
import { authPayload, testCaptcha } from './auth-fixture.ts';

test('employee conversations preserve history, branches, private uploads, and enforce every tool mode', {
  skip: process.env.AUDIT_CHAT_ACCEPTANCE !== '1', timeout: 60000,
}, async () => {
  const cfg = config();
  const root = await mkdtemp(join(tmpdir(), 'o2-chat-test-'));
  const schema = 'o2_chat_' + randomUUID().replaceAll('-', '');
  const db = new Pool();
  const oldOptions = process.env.PGOPTIONS;
  const calls: { model: string; messages: { role: string; content: unknown }[] }[] = [];
  let fileId = '';
  const fixture = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    calls.push(payload);
    const last = payload.messages.at(-1);
    const foundTool = last?.role === 'tool';
    const local = JSON.stringify(last?.content).includes('查找夹具');
    const needsTool = local || JSON.stringify(last?.content).includes('读取夹具');
    const delta = needsTool && !foundTool
      ? { tool_calls: [{ index: 0, id: 'tool_fixture', type: 'function', function: {
        name: local ? 'find_audit_units' : 'read_chat_attachment',
        arguments: JSON.stringify(local ? { query: '' } : { id: fileId }),
      } }] }
      : { content: foundTool && JSON.stringify(last?.content).includes('fixture private material') ? '已读取夹具材料' : '对话夹具回复' };
    const common = { id: 'chat-fixture', object: 'chat.completion.chunk', created: 1, model: payload.model };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: { role: 'assistant', ...delta },
      finish_reason: 'tool_calls' in delta ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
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
    const boot = () => startWorkbench(cfg, { port: 0, captchaCode: testCaptcha });
    app = await boot();
    async function signIn(account: typeof identity, register = false) {
      const route = register ? '/api/auth/register' : '/api/auth/login';
      const response = await fetch(app!.url + route, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(await authPayload(app!.url, route, account)) });
      assert.equal(response.status, register ? 201 : 200);
      return response.headers.getSetCookie()[0].split(';', 1)[0];
    }
    let cookie = await signIn(identity, true);
    const other = await signIn(legacyEmployee);
    const legacyLogin = await fetch(app.url + '/api/admin/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: identity.username, password: legacyAdminPassword }) });
    assert.equal(legacyLogin.status, 200);
    const admin = legacyLogin.headers.getSetCookie()[0].split(';', 1)[0];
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
    assert.equal((await call('/api/chat/' + legacyChatId, undefined, { cookie: other })).status, 200);
    assert.equal((await call('/api/chat/' + legacyChatId)).status, 404);
    assert.equal((await call('/api/runs/' + legacyAdminRun)).status, 404);
    const adminHistory = await call('/api/admin/runs?mine=1', undefined, { cookie: admin });
    assert.equal(adminHistory.status, 200);
    assert.equal((await adminHistory.json())[0].run_id, legacyAdminRun);
    assert.equal(await readFile(ownerPath, 'utf8'), ownerRecord);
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
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP9sAAAAASUVORK5CYII=', 'base64');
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
    await send('读取夹具', 'full', 'vision', [fileId, imageFile.id]);
    const first = (await done()).turns[0];
    assert.equal(first.answer, '已读取夹具材料');
    assert.ok(first.steps.some((entry: {tool: string}) => entry.tool === 'read_chat_attachment'));
    assert.ok(calls.some((packet) => JSON.stringify(packet.messages).includes('fixture private material')));

    await send('读取夹具，请确认', 'llm', 'rule', [fileId]);
    const waiting = await wait(route, (result) => result.approvals.length === 1);
    assert.equal(waiting.approvals[0].tool, '读取会话附件');
    assert.equal(calls.at(-1)?.model, cfg.chatModels.rule);
    assert.ok(JSON.stringify(calls.at(-1)?.messages).includes('已读取夹具材料'));
    assert.equal((await call(route + '/approval', { id: waiting.approvals[0].id, allow: true }, { cookie: other })).status, 404);
    await value(route + '/approval', { id: waiting.approvals[0].id, allow: false });
    assert.equal((await done()).turns[1].answer, '对话夹具回复');
    assert.ok(!JSON.stringify(calls.at(-1)?.messages.at(-1)).includes('fixture private material'));

    await send('查找夹具', 'manual');
    const manual = await wait(route, (result) => result.approvals.length === 1);
    assert.equal(manual.approvals[0].tool, '查找审核单元');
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
    assert.equal((await value(branchRoute)).session.title, '保留第一轮');
    assert.equal((await value(branchRoute)).turns[0].answer, '已读取夹具材料');
    assert.ok((await value(branchRoute)).turns[0].files.some(({ id }: { id: string }) => id === imageFile.id));
    const list = await value('/api/chat');
    assert.equal(list.find(({ id }: { id: string }) => id === branch.id).archived_at, archived.archived_at);
    const restored = await value(organize, { archived: false }, 'PATCH');
    assert.equal(restored.archived_at, null);
    assert.equal(restored.pinned_at, pinned.pinned_at);
    assert.equal((await value(organize, { pinned: false }, 'PATCH')).pinned_at, null);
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
