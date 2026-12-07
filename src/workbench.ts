import { actionId } from './action-id.ts';
import { supplierBrief } from './supplier.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { basename, dirname, join } from 'node:path';
import { open, readFile } from 'node:fs/promises';
import { AuditError, projectDir, type Config } from './config.ts';
import { loadArtifacts, ruleIdentifier } from './artifacts.ts';
import { auditInputs } from './operations.ts';
import { auditUnit, readImage } from './audit.ts';
import { analyze } from './sessions.ts';
import { mapPage, paginate, readPage } from './pagination.ts';
import { fetchModelList, ModelHttpError, probeChat } from './models.ts';
import type { ModelConnection } from './config.ts';
import { databaseStatus, PgRuns, type ManualReviewDecision, type ReceiptReview, type SavedAuditTask, type RuleDraft } from './store.ts';
import { Telemetry } from './telemetry.ts';
import { isDatabaseConnectionError } from './postgres.ts';
import { ModelSlots } from './model-slots.ts';
import type { RunEvent } from './runtime.ts';
import { auditProgressText } from './audit-progress.ts';
import { WorkbenchSettings } from './settings.ts';
import { WorkbenchAuth, registrationPassword } from './auth.ts';
import { emailAddress, RecoveryCodes, smtpMailer, type AuthMailer } from './auth-mail.ts';
import { EmployeeChat, type OperatorTools } from './chat.ts';
import { CompetitionWorkflow } from './workflow.ts';
import { Releases } from './releases.ts';
import { Benchmarks } from './benchmarks.ts';
import { reviewChecks } from './review-checks.ts';
import { catalogRequirement, chatMaterials, fieldNames, materialRoles, pdfPageCount, validateMaterialDeclarations, type Selection } from './chat-materials.ts';
import type { SupplierCase } from './chat-store.ts';
import { receiveFiles, renderChatPage } from './chat-intake.ts';
import { atomicWrite, jsonl, readContained, sha256, type Material, type Task } from './protocol.ts';

type WebOptions = { input?: string; artifacts?: string; references?: string; signal?: AbortSignal; port?: number; settingsFile?: string;
  captchaCode?: () => string; authMailer?: AuthMailer };

async function requestBody(request: IncomingMessage, maxBytes = 128 * 1024) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new AuditError('bad_request', '请求必须使用 JSON');
  const chunks: Buffer[] = [];
  let total = 0;
  const tooLarge = () => new AuditError('bad_request','请求内容过大');
  if (Number(request.headers['content-length']) > maxBytes) throw tooLarge();
  try {
    for await (const chunk of request.iterator({destroyOnReturn:false})) {
      total += chunk.length;
      if (total > maxBytes) throw tooLarge();
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof AuditError) throw error;
    throw new AuditError('bad_request','请求内容未传输完整。');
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
const operatorSections = new Set(['status', 'overview', 'settings', 'releases', 'workflow', 'benchmarks', 'predictions', 'metrics', 'logs', 'traces', 'rules', 'preflight', 'employees', 'supplier-cases']);
const errorStatuses = new Map(Object.entries({
  bad_request:400, settings_conflict:409, postgres_unavailable:503, account_exists:409,
  invalid_credentials:401, captcha_expired:400, captcha_incorrect:400, auth_required:401, auth_rate_limited:429, release_conflict:409, check_busy:409,
  account_disabled:403, account_missing:404, operator_protected:403, invite_invalid:403, refresh_reused:401,
  mail_unconfigured:503, mail_unavailable:503, mail_code_invalid:400, current_password_invalid:400,
  artifact_version_missing:404, candidate_missing:404, report_missing:404,
  revision_conflict:409, batch_missing:404, run_not_active:409, run_missing:404, chat_missing:404, chat_file_missing:404, chat_busy:409, chat_file_size:413, chat_file_type:415, busy:429,
  invalid_model_url:400, model_request_rejected:400,
  model_access_denied:502, model_not_found:502, model_connection_failed:502, model_response_invalid:502,
  ocr_response_invalid:502, ocr_transport_error:502,
  model_rate_limited:429, ocr_http_429:429, model_timeout:504, ocr_timeout:504,
  model_key_missing:503, model_not_configured:503, ocr_not_configured:503, model_selection_unavailable:503,
}));

export function workbenchErrorStatus(code: string) {
  return errorStatuses.get(code) ?? (/^(model|ocr)_http_\d{3}$/.test(code) ? 502 : 422);
}

function productIdentity(task?: Pick<Task, 'metadata'>) {
  const { product_name, sku } = task?.metadata ?? {};
  return {
    product_name: typeof product_name === 'string' ? product_name.slice(0, 150) : undefined,
    sku: typeof sku === 'string' ? sku.slice(0, 100) : undefined,
  };
}

function catalogRows(rows: unknown) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 500) throw new AuditError('bad_request','每次导入 1 至 500 件商品。');
  const products = new Map<string,{id:string;key:string;source:Record<string,string>}>();
  const fields = ['audit_unit_id','sku','product_name','rule_id'];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || fields.some(field => typeof row[field] !== 'string' || row[field].length > 240) ||
        !(row.audit_unit_id.trim() || row.sku.trim())) throw new AuditError('bad_request','请检查商品编号和 SKU。');
    const source = Object.fromEntries(fields.map(field=>[field,row[field].trim()]));
    const key = JSON.stringify([(source.audit_unit_id || source.sku).toLowerCase(),source.rule_id.toLowerCase()]);
    products.set(key,{id:randomUUID(),key,source});
  }
  return [...products.values()];
}

function draftInput(payload: Record<string, unknown>): RuleDraft {
  const title = typeof payload.title === 'string' ? payload.title.trim() : '';
  const ruleCode = typeof payload.rule_code === 'string' ? payload.rule_code.trim().toUpperCase() : '';
  const body = typeof payload.body === 'string' ? payload.body.trim() : '';
  if (!title || title.length > 100 || !ruleIdentifier.test(ruleCode) || !body || body.length > 20000 ||
      (payload.status !== 'draft' && payload.status !== 'review')) {
    throw new AuditError('bad_request', '请填写有效的规则编号、标题、正文和状态');
  }
  const {executor}=payload;
  if (executor!==undefined && executor!==null && executor!=='pi-agent-1' && executor!=='pi-agent-2' && executor!=='pi-visual-18')
    throw new AuditError('bad_request','请选择支持的审核执行器。');
  return { title, rule_code: ruleCode, body, status: payload.status, executor };
}

function revision(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2147483647) {
    throw new AuditError('bad_request', '规则草稿版本无效');
  }
  return value;
}

