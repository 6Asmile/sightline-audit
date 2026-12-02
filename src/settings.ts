import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { AuditError, config, type Config } from './config.ts';
import { modelUrl } from './models.ts';
import { applyProfiles, defaultProfiles, mergeProfiles, modelCandidate, presetCatalog, publicProfiles } from './model-profiles.ts';
import { validateCostRates } from './costs.ts';
import type { PoolConfig } from 'pg';

const modelFields = [
  'OPENAI_BASE_URL', 'DASHSCOPE_BASE_URL', 'AUDIT_VISION_MODEL', 'AUDIT_RULE_MODEL', 'AUDIT_OCR_MODEL', 'AUDIT_OCR_TASK',
  'AUDIT_MODEL_CONCURRENCY', 'AUDIT_MODEL_TIMEOUT_SECONDS', 'AUDIT_PLUGIN_TIMEOUT_SECONDS', 'DASHSCOPE_API_KEY',
] as const;
const pgFields = ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD'] as const;
const mailFields = ['AUDIT_SMTP_HOST','AUDIT_SMTP_PORT','AUDIT_SMTP_FROM','AUDIT_SMTP_USER','AUDIT_SMTP_PASSWORD'] as const;
const fields = [...modelFields, ...pgFields,...mailFields,'AUDIT_COST_RATES'] as const;
const writable = new Set<string>(fields);
const secrets = new Set<string>(['DASHSCOPE_API_KEY', 'PGPASSWORD','AUDIT_SMTP_PASSWORD']);
const numericBounds: Record<string, number> = {
  PGPORT: 65535, AUDIT_SMTP_PORT:65535, AUDIT_MODEL_CONCURRENCY: 64, AUDIT_MODEL_TIMEOUT_SECONDS: 1800, AUDIT_PLUGIN_TIMEOUT_SECONDS: 1800,
};

function runtimeValues(cfg: Config) {
  return {
    OPENAI_BASE_URL: cfg.model.compatibleUrl,
    DASHSCOPE_BASE_URL: cfg.model.nativeUrl,
    AUDIT_VISION_MODEL: cfg.model.vision,
    AUDIT_RULE_MODEL: cfg.model.rule,
    AUDIT_OCR_MODEL: cfg.model.ocr,
    AUDIT_OCR_TASK: cfg.model.ocrTask,
    AUDIT_MODEL_CONCURRENCY: String(cfg.modelConcurrency),
    AUDIT_MODEL_TIMEOUT_SECONDS: String(cfg.modelTimeout / 1000),
    AUDIT_PLUGIN_TIMEOUT_SECONDS: String(cfg.pluginTimeout / 1000),
    DASHSCOPE_API_KEY: cfg.model.key,
    AUDIT_COST_RATES:cfg.costRates,
  };
}

function validate(key: string, raw: unknown) {
  if(key==='AUDIT_COST_RATES') return validateCostRates(raw);
  if (typeof raw !== 'string' || raw.length > 2048 || /[\r\n\x00-\x1f\x7f]/.test(raw)) {
    throw new AuditError('bad_request', `${key} 需要单行文本`);
  }
  const value = secrets.has(key) ? raw : raw.trim();
  if (!value && (key==='AUDIT_SMTP_HOST' || key==='AUDIT_SMTP_FROM' || key==='AUDIT_SMTP_USER')) return '';
  if (!value || (secrets.has(key) && !value.trim())) throw new AuditError('bad_request', `${key} 不能为空`);
  if (numericBounds[key] && (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > numericBounds[key])) {
    throw new AuditError('bad_request', `${key} 需要在 1 到 ${numericBounds[key]} 之间`);
  }
  if (key.endsWith('_BASE_URL')) {
    try { return modelUrl(value); }
    catch { throw new AuditError('bad_request', `${key} 需要 HTTPS API 地址，且不能附带凭据或查询参数`); }
  }
  if (key === 'PGHOST' && !/^\/?[A-Za-z0-9.:_/-]+$/.test(value)) throw new AuditError('bad_request', 'PGHOST 需要主机名、IP 或 Unix socket 目录');
  return value;
}

