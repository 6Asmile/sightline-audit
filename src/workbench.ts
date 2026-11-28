import { supplierBrief } from './supplier.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { open, readFile } from 'node:fs/promises';
import { AuditError, projectDir, type Config } from './config.ts';
import { loadArtifacts } from './artifacts.ts';
import { auditInputs } from './operations.ts';
import { auditUnit, readImage } from './audit.ts';
import { analyze } from './sessions.ts';
import { PgRuns, type RuleDraft } from './store.ts';
import { Telemetry } from './telemetry.ts';
import type { RunEvent } from './runtime.ts';
import { WorkbenchSettings } from './settings.ts';
import { WorkbenchAuth, registrationPassword } from './auth.ts';
import { RecoveryCodes, smtpMailer, type AuthMailer } from './auth-mail.ts';
import { EmployeeChat } from './chat.ts';
import { CompetitionWorkflow } from './workflow.ts';
import { Releases } from './releases.ts';
import { reviewChecks } from './review-checks.ts';
import { chatMaterials, type Selection } from './chat-materials.ts';
import type { SupplierCase } from './chat-store.ts';
import { renderChatPage } from './chat-intake.ts';
import { jsonl, type Material, type Task } from './protocol.ts';

type WebOptions = { input?: string; artifacts?: string; signal?: AbortSignal; port?: number; settingsFile?: string;
  captchaCode?: () => string; authMailer?: AuthMailer };
const runtimeActions: Partial<Record<RunEvent['type'], readonly [string, string]>> = {
  model_start: ['model.start', '开始调用模型'],
  model_end: ['model.end', '模型请求结束'],
  tool_start: ['ocr.start', '提交 OCR 取证'],
  tool_end: ['ocr.end', 'OCR 取证结束'],
  failure: ['agent.failure', 'Agent 运行失败'],
};

async function requestBody(request: IncomingMessage, maxBytes = 128 * 1024) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new AuditError('bad_request', '请求必须使用 JSON');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) throw new AuditError('bad_request', '请求内容过大');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('object required');
    return value as Record<string, unknown>;
  } catch {
    throw new AuditError('bad_request', '请求 JSON 对象无效');
  }
}

function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const operatorSections = new Set(['status', 'settings', 'releases', 'workflow', 'predictions', 'drafts', 'metrics', 'logs', 'traces', 'rules', 'preflight', 'employees']);

function draftInput(payload: Record<string, unknown>): RuleDraft {
  const title = typeof payload.title === 'string' ? payload.title.trim() : '';
  const ruleCode = typeof payload.rule_code === 'string' ? payload.rule_code.trim().toUpperCase() : '';
  const body = typeof payload.body === 'string' ? payload.body.trim() : '';
  if (!title || title.length > 100 || !/^[A-Z][A-Z0-9-]{0,31}$/.test(ruleCode) || !body || body.length > 20000 ||
      (payload.status !== 'draft' && payload.status !== 'review')) {
    throw new AuditError('bad_request', '请填写有效的规则编号、标题、正文和状态');
  }
  return { title, rule_code: ruleCode, body, status: payload.status };
}

function revision(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2147483647) {
    throw new AuditError('bad_request', '规则草稿版本无效');
  }
  return value;
}

