import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { build, currentExecutor, loadArtifacts, type Rule } from './artifacts.ts';
import { AuditError, type Config } from './config.ts';
import { atomicWrite, jsonl, packagePath, sha256 } from './protocol.ts';
import type { BuildJob, PgRuns } from './store.ts';
import type { Telemetry } from './telemetry.ts';

const ruleId = /^R0(?:0[1-9]|[1-5][0-9]|60)$/;
function parseRule(line: string): Rule {
  const rule = JSON.parse(line);
  if (!rule || typeof rule.rule_id !== 'string' || !ruleId.test(rule.rule_id) ||
    typeof rule.version !== 'string' || !/^\d+(\.\d+)*$/.test(rule.version) ||
    typeof rule.title !== 'string' || !rule.title.trim() || typeof rule.rule_text !== 'string' || !rule.rule_text.trim()) {
    throw new Error('invalid rule');
  }
  return rule;
}

export class CompetitionWorkflow {
  private readonly cfg: Config;
  private readonly store: PgRuns;
  private readonly telemetry: Telemetry;
  private readonly workspace: string;
  private worker?: Promise<void>;
  private wake = false;
  private stopping = false;

  constructor(cfg: Config, store: PgRuns, telemetry: Telemetry) {
    this.cfg = cfg;
    this.store = store;
    this.telemetry = telemetry;
    this.workspace = sha256(cfg.data);
  }

  list() { return this.store.competitionStatus(this.workspace); }
  lastImport() { return this.store.lastImport(this.workspace); }

  async built(id: string) {
    const row = (await this.list()).find(entry => entry.id === id && entry.state === 'built');
    if (!row?.result?.digest) throw new AuditError('candidate_missing', '找不到当前已完成的构建产物。');
    return { id, title:String(row.title), rule_id:String(row.rule_id), version:String(row.version),
      root:join(this.cfg.data, 'competition-builds', id, 'artifact'), digest:String(row.result.digest) };
  }

  async source(id: string) { return (await this.store.competitionRules(this.workspace, id))[0]; }

  async importRules(text?: unknown) {
    if (text !== undefined && typeof text !== 'string') throw new AuditError('bad_request', '请选择 JSONL 规则文件。');
    const source = text ?? await readFile(packagePath(this.cfg, '01_规则包', '进阶规则60条.jsonl'), 'utf8');
    const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
    if (lines.length > 300 || !source.trim()) throw new AuditError('bad_request', '规则文件为空或超过 300 行。');
    const result = { imported: 0, reused: 0, errors: [] as { line: number; rule_id?: string; code: string; message: string }[] };
    for (const [index, content] of lines.entries()) {
      if (!content.trim()) continue;
      let rule;
      try { rule = parseRule(content); }
      catch (error) {
        result.errors.push({ line: index + 1, code: error instanceof SyntaxError ? 'invalid_json' : 'invalid_rule', message: error instanceof SyntaxError ? 'JSON 格式错误' : '规则编号、版本、标题或正文无效' });
        continue;
      }
      const status = await this.store.importRule(this.workspace, rule);
      if (status === 'conflict') result.errors.push({ line: index + 1, rule_id: rule.rule_id, code: 'rule_conflict', message: '已导入同编号的不同规则内容' });
      else result[status] += 1;
    }
    const importId = randomUUID();
    await this.store.recordImport(this.workspace, importId, result);
    this.telemetry.record({ level: result.errors.length ? 'warn' : 'info', action: 'competition.import', trace_id: importId,
      message: `新增 ${result.imported} · 已有 ${result.reused} · 错误 ${result.errors.length}` });
    return { ...result, id: importId };
  }

  async queue(runtime: Config, id?: unknown) {
    if (id !== undefined && (typeof id !== 'string' || !ruleId.test(id))) throw new AuditError('bad_request', '规则编号无效。');
    const rules = await this.store.competitionRules(this.workspace, id);
    if (!rules.length) throw new AuditError('build_rules_missing', '请先导入规则。');
    const { general, supplement } = JSON.parse(await readFile(packagePath(runtime, '04_最小对接样例', 'config.json'), 'utf8'));
    const { vision, ocr, ocrTask } = runtime.model;
    const jobs = rules.map((rule) => {
      const previousInput = { rule, general, supplement, vision, ocr, ocrTask };
      const input: BuildJob['input'] = { ...previousInput, executor: currentExecutor };
      return { id: randomUUID(), rule_id: rule.rule_id, signature: sha256(JSON.stringify(input)), input,
        legacy_signature: sha256(JSON.stringify(previousInput)) };
    });
    const queued = await this.store.queueBuilds(this.workspace, jobs);
    this.kick();
    return { queued, existing: jobs.length - queued };
  }

  kick() {
    if (this.stopping) return;
    if (this.worker) { this.wake = true; return; }
    this.worker = this.store.withBuildLease(this.workspace, async () => {
      while (!this.stopping) {
        const job = await this.store.claimBuild(this.workspace);
        if (!job) break;
        await this.execute(job);
      }
    }).catch(() => { /* Jobs remain persisted for the next worker. */ }).finally(() => {
      this.worker = undefined;
      if (this.wake) { this.wake = false; this.kick(); }
    });
  }

  async close() { this.stopping = true; await this.worker; }

  private async execute(job: BuildJob) {
    const { rule, general, supplement, vision, ocr, ocrTask, executor = 'pi-visual-4' } = job.input;
    const directory = join(this.cfg.data, 'competition-builds', job.id);
    const source = join(directory, 'source.jsonl');
    const config = join(directory, 'config.json');
    const target = join(directory, 'artifact');
    const detail = { trace_id: job.id, unit_id: job.rule_id };
    this.telemetry.record({ level: 'info', action: 'build.start', message: '开始构建规则', ...detail });
    let result = null;
    let failure;
    try {
      await Promise.all([atomicWrite(source, jsonl([rule])), atomicWrite(config, JSON.stringify({ general, supplement, model: vision, executor }))]);
      const built = await build({ ...this.cfg, model: { ...this.cfg.model, ocr, ocrTask } }, source, config, target);
      const { entry } = loadArtifacts(target).resolve(rule.rule_id, rule.version);
      result = { artifact_version: entry.artifact_version, sha256: entry.sha256, digest: built.digest };
    } catch (error) {
      failure = error instanceof AuditError ? error : new AuditError('build_failed', '规则产物构建失败。');
    }
    await this.store.finishBuild(job.id, result, failure);
    this.telemetry.record({ level: failure ? 'error' : 'info', action: 'build.finish', message: failure?.message ?? '规则产物构建完成',
      state: failure ? 'error' : 'completed', code: failure?.code, ...detail });
  }
}