function encode(key: string, value: string) {
  for (const delimiter of ['', "'", '"', '`']) {
    const line = `${key}=${delimiter}${value}${delimiter}`;
    const parsed = parseEnv(line);
    if (Object.keys(parsed).length === 1 && parsed[key] === value) return line;
  }
  throw new AuditError('bad_request', `${key} 含有无法保存的引号组合`);
}

function displayValue(key: string, value: string) {
  if (!key.endsWith('_BASE_URL')) return value;
  try { return modelUrl(value); }
  catch { return ''; }
}

function updateSource(source: string, changes: Record<string, string>) {
  const pending = new Map(Object.entries(changes).map(([key, value]) => [key, encode(key, value)]));
  const lines = source.split(/(?<=\n)/).flatMap((line) => {
    const key = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)[ \t]*=/.exec(line)?.[1];
    if (!key || !Object.hasOwn(changes, key)) return [line];
    const replacement = pending.get(key);
    if (!replacement) return [];
    pending.delete(key);
    return [replacement + (line.endsWith('\r\n') ? '\r\n' : line.endsWith('\n') ? '\n' : '')];
  });
  let next = lines.join('');
  if (pending.size) next = `${next && !next.endsWith('\n') ? `${next}\n` : next}${[...pending.values()].join('\n')}\n`;
  const expected = { ...parseEnv(source), ...changes };
  const actual = parseEnv(next);
  if (Object.keys(expected).length !== Object.keys(actual).length || Object.entries(expected).some(([key, value]) => actual[key] !== value)) {
    throw new AuditError('settings_file_invalid', '配置项含多行内容，请检查格式。');
  }
  return next;
}

export class WorkbenchSettings {
  private readonly path: string;
  private static readonly maxBytes = 512 * 1024;
  private readonly revisionKey = randomBytes(32);
  private pgActive = Object.fromEntries(pgFields.map((key) => [key, process.env[key] ?? '']));

  constructor(path: string) { this.path = path; }

  private source() {
    const stat = lstatSync(this.path, { throwIfNoEntry: false });
    if (!stat) return '';
    if (!stat.isFile() || stat.size > WorkbenchSettings.maxBytes) throw new AuditError('settings_file_invalid', '无法读取服务配置。');
    return readFileSync(this.path, 'utf8');
  }

  private revision(source: string) { return createHmac('sha256', this.revisionKey).update(source).digest('hex'); }

  private view(source: string, cfg: Config) {
    const values = parseEnv(source);
    const fallback: Record<string, string | undefined> = { ...Object.fromEntries(mailFields.map(key=>[key,process.env[key]])), ...this.pgActive, ...runtimeValues(cfg) };
    return {
      revision: this.revision(source),
      presets: presetCatalog,
      suppliers: publicProfiles(cfg.modelProfiles ?? defaultProfiles(cfg)),
      values: Object.fromEntries(fields.filter((key) => !secrets.has(key)).map((key) => [key, displayValue(key, values[key] ?? fallback[key] ?? '')])),
      configured: Object.fromEntries([...secrets].map((key) => [key, Boolean(values[key] ?? fallback[key])])),
      postgresRestartRequired: pgFields.some((key) => Object.hasOwn(values, key) && values[key] !== this.pgActive[key]),
    };
  }

  read(cfg: Config) { return this.view(this.source(), cfg); }

  loadModels(cfg: Config) {
    const saved = parseEnv(this.source()).AUDIT_MODEL_PROFILES;
    const defaults = defaultProfiles(cfg);
    if (!saved) return applyProfiles(cfg, defaults);
    let data: unknown;
    try { data = JSON.parse(Buffer.from(saved, 'base64url').toString('utf8')); }
    catch { throw new AuditError('settings_file_invalid','无法读取已保存的模型供应商配置。'); }
    return applyProfiles(cfg, mergeProfiles(data, { ...defaults, profiles:[] }, true));
  }

  modelCandidate(cfg: Config, suppliers: unknown, profileId: unknown) {
    if (profileId && typeof profileId === 'object') return modelCandidate(cfg, profileId);
    const current = cfg.modelProfiles ?? defaultProfiles(cfg);
    const draft = suppliers === undefined ? current : mergeProfiles(suppliers, current);
    if (profileId === undefined) return applyProfiles(cfg, draft).model;
    if (!draft.profiles.some(profile => profile.id === profileId))
      throw new AuditError('bad_request','请选择要测试的供应商。');
    return applyProfiles(cfg, { ...draft, active:profileId as string }).model;
  }