export async function startWorkbench(cfg: Config, options: WebOptions = {}) {
  let liveConfig = cfg;
  if (Boolean(options.input) !== Boolean(options.artifacts)) throw new AuditError('input_not_configured', '请同时传入 --input 和 --artifacts');
  const inputRoot = options.input ? dirname(options.input) : undefined;
  const tasks = new Map(options.input ? auditInputs(cfg, options.input).map((row) => [row[0].audit_unit_id, row]) : []);
  const chat = new EmployeeChat();
  const chatUnits = [...tasks.values()].map(([{ audit_unit_id, rule_id, rule_version }]) => ({ audit_unit_id, rule_id, rule_version }));
  const artifacts = options.artifacts ? loadArtifacts(options.artifacts) : undefined;
  const telemetry = new Telemetry(cfg.data);
  const store = new PgRuns(() => telemetry.record({ level: 'warn', action: 'postgres.disconnect', message: 'PostgreSQL 连接中断', code: 'postgres_unavailable' }));
  const workflow = new CompetitionWorkflow(cfg, store, telemetry);
  const releases = options.input && options.artifacts && artifacts
    ? new Releases(cfg, options.input, options.artifacts, artifacts, [...tasks.values()], store, telemetry) : undefined;
  const activeArtifacts = (artifactVersion?: string) => releases?.current(artifactVersion) ?? Promise.resolve(artifacts);
  async function resolveTask(id: string, owner: string) {
    const saved = await store.chatTask(id, owner);
    const task = saved?.task ?? tasks.get(id)?.[0];
    if (!task) throw new AuditError('task_missing', '找不到这份审核材料。');
    return { task, artifact: saved?.artifact };
  }
  async function sourceImage(owner: string, material: Material) {
    if (material.relative_path === 'chat:' + material.material_id) {
      const file = await chat.file(owner, material.material_id);
      return renderChatPage(file.bytes, file.media_type, material.page_index);
    }
    if (!inputRoot) throw new AuditError('task_missing', '源材料未加载。');
    return readImage(inputRoot, material);
  }
  async function runPrivate(runtime: Config, owner: string, task: Task, artifact: string, signal?: AbortSignal, receipt?: { id: string; revision: number }) {
    const snapshot = await activeArtifacts(artifact);
    if (!snapshot || snapshot.resolve(task.rule_id, task.rule_version).entry.artifact_version !== artifact)
      throw new AuditError('revision_conflict', '未找到审核所需的冻结版本。');
    const runId = randomUUID();
    task = { ...task, audit_unit_id: 'chat-' + runId };
    await store.start(runId, task, owner, artifact, receipt);
    const result = await auditUnit(runtime, task, true, inputRoot ?? '', snapshot, signal,
      { traceId: runId, onEvent: () => {}, image: m => sourceImage(owner, m) });
    await store.finish(runId, result);
    return { run_id: runId, ...result.prediction };
  }
  async function projectRules(query: string) {
    const snapshot = await activeArtifacts();
    if (!snapshot) return [];
    const match = query.normalize('NFKC').trim().toLowerCase().split(/\s+/).filter(Boolean);
    return snapshot.entries.flatMap(entry => {
      const {policy} = snapshot.resolve(entry.rule_id, entry.rule_version);
      const source = policy.rule;
      const key = entry.rule_id + '@' + entry.rule_version;
      const searchable = [key, source.title, source.rule_text, ...(source.required_metadata ?? [])].join(' ').normalize('NFKC').toLowerCase();
      return match.every(term => searchable.includes(term)) ? [{ entry, policy }] : [];
    });
  }
  const chatTools = {
    async rules(query: string) {
      const exact = query.trim().toUpperCase();
      return (await projectRules(query)).map(({entry, policy}) => ({
        rule: entry.rule_id, version: entry.rule_version, artifact: entry.artifact_version, title: policy.rule.title,
        ...(exact === entry.rule_id || exact === entry.rule_id + '@' + entry.rule_version ? {
          text: policy.rule.rule_text, required_metadata: policy.rule.required_metadata, material_roles: policy.rule.material_role_candidates,
          checks: (policy.review ?? []).map(check => reviewChecks[check].instruction),
        } : {}),
      }));
    },
    async uploaded(runtime: Config, owner: string, rule: string, version: string, artifact: string, metadata: Record<string, unknown>,
      selections: Selection[], signal?: AbortSignal) {
      const snapshot = await activeArtifacts();
      if (!snapshot || snapshot.resolve(rule, version).entry.artifact_version !== artifact)
        throw new AuditError('revision_conflict', '规则版本已更新，请重新从项目记忆匹配生效规则。');
      const materials = await chatMaterials(selections, id => chat.file(owner, id));
      return runPrivate(runtime, owner, { audit_unit_id: '', sample_id: randomUUID(), rule_id: rule,
        rule_version: version, review_date: new Date().toISOString().slice(0, 10), metadata, materials }, artifact, signal);
    },
    async recheck(runtime: Config, owner: string, row: SupplierCase, page?: number, declaration?: Record<string, unknown>, signal?: AbortSignal) {
      if (row.state !== 'review' || !row.receipt) throw new AuditError('revision_conflict', '请先登记待复核的回件。');
      const { task } = await resolveTask(row.brief.unit, owner);
      const matches = (m: Material) => m.material_id === row.brief.material && m.page_index === row.brief.page;
      const original = task.materials.find(matches);
      if (!original) throw new AuditError('task_missing', '找不到补件针对的原页。');
      const replacement = await chatMaterials([{ id: row.receipt.id, role: original.role, page }], id => chat.file(owner, id));
      const materials = task.materials.flatMap(m => matches(m) ? replacement : [m]);
      if (materials.length > 12) throw new AuditError('bad_request', '新材料合计超过 12 页，请指定回件页码。');
      const metadata = { ...task.metadata, ...declaration };
      const context = metadata.material_context as Record<string, unknown> | undefined;
      if (context && !materials.some(m => m.material_id === original.material_id)) {
        const updated = { ...context }; delete updated[original.material_id]; metadata.material_context = updated;
      }
      return runPrivate(runtime, owner, { ...task, metadata, materials }, row.brief.artifact, signal, { id: row.id, revision: row.revision });
    },
    async verifiedReceipt(owner: string, id: string, row: SupplierCase) {
      const run = await store.get(id, owner);
      const link = run?.chat_task?.receipt;
      const p = run?.prediction as import('./protocol.ts').Prediction | undefined;
      return link?.id === row.id && link?.revision === row.revision && p?.execution_status === 'completed' &&
        p.label === 'pass' && p.applicability === 'applicable' && p.evidence.some(e => e.material_id === row.receipt?.id);
    },
    async records(owner: string, id?: string) {
      if (!id) return (await store.history(undefined, '', owner)).slice(0, 30);
      const record = await store.get(id, owner);
      if (!record) throw new AuditError('task_missing', '未找到这条审核记录。');
      return { state: record.state, prediction: record.prediction };
    },
    units: chatUnits,
    async rule(id: string, owner: string) {
      const {task: unit, artifact} = await resolveTask(id, owner);
      const snapshot = await activeArtifacts(artifact);
      if (!unit || !snapshot) throw new AuditError('task_missing', '该审核单元或产物未加载。');
      const { entry, policy } = snapshot.resolve(unit.rule_id, unit.rule_version);
      return { title: policy.rule.title, rule: policy.rule.rule_text, artifact_version: entry.artifact_version,
        materials: unit.materials.map(({material_id,page_index,role}) => ({material_id,page_index,role})) };
    },
    async brief(args: Record<string, unknown>, owner: string) {
      const {task: unit} = await resolveTask(String(args.unit), owner);
      return supplierBrief(unit, await this.rule(unit.audit_unit_id, owner), args);
    },
    async audit(runtime: Config, actor: string, id: string, signal?: AbortSignal) {
      const saved = await store.chatTask(id, actor);
      if (saved) return runPrivate(runtime, actor, saved.task, saved.artifact, signal);
      const unit = tasks.get(id);
      const snapshot = await activeArtifacts();
      if (!unit || !inputRoot || !snapshot) throw new AuditError('task_missing', '该审核单元或产物未加载。');
      const runId = randomUUID();
      await store.start(runId, unit[0], actor);
      const result = await auditUnit(runtime, ...unit, inputRoot, snapshot, signal, { traceId: runId, onEvent: () => {} });
      await store.finish(runId, result);
      telemetry.record({ level: result.prediction.execution_status === 'error' ? 'error' : 'info', action: 'audit.finish',
        message: '会话审核已结束', trace_id: runId, unit_id: id, duration_ms: result.prediction.latency_ms,
        state: result.prediction.execution_status, code: result.prediction.error_code });
      return { run_id: runId, ...result.prediction };
    },
  };
  const settings = new WorkbenchSettings(options.settingsFile ?? join(projectDir, '.env'));
  const entry = ['index.html', 'text/html; charset=utf-8'];
  const files = new Map([
    ['/', entry],
    ['/product', ['product.html', 'text/html; charset=utf-8']],
    ['/admin/product', ['product.html', 'text/html; charset=utf-8']],
    ['/product.css', ['product.css', 'text/css; charset=utf-8']],
    ['/product.js', ['product.js', 'text/javascript; charset=utf-8']],
    ['/order-packing.jpg', ['order-packing.jpg', 'image/jpeg']],
    ['/dimension-check.webp', ['dimension-check.webp', 'image/webp']],
    ['/audit-record-declaration.webp', ['audit-record-declaration.webp', 'image/webp']],
    ['/audit-record-measurement.webp', ['audit-record-measurement.webp', 'image/webp']],
    ['/linen-folds.jpg', ['linen-folds.jpg', 'image/jpeg']],
    ['/inventory-log.jpg', ['inventory-log.jpg', 'image/jpeg']],
    ['/merchant-desk.jpg', ['merchant-desk.jpg', 'image/jpeg']],
    ['/login', entry],
    ['/register', entry],
    ['/forgot-password', entry],
    ['/admin', entry],
    ['/admin/login', entry],
    ['/admin/register', entry],
    ['/admin/forgot-password', entry],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
    ['/app.css', ['app.css', 'text/css; charset=utf-8']],
    ['/admin.css', ['admin.css', 'text/css; charset=utf-8']],
    ['/workbench.css', ['workbench.css', 'text/css; charset=utf-8']],
    ['/motion.js', ['motion.js', 'text/javascript; charset=utf-8']],
    ['/states.js', ['states.js', 'text/javascript; charset=utf-8']],
    ['/theme.js', ['theme.js', 'text/javascript; charset=utf-8']],
    ['/account.js', ['account.js', 'text/javascript; charset=utf-8']],
    ['/supplier.js', ['supplier.js', 'text/javascript; charset=utf-8']],
    ['/chat.js', ['chat.js', 'text/javascript; charset=utf-8']],
    ['/chat.css', ['chat.css', 'text/css; charset=utf-8']],
    ['/releases.js', ['releases.js', 'text/javascript; charset=utf-8']],
    ['/audit-glass.jpg', ['audit-glass.jpg', 'image/jpeg']],
    ['/account-glass.jpg', ['account-glass.jpg', 'image/jpeg']],
    ['/auth-hero.jpg', ['auth-hero.jpg', 'image/jpeg']],
    ['/packaging-photo.jpg', ['packaging-photo.jpg', 'image/jpeg']],
  ]);
  let active = 0;
  let host = '';
  let auth: WorkbenchAuth;
  const server = createServer(async (request, response) => {
    const runtime = liveConfig;
    response.setHeader('cache-control', 'no-store');
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('content-security-policy', "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    let operation = 'http.request';
    let traceId: string | undefined;
    let unitId: string | undefined;
    let started: number | undefined;
    let operator = false;
    const record = (event: RunEvent) => {
      const stage = runtimeActions[event.type];
      if (!stage) return;
      const [action, message] = stage;
      telemetry.record({ level: event.ok === false || event.type === 'failure' ? 'error' : 'info', action, message,
        trace_id: traceId, unit_id: unitId, code: event.code, input_tokens: event.usage?.input, output_tokens: event.usage?.output });
    };
    try {
      if (request.headers.host !== host || (request.headers.origin && request.headers.origin !== `http://${host}`)) {
        return json(response, 403, { code: 'origin_denied', message: '仅允许本机 Agent 访问' });
      }
      const address = new URL(request.url ?? '/', `http://${host}`);
      const portal = address.pathname.startsWith('/api/admin/') ? 'operator' : 'employee';
      const path = portal === 'operator' ? '/api/' + address.pathname.slice('/api/admin/'.length) : address.pathname;
      const query = (address.searchParams.get('q') ?? '').trim().slice(0, 128);
      operation = path.startsWith('/api/') ? path.split('/').slice(1, 3).join('.') : operation;
      if (request.method === 'GET' || request.method === 'HEAD') {
        const asset = files.get(address.pathname);
        if (asset) {
          const file = await open(join(projectDir, 'web', asset[0]), 'r');
          try {
            const stat = await file.stat({ bigint: true });
            const etag = '"' + stat.mtimeNs + '-' + stat.size + '"';
            response.setHeader('etag', etag);
            if (request.headers['if-none-match'] === etag) {
              response.writeHead(304);
              return response.end();
            }
            const body = request.method === 'HEAD' ? undefined : await file.readFile();
            response.writeHead(200, { 'content-type': asset[1], 'content-length': body?.length ?? Number(stat.size) });
            return response.end(body);
          } finally {
            await file.close();
          }
        }
      }
      const cookie = request.headers.cookie;
      if (path === '/api/auth/status' && request.method === 'GET') {
        return json(response, 200, { ...await auth.status(cookie, portal), registration_password: registrationPassword, recovery_mail: auth.mailConfigured });
      }
      if (path === '/api/auth/challenge' && request.method === 'GET') {
        return json(response, 200, auth.issue(address.searchParams.get('mode'), portal));
      }
      if (path === '/api/auth/challenge/image' && request.method === 'GET') {
        const image = auth.image(address.searchParams.get('id') ?? '', portal);
        if (!image) return json(response, 404, { code: 'captcha_expired', message: '验证码已失效。' });
        response.writeHead(200, { 'content-type': 'image/png', 'content-length': image.length });
        return response.end(image);
      }
      if (request.method === 'POST' && ['/api/auth/register', '/api/auth/login'].includes(path)) {
        const credentials = await requestBody(request);
        const login = path.endsWith('/login');
        const result = login ? await auth.login(credentials, portal, cookie) : await auth.register(credentials, portal, cookie);
        response.setHeader('set-cookie', result.cookies);
        return json(response, login ? 200 : 201, result.user);
      }
      if (path === '/api/auth/refresh' && request.method === 'POST') {
        const result = await auth.refresh(cookie, portal);
        response.setHeader('set-cookie', result.cookies);
        return json(response, 200, result.user);
      }
      if (path === '/api/auth/logout' && request.method === 'POST') {
        response.setHeader('set-cookie', auth.logout(cookie, portal));
        return json(response, 200, { signed_out: true });
      }
      if (path === '/api/auth/password/reset/request' && request.method === 'POST') {
        return json(response, 202, await auth.requestPasswordReset(portal, await requestBody(request)));
      }
      if (path === '/api/auth/password/reset/confirm' && request.method === 'POST') {
        await auth.confirmPasswordReset(portal, await requestBody(request));
        response.setHeader('set-cookie', auth.logout(cookie, portal));
        return json(response, 200, { changed: true });
      }
      if (path === '/api/auth/setup') return json(response, 404, { code: 'not_found', message: '请选择对应角色的注册入口。' });
      if (!path.startsWith('/api/')) return json(response, 404, { code: 'not_found', message: '找不到该入口' });
      const identity = await auth.authenticated(cookie, portal);
      if (!identity) return json(response, 401, { code: 'auth_required', message: '请登录 O2 审核 Agent。' });
      const { user, dataKey } = identity;
      operator = user.role === 'operator';
      if (!operator && operatorSections.has(path.split('/')[2])) {
        return json(response, 403, { code: 'operator_required', message: '该入口需要运营权限。' });
      }
      if (request.method === 'PATCH' && path === '/api/auth/profile') {
        return json(response, 200, await auth.update(cookie, portal, await requestBody(request)));
      }
      if (request.method === 'POST' && path === '/api/auth/recovery-email/request') {
        return json(response, 202, await auth.requestRecoveryEmail(cookie, portal, await requestBody(request)));
      }
      if (request.method === 'POST' && path === '/api/auth/recovery-email/confirm') {
        return json(response, 200, await auth.confirmRecoveryEmail(cookie, portal, await requestBody(request)));
      }
      if (request.method === 'POST' && path === '/api/auth/password/change') {
        await auth.changePassword(cookie, portal, await requestBody(request));
        response.setHeader('set-cookie', auth.logout(cookie, portal));
        return json(response, 200, { changed: true });
      }
      if (path === '/api/chat' || path.startsWith('/api/chat/')) {
        if (operator) return json(response, 403, { code: 'employee_required', message: '此会话属于员工入口。' });
        return await chat.request(request, response, address, runtime, dataKey, chatTools,
          () => requestBody(request), (status, value) => json(response, status, value));
      }
      if (path === '/api/employees') {
        if (request.method === 'GET') return json(response, 200, await auth.staff(query));
        if (request.method === 'PATCH') {
          const { username, enabled } = await requestBody(request);
          return json(response, 200, await auth.updateStaff(username, enabled));
        }
      }
      if (path === '/api/releases' || path.startsWith('/api/releases/')) {
        if (!releases) throw new AuditError('input_not_configured', '版本工作流需要审核输入和基线产物');
        const action = path.slice('/api/releases'.length);
        if (!action && request.method === 'GET') return json(response, 200, await releases.list());
        if (action === '/sample-feedback' && request.method === 'GET') {
          response.setHeader('content-disposition', 'attachment; filename="o2-public-feedback.json"');
          return json(response, 200, await releases.sampleFeedback());
        }
        if (action === '/plugins' && request.method === 'PATCH') {
          const body = await requestBody(request);
          return json(response, 200, await releases.setPlugin(body.id, body.enabled));
        }
        if (action === '/compare' && request.method === 'POST') {
          const body = await requestBody(request, 2 * 1024 * 1024);
          return json(response, 200, await releases.compareFiles(body.baseline, body.candidate));
        }
        if (action === '/candidate' && request.method === 'POST') {
          const body = await requestBody(request);
          return json(response, 201, await releases.generate(runtime, body.feedback));
        }
        if (request.method === 'POST' && (action === '/draft-candidate' || action === '/build-candidate')) {
          const body = await requestBody(request);
          if (typeof body.id !== 'string' || !uuid.test(body.id)) throw new AuditError('bad_request', '来源编号无效。');
          if (action === '/build-candidate') return json(response, 201, await releases.stageBuild(await workflow.built(body.id)));
          const draft = await store.draft(body.id);
          if (!draft || draft.revision !== revision(body.revision))
            throw new AuditError('revision_conflict', '草稿已变更，请刷新后生成候选。');
          if (draft.status !== 'review') throw new AuditError('bad_request', '请先把修订保存为待审。');
          return json(response, 201, await releases.stageDraft(runtime, draft));
        }
        if (action === '/check' && request.method === 'POST') {
          const body = await requestBody(request);
          return json(response, 202, await releases.check(runtime, body.id, body.scope));
        }
        if (action === '/active' && request.method === 'PATCH') {
          const body = await requestBody(request);
          const switched = await releases.switch(body.id);
          telemetry.record({ level: 'info', action: 'release.switch', message: switched.active, code: switched.digest });
          return json(response, 200, switched);
        }
        const specific = /^\/(report|feedback)\/([0-9a-f-]+)$/.exec(action);
        if (request.method === 'GET' && specific && uuid.test(specific[2])) {
          const result = specific[1] === 'report' ? await releases.report(specific[2]) : await releases.feedback(specific[2]);
          if (address.searchParams.has('download')) response.setHeader('content-disposition', `attachment; filename="o2-${specific[1]}-${specific[2]}.json"`);
          return json(response, 200, result);
        }
        return json(response, 404, { code: 'not_found', message: '找不到该入口' });
      }
      if (request.method === 'GET' || (request.method === 'HEAD' && path === '/api/material')) {
        if (path === '/api/status') return json(response, 200, { postgres: await store.status(), modelReady: Boolean(runtime.model.key), taskCount: tasks.size,
          ruleCount: artifacts?.entries.length ?? 0, active, concurrency: runtime.modelConcurrency });
        if (path === '/api/settings') return json(response, 200, settings.read(runtime));
        if (path === '/api/workflow') {
          const rows = await workflow.list();
          if (rows.some((row) => row.state === 'queued' || row.state === 'running')) workflow.kick();
          return json(response, 200, rows);
        }
        if (path === '/api/workflow/source') {
          const source = await workflow.source(address.searchParams.get('id') ?? '');
          return json(response, source ? 200 : 404, source ?? { code: 'rule_missing', message: '未导入此规则。' });
        }
        if (path === '/api/workflow/imports') return json(response, 200, await workflow.lastImport());
        if (path === '/api/predictions/export') {
          const snapshot = await activeArtifacts();
          const artifactVersions = new Map(snapshot?.entries.map((entry) => [`${entry.rule_id}@${entry.rule_version}`, entry.artifact_version]));
          const units = [...tasks.values()].flatMap(([{ audit_unit_id, rule_id, rule_version }]) => {
            const artifact_version = artifactVersions.get(`${rule_id}@${rule_version}`);
            return artifact_version ? [{ audit_unit_id, rule_id, rule_version, artifact_version }] : [];
          });
          const predictions = await store.predictions(units);
          if (!predictions.length) return json(response, 404, { code: 'predictions_missing', message: '当前规则产物没有可导出的审核结果。' });
          response.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'content-disposition': 'attachment; filename="o2-predictions.jsonl"' });
          return response.end(jsonl(predictions));
        }
        if (path === '/api/metrics') return json(response, 200, telemetry.metrics(address.searchParams.get('range') === '7d' ? 168 : 24));
        if (path === '/api/logs') return json(response, 200, telemetry.logs(address.searchParams.get('level') ?? undefined, query));
        if (path === '/api/traces') return json(response, 200, telemetry.traces());
        const traceKey = path.slice('/api/traces/'.length);
        if (path.startsWith('/api/traces/') && uuid.test(traceKey)) {
          const events = telemetry.trace(traceKey);
          return json(response, events.length ? 200 : 404, events.length ? events : { code: 'trace_missing', message: '这条链路可能已轮转，或从未记录。' });
        }
        if (path === '/api/memory') return json(response, 200, (await projectRules(query)).map(({entry, policy}) => ({
          rule_id: entry.rule_id, rule_version: entry.rule_version, artifact_version: entry.artifact_version, title: policy.rule.title,
        })));
        if (path === '/api/memory/history') {
          const id = address.searchParams.get('rule') ?? '';
          if (!/^[A-Z][A-Z0-9]{0,31}$/.test(id)) throw new AuditError('bad_request', '规则编号无效。');
          const versions = await releases?.ruleMemory(id) ?? [];
          return json(response, 200, versions.map(({feedback_id, ...version}) => operator ? { ...version, feedback_id } : version));
        }
        if (path === '/api/rules') return json(response, 200, ((await activeArtifacts())?.entries ?? []).map(({ path: _, ...entry }) => entry));
        if (path === '/api/rule') {
          const id = address.searchParams.get('id') ?? '';
          const version = address.searchParams.get('version') ?? '';
          const artifactVersion = address.searchParams.get('artifact') ?? undefined;
          const snapshot = await activeArtifacts(artifactVersion);
          if (!snapshot?.entries.some((entry) => entry.rule_id === id && entry.rule_version === version &&
            (!artifactVersion || entry.artifact_version === artifactVersion))) {
            return json(response, 404, { code: 'rule_missing', message: '当前规则包中没有这个规则版本。' });
          }
          const { entry, policy } = snapshot.resolve(id, version);
          return json(response, 200, { title: policy.rule.title, body: policy.rule.rule_text, sha256: entry.sha256, artifactVersion: entry.artifact_version,
            checks: (policy.review ?? []).map(check => ({ id: check, text: reviewChecks[check].instruction })) });
        }
        if (path === '/api/drafts') return json(response, 200, await store.listDrafts(query, address.searchParams.get('deleted') === '1'));
        if (path === '/api/tasks') return json(response, 200, [...tasks.values()].map(([task]) => ({
          audit_unit_id: task.audit_unit_id, rule_id: task.rule_id, rule_version: task.rule_version,
        })));
        if (path === '/api/task') {
          const unitId = address.searchParams.get('unit') ?? '';
          const saved = await store.chatTask(unitId, dataKey);
          const task = saved?.task ?? tasks.get(unitId)?.[0];
          if (!task) return json(response, 404, { code: 'task_missing', message: '当前输入中没有这个审核单元。' });
          const snapshot = await activeArtifacts(saved?.artifact);
          if (!snapshot) throw new AuditError('rule_not_built', '尚未加载规则产物');
          const { entry, policy } = snapshot.resolve(task.rule_id, task.rule_version);
          const materials = task.materials.map(({ relative_path: _, ...material }) => material);
          return json(response, 200, { materials, title: policy.rule.title, rule: policy.rule.rule_text, version: entry.artifact_version });
        }
        if (path === '/api/runs') {
          const actor = !operator || address.searchParams.get('mine') === '1' ? dataKey : undefined;
          return json(response, 200, await store.history(address.searchParams.get('state') || undefined, query, actor));
        }
        const runId = path.slice('/api/runs/'.length);
        if (path.startsWith('/api/runs/') && uuid.test(runId)) {
          const run = await store.get(runId, operator ? undefined : dataKey);
          if (!run) return json(response, 404, { code: 'run_missing', message: '执行记录不存在。' });
          return json(response, 200, { ...run, chat_task: undefined, ...(!operator && { trace: undefined, actor: undefined }) });
        }
        if (path === '/api/material') {
          const unitId = address.searchParams.get('unit') ?? '';
          const task = (await store.chatTask(unitId, dataKey))?.task ?? tasks.get(unitId)?.[0];
          const page = address.searchParams.get('page');
          const material = task?.materials.find(m => m.material_id === address.searchParams.get('id') && (page === null || String(m.page_index) === page));
          if (!material || !inputRoot) return json(response, 404, { code: 'material_missing', message: '审核单元中没有此材料。' });
          try {
            const image = await sourceImage(dataKey, material);
            response.writeHead(200, { 'content-type': image.mimeType });
            return response.end(request.method === 'HEAD' ? undefined : Buffer.from(image.data, 'base64'));
          } catch (error) {
            if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
              return json(response, 404, { code: 'material_missing', message: '源材料文件不存在。' });
            }
            throw error;
          }
        }
      }
      if (request.method === 'PATCH' && path === '/api/settings') {
        const updated = settings.save(liveConfig, await requestBody(request));
        liveConfig = updated.live;
        telemetry.record({ level: 'info', action: 'settings.save', message: '已保存 Agent 配置' });
        return json(response, 200, updated.response);
      }
      const draftId = path.slice('/api/drafts/'.length);
      const draftHistory = /^\/api\/drafts\/([a-f0-9-]+)\/history$/.exec(path)?.[1];
      if (request.method === 'GET' && draftHistory && uuid.test(draftHistory)) {
        const versions = await store.draftHistory(draftHistory);
        return json(response, versions.length ? 200 : 404, versions.length ? versions : { code: 'draft_missing', message: '找不到这份规则草稿。' });
      }
      const restoreId = /^\/api\/drafts\/([a-f0-9-]+)\/restore$/.exec(path)?.[1];
      if (request.method === 'POST' && restoreId && uuid.test(restoreId)) {
        const payload = await requestBody(request);
        const restored = await store.setDraftDeleted(restoreId, revision(payload.revision), false);
        if (!restored) return json(response, 409, { code: 'revision_conflict', message: '草稿已变更，请刷新后重试' });
        telemetry.record({ level: 'info', action: 'draft.restore', message: '已恢复规则草稿' });
        return json(response, 200, { restored });
      }
      if (path.startsWith('/api/drafts/') && uuid.test(draftId)) {
        if (request.method === 'GET') {
          const draft = await store.draft(draftId);
          return json(response, draft ? 200 : 404, draft ?? { code: 'draft_missing', message: '找不到这份规则草稿。' });
        }
        if (request.method === 'PATCH' || request.method === 'DELETE') {
          const payload = await requestBody(request);
          const version = revision(payload.revision);
          const result = request.method === 'PATCH' ? await store.updateDraft(draftId, version, draftInput(payload)) : await store.setDraftDeleted(draftId, version, true);
          if (!result) return json(response, 409, { code: 'revision_conflict', message: '草稿已变更，请刷新后重试' });
          telemetry.record({ level: 'info', action: request.method === 'PATCH' ? 'draft.update' : 'draft.archive', message: '已保存规则草稿变更' });
          return json(response, 200, result);
        }
      }
      if (request.method === 'POST' && path === '/api/drafts') {
        const payload = await requestBody(request);
        const input = draftInput(payload);
        let source;
        if (payload.source !== undefined) {
          const offered = payload.source as { version?: unknown; artifact?: unknown } | null;
          if (!offered || typeof offered.version !== 'string' || typeof offered.artifact !== 'string')
            throw new AuditError('bad_request', '来源规则版本无效。');
          const versions = await releases?.ruleMemory(input.rule_code) ?? [];
          if (!versions.some(item => item.rule_version === offered.version && item.artifact_version === offered.artifact))
            throw new AuditError('revision_conflict', '找不到草稿引用的已发布版本，请重新打开规则。');
          source = { version: offered.version, artifact: offered.artifact };
        }
        const draft = await store.createDraft(randomUUID(), input, source);
        telemetry.record({ level: 'info', action: 'draft.create', message: '已新建规则草稿' });
        return json(response, 201, draft);
      }
      if (request.method === 'POST' && path === '/api/workflow/import') {
        return json(response, 200, await workflow.importRules((await requestBody(request)).rules));
      }
      if (request.method === 'POST' && path === '/api/workflow/build') {
        return json(response, 202, await workflow.queue(runtime, (await requestBody(request)).rule_id));
      }
      if (request.method === 'POST' && path === '/api/preflight') {
        const payload = await requestBody(request);
        const unit = tasks.get(String(payload.audit_unit_id));
        if (!unit || !artifacts || !inputRoot) throw new AuditError('bad_request', '审核单元无效');
        traceId = randomUUID();
        unitId = unit[0].audit_unit_id;
        started = performance.now();
        operation = 'preflight';
        telemetry.record({ level: 'info', action: 'preflight.start', message: '开始检查规则产物与源材料', trace_id: traceId, unit_id: unitId });
        const snapshot = await activeArtifacts();
        const { entry } = (snapshot ?? artifacts).resolve(unit[0].rule_id, unit[0].rule_version);
        telemetry.record({ level: 'info', action: 'artifact.verify', message: '规则版本与产物摘要已校验', trace_id: traceId, unit_id: unitId });
        for (const material of unit[0].materials) readImage(inputRoot, material);
        telemetry.record({ level: 'info', action: 'material.verify', message: `已读取 ${unit[0].materials.length} 份源材料`, trace_id: traceId, unit_id: unitId });
        const postgres = await store.status();
        const ready = postgres.reachable && Boolean(runtime.model.key);
        telemetry.record({ level: ready ? 'info' : 'warn', action: 'preflight.finish', message: ready ? '审核依赖已就绪' : '审核依赖待配置',
          trace_id: traceId, unit_id: unitId, duration_ms: performance.now() - started, state: 'completed' });
        return json(response, 200, { trace_id: traceId, artifact_version: entry.artifact_version, materials: unit[0].materials.length,
          postgres: postgres.reachable, modelConfigured: Boolean(runtime.model.key) });
      }
      if (request.method === 'POST' && ['/api/analyze', '/api/runs'].includes(path)) {
        if (active >= runtime.modelConcurrency) return json(response, 429, { code: 'busy', message: '并行运行数已达上限' });
        active += 1;
        try {
          const payload = await requestBody(request);
          const stopped = new AbortController();
          const cancel = () => { if (!response.writableFinished) stopped.abort(); };
          response.once('close', cancel);
          const signal = options.signal ? AbortSignal.any([options.signal, stopped.signal]) : stopped.signal;
          if (path === '/api/analyze') {
            if (typeof payload.prompt !== 'string' || (payload.session !== undefined && typeof payload.session !== 'string')) throw new AuditError('bad_request', '分析问题或会话 ID 无效');
            traceId = randomUUID();
            operation = 'analysis';
            started = performance.now();
            telemetry.record({ level: 'info', action: 'analysis.start', message: '开始规则分析', trace_id: traceId });
            const sessionRuntime = operator && dataKey === user.username
              ? runtime : { ...runtime, data: join(runtime.data, 'agent-accounts', dataKey) };
            const result = await analyze(sessionRuntime, payload.prompt, payload.session, signal, record);
            telemetry.record({ level: 'info', action: 'analysis.finish', message: '规则分析完成', trace_id: traceId,
              duration_ms: performance.now() - started, state: 'completed' });
            return json(response, 200, operator ? { ...result, trace_id: traceId } : { text: result.text, sessionId: result.sessionId });
          }
          const unit = tasks.get(String(payload.audit_unit_id));
          const id = typeof payload.run_id === 'string' && uuid.test(payload.run_id) ? payload.run_id : undefined;
          if (!unit || !artifacts || !inputRoot || !id) throw new AuditError('bad_request', '审核单元或运行 ID 无效');
          const snapshot = await activeArtifacts() ?? artifacts;
          if (!(await store.start(id, unit[0], dataKey))) {
            const run = await store.get(id, operator ? undefined : dataKey);
            if (!run) return json(response, 404, { code: 'run_missing', message: '执行记录不存在。' });
            return json(response, 200, operator ? run : { ...run, trace: undefined, actor: undefined });
          }
          traceId = id;
          unitId = unit[0].audit_unit_id;
          operation = 'audit';
          started = performance.now();
          telemetry.record({ level: 'info', action: 'audit.start', message: '审核单元已开始执行', trace_id: traceId, unit_id: unitId });
          const result = await auditUnit(runtime, ...unit, inputRoot, snapshot, signal, { traceId, onEvent: record });
          await store.finish(id, result);
          telemetry.record({ level: result.prediction.execution_status === 'error' ? 'error' : 'info', action: 'audit.finish',
            message: result.prediction.execution_status === 'error' ? '审核执行失败' : '审核完成', trace_id: traceId, unit_id: unitId,
            duration_ms: result.prediction.latency_ms, state: result.prediction.execution_status, code: result.prediction.error_code });
          return json(response, 200, operator ? { run_id: id, ...result } : { run_id: id, prediction: result.prediction });
        } finally {
          active -= 1;
        }
      }
      return json(response, 404, { code: 'not_found', message: '找不到该入口' });
    } catch (error) {
      const unavailable = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', '57P01'].includes((error as NodeJS.ErrnoException)?.code ?? '');
      const failure = error instanceof AuditError ? error : unavailable ? new AuditError('postgres_unavailable', 'PostgreSQL 暂时无法连接。')
        : new AuditError('workbench_error', 'Agent 操作失败');
      if (request.method !== 'GET' || failure.code !== 'postgres_unavailable') telemetry.record({ level: 'error',
        action: traceId ? `${operation}.finish` : operation, message: '操作执行失败', code: failure.code, trace_id: traceId, unit_id: unitId,
        duration_ms: started === undefined ? undefined : performance.now() - started, state: traceId ? 'error' : undefined });
      if (response.destroyed) return;
      if (response.headersSent) return response.destroy();
      const codes: Record<string, number> = { bad_request: 400, settings_conflict: 409, postgres_unavailable: 503, account_exists: 409,
        invalid_credentials: 401, captcha_expired: 400, captcha_incorrect: 400, auth_required: 401, auth_rate_limited: 429, release_conflict: 409, check_busy: 409,
        account_disabled: 403, account_missing: 404, operator_protected: 403, invite_invalid: 403, refresh_reused: 401,
        mail_unconfigured: 503, mail_unavailable: 503, mail_code_invalid: 400, current_password_invalid: 400,
        artifact_version_missing: 404, candidate_missing: 404, report_missing: 404,
        revision_conflict: 409, chat_missing: 404, chat_file_missing: 404, chat_busy: 409, chat_file_size: 413, chat_file_type: 415, busy: 429 };
      json(response, codes[failure.code] ?? 422,
        { code: failure.code, message: failure.message, trace_id: operator ? traceId : undefined });
    }
  });
  server.listen(options.port ?? cfg.webPort, cfg.webHost);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Agent 监听失败');
  host = `${cfg.webHost}:${address.port}`;
  auth = new WorkbenchAuth(cfg.data, `o2_session_${address.port}`, options.captchaCode,
    new RecoveryCodes(options.authMailer ?? smtpMailer(process.env), () => {
      telemetry.record({ level: 'warn', action: 'auth.mail', message: '验证码邮件发送失败', code: 'mail_unavailable' });
    }));
  telemetry.record({ level: 'info', action: 'workbench.start', message: 'Agent 服务已启动' });
  workflow.kick();
  const closed = once(server, 'close').then(async () => { await Promise.all([workflow.close(), releases?.close(), chat.close()]); await store.close(); });
  const close = () => server.close();
  if (options.signal?.aborted) close();
  else options.signal?.addEventListener('abort', close, { once: true });
  return { url: `http://${host}`, close, closed };
}

export async function serve(cfg: Config, options: WebOptions) {
  const web = await startWorkbench(cfg, options);
  console.log(web.url);
  await web.closed;
}
