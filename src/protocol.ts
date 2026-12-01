import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve, toNamespacedPath } from 'node:path';
import { AuditError, projectDir, type Config } from './config.ts';

const Ajv2020 = createRequire(import.meta.url)('ajv/dist/2020').default;
const ajv = new Ajv2020({ allErrors: true, strict: false });
const validators = new Map<string, ReturnType<typeof ajv.compile>>();

export type Material = {
  material_id: string; relative_path: string; media_type: string; role: string; page_index: number;
};
export type Task = {
  audit_unit_id: string; sample_id: string; rule_id: string; rule_version: string; review_date: string;
  metadata: Record<string, unknown>; materials: Material[];
};
export type Label = 'pass' | 'reject' | 'ambiguous';
export type Applicability = 'applicable' | 'not_applicable' | 'unknown';
export type Evidence = { material_id: string; page_index: number; fact: string; bbox?: number[]; rule_quote?: string };
export type Verdict = { label: Label; applicability: Applicability; reason_code: string; reason: string; evidence: Evidence[] };
export type Prediction = Omit<Verdict, 'label' | 'applicability'> & {
  audit_unit_id: string; rule_id: string; rule_version: string; trace_id: string; artifact_version: string;
  latency_ms: number; cost_units: number | null; execution_status: 'completed' | 'error';
  label: Label | null; applicability: Applicability | null; error_code?: string;
};

export function packagePath(cfg: Pick<Config, 'pack'>, ...parts: string[]) {
  if (!cfg.pack) throw new AuditError('package_missing', '请配置 AUDIT_PACKAGE_DIR');
  return join(cfg.pack, ...parts);
}

function protocolPath(cfg: Pick<Config, 'pack'>, name: string) {
  if (cfg.pack && existsSync(cfg.pack)) return join(cfg.pack, '02_协议与评分', name);
  return join(projectDir, 'scripts', 'o2-public-protocol', name);
}

const python = process.platform === 'win32' ? 'python' : 'python3';

function protocolInvocation(cfg: Pick<Config, 'pack'>, command: string, files: string[]) {
  const nativePath = (path: string) => process.platform === 'win32' ? toNamespacedPath(resolve(path)) : path;
  return {
    args: ['-I', '-B', '-X', 'utf8', nativePath(join(projectDir,'scripts','protocol.py')),
      nativePath(protocolPath(cfg, '校验工具')), command, ...files.map(nativePath)],
    env: { PATH: process.env.PATH, LANG: 'en_US.UTF-8', PYTHONIOENCODING: 'utf-8' },
  };
}