  databaseProbe(input: unknown): PoolConfig | undefined {
    const values = parseEnv(this.source());
    if (input !== undefined) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AuditError('bad_request', '数据库配置无效。');
      for (const [key, value] of Object.entries(input)) {
        if (!pgFields.some(field => field === key)) throw new AuditError('bad_request', '请输入数据库连接参数。');
        if (value !== '') values[key] = validate(key, value);
      }
    }
    if (!pgFields.some(key => Object.hasOwn(values,key) && values[key] !== this.pgActive[key])) return;
    const value = (key: typeof pgFields[number]) => values[key] || this.pgActive[key] || undefined;
    return { host:value('PGHOST'), port:value('PGPORT') ? Number(value('PGPORT')) : undefined,
      database:value('PGDATABASE'), user:value('PGUSER'), password:value('PGPASSWORD') };
  }

  markDatabaseActive(pool:PoolConfig) {
    this.pgActive={PGHOST:pool.host ?? '', PGPORT:pool.port ? String(pool.port) : '',
      PGDATABASE:pool.database ?? '',PGUSER:pool.user ?? '',PGPASSWORD:typeof pool.password==='string'?pool.password:''};
  }

  databaseCandidate(payload:unknown) {
    if (!payload || typeof payload!=='object' || Array.isArray(payload)) return;
    const values=Object.fromEntries(Object.entries(payload).filter(([key])=>pgFields.some(field=>field===key)));
    if (Object.keys(values).length) return this.databaseProbe(values);
  }

  mailEnvironment(input?:unknown) {
    const stored=parseEnv(this.source());
    const patch=input && typeof input==='object' && !Array.isArray(input) ? input as Record<string,unknown> : {};
    return Object.fromEntries(mailFields.map(key=>[key,Object.hasOwn(patch,key) && patch[key]!==''
      ? validate(key,patch[key]) : stored[key] ?? process.env[key]])) as NodeJS.ProcessEnv;
  }

  save(cfg: Config, payload: Record<string, unknown>) {
    const source = this.source();
    if (payload.revision !== this.revision(source)) throw new AuditError('settings_conflict', '配置已变更，请刷新后再保存');
    if (!payload.values || typeof payload.values !== 'object' || Array.isArray(payload.values)) {
      throw new AuditError('bad_request', '配置内容无效');
    }
    const changes = Object.fromEntries(Object.entries(payload.values).map(([key, value]) => {
      if (!writable.has(key)) throw new AuditError('bad_request', '包含不支持在界面编辑的配置项');
      return [key, validate(key, value)];
    }));
    const modelCfg = config({ ...runtimeValues(cfg), ...changes });
    let profiles = cfg.modelProfiles ?? defaultProfiles(cfg);
    if (payload.suppliers !== undefined) {
      profiles = mergeProfiles(payload.suppliers, profiles);
      changes.AUDIT_MODEL_PROFILES = Buffer.from(JSON.stringify(profiles)).toString('base64url');
    } else if (!parseEnv(source).AUDIT_MODEL_PROFILES && Object.keys(changes).some(key => modelFields.some(field=>field===key && !/TIMEOUT|CONCURRENCY/.test(key)))) {
      profiles = defaultProfiles({ ...cfg, model:modelCfg.model });
    }
    const live = applyProfiles({ ...cfg, model:{...cfg.model, ocrTask:modelCfg.model.ocrTask}, modelConcurrency:modelCfg.modelConcurrency,
      modelTimeout:modelCfg.modelTimeout, pluginTimeout:modelCfg.pluginTimeout, costRates:modelCfg.costRates }, profiles);
    if (!Object.keys(changes).length) return { live, response: this.view(source, live) };
    const next = updateSource(source, changes);
    if (Buffer.byteLength(next) > WorkbenchSettings.maxBytes) throw new AuditError('bad_request','配置过大，请缩减模型列表。');
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, next, { flag: 'wx', mode: 0o600 });
      if (this.source() !== source) throw new AuditError('settings_conflict', '配置已变更，请刷新后再保存');
      renameSync(temporary, this.path);
    } finally {
      rmSync(temporary, { force: true });
    }
    return { live, response: this.view(next, live) };
  }
}