function authDocument(html:string, path:string, mail:boolean) {
  const admin = path === '/admin' || path.startsWith('/admin/');
  const prefix = admin ? '/admin' : '';
  const register = path.endsWith('/register');
  const recovery = path.endsWith('/forgot-password');
  const role = admin ? '管理员' : '员工';
  const form = register ? 'register-form' : recovery ? mail ? 'reset-request' : '' : 'login-form';
  const title = recovery ? '找回密码' : role + (register ? '注册' : '登录');
  const switchLabel = register || recovery ? '返回登录' : admin ? '邀请码注册' : '注册账号';
  return html
    .replace('<html lang="zh-CN">','<html lang="zh-CN"'+(admin ? ' data-admin-portal' : '')+'>')
    .replaceAll('O2 审核 Agent', admin ? 'O2 Agent 管理' : 'O2 审核 Agent')
    .replace(/(<section class="auth-screen" id="auth-screen")/, '$1 data-recovery="'+mail+'"')
    .replace(/(<h1 id="auth-title">)[^<]*/, '$1'+title)
    .replace(/(<form id="(login-form|register-form|reset-request)"[^>]*?)(?: hidden)?>/g, (_,tag,id)=>tag+(id===form ? '' : ' hidden')+'>')
    .replace('<p class="auth-intro" id="auth-intro" hidden></p>', recovery && !mail
      ? '<p class="auth-intro" id="auth-intro">请联系维护人员协助重置密码。</p>'
      : '<p class="auth-intro" id="auth-intro" hidden></p>')
    .replace(/(<p class="auth-switch" id="auth-switch"><span>)[^<]*(<\/span> <a href=")[^"]*(">)[^<]*/,
      (_,a,b,c)=>a+(recovery?'':register?'已有账号？':'没有账号？')+b+prefix+(register || recovery ? '/login' : '/register')+c+switchLabel)
    .replace('href="/admin/login">管理员登录',admin ? 'href="/login">员工登录' : 'href="/admin/login">管理员登录')
    .replace('href="/forgot-password">忘记密码', 'href="'+prefix+'/forgot-password">忘记密码')
    .replaceAll('action="/api/auth/', 'action="'+(admin ? '/api/admin/auth/' : '/api/auth/'))
    .replace('<div class="auth-field" hidden>\n            <label for="admin-invite">','<div class="auth-field"'+(admin ? '' : ' hidden')+'>\n            <label for="admin-invite">');
}

export async function startWorkbench(cfg: Config, options: WebOptions = {}) {
  const settings = new WorkbenchSettings(options.settingsFile ?? join(projectDir, '.env'));
  const modelChecks = new Map<string, {state:'ready'|'failed'; code?:string; message?:string; at:string}>();
  const modelCheckKey = (model: ModelConnection, id: string) =>
    sha256(JSON.stringify([model.providerId,model.compatibleUrl,model.key,model.protocol ?? 'openai_chat',model.authHeader ?? 'bearer',
      Boolean(model.fullUrl),model.maxTokensField,model.headers,model.extraBody,id]));
  const recordModelCheck: NonNullable<ModelConnection['onHealth']> = (model, id, code, message) => {
    const key = modelCheckKey(model, id);
    modelChecks.delete(key);
    modelChecks.set(key,{state:code ? 'failed' : 'ready', code, message, at:new Date().toISOString()});
    if (modelChecks.size > 1024) modelChecks.delete(modelChecks.keys().next().value!);
  };
  function modelHealth(model: ModelConnection) {
    if (!model.key) return {state:'unconfigured',message:'未配置当前供应商的 API Key。'};
    const ids = [...new Set([model.vision,model.rule].filter(Boolean))];
    const checks = ids.map(id=>modelChecks.get(modelCheckKey(model,id)));
    if (model.fixed) {
      for (const id of new Set([model.vision, ...snapshotVisionIds])) {
        if (ids.includes(id)) continue;
        const checked = modelChecks.get(modelCheckKey(model,id));
        if (checked?.state==='failed') checks.push(checked);
      }
    }
    return checks.find(check=>check?.state==='failed') ??
      (!model.vision ? {state:'unverified',message:'当前供应商只配置了文本模型。'} :
        ids.length && checks.length && checks.every(Boolean) ? checks.at(-1)! :
          {state:'unverified',message:'已配置，等待测试连接或实际调用。'});
  }
  const snapshotVisionIds = new Set<string>();
  const shutdown = new AbortController();
  const modelSlots = new ModelSlots(cfg.modelConcurrency);
  let liveConfig = settings.loadModels({...cfg,model:{...cfg.model,onHealth:recordModelCheck,slots:modelSlots}});
  if (Boolean(options.input) !== Boolean(options.artifacts)) throw new AuditError('input_not_configured', '请同时传入 --input 和 --artifacts');
  const inputRoot = options.input ? dirname(options.input) : undefined;
  const tasks = new Map(options.input ? auditInputs(cfg, options.input).map((row) => [row[0].audit_unit_id, row]) : []);

  const chatUnits = [...tasks.values()].map(([task]) => ({
    audit_unit_id:task.audit_unit_id,rule_id:task.rule_id,rule_version:task.rule_version,...productIdentity(task),
  }));
  const baselineRoot = options.artifacts ?? join(cfg.data, 'workspace-baseline');
  if (!options.artifacts) {
    try { readContained(baselineRoot, 'artifact_manifest.json', 1024); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await atomicWrite(join(baselineRoot, 'artifact_manifest.json'), '{"entries":[]}\n');
    }
  }
  const artifacts = loadArtifacts(baselineRoot, !options.artifacts);
  const telemetry = new Telemetry(cfg.data,()=>liveConfig.costRates);
  const chat = new EmployeeChat(telemetry);
  const activeAudits = new Map<string, { actor: string; controller: AbortController }>();
  const store = new PgRuns(() => telemetry.record({ level: 'warn', action: 'postgres.disconnect', message: 'PostgreSQL 连接中断', code: 'postgres_unavailable' }));
  telemetry.attach(store);
  const workflow = new CompetitionWorkflow(cfg, store, telemetry, () => liveConfig);
  const benchmarks = new Benchmarks(() => liveConfig, telemetry);
  const releases = cfg.pack ? new Releases(cfg, options.input, baselineRoot, artifacts,
    [...tasks.values()], store, telemetry, () => liveConfig, options.references) : undefined;
  const activeArtifacts = (artifactVersion?: string) => releases?.current(artifactVersion) ?? Promise.resolve(artifacts);
  const productKey = (id: string) => /^product-([a-f0-9-]+)$/.exec(id)?.[1];
  async function catalogTask(id: string, owner: string) {
    const key = productKey(id);
    return key && uuid.test(key) ? (await store.product(owner,key))?.task ?? undefined : undefined;
  }

  async function resolveTask(id: string, owner: string) {
    const saved = await store.chatTask(id, owner);
    const task = saved?.task ?? (await store.productMaterials(owner,id))?.task ?? tasks.get(id)?.[0] ?? await catalogTask(id,owner);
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
  async function describeSources(materials:Material[],owner:string) {
    const localIds = materials.filter(material=>material.relative_path.startsWith('chat:')).map(material=>material.material_id);
    const names = await chat.fileNames(owner,localIds);
    return materials.map(({material_id,page_index,role,relative_path})=>({
      material_id,page_index,role,name:names.get(material_id) ?? (relative_path.startsWith('chat:')?undefined:basename(relative_path)),
    }));
  }

  async function productProgress(owner: string, units: string[]) {
    const result = new Map<string, {workflow_status:string; audit_state:string; supplier_state?:string; last_verdict:string|null; last_run_id?:string; supplier_case_id?:string}>();
    if (!units.length) return result;
    const [runs,cases] = await Promise.all([store.latestProductRuns(owner,units),chat.supplierCases(owner)]);
    for (const r of runs) result.set(r.audit_unit_id,{
      workflow_status:r.state === 'completed' ? 'done' : r.state, audit_state:r.state === 'completed' ? 'done' : r.state,
      last_verdict:r.verdict, last_run_id:r.run_id,
    });
    const wanted = new Set(units);
    const stages: Record<string,string> = {to_send:'need_send_supplier',waiting:'waiting_supplier',review:'need_review_receipt'};
    for (const row of cases) {
      const unit = row.brief.product ?? row.brief.unit;
      if (!wanted.has(unit) || !stages[row.state] || result.get(unit)?.supplier_case_id) continue;
      result.set(unit,{last_verdict:null,audit_state:'pending',...result.get(unit),workflow_status:stages[row.state],supplier_state:stages[row.state],supplier_case_id:row.id});
    }
    return result;
  }
  const chatReviewDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
  const auditDeadline = (runtime: Config) => 150_000 + runtime.modelTimeout * 12;
  async function runTracked(runtime: Config, id: string, task: Task, visual: boolean, actor: string,
    snapshot: ReturnType<typeof loadArtifacts>, signal?: AbortSignal, artifact?: string, entrypoint = 'audit', attempt?: string, progress?:(event:RunEvent)=>void) {
    const controller = new AbortController();
    activeAudits.set(id, { actor, controller });
    const deadline = AbortSignal.timeout(auditDeadline(runtime));
    const stop = AbortSignal.any(signal ? [signal, controller.signal, deadline] : [controller.signal, deadline]);
    const trace = { trace_id: id, unit_id: task.audit_unit_id, entrypoint };
    telemetry.record({ level: 'info', action: 'audit.start', message: '商品审单开始', ...trace });
    try {
      if (runtime.model.fixed) {
        const model = snapshot.resolve(task.rule_id,task.rule_version).policy.models.vision;
        snapshotVisionIds.delete(model);
        snapshotVisionIds.add(model);
        if (snapshotVisionIds.size > 512) snapshotVisionIds.delete(snapshotVisionIds.values().next().value!);
      }
      const result = await auditUnit(runtime, task, visual, inputRoot ?? '', snapshot, stop, {
        react: { memoryScope: { mode: 'workbench', rule_id: task.rule_id, rule_version: task.rule_version, tenant: actor, session_id: id } },
        traceId: id, ...(artifact && { image: (material: Material) => sourceImage(actor, material) }),
        onEvent: event=>{
          telemetry.runtime('audit.agent',event,id,task.audit_unit_id);
          progress?.(event);
        },
      });
      if (deadline.aborted && ['cancelled','model_timeout','session_timeout'].includes(result.prediction.error_code ?? '')) {
        result.prediction.error_code = 'audit_timeout';
        result.prediction.reason = '本次审单超时。';
      }
      await store.finish(id, result, attempt);
      const failed = result.prediction.execution_status === 'error';
      telemetry.record({ level: failed ? 'error' : 'info', action: 'audit.finish', message: failed ? '审核执行失败' : '审核完成',
        duration_ms: result.prediction.latency_ms, state: result.prediction.execution_status, code: result.prediction.error_code, ...trace });
      return result;
    } finally { activeAudits.delete(id); }
  }
  async function submitAudit(runtime: Config, owner: string, id: string, task: Task, visual: boolean,
    snapshot: NonNullable<Awaited<ReturnType<typeof activeArtifacts>>>, signal?: AbortSignal,
    options: {entrypoint?:string; receipt?:ReceiptReview; testRun?:boolean; product?:string; materialRevision?:string|null; retryOf?:string; progress?:(event:RunEvent)=>void} = {}) {
    const artifact = snapshot.resolve(task.rule_id,task.rule_version).entry.artifact_version;
    const created = await store.start(id, task, owner, artifact, options.receipt, options.testRun,
      auditDeadline(runtime) + 60_000, options.product, {visual,material_revision:options.materialRevision,retry_of:options.retryOf});
    if (created) await runTracked(runtime,id,task,visual,owner,snapshot,signal,artifact,options.entrypoint,undefined,options.progress);
    const row = await store.get(id,owner);
    if (!row) throw new AuditError('run_missing','执行记录不存在。');
    if (row.audit_unit_id !== task.audit_unit_id || (row.chat_task?.receipt?.id ?? undefined) !== options.receipt?.id)
      throw new AuditError('revision_conflict','这次提交已关联另一项审核。');
    return row;
  }

  async function chatAuditResult(row: Awaited<ReturnType<typeof submitAudit>>, owner: string, task: Task) {
    if (!row.prediction) throw new AuditError('chat_busy','这次审核正在运行。记录编号 '+row.run_id);
    return {run_id:row.run_id,...row.prediction,artifact_sha256:row.trace?.artifact_sha256,verified_items:row.trace?.verified_items ?? [],materials:await describeSources((row.chat_task?.task ?? task).materials,owner)};
  }

  async function runPrivate(runtime: Config, owner: string, task: Task, artifact: string, signal?: AbortSignal,
    receipt?: ReceiptReview, product?: string, runId: string = randomUUID(), materialRevision?:string|null, progress?:(event:RunEvent)=>void) {
    const snapshot = await activeArtifacts(artifact);
    if (!snapshot || snapshot.resolve(task.rule_id, task.rule_version).entry.artifact_version !== artifact)
      throw new AuditError('revision_conflict', '未找到审核所需的冻结版本。');
    product = product || receipt?.product || task.audit_unit_id || 'chat-' + runId;
    const row = await submitAudit(runtime,owner,runId,{...task,audit_unit_id:'chat-'+runId},true,snapshot,signal,
      {entrypoint:receipt ? 'supplier' : 'chat_audit',receipt,product,materialRevision,progress});
    return chatAuditResult(row,owner,task);
  }
  const declarationKeys = new Set(('market category power_supply power_type power_mode declared_model model old_model '+
    'production_date manufacture_date declared_quantity quantity package_longest_edge_mm longest_edge_mm audit_date reference_date '+
    'net_weight_g weight gross_weight_g required_document_version declared_capacity_ml declared_component_models declared_components '+
    'declared_height_cm declared_material_number expected_page_count image_color_mode language_mode required_faces target_field '+
    'withdrawal_date declared_weight_g declared_net_weight_g declared_gross_weight_g declared_batch production_batch').split(' '));
  const declarationScalar = (value: unknown): value is string|number|boolean =>
    typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string' &&
    Boolean(value.trim()) && !/^(?:[a-z]:[\\/]|[/\\]|file:)/i.test(value.trim());

  async function auditResponse(row: Awaited<ReturnType<typeof submitAudit>>, owner: string, operator: boolean) {
    const task: Task | undefined = row.chat_task?.task ?? tasks.get(row.audit_unit_id)?.[0];
    const {chat_task,actor,trace,...publicRow} = row;
    const manual_reviews = await store.runReviews(row.run_id);
    const declared = Object.fromEntries(Object.entries(task?.metadata ?? {}).filter(([key])=>declarationKeys.has(key))
      .flatMap<[string,unknown]>(([key,value])=>{
        if (declarationScalar(value)) return [[key,value]];
        if (Array.isArray(value)) return [[key,value.filter(declarationScalar)]];
        if (value && typeof value === 'object')
          return [[key,Object.fromEntries(Object.entries(value).filter(([name,entry])=>/^[\p{L}\p{N} ._/-]{1,60}$/u.test(name)&&declarationScalar(entry)))]];
        return [];
      }));
    if (task && auditDate(task.review_date)) declared.audit_date = task.review_date;
    const prediction = row.prediction;
    const frozenRule = prediction
      ? await activeArtifacts(prediction.artifact_version).then(snapshot=>{
        const resolved = snapshot?.resolve(prediction.rule_id,prediction.rule_version);
        return resolved?.entry.artifact_version === prediction.artifact_version ? resolved.policy.rule : undefined;
      }).catch(()=>undefined) : undefined;
    return {...publicRow,declared,rule_title:frozenRule?.title,rule_text:frozenRule?.rule_text,
      rule_scope_text:prediction?.applicability === 'not_applicable' ? frozenRule?.rule_text : undefined,
      product_unit:chat_task?.product ?? row.audit_unit_id,
      can_retry:!operator && row.state==='error' && Boolean(chat_task && !chat_task.receipt),
      can_correct:operator && Boolean(releases && task),
      manual_review:manual_reviews[0] ?? null, manual_reviews,
      artifact_sha256:trace?.artifact_sha256, verified_items:trace?.verified_items ?? [], materials:await describeSources(task?.materials ?? [],actor ?? owner),
      ...productIdentity(task),
      ...(operator ? {trace,submitted_by:actor?.replace(/^~(?:employee|operator)~/,'')} : {approval:await store.auditApproval(owner,row.run_id)})};
  }
  async function submitManualReview(runtime: Config, runId: string, reviewer: string, reviewerName: string, payload: Record<string, unknown>) {
    const decision = payload.decision as ManualReviewDecision;
    if (!['pass', 'reject', 'ambiguous', 'return_for_supplement'].includes(String(decision)))
      throw new AuditError('bad_request', '请选择有效的终审结论。');
    const note = typeof payload.note === 'string' ? payload.note.trim() : '';
    if (!note || note.length > 1000) throw new AuditError('bad_request', '请填写 1 至 1000 字的终审依据或补正要求。');
    const run = await store.get(runId);
    if (!run) throw new AuditError('run_missing', '找不到这条审单记录。');
    if (run.state === 'running') throw new AuditError('revision_conflict', '请等待这条审单结束后再进行人工终审。');
    let supplierCaseId: string | null = null;
    if (decision === 'return_for_supplement') {
      const targetOwner = run.actor ?? reviewer;
      const task: Task | undefined = run.chat_task?.task ?? tasks.get(run.audit_unit_id)?.[0];
      if (!task || !task.materials.length) throw new AuditError('task_missing', '这条审单没有可发起补拍的原页材料。');
      const artifactVersion = run.chat_task?.artifact ?? run.prediction?.artifact_version;
      const snapshot = await activeArtifacts(artifactVersion).catch(() => activeArtifacts());
      if (!snapshot) throw new AuditError('rule_not_built', '找不到对应规则版本。');
      const { entry, policy } = snapshot.resolve(task.rule_id, task.rule_version);
      const evidence = Array.isArray(run.prediction?.evidence) ? run.prediction.evidence : [];
      const fallbackMaterial = evidence.length
        ? task.materials.find((m) => m.material_id === evidence[0].material_id && m.page_index === evidence[0].page_index) ?? task.materials[0]
        : task.materials[0];
      const materialId = typeof payload.material === 'string' && payload.material ? payload.material : fallbackMaterial.material_id;
      const pageNum = typeof payload.page === 'number' && Number.isInteger(payload.page) ? payload.page : fallbackMaterial.page_index;
      const issue = typeof payload.issue === 'string' && ['conflict', 'missing', 'blurred', 'cropped', 'mismatch'].includes(payload.issue)
        ? payload.issue : 'conflict';
      const language = payload.language === 'zh' ? 'zh' : 'bilingual';
      const shortNote = note.slice(0, 500);
      const noteEn = language === 'bilingual'
        ? (typeof payload.note_en === 'string' && payload.note_en.trim() ? payload.note_en.trim() : await chat.translateNote(runtime, shortNote, shutdown.signal))
        : undefined;
      const brief = supplierBrief(task, { title: policy.rule.title, rule: policy.rule.rule_text, artifact_version: entry.artifact_version }, {
        artifact_version: entry.artifact_version, material: materialId, page: pageNum, issue, note: shortNote, language,
        ...(noteEn ? { note_en: noteEn, note_source: shortNote } : {}),
      });
      const product = run.chat_task?.product ?? run.chat_task?.receipt?.product ?? run.audit_unit_id;
      const created = await chat.openSupplierCaseForOwner(targetOwner, actionId('operator return supplement', runId, materialId, pageNum, shortNote), { ...brief, product });
      supplierCaseId = created.id;
    }
    const review = await store.recordRunReview({
      id: randomUUID(), runId, reviewer, reviewerName, decision, note, supplierCaseId,
    });
    telemetry.record({ level: 'info', action: 'audit.manual_review', message: '运营提交人工终审', trace_id: runId, unit_id: run.audit_unit_id });
    const manual_reviews = await store.runReviews(runId);
    return { review, manual_reviews, supplier_case_id: supplierCaseId };
  }
  async function correctFromInput(runtime: Config, body: Record<string, unknown>, progress?:(event:RunEvent)=>void, signal?:AbortSignal) {
    if (!releases) throw new AuditError('input_not_configured', '请先载入商品样本和当前规则。');
    if (body.feedback !== undefined) return releases.generate(runtime, body.feedback, true,undefined,undefined,{onEvent:progress},signal);
    let customTask: Task | undefined;
    let sourceOwner: string | undefined;
    if (typeof body.run_id === 'string' && uuid.test(body.run_id)) {
      const run = await store.get(body.run_id);
      if (!run) throw new AuditError('run_missing', '找不到这条审单记录。');
      sourceOwner = run.actor ?? undefined;
      customTask = run.chat_task?.task ?? tasks.get(run.audit_unit_id)?.[0];
      if (!customTask) throw new AuditError('task_missing', '找不到这条审单对应的商品任务。');
    }
    return releases.correct(runtime, customTask?.audit_unit_id ?? body.unit, body.author, body.description, customTask,
      {onEvent:progress,...(sourceOwner && {image:(_task:Task,material:Material)=>sourceImage(sourceOwner!,material)})},signal);
  }
  async function projectRules(query: string) {
    const snapshot = await activeArtifacts();
    if (!snapshot) return [];
    const match = query.normalize('NFKC').trim().toLowerCase().split(/\s+/).filter(Boolean);
    return snapshot.entries.flatMap(entry => {
      const {policy,plan} = snapshot.resolve(entry.rule_id, entry.rule_version);
      const source = policy.rule;
      const key = entry.rule_id + '@' + entry.rule_version;
      const searchable = [key, source.title, source.rule_text, ...(source.required_metadata ?? [])].join(' ').normalize('NFKC').toLowerCase();
      return match.every(term => searchable.includes(term)) ? [{ entry, policy, plan }] : [];
    });
  }
  function auditDate(value: unknown): value is string {
    return typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10)===value;
  }
  async function catalogAuditTask(id: string, sampleId: string | undefined, source: Record<string,string>, rule: string,
    version: string, date: string, metadata: Record<string,unknown>, selections: Selection[], load: Parameters<typeof chatMaterials>[1]): Promise<Task> {
    const snapshot=await activeArtifacts();
    if (!snapshot) throw new AuditError('rule_not_built','请先发布规则。');
    snapshot.resolve(rule,version);
    const materials=await chatMaterials(selections,load);
    const details=Object.fromEntries(Object.entries(metadata).filter(([key])=>key!=='sku' && key!=='product_name'));
    validateMaterialDeclarations(details,materials);
    return {audit_unit_id:'product-'+id,sample_id:sampleId ?? randomUUID(),rule_id:rule,rule_version:version,review_date:date,
      materials,metadata:{...details,sku:source.sku,product_name:source.product_name}};
  }
  async function retrySource(owner:string, id:string) {
    const previous = await store.get(id,owner);
    if (!previous?.chat_task || previous.state!=='error' || previous.chat_task.receipt)
      throw new AuditError('revision_conflict','只能继续本人的中断审单。');
    return {previous,saved:previous.chat_task};
  }

  async function retryEmployeeAudit(runtime:Config, owner:string, id:string, signal?:AbortSignal, progress?:(event:RunEvent)=>void) {
    const {previous,saved} = await retrySource(owner,id);
    const snapshot = await activeArtifacts(saved.artifact);
    if (!snapshot || snapshot.resolve(saved.task.rule_id,saved.task.rule_version).entry.artifact_version!==saved.artifact)
      throw new AuditError('revision_conflict','未找到这次审单使用的规则版本。');
    if (active>=runtime.modelConcurrency) throw new AuditError('busy','当前正在处理其他审核，请稍后再试。');
    active += 1;
    try {
      const row=await submitAudit(runtime,owner,actionId('audit retry',owner,previous.run_id),saved.task,saved.visual ?? true,snapshot,signal,
        {product:saved.product,materialRevision:saved.material_revision,retryOf:previous.run_id,progress});
      return { row,task:saved.task };
    } finally {active -= 1;}
  }

  async function feedbackRule(rule:string, version:string) {
    if (!ruleIdentifier.test(rule) || !/^\d+(\.\d+)*$/.test(version)) throw new AuditError('bad_request','请填写有效的规则编号和版本。');
    const snapshot = await activeArtifacts();
    if (!snapshot?.entries.some(entry=>entry.rule_id===rule && entry.rule_version===version))
      throw new AuditError('task_missing','找不到当前生效的这版规则。');
    const {entry,policy}=snapshot.resolve(rule,version);
    return {rule_id:entry.rule_id,rule_version:entry.rule_version,artifact_version:entry.artifact_version,title:policy.rule.title};
  }

  const chatTools = {
    feedbackRule,
    async submitFeedback(owner:string, author:string, id:string, target:Awaited<ReturnType<typeof feedbackRule>>, note:string) {
      const current=await feedbackRule(target.rule_id,target.rule_version);
      if (current.artifact_version!==target.artifact_version) throw new AuditError('revision_conflict','规则已更新，请重新核对后提交。');
      const saved=await store.recordRuleFeedback(id,owner,author,current,note);
      if (!saved) throw new AuditError('revision_conflict','请重新确认反馈内容。');
      return {entries:[await store.feedbackById(id,owner)]};
    },
    async employeeFeedback(owner:string, status?:string) {
      const page=await store.ruleFeedback(status,owner,'',{page:1,pageSize:20});
      return {entries:page.items,total:page.total,status};
    },
    async summary(owner:string) {
      const [todos,reviews,today,failed,workspace]=await Promise.all([
        chat.supplierTodos(owner),store.recentReviewsForActor(owner),store.auditSummary(owner,true),
        store.recentRetryableRuns(owner),store.workspace(owner),
      ]);
      const counts={to_send:0,waiting:0,review:0};
      const supplier=todos.map(({total,...row})=>{ counts[row.state]=total; return row; });
      return {counts,today,supplier,failed,reviews:reviews.filter(review=>!(workspace.inbox ?? []).includes('review:'+review.id)).slice(0,5)
        .map(({run_id,decision,rule_id,rule_version,note,supplier_case_id})=>({run_id,decision,rule_id,rule_version,note,supplier_case_id}))};
    },
    async planCatalogImport(owner:string, input:Record<string,string>[]) {
      const rows=catalogRows(input);
      const existing=await store.catalogImportCount(owner,rows.map(row=>row.key));
      const first=rows[0].source;
      return {rows,target:first.product_name || first.audit_unit_id || first.sku,
        current_state:existing+' 件已有清单记录 · '+(rows.length-existing)+' 件待新增'};
    },
    async importCatalog(owner:string, plan:{rows:ReturnType<typeof catalogRows>}) {
      const imported=await store.importProducts(owner,plan.rows);
      const items=imported.map(row=>{
        const {audit_unit_id,sku,rule_id}=row.source;
        const exact=tasks.get(audit_unit_id)?.[0];
        const matches=!audit_unit_id && sku ? chatUnits.filter(unit=>unit.sku?.toLowerCase()===sku.toLowerCase() &&
          (!rule_id || unit.rule_id.toLowerCase()===rule_id.toLowerCase())) : [];
        const unit=exact ?? (matches.length===1 ? tasks.get(matches[0].audit_unit_id)?.[0] : undefined);
        const resolved=unit?.materials.length && (!rule_id || unit.rule_id.toLowerCase()===rule_id.toLowerCase()) ? unit.audit_unit_id : null;
        return {id:row.id,...row.source,audit_ref:row.ready ? 'product-'+row.id : resolved};
      });
      return {total:items.length,items};
    },
    async retryTarget(owner:string, id:string) {
      const {previous,saved}=await retrySource(owner,id);
      const {product_name,sku}=productIdentity(saved.task);
      return (product_name || sku || previous.audit_unit_id)+' · 审单 '+id;
    },
    async retryRun(runtime:Config, owner:string, id:string, signal?:AbortSignal, progress?:(event:RunEvent)=>void) {
      const {row,task}=await retryEmployeeAudit(runtime,owner,id,signal,progress);
      return chatAuditResult(row,owner,task);
    },
    createBatch: enqueueBatch,
    readBatch: employeeBatch,
    manageBatch,
    async cancelRun(owner:string, id:string) {
      return cancelAudit(owner,id);
    },
    async catalogRevision(owner:string,id:string) {
      if (!await store.product(owner,id)) throw new AuditError('task_missing','找不到商品。');
      return (await store.productMaterials(owner,'product-'+id))?.revision ?? null;
    },
    async saveCatalog(owner:string,input:{product_id?:string;sku:string;product_name:string;rule:string;version:string;
      review_date:string;metadata:Record<string,unknown>;files:Selection[]},revision:string|null,requestId:string) {
      if (!auditDate(input.review_date) || input.files.some(file=>!materialRoles.includes(file.role) ||
          (file.page!==undefined && (!Number.isSafeInteger(file.page) || file.page<1)))) {
        throw new AuditError('bad_request','请检查审核日期和原件页码。');
      }
      const id=input.product_id ?? requestId;
      const existing=input.product_id ? await store.product(owner,id) : undefined;
      if (input.product_id && !existing) throw new AuditError('task_missing','找不到商品。');
      const head=existing ? await store.productMaterials(owner,'product-'+id) : undefined;
      const source={audit_unit_id:existing?.source.audit_unit_id ?? '',sku:input.sku,product_name:input.product_name,rule_id:input.rule};
      const key=JSON.stringify([(source.audit_unit_id || source.sku).toLowerCase(),source.rule_id.toLowerCase()]);
      const task=await catalogAuditTask(id,head?.task.sample_id ?? existing?.task?.sample_id,source,input.rule,input.version,
        input.review_date,input.metadata,input.files,file=>chat.file(owner,file));
      if (!await store.saveProduct(owner,id,task,revision,{key,source,create:!input.product_id}))
        throw new AuditError('task_missing','找不到商品。');
      const saved=await store.productMaterials(owner,task.audit_unit_id);
      return {product_id:id,audit_unit_id:task.audit_unit_id,revision:saved?.revision ?? null};
    },
    async rules(query: string, intake = false) {
      const exact = query.trim().normalize('NFKC').toUpperCase().replace(/^([A-Z][A-Z0-9-]*\d)\s*(?:@|\s+V?)\s*(\d+(?:\.\d+)+)\s*版?$/, '$1@$2');
      let matches = await projectRules(intake ? '' : exact);
      if (intake) {
        const chunks: string[] = query.normalize('NFKC').toUpperCase().match(/[\p{Script=Han}A-Z0-9-]{3,}/gu) ?? [];
        const scored = matches.map(row => {
          if (query.toUpperCase().includes(row.entry.rule_id + '@' + row.entry.rule_version)) return {row,score:100};
          if (chunks.includes(row.entry.rule_id)) return {row,score:90};
          const title = row.policy.rule.title;
          let score = 0;
          for (let i=0;i<title.length;i++) {
            for (let n=3;i+n<=title.length && chunks.some(chunk=>chunk.includes(title.slice(i,i+n)));n++) score=Math.max(score,n);
          }
          return {row,score};
        });
        const best = Math.max(3,...scored.map(item=>item.score));
        matches = scored.filter(item=>item.score===best).slice(0,4).map(item=>item.row);
      }
      return matches.map(({entry, policy, plan}) => ({
        rule: entry.rule_id, version: entry.rule_version, artifact: entry.artifact_version, title: policy.rule.title,
        ...(intake || exact === entry.rule_id || exact === entry.rule_id + '@' + entry.rule_version ? {
          text: policy.rule.rule_text, required_metadata: policy.rule.required_metadata?.length ? policy.rule.required_metadata : plan?.metadata_fields ?? [],
          material_roles: policy.rule.material_role_candidates, field_names:fieldNames,
        } : {}),
      }));
    },
    async uploaded(runtime: Config, owner: string, rule: string, version: string, artifact: string | undefined, requestedDate: unknown,
      metadata: Record<string, unknown>, selections: Selection[], turnId: string, signal?: AbortSignal, progress?:(event:RunEvent)=>void) {
      const date = requestedDate === undefined ? chatReviewDate.format(new Date()) : requestedDate;
      if (!auditDate(date)) throw new AuditError('bad_request','审核基准日须为有效的 YYYY-MM-DD 日期。');
      const snapshot = await activeArtifacts();
      const matching = snapshot?.entries.filter(entry => entry.rule_id===rule && entry.rule_version===version) ?? [];
      if (matching.length!==1) throw new AuditError('bad_request', `当前规则库中无法唯一匹配 ${rule} ${version}，请核对规则编号和版本。`);
      const entry = matching[0];
      if (artifact && /^(?:pi-)?(?:[a-f0-9]{20}|[a-f0-9]{64})$/i.test(artifact) && artifact !== entry.artifact_version && artifact !== entry.sha256)
        throw new AuditError('revision_conflict', `${rule} ${version} 的规则产物已更新，请重新查询该版本后审单。`);
      const materials = await chatMaterials(selections, id => chat.file(owner, id));
      const {review_date: _duplicateDate, ...declaration} = metadata;
      const runId = actionId('uploaded audit',turnId,rule,version,entry.artifact_version,date,declaration,selections);
      return runPrivate(runtime, owner, { audit_unit_id: '', sample_id: randomUUID(), rule_id: rule,
        rule_version: version, review_date: date, metadata: declaration, materials }, entry.artifact_version, signal, undefined, undefined, runId,undefined,progress);
    },
    async recheck(runtime: Config, owner: string, row: SupplierCase, page?: number, declaration?: Record<string, unknown>, signal?: AbortSignal, progress?:(event:RunEvent)=>void) {
      if (row.state !== 'review' || !row.receipt) throw new AuditError('revision_conflict', '请先登记待复核的回件。');
      const product = row.brief.product ?? row.brief.unit;
      const head = await store.productMaterials(owner,product);
      const task = head?.task ?? (await resolveTask(product,owner)).task;
      const matches = (m: Material) => m.material_id === row.brief.material && m.page_index === row.brief.page;
      const original = task.materials.find(matches);
      if (!original) throw new AuditError('task_missing', '这页材料已经被替换，请从最新审单记录发起补拍。');
      const replacement = await chatMaterials([{ id: row.receipt.id, role: original.role, page }], id => chat.file(owner, id));
      const materials = task.materials.flatMap(m => matches(m) ? replacement : [m]);
      if (materials.length > 12) throw new AuditError('bad_request', '新材料合计超过 12 页，请指定回件页码。');
      const metadata = { ...task.metadata, ...declaration };
      const context = metadata.material_context as Record<string, unknown> | undefined;
      if (context && !materials.some(m => m.material_id === original.material_id)) {
        const updated = { ...context }; delete updated[original.material_id]; metadata.material_context = updated;
      }
      if (Array.isArray(metadata.opening_cut_lines)) metadata.opening_cut_lines = metadata.opening_cut_lines.filter(line=>
        line?.material_id!==original.material_id || line.page_index!==undefined && line.page_index!==original.page_index);
      const base = head?.revision ?? null;
      const latest = row.recheck_run_id ? await store.get(row.recheck_run_id,owner) : undefined;
      const originalId = actionId('supplier recheck',owner,row.id,row.revision,base,page ?? null,metadata);
      const attempt = latest?.chat_task?.receipt?.base === base && latest?.state==='error'
        ? actionId('supplier recheck retry',originalId,latest.run_id) : originalId;
      let runId = attempt;
      while ((await store.get(runId,owner))?.prediction?.error_code==='audit_interrupted') {
        runId = actionId('supplier interrupted',runId);
      }
      return runPrivate(runtime, owner, { ...task, rule_id:row.brief.rule, rule_version:row.brief.version, metadata, materials },
        row.brief.artifact, signal, { id:row.id, revision:row.revision, product, base }, product, runId, base,progress);
    },
    async verifiedReceipt(owner: string, id: string, row: SupplierCase) {
      const run = await store.get(id, owner);
      const link = run?.chat_task?.receipt;
      const p = run?.prediction as import('./protocol.ts').Prediction | undefined;
      return link?.id === row.id && link?.revision === row.revision && p?.execution_status === 'completed' &&
        (p.label === 'pass' || p.label === 'reject') && p.applicability === 'applicable' && p.evidence.some(e => e.material_id === row.receipt?.id);
    },
    async records(owner: string, id?: string) {
      if (!id) return (await store.history(undefined, '', owner)).items.slice(0, 30).map(({actor: _, ...row}) => row);
      const record = await store.get(id, owner);
      if (!record) throw new AuditError('task_missing', '未找到这条审核记录。');
      return { state: record.state, prediction: record.prediction };
    },
    async units(owner:string,query:string) {
      const saved = (await store.products(owner)).flatMap(({task})=>task ? [{
        audit_unit_id:task.audit_unit_id,rule_id:task.rule_id,rule_version:task.rule_version,...productIdentity(task),
      }] : []);
      return [...saved,...chatUnits].filter(unit=>[
        unit.product_name,unit.sku,unit.audit_unit_id,unit.rule_id+'@'+unit.rule_version,
      ].some(value=>value?.toLowerCase().includes(query)));
    },
    async rule(id: string, owner: string) {
      const {task: unit, artifact} = await resolveTask(id, owner);
      const snapshot = await activeArtifacts(artifact);
      if (!unit || !snapshot) throw new AuditError('task_missing', '找不到商品或对应的规则。');
      const { entry, policy } = snapshot.resolve(unit.rule_id, unit.rule_version);
      return { title: policy.rule.title, rule: policy.rule.rule_text, artifact_version: entry.artifact_version,
        materials: unit.materials.map(({material_id,page_index,role}) => ({material_id,page_index,role})) };
    },
    async brief(args: Record<string, unknown>, owner: string) {
      const id = String(args.unit);
      const saved = await store.chatTask(id,owner);
      const product = saved?.product ?? saved?.receipt?.product ?? id;
      const {task: unit} = await resolveTask(id,owner);
      return {...supplierBrief(unit, await this.rule(id,owner), args),product};
    },
    async audit(runtime: Config, actor: string, id: string, signal?: AbortSignal, runId:string=randomUUID(), progress?:(event:RunEvent)=>void) {
      const saved = await store.chatTask(id, actor);
      const product = saved?.product ?? saved?.receipt?.product ?? id;
      const head = await store.productMaterials(actor,product);
      const current = head?.task ?? (saved && product!==id ? await catalogTask(product,actor) ?? tasks.get(product)?.[0] : undefined)
        ?? saved?.task ?? await catalogTask(id,actor);
      const unit = tasks.get(id);
      const snapshot = await activeArtifacts();
      if (current && snapshot) {
        const artifact = snapshot.resolve(current.rule_id,current.rule_version).entry.artifact_version;
        return runPrivate(runtime,actor,current,artifact,signal,undefined,product,runId,head?.revision ?? null,progress);
      }
      if (!unit || !inputRoot || !snapshot) throw new AuditError('task_missing', '找不到商品或对应的规则。');
      return chatAuditResult(await submitAudit(runtime,actor,runId,...unit,snapshot,signal,{entrypoint:'chat_audit',progress}),actor,unit[0]);
    },
  };
  const batchWorkspace = sha256(JSON.stringify([cfg.data, options.input, baselineRoot]));
  async function employeeBatch(owner:string,id?:string) {
    const batch=await store.batch(batchWorkspace,owner,id);
    if (!batch) throw new AuditError('batch_missing','找不到这批商品。');
    return batch;
  }
  async function enqueueBatch(owner:string,units:string[],id:string=randomUUID()) {
    const snapshot=await activeArtifacts();
    if (!snapshot) throw new AuditError('rule_not_built','请先发布规则。');
    const items=[];
    for (const unit of new Set(units)) {
      const original=tasks.get(unit);
      const head=await store.productMaterials(owner,unit);
      const task=head ? {...head.task,audit_unit_id:unit} : original?.[0] ?? await catalogTask(unit,owner);
      if (!task) throw new AuditError('task_missing','有商品的材料尚未准备好。');
      const {entry}=snapshot.resolve(task.rule_id,task.rule_version);
      items.push({task,visual:original?.[1] ?? true,artifact:entry.artifact_version,run_id:randomUUID()});
    }
    await store.createBatch(batchWorkspace,owner,id,items);
    kickBatches();
    return employeeBatch(owner,id);
  }
  async function manageBatch(owner:string,id:string,action:'cancel'|'retry',requestId:string=randomUUID()) {
    await employeeBatch(owner,id);
    if (action==='cancel') {
      for (const run of await store.cancelBatch(batchWorkspace,owner,id)) activeAudits.get(run)?.controller.abort();
      return employeeBatch(owner,id);
    }
    const items=await store.retryBatchItems(batchWorkspace,owner,id);
    if (!items.length) throw new AuditError('bad_request','这批商品没有可重试的任务。');
    await store.createBatch(batchWorkspace,owner,requestId,items.map(item=>({...item,run_id:randomUUID()})));
    kickBatches();
    return employeeBatch(owner,requestId);
  }
  async function cancelAudit(owner:string | undefined,id:string) {
    const running=activeAudits.get(id);
    if (running && (owner===undefined || running.actor===owner)) {
      running.controller.abort();
      return {accepted:true};
    }
    if (!await store.get(id,owner)) throw new AuditError('run_missing','执行记录不存在。');
    throw new AuditError('run_not_active','这次审单已经结束或已中断。');
  }
  async function exportBatch(response: ServerResponse, id: string, actor?: string) {
    if (!uuid.test(id)) throw new AuditError('bad_request','批次编号无效。');
    const batch = await store.exportBatch(batchWorkspace,id,actor);
    if (!batch) return json(response,404,{code:'batch_missing',message:'找不到这批商品。'});
    response.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'content-disposition': 'attachment; filename="o2-predictions-' + id + '.jsonl"',
      'x-o2-expected-count': batch.expected_count,
      'x-o2-exported-count': batch.predictions.length,
      'x-o2-missing-count': batch.expected_count - batch.predictions.length,
    });
    return response.end(jsonl(batch.predictions));
  }
  let batchWorker: Promise<void> | undefined;
  let batchWake = false;
  const stopBatches = new AbortController();
  function kickBatches() {
    if (stopBatches.signal.aborted) return;
    if (batchWorker) { batchWake = true; return; }
    batchWorker = store.withBatchLease(batchWorkspace, async leaseSignal => {
      const signal = AbortSignal.any([stopBatches.signal,leaseSignal]);
      let draining = false;
      const worker = async () => {
      while (!draining && !signal.aborted) {
        const item = await store.nextBatchItem(batchWorkspace);
        if (!item || signal.aborted) break;
        const { task, actor, run_id: id, batch_id, attempt_id } = item;
        try {
          const staff = await auth.staffIdentity(actor.replace(/^~employee~/,''),true).catch(error=>{
            if (error instanceof AuditError && error.code==='account_missing') return undefined;
            throw error;
          });
          if (!staff?.enabled || staff.dataKey!==actor) {
            for (const active of await store.cancelBatch(batchWorkspace,actor,batch_id)) activeAudits.get(active)?.controller.abort();
            continue;
          }
          const previous = await store.get(id, actor);
          const resume = previous?.state === 'running' || ['audit_interrupted','cancelled'].includes(previous?.prediction?.error_code);
          if (previous?.prediction && !resume) {
            await store.finishBatchItem(id,attempt_id,previous.state,previous.prediction);
            continue;
          }
          const runtime = liveConfig;
          const snapshot = await activeArtifacts(item.artifact);
          if (!snapshot) throw new AuditError('rule_not_built','找不到本批次使用的规则版本。');
          const artifact = item.artifact;
          const lease = auditDeadline(runtime) + 60_000;
          if (resume) await store.restartBatchRun(id,actor,lease,attempt_id);
          else if (!await store.start(id, task, actor, artifact, undefined, false, lease, undefined, {visual:item.visual}))
            throw new AuditError('revision_conflict','审单记录已经存在。');
          if (!await store.batchOpen(batchWorkspace,actor,batch_id)) {
            const interrupted = new AbortController();
            interrupted.abort();
            await runTracked(runtime,id,task,item.visual,actor,snapshot,interrupted.signal,artifact,'batch',attempt_id);
            continue;
          }
          if (signal.aborted) break;
          const progress:{text:string;at:string}[]=[];
          let pending=Promise.resolve();
          const record=(event:RunEvent)=>{
            const text=auditProgressText(event);
            if (!text || progress.at(-1)?.text===text) return;
            progress.push({text,at:event.time});
            if (progress.length>24) progress.shift();
            const batch=progress.slice();
            pending=pending.then(()=>store.batchItemProgress(id,attempt_id,batch)).catch(()=>{});
          };
          const {prediction} = await runTracked(runtime,id,task,item.visual,actor,snapshot,signal,artifact,'batch',attempt_id,record);
          await pending;
          if (signal.aborted) break;
          await store.finishBatchItem(id,attempt_id,prediction.execution_status,prediction);
        } catch (error) {
          if (signal.aborted) break;
          await store.finishBatchItem(id,attempt_id,'error');
          telemetry.record({level:'error',action:'batch.item',message:'批次商品执行失败',trace_id:id,
            code:error instanceof AuditError ? error.code : 'audit_runtime_error'});
        }
      }
      };
      const outcomes = await Promise.allSettled(Array.from({length:liveConfig.modelConcurrency}, () => worker().catch(error => {
        draining = true;
        throw error;
      })));
      const failure = outcomes.find(outcome => outcome.status === 'rejected');
      if (failure) throw failure.reason;
    }).catch(error => telemetry.record({level:'warn',action:'batch.worker',message:'批次调度中断',code:error instanceof AuditError ? error.code : 'batch_worker_failed'})).finally(() => {
      batchWorker = undefined;
      if (batchWake) { batchWake = false; kickBatches(); }
    });
  }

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
    ['/workbench-entry.js', ['workbench-entry.js', 'text/javascript; charset=utf-8']],
    ['/appearance-boot.js', ['appearance-boot.js', 'text/javascript; charset=utf-8']],
    ['/error-recovery.js', ['error-recovery.js', 'text/javascript; charset=utf-8']],
    ['/audit-result.js', ['audit-result.js', 'text/javascript; charset=utf-8']],
    ['/audit-source.js', ['audit-source.js', 'text/javascript; charset=utf-8']],
    ['/agent-redesign.css', ['agent-redesign.css', 'text/css; charset=utf-8']],
    ['/surfaces.css', ['surfaces.css', 'text/css; charset=utf-8']],
    ['/icons.js', ['icons.js', 'text/javascript; charset=utf-8']],
    ['/agent-desk.js', ['agent-desk.js', 'text/javascript; charset=utf-8']],
    ['/experience.css', ['experience.css', 'text/css; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
    ['/rule-versions.js', ['rule-versions.js', 'text/javascript; charset=utf-8']],
    ['/pagination.js', ['pagination.js', 'text/javascript; charset=utf-8']],
    ['/audit-list.js', ['audit-list.js', 'text/javascript; charset=utf-8']],
    ['/model-settings.js', ['model-settings.js', 'text/javascript; charset=utf-8']],
    ['/material-input.js', ['material-input.js', 'text/javascript; charset=utf-8']],
    ['/app.css', ['app.css', 'text/css; charset=utf-8']],
    ['/admin.css', ['admin.css', 'text/css; charset=utf-8']],
    ['/workbench.css', ['workbench.css', 'text/css; charset=utf-8']],
    ['/motion.js', ['motion.js', 'text/javascript; charset=utf-8']],
    ['/controls.js', ['controls.js', 'text/javascript; charset=utf-8']],
    ['/states.js', ['states.js', 'text/javascript; charset=utf-8']],
    ['/theme.js', ['theme.js', 'text/javascript; charset=utf-8']],
    ['/account.js', ['account.js', 'text/javascript; charset=utf-8']],
    ['/supplier.js', ['supplier.js', 'text/javascript; charset=utf-8']],
    ['/chat.js', ['chat.js', 'text/javascript; charset=utf-8']],
    ['/chat-markdown.js', ['chat-markdown.js', 'text/javascript; charset=utf-8']],
    ['/chat-stream.js', ['chat-stream.js', 'text/javascript; charset=utf-8']],
    ['/chat-cards.js', ['chat-cards.js', 'text/javascript; charset=utf-8']],
    ['/dissolve.js', ['dissolve.js', 'text/javascript; charset=utf-8']],
    ['/chat.css', ['chat.css', 'text/css; charset=utf-8']],
    ['/releases.js', ['releases.js', 'text/javascript; charset=utf-8']],
    ['/inspection.js', ['inspection.js', 'text/javascript; charset=utf-8']],
    ['/inspection.css', ['inspection.css', 'text/css; charset=utf-8']],
    ['/audit-glass.jpg', ['audit-glass.jpg', 'image/jpeg']],
    ['/account-glass.jpg', ['account-glass.jpg', 'image/jpeg']],
    ['/auth-hero.jpg', ['auth-hero.jpg', 'image/jpeg']],
    ['/packaging-photo.jpg', ['packaging-photo.jpg', 'image/jpeg']],
  ]);
  let active = 0;
  let host = '';
  const allowedOrigins = new Map<string, Set<string>>();
  const httpsHosts = new Set<string>();
  const allowOrigin = (origin: string) => {
    const parsed = new URL(origin);
    const key = parsed.host.toLowerCase();
    const list = allowedOrigins.get(key) ?? new Set<string>();
    list.add(parsed.origin.toLowerCase());
    allowedOrigins.set(key, list);
    if (parsed.protocol === 'https:') httpsHosts.add(key);
  };
  const recovery = new RecoveryCodes(options.authMailer ?? smtpMailer(settings.mailEnvironment()), () => {
    telemetry.record({level:'warn',action:'auth.mail',message:'验证码邮件发送失败',code:'mail_unavailable'});
  });
  let savingConfiguration=false;
  let auth: WorkbenchAuth;
  const server = createServer({
    headersTimeout:30_000, requestTimeout:300_000, keepAliveTimeout:15_000, connectionsCheckingInterval:1000,
  }, async (request, response) => {
    const runtime = liveConfig;
    response.setHeader('cache-control', 'no-store');
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('content-security-policy', "default-src 'self'; img-src 'self' blob: data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    let operation = 'http.request';
    let traceId: string | undefined;
    let unitId: string | undefined;
    let started: number | undefined;
    let operator = false;
    const record = (event: RunEvent) => {if(traceId) telemetry.runtime('rule.agent',event,traceId,unitId);};
    try {
      const requestHost = request.headers.host?.toLowerCase();
      const hostOrigins = requestHost ? allowedOrigins.get(requestHost) : undefined;
      if (!hostOrigins || (request.headers.origin && !hostOrigins.has(request.headers.origin.toLowerCase()))) {
        return json(response, 403, { code: 'origin_denied', message: '不允许从当前来源访问审核服务' });
      }
      const secureCookie = httpsHosts.has(requestHost!) || request.headers['x-forwarded-proto'] === 'https';
      const setCookies = (cookies: string[]) => response.setHeader('set-cookie', secureCookie ? cookies.map((item) => `${item}; Secure`) : cookies);
      const address = new URL(request.url ?? '/', `${secureCookie ? 'https' : 'http'}://${requestHost}`);
      if (shutdown.signal.aborted) return json(response,503,{code:'service_stopping',message:'服务正在停止。'});
      if (request.method === 'GET' || request.method === 'HEAD') {
        if (address.pathname === '/healthz') return json(response,200,{ok:true});
        if (address.pathname === '/readyz') {
          const {reachable} = await store.status();
          return json(response,reachable ? 200 : 503,{ok:reachable});
        }
      }
      const portal = address.pathname.startsWith('/api/admin/') ? 'operator' : 'employee';
      const path = portal === 'operator' ? '/api/' + address.pathname.slice('/api/admin/'.length) : address.pathname;
      const query = (address.searchParams.get('q') ?? '').trim().slice(0, 128);
      const page = () => readPage(address.searchParams);
      const listed = <T>(result: { items: T[] }) => page() ? result : result.items;
      operation = path.startsWith('/api/') ? path.split('/').slice(1, 3).join('.') : operation;
      if (request.method === 'GET' || request.method === 'HEAD') {
        if (address.pathname === '/admin/') {
          response.writeHead(302, { location: '/admin' + address.search });
          return response.end();
        }
        const asset = files.get(address.pathname);
        if (asset) {
          const file = await open(join(projectDir, 'web', asset[0]), 'r');
          try {
            const stat = await file.stat({ bigint: true });
            const authEntry = asset === entry;
            const authVariant = authEntry ? address.pathname + (auth.mailConfigured ? '-mail' : '') : '';
            const etag = '"' + stat.mtimeNs + '-' + stat.size + authVariant + '"';
            response.setHeader('etag', etag);
            if (request.headers['if-none-match'] === etag) {
              response.writeHead(304);
              return response.end();
            }
            const body = authEntry
              ? Buffer.from(authDocument(await file.readFile('utf8'), address.pathname, auth.mailConfigured))
              : request.method === 'HEAD' ? undefined : await file.readFile();
            response.writeHead(200, { 'content-type': asset[1], 'content-length': body?.length ?? Number(stat.size) });
            return response.end(request.method === 'HEAD' ? undefined : body);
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
        return json(response, 200, auth.issue(address.searchParams.get('mode'), portal,request.socket.remoteAddress));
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
        const result = login ? await auth.login(credentials, portal, cookie,request.socket.remoteAddress) : await auth.register(credentials, portal,cookie,request.socket.remoteAddress);
        setCookies(result.cookies);
        return json(response, login ? 200 : 201, result.user);
      }
      if (path === '/api/auth/refresh' && request.method === 'POST') {
        const result = await auth.refresh(cookie, portal);
        setCookies(result.cookies);
        return json(response, 200, result.user);
      }
      if (path === '/api/auth/logout' && request.method === 'POST') {
        setCookies(await auth.logout(cookie, portal));
        return json(response, 200, { signed_out: true });
      }
      if (path === '/api/auth/password/reset/request' && request.method === 'POST') {
        return json(response, 202, await auth.requestPasswordReset(portal, await requestBody(request),request.socket.remoteAddress));
      }
      if (path === '/api/auth/password/reset/confirm' && request.method === 'POST') {
        await auth.confirmPasswordReset(portal, await requestBody(request),request.socket.remoteAddress);
        setCookies(await auth.logout(cookie, portal));
        return json(response, 200, { changed: true });
      }
      if (path === '/api/auth/setup') return json(response, 404, { code: 'not_found', message: '请选择对应角色的注册入口。' });
      if (!path.startsWith('/api/')) return json(response, 404, { code: 'not_found', message: '找不到该入口' });
      const identity = await auth.authenticated(cookie, portal);
      if (!identity) return json(response, 401, { code: 'auth_required', message: '请登录 O2 审核 Agent。' });
      const { user, dataKey } = identity;
      operator = user.role === 'operator';
      const draftOwner = operator ? undefined : dataKey;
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
        setCookies(await auth.logout(cookie, portal));
        return json(response, 200, { changed: true });
      }
      const catalogRoute = /^\/api\/catalog\/([a-f0-9-]+)(\/upload)?$/.exec(path);
      if (path === '/api/catalog' || catalogRoute) {
        if (operator) return json(response,403,{code:'employee_required',message:'请从员工端管理商品清单。'});
        const catalogView = async () => {
          const products = await store.products(dataKey);
          const states = await productProgress(dataKey,products.flatMap(row=>row.task ? [row.task.audit_unit_id] : []));
          return products.map(({id,source,task,revision}) => ({id,...source,revision,material_state:task?.materials.length ? 'ready' : 'awaiting_materials',declaration:task?.metadata,
          task:task ? {audit_unit_id:task.audit_unit_id,rule_id:task.rule_id,rule_version:task.rule_version,
            material_pages:task.materials.length,material_state:task.materials.length ? 'ready' : 'awaiting_materials',
            ...productIdentity(task),...(states.get(task.audit_unit_id) ?? {workflow_status:'pending',audit_state:'pending',last_verdict:null})} : null}));
        };
        if (path === '/api/catalog' && request.method === 'GET') return json(response,200,await catalogView());
        if (path === '/api/catalog' && request.method === 'POST') {
          const {rows} = await requestBody(request,2*1024*1024);
          await store.importProducts(dataKey,catalogRows(rows));
          return json(response,201, await catalogView());
        }
        if (catalogRoute && uuid.test(catalogRoute[1])) {
          const id = catalogRoute[1];
          const product = await store.product(dataKey,id);
          if (!product) return json(response,404,{code:'task_missing',message:'找不到商品。'});
          if (request.method==='DELETE' && !catalogRoute[2]) {
            if (!await store.removePendingProduct(dataKey,id)) throw new AuditError('revision_conflict','商品已经添加原件，请刷新清单。');
            return json(response,200,{id});
          }
          if (request.method === 'POST' && catalogRoute[2]) {
            const {files,skipped} = await receiveFiles(request,address.searchParams.get('name'),true);
            const counts = await Promise.all(files.map(file=>file.type==='application/pdf' ? pdfPageCount(file.bytes).catch(()=>null) : undefined));
            const stored = await chat.uploadProductFiles(dataKey,id,files);
            return json(response,201,{files:stored.map((file,index)=>({...file,pages:counts[index]})),skipped});
          }
          if (request.method === 'PATCH' && !catalogRoute[2]) {
            const {rule,version,metadata,materials,review_date,revision} = await requestBody(request);
            if (typeof rule !== 'string' || typeof version !== 'string' || !metadata || typeof metadata !== 'object' ||
                Array.isArray(metadata) || (revision != null && (typeof revision !== 'string' || !uuid.test(revision))) ||
                !auditDate(review_date) ||
                !Array.isArray(materials) || materials.length < 1 || materials.length > 12 || materials.some(item =>
                  !item || typeof item.id !== 'string' || !uuid.test(item.id) || !materialRoles.includes(item.role)))
              throw new AuditError('bad_request','请填写审核日期、规则、申报信息和原始材料。');
            const task=await catalogAuditTask(id,product.task?.sample_id,product.source,rule,version,review_date,metadata as Record<string,unknown>,materials,
              file=>chat.productFile(dataKey,id,file));
            if (!await store.saveProduct(dataKey,id,task,revision ?? null)) throw new AuditError('task_missing','找不到商品。');
            return json(response,200,await catalogView());
          }
        }
        return json(response,405,{code:'method_not_allowed',message:'无法执行这个清单操作。'});
      }
      const batchRoute = /^\/api\/audit-batches\/([a-f0-9-]+)(?:\/(cancel|retry|export))?$/.exec(path);
      const batchId = batchRoute?.[1];
      if (path === '/api/audit-batches' || batchRoute) {
        if (operator) return json(response,403,{code:'employee_required',message:'批量审核在员工端运行。'});
        if (batchId && !uuid.test(batchId)) throw new AuditError('bad_request','批次编号无效。');
        if (request.method === 'GET' && batchId && batchRoute?.[2] === 'export') return await exportBatch(response,batchId,dataKey);
        if (request.method === 'POST' && batchId && (batchRoute?.[2] === 'cancel' || batchRoute?.[2] === 'retry')) {
          const batch=await manageBatch(dataKey,batchId,batchRoute[2]);
          return json(response,202,{id:batch.id});
        }
        if (request.method === 'GET' && !batchRoute?.[2]) {
          if (!batchId && !address.searchParams.has('latest')) return json(response,200,await store.batches(batchWorkspace,dataKey));
          const batch = await store.batch(batchWorkspace,dataKey,batchId);
          return json(response,batchId && !batch ? 404 : 200,batch);
        }
        if (request.method === 'POST' && !batchId) {
          const {units} = await requestBody(request);
          if (!Array.isArray(units) || !units.length || units.length > 1500 || units.some(id=>typeof id !== 'string' || id.length > 256))
            throw new AuditError('bad_request','请选择需要审核的商品。');
          const batch=await enqueueBatch(dataKey,units);
          return json(response,202,{id:batch.id});
        }
        return json(response,405,{code:'method_not_allowed',message:'无法执行这个批次操作。'});
      }
      if (path === '/api/preferences' || path === '/api/inbox/read') {
        if (operator) return json(response, 403, { code: 'employee_required', message: '请从员工端操作。' });
        if (path === '/api/preferences' && request.method === 'GET') return json(response, 200, await store.workspace(dataKey));
        if (path === '/api/preferences' && request.method === 'PATCH') {
          const { migrate, ...input } = await requestBody(request);
          const changes: Record<string, unknown> = {};
          if (Object.hasOwn(input, 'preferences')) {
            const value = input.preferences as Record<string, unknown> | null;
            if (!value || !['vision','rule'].includes(String(value.model)) ||
                !['full','llm','manual','dialogue'].includes(String(value.mode)) ||
                typeof value.dot !== 'boolean' || typeof value.sound !== 'boolean')
              throw new AuditError('bad_request', '请选择有效的偏好设置。');
            changes.preferences = { model:value.model, mode:value.mode, dot:value.dot, sound:value.sound };
          }
          if (Object.hasOwn(input, 'favorite-rules')) {
            const value = input['favorite-rules'];
            if (!Array.isArray(value) || value.length > 300 || value.some(id => typeof id !== 'string' || !ruleIdentifier.test(id)))
              throw new AuditError('bad_request', '规则收藏超出限制。');
            changes['favorite-rules'] = [...new Set(value)];
          }
          if (Object.hasOwn(input, 'templates')) {
            const value = input.templates;
            if (!Array.isArray(value) || value.length > 30 || value.some(row =>
              !row || typeof row.id !== 'string' || !uuid.test(row.id) || typeof row.title !== 'string' ||
              !row.title.trim() || row.title.length > 80 || typeof row.prompt !== 'string' || !row.prompt.trim() || row.prompt.length > 2000))
              throw new AuditError('bad_request', '请检查常用指令的数量和内容。');
            changes.templates = value.map(({id,title,prompt}) => ({id,title,prompt}));
          }
          return json(response, 200, await store.saveWorkspace(dataKey, changes, migrate === true));
        }
        if (path === '/api/inbox/read' && request.method === 'POST') {
          const { keys } = await requestBody(request);
          if (!Array.isArray(keys) || keys.length > 300 || keys.some(key =>
            typeof key !== 'string' || !/^(?:audit|receipt|rule|review):[a-z0-9:+.\-]+$/i.test(key) || key.length > 96))
            throw new AuditError('bad_request', '消息编号无效。');
          return json(response, 200, { inbox: await store.readNotices(dataKey, keys) });
        }
        return json(response, 405, { code: 'method_not_allowed', message: '无法执行这个操作。' });
      }
      const auditFeedbackRun = /^\/api\/runs\/([a-f0-9-]+)\/feedback$/.exec(path)?.[1];
      if (!operator && request.method === 'POST' && auditFeedbackRun && uuid.test(auditFeedbackRun)) {
        const row = await store.get(auditFeedbackRun, dataKey);
        const prediction = row?.prediction;
        if (!prediction || prediction.execution_status !== 'completed') throw new AuditError('run_missing','找不到这条已完成的审单。');
        const { id, kind, evidence_indexes, expected, note } = await requestBody(request);
        const types = new Map([['accurate','结论准确'],['verdict','结论判错'],['evidence','证据框不准'],['rule','规则有歧义']]);
        const type = typeof kind==='string' ? types.get(kind) : undefined;
        const expectedLabels = new Map([['pass','通过'],['reject','驳回'],['ambiguous','待确认']]);
        const label = typeof expected==='string' ? expectedLabels.get(expected) : undefined;
        if (typeof id!=='string' || !uuid.test(id) || typeof kind!=='string' || !type || typeof note!=='string' || note.trim().length>400 ||
            !Array.isArray(evidence_indexes) || evidence_indexes.some(index=>!Number.isInteger(index) || index<0 || index>=prediction.evidence.length) ||
            kind==='verdict' && (!label || expected===prediction.label) || kind==='evidence' && !evidence_indexes.length)
          throw new AuditError('bad_request','请检查反馈类型、结论或所选证据。');
        const evidence = [...new Set<number>(evidence_indexes)].map(index=>({index,...prediction.evidence[index]}));
        const snapshot = await activeArtifacts(prediction.artifact_version);
        const title = snapshot?.resolve(prediction.rule_id,prediction.rule_version).policy.rule.title ?? prediction.rule_id;
        const productUnit = row.chat_task?.product ?? row.audit_unit_id;
        const {sku} = productIdentity(row.chat_task?.task ?? tasks.get(productUnit)?.[0]);
        const summary = [type, label && `期望 ${label}`, evidence.length && evidence.map(item=>'#'+(item.index+1)).join('、'), note.trim()].filter(Boolean).join(' · ');
        const saved=await store.recordRuleFeedback(id,dataKey,user.display_name,{ ...prediction,title },summary,
          {kind,run_id:auditFeedbackRun,audit_unit_id:prediction.audit_unit_id,product_unit:productUnit,sku,evidence,
            note:note.trim(),...(label && {expected:expected as string})});
        if (!saved) throw new AuditError('revision_conflict','请重新打开审单结果再提交。');
        return json(response,201,saved);
      }
      if (path === '/api/rule-feedback') {
        if (request.method === 'GET') {
          const status = address.searchParams.get('status') || undefined;
          if (status && !['pending','accepted','resolved','ignored'].includes(status)) throw new AuditError('bad_request', '请选择反馈状态。');
          if (operator) {
            if (address.searchParams.has('summary')) return json(response, 200, { pending: await store.pendingFeedbackCount() });
            return json(response, 200, listed(await store.ruleFeedback(status, undefined, query, page())));
          }
          if (address.searchParams.has('ids')) {
            const ids = address.searchParams.getAll('ids');
            if (ids.length>20 || ids.some(id=>!uuid.test(id))) throw new AuditError('bad_request','请选择有效的规则反馈。');
            return json(response,200,await store.feedbackForEmployee(dataKey,ids));
          }
          return json(response, 200, listed(await store.ruleFeedback(status, dataKey, query, page())));
        }
        if (!operator && request.method === 'POST') {
          const { id, rule_id, rule_version, artifact_version, note: input } = await requestBody(request);
          const note = typeof input === 'string' ? input.trim() : '';
          if (typeof id !== 'string' || !uuid.test(id) || typeof rule_id !== 'string' || !ruleIdentifier.test(rule_id)
            || typeof rule_version !== 'string' || !/^\d+(\.\d+)*$/.test(rule_version) || typeof artifact_version !== 'string'
            || !/^[\w.-]{1,128}$/.test(artifact_version) || !note || note.length > 1200) {
            throw new AuditError('bad_request', '请填写规则问题，最多 1200 字。');
          }
          const snapshot = await activeArtifacts(artifact_version);
          if (!snapshot?.entries.some(entry => entry.rule_id === rule_id && entry.rule_version === rule_version && entry.artifact_version === artifact_version)) {
            throw new AuditError('task_missing', '找不到这版规则。');
          }
          const { entry, policy } = snapshot.resolve(rule_id, rule_version);
          const saved = await store.recordRuleFeedback(id, dataKey, user.display_name, { ...entry, title: policy.rule.title }, note);
          if (!saved) throw new AuditError('revision_conflict', '请重新打开反馈表单再提交。');
          return json(response, 201, saved);
        }
        return json(response, 403, { code: 'operator_required', message: '无法打开此入口。' });
      }
      const feedbackId = /^\/api\/rule-feedback\/([a-f0-9-]+)$/.exec(path)?.[1];
      if (feedbackId && uuid.test(feedbackId) && request.method === 'PATCH') {
        if (!operator) return json(response, 403, { code: 'operator_required', message: '无法打开此入口。' });
        const { action, note } = await requestBody(request);
        if (action === 'accept') {
          const item = await store.feedbackById(feedbackId);
          if (!item) throw new AuditError('task_missing', '找不到这条反馈。');
          const active = await activeArtifacts();
          if (!active?.entries.some(entry => entry.rule_id === item.rule_id && entry.rule_version === item.rule_version))
            throw new AuditError('revision_conflict', '请先选择这条反馈对应的生效规则。');
          const { entry, policy } = active.resolve(item.rule_id, item.rule_version);
          const draft = await store.acceptFeedback(feedbackId, randomUUID(), policy.rule.title, policy.rule.rule_text, entry.rule_version, entry.artifact_version);
          if (!draft) throw new AuditError('revision_conflict', '这条反馈已处理。');
          return json(response, 201, { draft, note: item.note });
        }
        if ((action !== 'resolved' && action !== 'ignored') || typeof note !== 'string' || note.trim().length > 1200 || action === 'ignored' && !note.trim())
          throw new AuditError('bad_request', '请填写处理说明。');
        const item = await store.resolveFeedback(feedbackId, action, note.trim());
        if (!item) throw new AuditError('revision_conflict', '这条反馈已处理。');
        return json(response, 200, item);
      }
      if (path === '/api/supplier-cases' || path.startsWith('/api/supplier-cases/')) {
        if (path === '/api/supplier-cases' && request.method === 'GET') {
          const state = address.searchParams.get('state') || undefined;
          if (state && !['to_send', 'waiting', 'review', 'closed', 'cancelled'].includes(state))
            throw new AuditError('bad_request', '请选择有效的补证状态。');
          return json(response, 200, await chat.allSupplierCases({
            state, employee: address.searchParams.get('employee') || undefined, query,
          }));
        }
        if (path === '/api/supplier-cases/translate' && request.method === 'POST') {
          const { note } = await requestBody(request);
          if (typeof note !== 'string' || !note.trim() || note.length > 500)
            throw new AuditError('bad_request', '请先填写中文补拍要求。');
          return json(response, 200, { note_en: await chat.translateNote(runtime, note.trim()), note_source: note.trim() });
        }
        const opCase = /^\/api\/supplier-cases\/([0-9a-f-]+)(?:\/(receipt|original|recheck|review|cancel|remind))?$/.exec(path);
        if (!opCase || !uuid.test(opCase[1])) throw new AuditError('chat_missing', '找不到这条补证记录。');
        const [, caseId, action] = opCase;
        if (!action && request.method === 'GET') {
          const { owner: _owner, ...publicCase } = await chat.operatorSupplierCase(caseId);
          return json(response, 200, publicCase);
        }
        if (action === 'receipt' && (request.method === 'GET' || request.method === 'HEAD')) {
          const row = await chat.operatorSupplierCase(caseId);
          if (!row.receipt) return json(response, 404, { code: 'chat_file_missing', message: '该补证单尚未上传回件。' });
          const file = await chat.file(row.owner, row.receipt.id);
          const filename = encodeURIComponent(file.name).replace(/['()*]/g, (char) => '%' + char.charCodeAt(0).toString(16));
          const wantsPreview = address.searchParams.get('preview') === '1';
          if (wantsPreview && file.media_type === 'application/pdf') {
            const pdfPage = Number(address.searchParams.get('page') ?? 1);
            if (!Number.isSafeInteger(pdfPage) || pdfPage < 1 || pdfPage > 2000)
              throw new AuditError('bad_request', '请选择有效的回件页码。');
            const image = await renderChatPage(file.bytes, file.media_type, pdfPage);
            const bytes = Buffer.from(image.data, 'base64');
            response.writeHead(200, { 'content-type': image.mimeType, 'content-length': bytes.length,
              'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
            return response.end(request.method === 'HEAD' ? undefined : bytes);
          }
          const preview = wantsPreview && ['image/png', 'image/jpeg', 'image/webp', 'image/bmp'].includes(file.media_type);
          response.writeHead(200, {
            'content-disposition': `${preview ? 'inline' : 'attachment'}; filename*=UTF-8''${filename}`,
            'content-type': preview ? file.media_type : 'application/octet-stream', 'content-length': file.size,
            'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
          });
          return response.end(request.method === 'HEAD' ? undefined : file.bytes);
        }
        if (action === 'original' && (request.method === 'GET' || request.method === 'HEAD')) {
          const row = await chat.operatorSupplierCase(caseId);
          const unitKey = row.brief.unit;
          const matches = (m: Material) => m.material_id === row.brief.material && m.page_index === row.brief.page;
          let ownerKey = row.owner;
          const resolved = await resolveTask(unitKey, ownerKey).catch(() => undefined);
          let material = resolved?.task.materials.find(matches);
          if (!material && row.brief.product && row.brief.product !== unitKey) {
            const prod = await resolveTask(row.brief.product, ownerKey).catch(() => undefined);
            material = prod?.task.materials.find(matches);
          }
          if (!material) {
            const previous = await store.previousProductTask(ownerKey, row.brief.product ?? unitKey, row.brief.material, String(row.brief.page));
            material = previous?.task.materials.find(matches);
            if (previous && material) ownerKey = previous.actor;
          }
          if (!material || (!material.relative_path.startsWith('chat:') && !inputRoot))
            return json(response, 404, { code: 'material_missing', message: '找不到该补证单的原页材料。' });
          const image = await sourceImage(ownerKey, material);
          const bytes = Buffer.from(image.data, 'base64');
          response.writeHead(200, { 'content-type': image.mimeType, 'content-length': bytes.length });
          return response.end(request.method === 'HEAD' ? undefined : bytes);
        }
        if (request.method === 'POST' && action && ['recheck', 'review', 'cancel', 'remind'].includes(action)) {
          const rev = Number(address.searchParams.get('revision'));
          if (!Number.isSafeInteger(rev) || rev < 1) throw new AuditError('bad_request', '请重新打开补证单。');
          const args = await requestBody(request);
          if (action === 'cancel') {
            const { owner: _o, ...updated } = await chat.operatorCancelCase(caseId, rev);
            telemetry.record({ level: 'info', action: 'supplier.cancel', message: '运营取消补证单', trace_id: caseId });
            return json(response, 200, updated);
          }
          if (action === 'remind') {
            if (typeof args.note !== 'string') throw new AuditError('bad_request', '请填写督办说明。');
            const { owner: _o, ...updated } = await chat.operatorRemindCase(caseId, rev, user.display_name, args.note);
            telemetry.record({ level: 'info', action: 'supplier.remind', message: '运营发送补证督办', trace_id: caseId });
            return json(response, 200, { ...updated, rechecking: false });
          }
          if (action === 'recheck') {
            const pageNum = args.page === undefined ? undefined : Number(args.page);
            const { owner: _o, ...queued } = await chat.operatorRecheckCase(chatTools, runtime, caseId, rev, pageNum);
            telemetry.record({ level: 'info', action: 'supplier.recheck', message: '运营发起回件重审', trace_id: caseId });
            return json(response, 202, queued);
          }
          if (typeof args.accept !== 'boolean' || typeof args.note !== 'string')
            throw new AuditError('bad_request', '请填写复核结论和说明。');
          const { owner: _o, ...reviewed } = await chat.operatorReviewCase(chatTools, runtime, caseId, rev, user.display_name, {
            accept: args.accept, note: args.note,
            noteEn: typeof args.note_en === 'string' ? args.note_en : undefined,
            noteSource: typeof args.note_source === 'string' ? args.note_source : undefined,
            runId: args.run_id,
          });
          telemetry.record({ level: 'info', action: 'supplier.review', message: args.accept ? '运营复核结单' : '运营退回重拍', trace_id: caseId });
          return json(response, 200, reviewed);
        }
        return json(response, 405, { code: 'method_not_allowed', message: '无法执行这个补证管理操作。' });
      }
      if (path === '/api/chat' || path.startsWith('/api/chat/')) {
        const operatorChatTools: OperatorTools | undefined = operator ? {
          displayName: user.display_name,
          async analyzeRule(prompt, signal) {
            const sessionRuntime = dataKey === user.username
              ? runtime : { ...runtime, data: join(runtime.data, 'agent-accounts', dataKey) };
            const result = await analyze(sessionRuntime, prompt, undefined, signal, record);
            return { text: result.text };
          },
          async searchRuns(filters) {
            let employeeActor: string | undefined;
            if (filters.employee) {
              const staff = await auth.staffIdentity(filters.employee, true).catch(() => null);
              if (!staff) return { total: 0, items: [] };
              employeeActor = staff.dataKey;
            }
            const matchingUnits = filters.query
              ? [...tasks.values()].filter(([unit]) => [unit.audit_unit_id, productIdentity(unit).product_name, productIdentity(unit).sku]
                  .some(v => v?.toLowerCase().includes(filters.query!.toLowerCase()))).map(([unit]) => unit.audit_unit_id)
              : [];
            const result = await store.history(filters.state, filters.query ?? '', employeeActor, filters.label, matchingUnits,
              { page: 1, pageSize: 20 }, filters.rule, false, filters.recent === true);
            return {
              total: 'total' in result ? result.total : result.items.length,
              items: result.items.map(({ actor, ...row }) => ({
                ...row,
                submitted_by: typeof actor === 'string' ? actor.replace(/^~(?:employee|operator)~/, '') : undefined,
              })),
            };
          },
          async readRun(runId) {
            const row = await store.get(runId);
            if (!row) throw new AuditError('run_missing', '找不到这条审单记录。');
            const detail = await auditResponse(row, dataKey, true);
            const { trace: _trace, ...compact } = detail as Record<string, unknown>;
            return compact;
          },
          submitManualReview(runId, payload) {
            return submitManualReview(runtime, runId, dataKey, user.display_name, payload);
          },
          async listFeedback(filters) {
            const result = await store.ruleFeedback(filters.status, undefined, filters.query ?? '', { page: 1, pageSize: 20 });
            return { total: result.total, items: result.items };
          },
          async handleFeedback(id, action, note = '') {
            if (action === 'accept') {
              const item = await store.feedbackById(id);
              if (!item) throw new AuditError('task_missing', '找不到这条反馈。');
              const active = await activeArtifacts();
              if (!active?.entries.some(entry => entry.rule_id === item.rule_id && entry.rule_version === item.rule_version))
                throw new AuditError('revision_conflict', '请先选择这条反馈对应的生效规则。');
              const { entry, policy } = active.resolve(item.rule_id, item.rule_version);
              const draft = await store.acceptFeedback(id, randomUUID(), policy.rule.title, policy.rule.rule_text, entry.rule_version, entry.artifact_version);
              if (!draft) throw new AuditError('revision_conflict', '这条反馈已处理。');
              return { draft, note: item.note };
            }
            if (action === 'ignored' && !note.trim()) throw new AuditError('bad_request', '忽略反馈时请填写处理说明。');
            const item = await store.resolveFeedback(id, action, note.trim());
            if (!item) throw new AuditError('revision_conflict', '这条反馈已处理。');
            return item;
          },
          async listReleases() {
            if (!releases) return { active: null, candidates: [] };
            return releases.list();
          },
          proposeCorrection(body,progress,signal) {
            return correctFromInput(runtime, body,progress,signal);
          },
        } : undefined;
        return await chat.request(request, response, address, runtime, dataKey, chatTools,
          () => requestBody(request), (status, value) => json(response, status, value), operatorChatTools, user.display_name);
      }
      if (path === '/api/employees') {
        if (request.method === 'GET') {
          const filter = address.searchParams.get('state');
          if (filter && filter !== 'enabled' && filter !== 'disabled') throw new AuditError('bad_request', '请选择员工状态。');
          const rows = await auth.staff(query, filter, page());
          const chosen = Array.isArray(rows) ? rows : rows.items;
          const metrics = await store.staffActivity(chosen.map(row => row.dataKey));
          return json(response, 200, mapPage(rows, ({ dataKey: key, last_seen, ...row }) => {
            const activity = metrics.get(key);
            const recent = [last_seen, activity?.last_run].filter(Boolean).sort((a,b) => Date.parse(String(b)) - Date.parse(String(a)))[0];
            return { ...row, runs: activity?.runs ?? 0, last_active: recent ?? null };
          }));
        }
        if (request.method === 'POST') return json(response, 201, await auth.createStaff(await requestBody(request)));
        if (request.method==='PATCH' || request.method==='DELETE') {
          const remove=request.method==='DELETE';
          const input=await requestBody(request);
          const updated=await auth.updateStaff(input.username,remove?undefined:input.enabled,remove?{}:input,remove);
          if (!updated.enabled) {
            const staff=await auth.staffIdentity(updated.username,true);
            const cancelled=await store.cancelStaffBatches(batchWorkspace,staff.dataKey).catch(error=>{
              telemetry.record({level:'warn',action:'batch.disable_employee',message:'已停用员工，批次将在下一轮调度停止',
                code:error instanceof AuditError ? error.code : 'postgres_unavailable'});
              return [];
            });
            for (const run of cancelled) activeAudits.get(run)?.controller.abort();
          }
          return json(response,200,updated);
        }
      }
      const employeeId = /^\/api\/employees\/([a-z0-9_.-]+)$/.exec(path)?.[1];
      if (employeeId && request.method === 'GET') {
        const { dataKey: key, ...employee } = await auth.staffIdentity(employeeId);
        const [runs, feedback] = await Promise.all([store.history(undefined, '', key), store.ruleFeedback(undefined, key)]);
        return json(response, 200, { ...employee, runs: runs.items.slice(0, 12).map(({actor: _, ...row}) => row), feedback: feedback.items.slice(0, 12) });
      }
      if (path === '/api/benchmarks' && request.method === 'GET') return json(response,200,await benchmarks.list());
      const benchmark = /^\/api\/benchmarks\/([a-zA-Z0-9_-]+)(?:\/(plugins|ledger|material|annotations|item|retry-plugin))?$/.exec(path);
      if (benchmark) {
        const [, id, view] = benchmark;
        if (request.method === 'POST' && view === 'retry-plugin')
          return json(response,200,await benchmarks.retryPlugin(id,(await requestBody(request)).plugin));
        if (request.method === 'POST' && view === 'annotations') {
          const {targets}=await requestBody(request,1024*1024);
          if (targets!==undefined && !releases) throw new AuditError('input_not_configured','请先载入验证材料。');
          const custom=targets===undefined ? undefined : {input:await releases!.annotationInput(),targets};
          return json(response,202,await benchmarks.startAnnotation(id,custom));
        }
        if (request.method === 'GET') {
          if (view === 'ledger') return json(response,200,benchmarks.ledger(id));
          if (view === 'plugins') return json(response,200,benchmarks.plugin(id));
          const unit = address.searchParams.get('unit') ?? '';
          if (view === 'material') {
            const image = await benchmarks.material(id,unit,address.searchParams.get('id') ?? '',address.searchParams.get('page') ?? '',
              address.searchParams.get('annotation'));
            response.writeHead(200,{'content-type':image.mimeType});
            return response.end(Buffer.from(image.data,'base64'));
          }
          if (view === 'item') return json(response,200,benchmarks.prediction(id,unit) ?? null);
          return json(response,200,await benchmarks.summary(id));
        }
      }
      if (path === '/api/releases' || path.startsWith('/api/releases/')) {
        if (!releases) throw new AuditError('input_not_configured', '请先载入商品样本和当前规则。');
        const action = path.slice('/api/releases'.length);
        if (!action && request.method === 'GET') {
          const paging = page();
          const status = address.searchParams.get('state') || '';
          return json(response, 200, paging ? await releases.paged(paging, query, status, address.searchParams.get('candidate')) : await releases.list());
        }
        if (action === '/sample-feedback' && request.method === 'GET') {
          response.setHeader('content-disposition', 'attachment; filename="o2-public-feedback.json"');
          return json(response, 200, await releases.sampleFeedback(address.searchParams.get('active') === '1'));
        }
        if (action === '/plugins' && request.method === 'PATCH') {
          const body = await requestBody(request);
          return json(response, 200, await releases.setPlugin(body.id, body.enabled));
        }
        if (action === '/validation-set' && request.method === 'GET') return json(response,200,await releases.datasetStatus());
        if (action === '/validation-set' && request.method === 'PATCH') return json(response,200,await releases.selectDataset((await requestBody(request)).source));
        if (action === '/validation-set' && request.method === 'POST') {
          return json(response, 200, await releases.saveDataset(await requestBody(request, 64 * 1024 * 1024)));
        }
        if (action === '/compare' && request.method === 'POST') {
          const body = await requestBody(request, 2 * 1024 * 1024);
          return json(response, 200, await releases.compareFiles(body.baseline, body.candidate));
        }
        if (action === '/corrections' && request.method === 'POST') {
          const body = await requestBody(request);
          return json(response, 201, await correctFromInput(runtime, body));
        }
        if (action === '/candidate' && request.method === 'POST') {
          const body = await requestBody(request);
          return json(response, 201, await releases.generate(runtime, body.feedback));
        }
        if (request.method === 'POST' && (action === '/draft-candidate' || action === '/build-candidate')) {
          const body = await requestBody(request);
          if (typeof body.id !== 'string' || !uuid.test(body.id)) throw new AuditError('bad_request', '来源编号无效。');
          if (action === '/build-candidate') return json(response, 201, await releases.stageBuild(await workflow.built(body.id)));
          const draft = await store.draft(body.id,undefined,true);
          if (!draft || draft.revision !== revision(body.revision))
            throw new AuditError('revision_conflict', '草稿已更新，请刷新后重新提交。');
          if (draft.status !== 'review') throw new AuditError('bad_request', '请先把修订保存为待审。');
          return json(response, 201, await releases.stageDraft(runtime, draft));
        }
        if ((action === '/check' || action === '/verify') && request.method === 'POST') {
          const body = await requestBody(request);
          return json(response, 202, await releases.check(runtime, body.id, body.scope));
        }
        if ((action === '/cancel' || action === '/resume') && request.method === 'POST') {
          const body = await requestBody(request);
          return json(response, 202, action === '/cancel' ? await releases.cancel(body.id) : await releases.resume(runtime,body.id));
        }
        if (action === '/active' && request.method === 'PATCH') {
          const body = await requestBody(request);
          const switched = await releases.switch(body.id, body.notify === true, body.formal === true);
          telemetry.record({ level: 'info', action: 'release.switch',trace_id:randomUUID(),state:'completed',message:'已切换线上规则版本' });
          return json(response, 200, switched);
        }
        const candidate = /^\/candidate\/([a-f0-9-]+)(\/diff)?$/.exec(action);
        if (candidate && uuid.test(candidate[1])) {
          if (request.method === 'GET' && candidate[2]) return json(response, 200, await releases.versionDiff(candidate[1]));
          if (request.method === 'PATCH' && !candidate[2]) return json(response, 200, await releases.updateCandidate(candidate[1], (await requestBody(request)).note));
          if (request.method === 'DELETE' && !candidate[2]) return json(response, 200, await releases.updateCandidate(candidate[1], undefined, true));
        }
        const inspection=/^\/report\/([0-9a-f-]+)\/(material|item)$/.exec(action);
        const pluginRetry=/^\/report\/([0-9a-f-]+)\/retry-plugin$/.exec(action);
        if (pluginRetry && uuid.test(pluginRetry[1]) && request.method==='POST')
          return json(response,200,await releases.retryPlugin(runtime,pluginRetry[1],(await requestBody(request)).plugin));
        if (inspection && uuid.test(inspection[1]) && request.method==='GET') {
          const unit=address.searchParams.get('unit') ?? '';
          if (inspection[2]==='item') return json(response,200,await releases.reportItem(inspection[1],unit));
          const image=await releases.reportImage(inspection[1],unit,
            address.searchParams.get('id') ?? '',address.searchParams.get('page') ?? '');
          response.writeHead(200,{'content-type':image.mimeType});
          return response.end(Buffer.from(image.data,'base64'));
        }
        const specific = /^\/(report|feedback|corrections)\/([0-9a-f-]+)$/.exec(action);
        if (request.method === 'GET' && specific && uuid.test(specific[2])) {
          if (specific[1] === 'corrections') return json(response, 200, await releases.correctionDetails(specific[2]));
          const result = specific[1] === 'report'
            ? await (address.searchParams.get('view') === 'plugins' ? releases.reportWithPluginRetries(specific[2]) : releases.report(specific[2]))
            : await releases.feedback(specific[2]);
          if (address.searchParams.has('download')) response.setHeader('content-disposition', `attachment; filename="o2-${specific[1]}-${specific[2]}.json"`);
          const paging = page();
          if (specific[1] === 'report' && address.searchParams.get('view') === 'plugins') {
            const referenced = new Set<string>();
            for (const plugin of result.plugins ?? []) {
              const metrics = plugin.report?.metrics;
              const correct = new Set(metrics?.correct_ids ?? []);
              for (const id of Object.keys(metrics?.outcomes ?? {})) if (!correct.has(id)) referenced.add(id);
              for (const id of Object.keys(metrics?.issues ?? {})) referenced.add(id);
              for (const row of [...plugin.report?.diagnostics ?? [], ...plugin.report?.errors ?? []]) {
                if (row.audit_unit_id) referenced.add(row.audit_unit_id);
              }
            }
            const evaluated = await releases.reportTasks(specific[2]);
            const products = Object.fromEntries([...referenced].map(id => {
              const task = evaluated.get(id);
              const identity = productIdentity(task);
              return [id, { name: identity.product_name || identity.sku || (task ? `商品 ${id.slice(-8).toUpperCase()}` : '商品记录'), rule: task?.rule_id }];
            }));
            return json(response, 200, { plugins: result.plugins ?? [], products });
          }
          if (specific[1] === 'report' && result.comparison && paging && !address.searchParams.has('download')) {
            const { comparison, ...metadata } = result;
            const { baseline, candidate, fixed_ids, new_error_ids, unchanged_ids, ...summary } = comparison;
            const groups = { fixed: fixed_ids, error: new_error_ids,
              unchanged: unchanged_ids.filter((id: string) => baseline.outcomes[id] === candidate.outcomes[id]),
              changed: unchanged_ids.filter((id: string) => baseline.outcomes[id] !== candidate.outcomes[id]),
            } as Record<string, string[]>;
            const inspected=await releases.reportTasks(specific[2]);
            const state = address.searchParams.get('state') || '';
            const rows = Object.entries(groups).flatMap(([change, ids]) => !state || change === state ? ids.map((id) => {
              const task = inspected.get(id);
              const product = productIdentity(task);
              return { id, ...product, product_label: product.product_name || product.sku || (task ? `商品 ${id.slice(-8).toUpperCase()}` : undefined),
                rule_id: task?.rule_id, change, baseline: baseline.outcomes[id], candidate: candidate.outcomes[id] };
            }) : []).filter(row => !query || [row.id, row.product_name, row.sku, row.rule_id].some(value => value?.toLowerCase().includes(query.toLowerCase())));
            const { outcomes: _baseline, ...baselineMetrics } = baseline;
            const { outcomes: _candidate, ...candidateMetrics } = candidate;
            return json(response, 200, { ...metadata, comparison: { ...summary, baseline: baselineMetrics, candidate: candidateMetrics,
              counts: Object.fromEntries(Object.entries(groups).map(([key, ids]) => [key, ids.length])) }, results: paginate(rows, paging) });
          }
          return json(response, 200, result);
        }
        return json(response, 404, { code: 'not_found', message: '找不到该入口' });
      }
      if (request.method === 'GET' || (request.method === 'HEAD' && path === '/api/material')) {
        if (path === '/api/status') return json(response, 200, { postgres: await store.status(), modelReady: Boolean(runtime.model.key) && modelHealth(runtime.model).state !== 'failed', modelHealth:modelHealth(runtime.model), taskCount: tasks.size,
          ruleCount: artifacts?.entries.length ?? 0, active, concurrency: runtime.modelConcurrency });
        if (path === '/api/settings') return json(response, 200, settings.read(runtime));
        if (path === '/api/workflow') {
          const paging = page();
          if (!paging) {
            const rows = await workflow.list();
            if (rows.some((row) => row.state === 'queued' || row.state === 'running')) workflow.kick();
            return json(response, 200, rows);
          }
          const counts = await workflow.counts();
          const active = counts.queued + counts.running > 0;
          if (active) workflow.kick();
          const state = address.searchParams.get('state') ?? '';
          if (state === 'import_error') {
            const report = await workflow.lastImport();
            const issues = (report?.report.errors ?? []).filter((issue: { rule_id?: string; message: string }) =>
              [issue.rule_id, issue.message].some(value => value?.toLowerCase().includes(query.toLowerCase())));
            return json(response, 200, { ...paginate(issues, paging), counts, active });
          }
          return json(response, 200, { ...await workflow.page(query, state, paging), counts, active });
        }
        if (path === '/api/workflow/impact') return json(response,200,await workflow.impact(
          address.searchParams.get('capability') ?? undefined,address.searchParams.get('rule') ?? undefined));
        if (path === '/api/workflow/ledger') {
          const built=await workflow.list();
          const measured=await benchmarks.recentLedger();
          return json(response,200,{built, measured});
        }
        if (path === '/api/workflow/source') {
          const source = await workflow.source(address.searchParams.get('id') ?? '');
          return json(response, source ? 200 : 404, source ? { ...source, signature: sha256(JSON.stringify(source)) } : { code: 'rule_missing', message: '未导入此规则。' });
        }
        if (path === '/api/workflow/imports') return json(response, 200, await workflow.lastImport());
        if (path === '/api/predictions/export') {
          const batch = address.searchParams.get('batch_id');
          if (batch !== null) return await exportBatch(response,batch);
          const snapshot = await activeArtifacts();
          const artifactVersions = new Map(snapshot?.entries.map((entry) => [`${entry.rule_id}@${entry.rule_version}`, entry.artifact_version]));
          const units = [...tasks.values()].flatMap(([{ audit_unit_id, rule_id, rule_version }]) => {
            const artifact_version = artifactVersions.get(`${rule_id}@${rule_version}`);
            return artifact_version ? [{ audit_unit_id, rule_id, rule_version, artifact_version }] : [];
          });
          const predictions = await store.predictions(units);
          if (!predictions.length) return json(response, 404, { code: 'predictions_missing', message: '当前版本暂无可导出的审单结果。' });
          response.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'content-disposition': 'attachment; filename="o2-predictions.jsonl"' });
          return response.end(jsonl(predictions));
        }
        if (path === '/api/metrics') return json(response, 200, await telemetry.metrics(address.searchParams.get('range') === '7d' ? 168 : 24));
        if (path === '/api/overview/queue') {
          const [feedback, versions, failed, supplier] = await Promise.all([
            store.pendingFeedbackCount(),
            releases?.paged({ page: 1, pageSize: 20 }, '', 'ready'),
            store.recentFailures(),
            chat.supplierCaseSummary().catch(() => ({ to_send: 0, waiting: 0, review: 0, pending: 0 })),
          ]);
          return json(response, 200, { feedback, ready: versions?.ready ?? 0, failed, supplierReview: supplier.review, supplierPending: supplier.pending });
        }
        if (path === '/api/logs') {
          const paging = page();
          return json(response, 200, paginate(await telemetry.logs(address.searchParams.get('level') ?? undefined, query, paging ? Infinity : undefined,
            address.searchParams.get('trace') || undefined), paging));
        }
        if (path === '/api/traces') {
          const paging = page();
          if (!paging) return json(response, 200, await telemetry.traces());
          const kind = address.searchParams.get('kind');
          const state = address.searchParams.get('state');
          const order = address.searchParams.get('order');
          const rows = (await telemetry.traces(Infinity)).filter(row => (!state || row.state === state) &&
            (!kind || row.action.startsWith(kind + '.')) && (!query || [row.trace_id, row.unit_id, row.action, row.message].some(value => value?.toLowerCase().includes(query.toLowerCase()))));
          if (order === 'oldest') rows.reverse();
          if (order === 'duration') rows.sort((a, b) => (b.duration_ms ?? -1) - (a.duration_ms ?? -1));
          return json(response, 200, paginate(rows, paging));
        }
        const traceKey = path.slice('/api/traces/'.length);
        if (path.startsWith('/api/traces/') && uuid.test(traceKey)) {
          const events = await telemetry.trace(traceKey);
          return json(response, events.length ? 200 : 404, events.length ? events : { code: 'trace_missing', message: '找不到这条运行链路。' });
        }
        if (path === '/api/memory') {
          let rules = await projectRules(query);
          if (address.searchParams.get('latest') === '1') {
            const latest = new Map<string, typeof rules[number]>();
            const favorites = address.searchParams.has('favorites')
              ? new Set((address.searchParams.get('favorites') ?? '').split(',').filter(id => ruleIdentifier.test(id))) : null;
            const order = new Intl.Collator('en', { numeric: true });
            for (const row of rules) {
              const entry = row.entry;
              if (favorites && !favorites.has(entry.rule_id)) continue;
              const previous = latest.get(entry.rule_id);
              if (!previous || order.compare(entry.rule_version, previous.entry.rule_version) > 0) latest.set(entry.rule_id, row);
            }
            rules = [...latest.values()];
          }
          return json(response, 200, mapPage(paginate(rules, page()), ({entry, policy}) => ({
            rule_id: entry.rule_id, rule_version: entry.rule_version, artifact_version: entry.artifact_version, title: policy.rule.title,
          })));
        }
        if (path === '/api/rule-updates') return json(response, 200, await releases?.updates() ?? []);
        if (path === '/api/memory/history') {
          const id = address.searchParams.get('rule') ?? '';
          if (!ruleIdentifier.test(id)) throw new AuditError('bad_request', '规则编号无效。');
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
            return json(response, 404, { code: 'rule_missing', message: '找不到这版规则，请返回规则库重新选择。' });
          }
          const { entry, policy, plan, dependencies } = snapshot.resolve(id, version);
          const prepared = policy.rule.required_metadata?.length ? policy.rule.required_metadata : plan?.metadata_fields ?? [];
          const requirements = prepared.map(catalogRequirement);
          if (!operator) return json(response,200,{title:policy.rule.title,body:policy.rule.rule_text,artifactVersion:entry.artifact_version,requirements});
          const measured = (await benchmarks.recentLedger()).find(row => row.artifact_sha256 === entry.sha256);
          return json(response, 200, { title: policy.rule.title, body: policy.rule.rule_text, sha256: entry.sha256, artifactVersion: entry.artifact_version,
            checks: (policy.review ?? []).map(check => ({ id: check, text: reviewChecks[check].instruction })),
            execution: { plan, sop:policy.sop, verification:policy.verification, guidance:policy.guidance, models:policy.models,
              capabilities:policy.atomic_capabilities, dependencies, measured } });
        }
        if (path === '/api/drafts') return json(response, 200, listed(await store.listDrafts(query, address.searchParams.get('deleted') === '1', draftOwner, page(),operator)));
        if (path === '/api/tasks') {
          const states = operator ? new Map() : await productProgress(dataKey,[...tasks.keys()]);
          return json(response, 200, [...tasks.values()].map(([task]) => ({
          audit_unit_id: task.audit_unit_id, rule_id: task.rule_id, rule_version: task.rule_version,
          material_pages: task.materials.length, material_state:task.materials.length ? 'ready' : 'awaiting_materials',
          ...productIdentity(task), ...(states.get(task.audit_unit_id) ?? {workflow_status:'pending',audit_state:'pending',last_verdict:null}),
        })));
        }
        if (path === '/api/task') {
          const unitId = address.searchParams.get('unit') ?? '';
          const saved = await store.chatTask(unitId, dataKey);
          const head = !operator && !saved && await store.productMaterials(dataKey,unitId);
          const task = saved?.task ?? (head ? head.task : undefined) ?? tasks.get(unitId)?.[0] ?? await catalogTask(unitId,dataKey);
          if (!task) return json(response, 404, { code: 'task_missing', message: '找不到该商品。' });
          const snapshot = await activeArtifacts(saved?.artifact);
          if (!snapshot) throw new AuditError('rule_not_built', '请先构建规则版本。');
          const { entry, policy } = snapshot.resolve(task.rule_id, task.rule_version);
          const materials = await describeSources(task.materials,dataKey);
          return json(response, 200, { materials, ...productIdentity(task), rule_id: task.rule_id, rule_version: task.rule_version, title: policy.rule.title, rule: policy.rule.rule_text, version: entry.artifact_version });
        }
        if (path === '/api/runs') {
          const employee = operator ? address.searchParams.get('employee') : null;
          let actor = !operator || address.searchParams.get('mine') === '1' ? dataKey : undefined;
          if (employee) {
            try { actor = (await auth.staffIdentity(employee, true)).dataKey; }
            catch (error) {
              if (!(error instanceof AuditError) || !['account_missing','bad_request','invalid_username'].includes(error.code)) throw error;
              actor = '';
            }
          }
          const label = address.searchParams.get('label') || undefined;
          const matching = query ? [...tasks.values()].filter(([task]) => Object.values(productIdentity(task)).some(value => value?.toLowerCase().includes(query.toLowerCase())))
            .map(([task]) => task.audit_unit_id) : [];
          const format = operator ? address.searchParams.get('format') : null;
          const exporting = format === 'csv' || format === 'jsonl';
          const paging = exporting ? undefined : page();
          const runs = await store.history(address.searchParams.get('state') || undefined, query, actor, label, matching, paging,
            operator ? address.searchParams.get('rule') || undefined : undefined, exporting,
            address.searchParams.get('range') === '24h');
          const items = runs.items.map(({ actor: owner, product_name, sku, ...row }) => ({
            ...row, ...productIdentity(tasks.get(row.audit_unit_id)?.[0] ?? { metadata: { product_name, sku } }),
            ...(operator && { submitted_by: owner?.replace(/^~(?:employee|operator)~/, '') }),
          }));
          if (exporting) {
            response.writeHead(200, { 'content-type': (format === 'csv' ? 'text/csv' : 'application/x-ndjson') + '; charset=utf-8',
              'content-disposition': `attachment; filename="o2-audit-runs.${format}"` });
            if (format === 'jsonl') return response.end(jsonl(items.map(({applicability: _applicability,...item})=>item)));
            const fields = ['created_at','product_name','sku','rule_id','rule_version','state','label','manual_decision','manual_reviewer','submitted_by','latency_ms','run_id'];
            const quote = (value: unknown) => {
              const text = String(value ?? '');
              return '"' + (/^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(text) ? "'" : '') + text.replaceAll('"', '""') + '"';
            };
            return response.end('\uFEFF' + [fields.join(','), ...items.map(row => fields.map(field => quote(row[field as keyof typeof row])).join(','))].join('\r\n'));
          }
          return json(response, 200, paging ? { ...runs, items } : items);
        }
        if (path === '/api/runs/summary') return json(response, 200, await store.auditSummary(dataKey));
        if (path === '/api/runs/reviews') return json(response, 200, await store.recentReviewsForActor(dataKey));
        if (path === '/api/audit-approvals') {
          const unit = address.searchParams.get('unit') ?? '';
          if (!tasks.has(unit) && !await catalogTask(unit,dataKey)) throw new AuditError('task_missing', '找不到待审商品。');
          return json(response, 200, await store.auditApprovals(dataKey, unit));
        }
        const runId = path.slice('/api/runs/'.length);
        if (path.startsWith('/api/runs/') && uuid.test(runId)) {
          const run = await store.get(runId, operator ? undefined : dataKey);
          if (!run) return json(response, 404, { code: 'run_missing', message: '执行记录不存在。' });
          return json(response,200,await auditResponse(run,dataKey,operator));
        }
        if (path === '/api/material') {
          const unitId = address.searchParams.get('unit') ?? '';
          const selectedRun = address.searchParams.get('run');
          const archivedView = selectedRun && uuid.test(selectedRun) ? await store.get(selectedRun,operator ? undefined : dataKey) : undefined;
          if (selectedRun && (!uuid.test(selectedRun) || !archivedView || archivedView.audit_unit_id!==unitId))
            return json(response,404,{code:'material_missing',message:'找不到该次审单的材料。'});
          const managed = !selectedRun && operator && unitId.startsWith('chat-') && uuid.test(unitId.slice(5)) ? await store.get(unitId.slice(5)) : undefined;
          let owner = archivedView?.actor ?? (managed?.audit_unit_id === unitId && managed?.chat_task ? managed.actor : dataKey);
          const page = address.searchParams.get('page');
          const materialId = address.searchParams.get('id') ?? '';
          const task = archivedView?.chat_task?.task ?? (await store.chatTask(unitId, owner))?.task ?? tasks.get(unitId)?.[0] ?? await catalogTask(unitId,owner);
          const matches = (m: Material) => m.material_id === materialId && (page === null || String(m.page_index) === page);
          let material = task?.materials.find(matches);
          if (!material && !archivedView?.chat_task && !operator) {
            const head = await store.productMaterials(owner,unitId);
            material = head?.task.materials.find(matches);
          }
          if (!material && !archivedView?.chat_task && productKey(unitId)) {
            const previous = await store.previousProductTask(operator ? undefined : owner, unitId, materialId, page ?? undefined);
            material = previous?.task.materials.find(matches);
            if (previous && material) owner = previous.actor;
          }
          if (!material || (!material.relative_path.startsWith('chat:') && !inputRoot)) return json(response, 404, { code: 'material_missing', message: '找不到该商品的这份材料。' });
          try {
            const image = await sourceImage(owner, material);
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
      if (request.method === 'POST' && path === '/api/settings/test') {
        const { service, values, recipient, suppliers, profile, action } = await requestBody(request,512 * 1024);
        if (service==='mail') {
          const to=emailAddress(recipient);
          const mail=options.authMailer ?? smtpMailer(settings.mailEnvironment(values));
          if (!mail) return json(response,200,{ok:false,message:'请填写 SMTP 地址和发件邮箱。'});
          try { await mail(to,'test',''); return json(response,200,{ok:true,message:'测试邮件已发送。'}); }
          catch { return json(response,200,{ok:false,message:'无法发送测试邮件，请核对 SMTP 地址和凭据。'}); }
        }
        if (service === 'database') {
          const pending = settings.databaseProbe(values);
          const { reachable: ok } = await (pending ? databaseStatus(undefined, pending) : store.status(true));
          return json(response, 200, { ok,
            message: !ok ? '无法连接数据库，请检查地址和密码。' : pending ? '新连接可用。保存后将切换数据库。' : '数据库连接成功。' });
        }
        if (service !== 'model') throw new AuditError('bad_request', '请选择要测试的服务。');
        const started=performance.now();
        const latency=()=>Math.round(performance.now()-started);
        const diagnostic=(error:AuditError)=>({ok:false as const,status:error instanceof ModelHttpError ? error.status : null,
          code:error.code,message:error.message});
        try {
          const target=settings.modelCandidate(runtime,suppliers,profile);
          if (!target.key?.trim()) throw new AuditError('model_key_missing','请先填写该供应商的 API Key。');
          if (action==='list') {
            const {models,status}=await fetchModelList(target,AbortSignal.any([shutdown.signal,AbortSignal.timeout(8000)]));
            return json(response,200,{ok:true,models,status,latency_ms:latency(),message:'已获取模型列表。'});
          }
          const ids=[...new Set([target.vision,target.rule].filter(Boolean))];
          if (!ids.length) throw new AuditError('model_not_configured','请先填写至少一个看图模型或对话模型。');
          const results=await Promise.all(ids.map(async id=>{
            const began=performance.now();
            try {
              const status=await probeChat(target,id,AbortSignal.any([shutdown.signal,AbortSignal.timeout(12000)]));
              recordModelCheck(target,id);
              return {id,ok:true as const,status,latency_ms:Math.round(performance.now()-began)};
            } catch (error) {
              if (!(error instanceof AuditError)) throw error;
              recordModelCheck(target,id,error.code,error.message);
              return {id,...diagnostic(error),latency_ms:Math.round(performance.now()-began)};
            }
          }));
          const failed=results.find(result=>!result.ok);
          const duration=latency();
          return json(response,200,{ok:!failed,results,status:failed ? failed.status : results[0].status,
            latency_ms:duration,...(failed?.code && {code:failed.code}),
            message:failed ? failed.id+' · '+failed.message : '连接成功 · '+duration+' ms'});
        } catch (error) {
          if (!(error instanceof AuditError)) throw error;
          return json(response,200,{...diagnostic(error),latency_ms:latency()});
        }
      }
      if (request.method === 'PATCH' && path === '/api/settings') {
        if (savingConfiguration) throw new AuditError('settings_conflict','配置正在保存，请稍后重试。');
        savingConfiguration=true;
        let nextRuns:Awaited<ReturnType<PgRuns['prepareDatabase']>>|undefined;
        let nextChat:Awaited<ReturnType<EmployeeChat['prepareDatabase']>>|undefined;
        try {
          const payload=await requestBody(request,512 * 1024);
          const database=settings.databaseCandidate(payload.values);
          if (database) {
            if (payload.revision!==settings.read(liveConfig).revision) throw new AuditError('settings_conflict','配置已更新，请刷新。');
            const [runs,conversations]=await Promise.allSettled([store.prepareDatabase(database),chat.prepareDatabase(database)]);
            if (runs.status==='fulfilled') nextRuns=runs.value;
            if (conversations.status==='fulfilled') nextChat=conversations.value;
            if (!nextRuns || !nextChat) throw new AuditError('postgres_unavailable','无法初始化新的数据库连接，当前连接仍可用。');
            if (activeAudits.size || chat.busy || batchWorker || workflow.busy || releases?.busy)
              throw new AuditError('check_busy','有审核任务正在运行，请结束任务后切换数据库。');
          }
          const updated=settings.save(liveConfig,payload);
          if (database && nextRuns && nextChat) {
            store.reconfigure(nextRuns);
            chat.reconfigure(nextChat);
            settings.markDatabaseActive(database);
            nextRuns=undefined;
            nextChat=undefined;
          }
          liveConfig=updated.live;
          modelSlots.update(liveConfig.modelConcurrency);
          store.invalidateStatus();
          recovery.setMailer(options.authMailer ?? smtpMailer(settings.mailEnvironment()));
          telemetry.record({level:'info',action:'settings.save',message:'服务配置已生效。'});
          return json(response,200,settings.read(liveConfig));
        } finally {
          savingConfiguration=false;
          await Promise.allSettled([nextRuns?.close(),nextChat?.close()]);
        }
      }
      const draftId = path.slice('/api/drafts/'.length);
      const draftHistory = /^\/api\/drafts\/([a-f0-9-]+)\/history$/.exec(path)?.[1];
      if (request.method === 'GET' && draftHistory && uuid.test(draftHistory)) {
        const versions = await store.draftHistory(draftHistory, draftOwner);
        return json(response, versions.length ? 200 : 404, versions.length ? versions : { code: 'draft_missing', message: '找不到这份规则草稿。' });
      }
      const restoreId = /^\/api\/drafts\/([a-f0-9-]+)\/restore$/.exec(path)?.[1];
      if (request.method === 'POST' && restoreId && uuid.test(restoreId)) {
        const payload = await requestBody(request);
        const restored = await store.setDraftDeleted(restoreId, revision(payload.revision), false, draftOwner);
        if (!restored) return json(response, 409, { code: 'revision_conflict', message: '草稿已变更，请刷新后重试' });
        telemetry.record({ level: 'info', action: 'draft.restore', message: '已恢复规则草稿' });
        return json(response, 200, { restored });
      }
      if (path.startsWith('/api/drafts/') && uuid.test(draftId)) {
        if (request.method === 'GET') {
          const draft = await store.draft(draftId, draftOwner,operator);
          return json(response, draft ? 200 : 404, draft ?? { code: 'draft_missing', message: '找不到这份规则草稿。' });
        }
        if (request.method === 'PATCH' || request.method === 'DELETE') {
          const payload = await requestBody(request);
          const version = revision(payload.revision);
          const result = request.method === 'PATCH' ? await store.updateDraft(draftId, version, draftInput(payload), draftOwner) : await store.setDraftDeleted(draftId, version, true, draftOwner);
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
          const active = operator ? undefined : await activeArtifacts();
          if (!versions.some(item => item.rule_version === offered.version && item.artifact_version === offered.artifact)
            && !active?.entries.some(item => item.rule_id === input.rule_code && item.rule_version === offered.version && item.artifact_version === offered.artifact))
            throw new AuditError('revision_conflict', '找不到草稿引用的已发布版本，请重新打开规则。');
          source = { version: offered.version, artifact: offered.artifact };
        }
        const draft = await store.createDraft(randomUUID(), input, source, draftOwner);
        telemetry.record({ level: 'info', action: 'draft.create', message: '已新建规则草稿' });
        return json(response, 201, draft);
      }
      if (request.method === 'POST' && path === '/api/audit-approvals') {
        const payload = await requestBody(request);
        const task = tasks.get(String(payload.unit))?.[0] ?? await catalogTask(String(payload.unit),dataKey);
        if (!task || typeof payload.id !== 'string' || !uuid.test(payload.id) || (payload.decision !== 'allowed' && payload.decision !== 'skipped')) {
          throw new AuditError('bad_request', '请选择待审商品并提交审批决定。');
        }
        const approval = await store.recordAuditApproval(dataKey, payload.id, task, payload.decision);
        if (!approval) throw new AuditError('revision_conflict', '这项审批已处理，请重新打开。');
        return json(response, 200, approval);
      }
      if (request.method === 'POST' && path === '/api/workflow/import') {
        return json(response, 200, await workflow.importRules((await requestBody(request)).rules));
      }
      if (request.method === 'DELETE' && /^\/api\/runs\/[a-f0-9-]+$/.test(path)) {
        if (!operator) return json(response, 403, { code: 'operator_required', message: '无法打开此入口。' });
        if (!uuid.test(path.slice('/api/runs/'.length)) || !await store.archiveTestRun(path.slice('/api/runs/'.length)))
          throw new AuditError('revision_conflict', '只能移除已结束的测试审单。');
        return json(response, 200, { archived: true });
      }
      const reviewRun = /^\/api\/runs\/([a-f0-9-]+)\/review$/.exec(path)?.[1];
      if (request.method === 'POST' && reviewRun && uuid.test(reviewRun)) {
        if (!operator) return json(response, 403, { code: 'operator_required', message: '该入口需要运营权限。' });
        return json(response, 200, await submitManualReview(runtime, reviewRun, dataKey, user.display_name, await requestBody(request)));
      }
      const cancelRun = /^\/api\/runs\/([a-f0-9-]+)\/cancel$/.exec(path)?.[1];
      if (request.method === 'POST' && cancelRun && uuid.test(cancelRun)) {
        return json(response,202,await cancelAudit(operator ? undefined : dataKey,cancelRun));
      }
      if (request.method === 'POST' && path === '/api/workflow/build') {
        const { rule_id, rule_ids, executor } = await requestBody(request);
        return json(response, 202, rule_ids === undefined ? await workflow.queue(runtime, rule_id,executor) : await workflow.queueSelected(runtime, rule_ids,executor));
      }
      if (request.method === 'PATCH' && path === '/api/workflow/capability') {
        const {id,version,expected}=await requestBody(request);
        return json(response,202,await workflow.updateCapability(runtime,id,version,expected));
      }
      if (request.method === 'PATCH' && path === '/api/workflow/source') return json(response, 200, await workflow.edit(await requestBody(request)));
      if (request.method === 'DELETE' && ['/api/workflow/source','/api/workflow/build'].includes(path)) {
        const { id } = await requestBody(request);
        const kind = path.endsWith('/source') ? 'rule' : 'build';
        if (typeof id !== 'string' || (kind === 'build' ? !uuid.test(id) : !ruleIdentifier.test(id))) throw new AuditError('bad_request', '请选择规则或任务。');
        return json(response, 200, await workflow.archive(kind,id));
      }
      if (request.method === 'POST' && path === '/api/preflight') {
        const payload = await requestBody(request);
        const unit = tasks.get(String(payload.audit_unit_id));
        if (!unit || !artifacts || !inputRoot) throw new AuditError('bad_request', '找不到该商品。');
        traceId = randomUUID();
        unitId = unit[0].audit_unit_id;
        started = performance.now();
        operation = 'preflight';
        telemetry.record({ level: 'info', action: 'preflight.start', message: '开始核对规则和原件', trace_id: traceId, unit_id: unitId });
        const snapshot = await activeArtifacts();
        const { entry } = (snapshot ?? artifacts).resolve(unit[0].rule_id, unit[0].rule_version);
        telemetry.record({ level: 'info', action: 'artifact.verify', message: '规则版本校验通过', trace_id: traceId, unit_id: unitId });
        for (const material of unit[0].materials) await readImage(inputRoot, material);
        telemetry.record({ level: 'info', action: 'material.verify', message: `已读取 ${unit[0].materials.length} 份源材料`, trace_id: traceId, unit_id: unitId });
        const postgres = await store.status();
        const health = modelHealth(runtime.model);
        const ready = postgres.reachable && health.state==='ready';
        telemetry.record({ level: ready ? 'info' : 'warn', action: 'preflight.finish', message: ready ? '审核依赖已就绪' : '请检查数据库和模型服务',
          trace_id: traceId, unit_id: unitId, duration_ms: performance.now() - started, state: 'completed' });
        return json(response, 200, { trace_id: traceId, artifact_version: entry.artifact_version, materials: unit[0].materials.length,
          postgres: postgres.reachable, modelConfigured: Boolean(runtime.model.key), modelHealth:health });
      }
      const retryAudit = /^\/api\/runs\/([a-f0-9-]+)\/retry$/.exec(path);
      if (request.method==='POST' && retryAudit && uuid.test(retryAudit[1])) {
        if (operator) throw new AuditError('revision_conflict','只能继续本人的中断审单。');
        const {row}=await retryEmployeeAudit(runtime,dataKey,retryAudit[1],shutdown.signal);
        return json(response,200,await auditResponse(row,dataKey,operator));
      }
      if (request.method === 'POST' && ['/api/analyze', '/api/runs'].includes(path)) {
        let acquired = false;
        const acquire = () => {
          if (active >= runtime.modelConcurrency) throw new AuditError('busy','当前正在处理其他审核，请稍后再试。');
          active += 1;
          acquired = true;
        };
        try {
          const payload = await requestBody(request);
          const stopped = new AbortController();
          const cancel = () => { if (!response.writableFinished) stopped.abort(); };
          if (path === '/api/analyze') response.once('close', cancel);
          const signal = AbortSignal.any([shutdown.signal, stopped.signal]);
          if (path === '/api/analyze') {
            acquire();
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
          const unitIdRequested = String(payload.audit_unit_id);
          const id = typeof payload.run_id === 'string' && uuid.test(payload.run_id) ? payload.run_id : undefined;
          if (!id) throw new AuditError('bad_request', '请选择待审商品后重新开始。');
          const prior = await store.get(id,dataKey);
          if (prior) {
            if (prior.audit_unit_id!==unitIdRequested || prior.chat_task?.receipt) throw new AuditError('revision_conflict','这次提交已关联另一项审核。');
            return json(response,200,await auditResponse(prior,dataKey,operator));
          }
          acquire();
          const imported = await catalogTask(unitIdRequested,dataKey);
          const head = operator ? undefined : await store.productMaterials(dataKey,unitIdRequested);
          const unit = head ? [{...head.task,audit_unit_id:unitIdRequested},true] as [Task,boolean]
            : tasks.get(unitIdRequested) ?? (imported ? [imported,true] as [Task,boolean] : undefined);
          if (!unit || (!imported && !inputRoot)) throw new AuditError('bad_request', '请选择待审商品后重新开始。');
          const approval = !operator && payload.confirmed === true ? await store.auditApproval(dataKey, id) : undefined;
          if (!operator && payload.confirmed === true && (approval?.decision !== 'allowed' || approval.unit !== unit[0].audit_unit_id)) {
            throw new AuditError('revision_conflict', '请先允许这项审单操作。');
          }
          const snapshot = await activeArtifacts() ?? artifacts;
          if (!snapshot) throw new AuditError('rule_not_built','请先构建规则版本。');
          traceId = id;
          unitId = unit[0].audit_unit_id;
          operation = 'audit';
          started = performance.now();
          const row = await submitAudit(runtime,dataKey,id,...unit,snapshot,signal,
            {testRun:operator && payload.test_run===true,materialRevision:head?.revision ?? null});
          return json(response,200,await auditResponse(row,dataKey,operator));
        } finally {
          if (acquired) active -= 1;
        }
      }
      return json(response, 404, { code: 'not_found', message: '找不到该入口' });
    } catch (error) {
      const unavailable = isDatabaseConnectionError(error);
      if (unavailable) store.invalidateStatus();
      const failure = error instanceof AuditError ? error : unavailable ? new AuditError('postgres_unavailable', 'PostgreSQL 暂时无法连接。')
        : new AuditError('workbench_error', 'Agent 操作失败');
      if (request.method !== 'GET' || failure.code !== 'postgres_unavailable') telemetry.record({ level: 'error',
        action: traceId ? `${operation}.finish` : operation, message: '操作执行失败', code: failure.code, trace_id: traceId, unit_id: unitId,
        duration_ms: started === undefined ? undefined : performance.now() - started, state: traceId ? 'error' : undefined });
      if (response.destroyed) return;
      if (response.headersSent) return response.destroy();
      if (!request.complete) {
        response.setHeader('connection','close');
        request.resume();
      }
      json(response, workbenchErrorStatus(failure.code),
        { code: failure.code, message: failure.message, trace_id: operator ? traceId : undefined });
    }
  });
  const listening = once(server, 'listening');
  server.listen(options.port ?? cfg.webPort, cfg.webHost);
  try { await listening; }
  catch (error) {
    await telemetry.flush();
    await Promise.allSettled([chat.close(),store.close()]);
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Agent 监听失败');
  host = `${cfg.webHost === '0.0.0.0' ? '127.0.0.1' : cfg.webHost}:${address.port}`;
  allowOrigin(`http://${host}`);
  if (['127.0.0.1', 'localhost', '0.0.0.0'].includes(cfg.webHost)) {
    allowOrigin(`http://127.0.0.1:${address.port}`);
    allowOrigin(`http://localhost:${address.port}`);
  }
  for (const origin of cfg.webOrigins) allowOrigin(origin);
  auth = new WorkbenchAuth(cfg.data, `o2_session_${address.port}`, options.captchaCode,recovery);
  await Promise.all([store.reconcileRuns(true),chat.recoverLocal()]).catch(() => telemetry.record({level:'warn',action:'postgres.reconcile',message:'暂时无法恢复审单记录',code:'postgres_unavailable'}));
  telemetry.record({ level: 'info', action: 'workbench.start', message: 'Agent 服务已启动' });
  workflow.kick();
  kickBatches();
  const batchTick = setInterval(()=>{ kickBatches(); workflow.kick(); },5000).unref();
  let maintenance:Promise<unknown> | undefined;
  const prune = () => {
    if (maintenance || shutdown.signal.aborted) return;
    maintenance = Promise.allSettled([telemetry.prune(),chat.pruneUploads()]).finally(()=>{ maintenance=undefined; });
  };
  prune();
  const maintenanceTick = setInterval(prune,60*60*1000).unref();
  let forceClose:ReturnType<typeof setTimeout> | undefined;
  const closed = new Promise<void>(resolve=>server.once('close',resolve)).then(async () => {
    clearTimeout(forceClose);
    options.signal?.removeEventListener('abort',close);
    await Promise.allSettled([workflow.close(), releases?.close(), chat.close(), benchmarks.close(), batchWorker,maintenance,auth.flush()]);
    await telemetry.flush();
    await store.close();
  });
  const close = () => {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    clearInterval(batchTick);
    clearInterval(maintenanceTick);
    stopBatches.abort();
    for (const run of activeAudits.values()) run.controller.abort();
    forceClose = setTimeout(()=>server.closeAllConnections(),10_000).unref();
    server.close();
    server.closeIdleConnections();
  };
  server.on('error',()=>{
    console.error('[workbench] HTTP 服务发生错误，正在关闭。');
    close();
  });
  if (options.signal?.aborted) close();
  else options.signal?.addEventListener('abort', close, { once: true });
  return { url: `http://${host}`, close, closed };
}

export async function serve(cfg: Config, options: WebOptions) {
  const web = await startWorkbench(cfg, options);
  console.log(web.url);
  await web.closed;
}