export function official<T>(cfg: Pick<Config, 'pack' | 'pluginTimeout'>, command: string, args: string[], timeout = cfg.pluginTimeout): T {
  const invocation = protocolInvocation(cfg, command, args);
  const result = spawnSync(python, invocation.args, {
    encoding: 'utf8', timeout, maxBuffer: 128 * 1024 * 1024, env: invocation.env,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') throw new AuditError('plugin_timeout', '协议或评估进程超时');
  if (result.status !== 0) {
    throw new AuditError('protocol_error', result.stderr?.trim().slice(0, 500) || '协议工具执行失败');
  }
  return JSON.parse(result.stdout) as T;
}

export function officialAsync<T>(cfg: Pick<Config, 'pack' | 'pluginTimeout'>, command: string, args: string[]): Promise<T> {
  const invocation = protocolInvocation(cfg, command, args);
  return new Promise<string>((resolve, reject) => {
    execFile(python, invocation.args, { encoding: 'utf8', timeout: cfg.pluginTimeout, maxBuffer: 128 * 1024 * 1024,
      env: invocation.env, windowsHide: true }, (error, stdout, stderr) => {
      if (error?.killed) reject(new AuditError('plugin_timeout', '协议或评估进程超时'));
      else if (error) reject(new AuditError('protocol_error', stderr.trim().slice(0, 500) || error.message));
      else resolve(stdout);
    });
  }).then(stdout => JSON.parse(stdout) as T);
}

export function pythonImageResult(script: string, args: string[], input: string | Buffer, timeout: number, maxBuffer: number) {
  return new Promise<string | undefined>((resolve) => {
    const child = execFile(python, ['-I', '-B', join(projectDir,'scripts',script), ...args],
      { encoding: 'utf8', timeout, maxBuffer, windowsHide: true },
      (error, stdout) => resolve(error ? undefined : stdout));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

export function checkSchema(cfg: Config, name: string, value: unknown) {
  const filename = protocolPath(cfg, `${name}.schema.json`);
  let validate = validators.get(filename);
  if (!validate) {
    validate = ajv.compile(JSON.parse(readFileSync(filename, 'utf8')));
    validators.set(filename, validate);
  }
  if (!validate(value)) throw new AuditError('invalid_schema', `${name} 未通过校验：${ajv.errorsText(validate.errors)}`);
}

export function sha256(bytes: string | Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function readContained(root: string, relative: string, maxSize: number) {
  const parts = relative.split('/');
  if (/[\\:\x00]/.test(relative) || parts.some((part) => !part || part === '.' || part === '..')) {
    throw new AuditError('unsafe_path', '材料或产物路径不在允许的数据根内');
  }
  let path = resolve(root);
  if (lstatSync(path).isSymbolicLink()) throw new AuditError('unsafe_path', '数据根目录不能是符号链接');
  for (const part of parts) {
    path = join(path, part);
    if (lstatSync(path).isSymbolicLink()) throw new AuditError('unsafe_path', '材料或产物路径包含符号链接');
  }
  const info = lstatSync(path);
  if (!info.isFile() || info.size > maxSize) throw new AuditError('invalid_file', '文件类型或大小超出限制');
  return readFileSync(path);
}

export function bboxOk(box: unknown): box is number[] {
  return Array.isArray(box) && box.length === 4 && box.every((x) => typeof x === 'number' && x >= 0 && x <= 1)
    && box[0] < box[2] && box[1] < box[3];
}

function protocolText(value: string, limit: number) {
  return /[^\t-\r\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/u.test(value)
    && (value.length <= limit || [...value].length <= limit);
}

export function checkPredictionText(prediction: Prediction) {
  if (!protocolText(prediction.reason, 16384) || !protocolText(prediction.reason_code, 256)) {
    throw new AuditError('blank_reason', '审核原因或原因编号无效');
  }
  if (prediction.error_code !== undefined && !protocolText(prediction.error_code, 256)) {
    throw new AuditError('invalid_error_code', '审核错误编号无效');
  }
}

export function checkEvidence(task: Task, evidence: Evidence[]) {
  const seen = new Set<string>();
  for (const item of evidence) {
    if (!task.materials.some((m) => m.material_id === item.material_id && m.page_index === item.page_index)) {
      throw new AuditError('wrong_evidence_page', '证据引用了当前单元不存在的材料或源页');
    }
    if (!protocolText(item.fact, 16384)) throw new AuditError('blank_evidence_fact', '证据事实无效');
    if (item.rule_quote !== undefined && !protocolText(item.rule_quote, 16384)) {
      throw new AuditError('blank_rule_quote', '证据引用的规则原文不能为空或超长');
    }
    if (item.bbox && !bboxOk(item.bbox)) throw new AuditError('invalid_bbox', '证据区域必须是有序的归一化坐标');
    const key = JSON.stringify([item.material_id, item.page_index, item.fact, item.bbox, item.rule_quote]);
    if (seen.has(key)) throw new AuditError('duplicate_evidence', '证据引用重复');
    seen.add(key);
  }
}

export async function atomicWrite(filename: string, body: string) {
  await mkdir(dirname(filename), { recursive: true });
  const temp = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, body, { flag: 'wx', mode: 0o600 });
    await rename(temp, filename);
  } finally {
    await rm(temp, { force: true });
  }
}

export function jsonl(rows: unknown[]) {
  return rows.map((row) => `${JSON.stringify(row)}\n`).join('');
}
