import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { AuditError, type Config } from './config.ts';
import { build, loadArtifacts, type Rule } from './artifacts.ts';
import { auditUnit, mapConcurrent } from './audit.ts';
import { iterate, type IterationReport } from './operations.ts';
import { atomicWrite, jsonl, official, packagePath, readContained, sha256, type Task } from './protocol.ts';
import { pluginIds, runPlugin, type PluginId, type PluginReport } from './plugins.ts';
import type { PgRuns } from './store.ts';
import type { Telemetry } from './telemetry.ts';

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ruleKey = (rule: Pick<Task, 'rule_id' | 'rule_version'>) => rule.rule_id + '@' + rule.rule_version;
type Batch = [Task, boolean][];
type Comparison = {
  baseline: Record<string, unknown>; candidate: Record<string, unknown>;
  fixed_ids: string[]; new_error_ids: string[]; unchanged_ids: string[];
  gate?: { promotion_eligible: boolean; comparison_inputs_valid: boolean; new_execution_failure_ids: string[]; sets: unknown };
};
type CandidateSource = { kind: 'draft' | 'build'; id: string; revision?: number; title: string };
type Version = { id: string; digest: string; created_at: string; parent: string; action: IterationReport['action'];
  source?: CandidateSource; parent_release?: string;
  feedback_id: string; changes: IterationReport['changes']; check?: { id: string; eligible: boolean; scope: string; report_sha256: string } };
type Job = { id: string; version: string; scope: string; state: 'running' | 'done' | 'error'; code?: string; message?: string };
type ReleaseState = { baseline: string; active: string; candidates: Version[]; plugins: Record<PluginId, boolean>;
  job?: Job; last_comparison?: string; switches: { id: string; from: string; to: string; at: string }[] };
type Stored = { revision: number; state: ReleaseState };
type VersionSnapshot = ReturnType<typeof loadArtifacts>;

function comparableScope(rows: Batch, changed: Set<string>, full: boolean) {
  const repair = rows.filter(([task]) => changed.has(ruleKey(task)));
  const groups = new Map<string, number>();
  for (const [task] of repair) groups.set(ruleKey(task), (groups.get(ruleKey(task)) ?? 0) + 1);
  if (groups.size !== changed.size || [...groups.values()].some((count) => count < 2)) {
    throw new AuditError('public_coverage_missing', '公开数据缺少本次变更规则的对照样本');
  }
  const unaffected = rows.filter(([task]) => !changed.has(ruleKey(task)));
  // The sampled gate includes all cases for each changed rule and two input-selected controls.
  const metadataControl = ([task]: Batch[number]) => task.rule_id === 'B001' &&
    Object.entries({ market: 'Q', category: '桌面灯', power_mode: '可充电' }).some(([key, value]) => task.metadata[key] !== value);
  const controls = unaffected.filter(metadataControl);
  const protectedRows = full ? unaffected : (controls.length >= 2 ? controls : unaffected).slice(0, 2);
  if (protectedRows.length < 2) throw new AuditError('public_coverage_missing', '公开数据缺少独立保护对照样本');
  return { repair, protectedRows };
}

export class Releases {
  private readonly cfg: Config;
  private readonly input: string;
  private readonly baselineRoot: string;
  private readonly units: Batch;
  private readonly store: PgRuns;
  private readonly telemetry: Telemetry;
  private readonly initial: VersionSnapshot;
  private readonly key: string;
  private readonly root: string;
  private readonly stop = new AbortController();
  private readonly loaded = new Map<string, VersionSnapshot>();
  private worker?: Promise<void>;

  constructor(cfg: Config, input: string, baseline: string, initial: VersionSnapshot, units: Batch, store: PgRuns, telemetry: Telemetry) {
    this.cfg = cfg;
    this.input = input;
    this.baselineRoot = resolve(baseline);
    this.initial = initial;
    this.units = units;
    this.store = store;
    this.telemetry = telemetry;
    this.key = sha256(JSON.stringify([cfg.data, this.baselineRoot, input]));
    this.root = join(cfg.data, 'releases', this.key);
  }

  private get() { return this.store.releaseState<ReleaseState>(this.key); }
  private digest(path: string) { return official<string>(this.cfg, 'hash', [path]); }
  private candidate(id: string) { return join(this.root, 'candidates', id); }
  private evaluation(id: string) { return join(this.root, 'reports', id); }

  private async state(): Promise<Stored> {
    const current = await this.get();
    if (current) return current;
    const baseline = this.digest(this.baselineRoot);
    await atomicWrite(join(this.root, 'initialized'), baseline);
    await this.store.saveReleaseState(this.key, { baseline, active: 'baseline', candidates: [], plugins: { quality: true, evidence: true }, switches: [] });
    const created = await this.get();
    if (!created) throw new AuditError('release_state_missing', '无法读取版本工作区');
    return created;
  }

  private async save(current: Stored) {
    if (!(await this.store.saveReleaseState(this.key, current.state, current.revision))) {
      throw new AuditError('release_conflict', '版本工作区已变更，请刷新后重试');
    }
  }

  async list() {
    const { state } = await this.state();
    return { ...state, job: state.job?.state === 'running' && !this.worker
      ? { ...state.job, state: 'error', code: 'check_interrupted', message: '校验已中断，可重新运行' } : state.job };
  }

  async current(artifactVersion?: string) {
    const saved = await this.get().catch(async (error) => {
      if (!(error instanceof AuditError) || error.code !== 'postgres_unavailable') throw error;
      const initialized = await readFile(join(this.root, 'initialized')).then(() => true, (readError: NodeJS.ErrnoException) => {
        if (readError.code !== 'ENOENT') throw readError;
        return false;
      });
      if (initialized) throw error;
      return undefined;
    });
    if (!saved) return this.initial;
    const active = saved.state.candidates.find((entry) => entry.id === saved.state.active);
    if (!artifactVersion) return active ? this.open(active) : this.initial;
    if (this.initial.entries.some((row) => row.artifact_version === artifactVersion)) return this.initial;
    for (const version of saved.state.candidates) {
      const snapshot = this.open(version);
      if (snapshot.entries.some((row) => row.artifact_version === artifactVersion)) return snapshot;
    }
    throw new AuditError('artifact_version_missing', '未找到这份历史规则产物');
  }

  async ruleMemory(ruleId: string) {
    const saved = await this.get();
    const state = saved?.state;
    const active = state?.active ?? 'baseline';
    const switches = state?.switches ?? [];
    const candidates = new Map(state?.candidates.map(candidate => [candidate.id, candidate]));
    const changed = new Set([...candidates.values()].filter(candidate => candidate.changes.some(change => change.rule_id === ruleId)).map(candidate => candidate.id));
    const applied = [...new Set(switches.slice().reverse().map(event => event.to).filter(id => changed.has(id)))];
    const activeCandidate = candidates.get(active);
    const current = activeCandidate ? this.open(activeCandidate) : this.initial;
    const activeVersions = new Set(current.entries.filter(entry => entry.rule_id === ruleId).map(entry => entry.artifact_version));
    const versions = new Map<string, { rule_id: string; rule_version: string; artifact_version: string; release: string; applied_at: string | null; active: boolean; feedback_id?: string }>();
    for (const id of [...new Set([active, ...applied, 'baseline'])]) {
      const candidate = candidates.get(id);
      const snapshot = id === active ? current : candidate ? this.open(candidate) : this.initial;
      const at = switches.findLast(event => event.to === id)?.at ?? null;
      for (const { rule_id, rule_version, artifact_version, sha256: digest } of snapshot.entries) {
        if (rule_id !== ruleId || (candidate && !candidate.changes.some(change => change.rule_id === ruleId &&
          change.rule_version === rule_version && change.after_sha256 === digest))) continue;
        if (versions.has(artifact_version)) continue;
        versions.set(artifact_version, { rule_id, rule_version, artifact_version, release: id, applied_at: at,
          active: activeVersions.has(artifact_version), feedback_id: candidate?.feedback_id });
      }
    }
    return [...versions.values()].sort((a, b) => Number(b.active) - Number(a.active) || (b.applied_at ?? '').localeCompare(a.applied_at ?? ''));
  }

  private open(version: Version) {
    let snapshot = this.loaded.get(version.id);
    if (!snapshot) {
      if (this.digest(this.candidate(version.id)) !== version.digest) throw new AuditError('candidate_changed', '候选产物摘要变化');
      snapshot = loadArtifacts(this.candidate(version.id));
      this.loaded.set(version.id, snapshot);
    }
    return snapshot;
  }

  async setPlugin(id: unknown, enabled: unknown) {
    if (typeof id !== 'string' || !pluginIds.includes(id as PluginId) || typeof enabled !== 'boolean') throw new AuditError('bad_request', '插件设置无效');
    const current = await this.state();
    current.state.plugins[id as PluginId] = enabled;
    await this.save(current);
    return current.state.plugins;
  }

  async generate(runtime: Config, feedback: unknown) {
    if (!feedback || typeof feedback !== 'object' || Array.isArray(feedback)) throw new AuditError('bad_request', '请选择教师反馈 JSON');
    const current = await this.state();
    if (this.digest(this.baselineRoot) !== current.state.baseline) throw new AuditError('baseline_changed', '基线产物摘要变化');
    const id = randomUUID();
    const pending = await mkdtemp(join(tmpdir(), 'o2-feedback-'));
    try {
      const file = join(pending, 'feedback.json');
      await atomicWrite(file, JSON.stringify(feedback));
      await iterate(runtime, this.baselineRoot, file, this.input, this.candidate(id), this.stop.signal);
      const report = this.iteration(id);
      const version: Version = { id, digest: this.digest(this.candidate(id)), created_at: new Date().toISOString(),
        parent: current.state.baseline, action: report.action, changes: report.changes, feedback_id: report.feedback_id };
      current.state.candidates.push(version);
      await this.save(current);
      return version;
    } catch (error) {
      await rm(this.candidate(id), { recursive: true, force: true });
      throw error;
    } finally { await rm(pending, { recursive: true, force: true }); }
  }

  private releaseParent(state: ReleaseState, id: string) {
    if (id === 'baseline') return { snapshot: this.initial, root: this.baselineRoot, digest: state.baseline };
    const version = state.candidates.find(row => row.id === id);
    if (!version) throw new AuditError('candidate_missing', '候选来源版本不存在');
    return { snapshot: this.open(version), root: this.candidate(id), digest: version.digest };
  }

  async stageDraft(runtime: Config, draft: { id: string; revision: number; rule_code: string; title: string; body: string;
    source?: { version: string; artifact: string } | null }) {
    const stored = await this.state();
    const parent = this.releaseParent(stored.state, stored.state.active);
    const choices = parent.snapshot.entries.filter(entry => entry.rule_id === draft.rule_code);
    const version = draft.source?.version ?? (choices.length === 1 ? choices[0].rule_version : undefined);
    if (choices.length && !version)
      throw new AuditError('bad_request', '这条规则有多个版本，请从具体生效版本起草更新。');
    const original = version ? parent.snapshot.resolve(draft.rule_code, version) : undefined;
    if (draft.source && original?.entry.artifact_version !== draft.source.artifact)
      throw new AuditError('revision_conflict', '生效规则已经更新，请基于当前版本另开草稿。');
    const rule: Rule = { ...original?.policy.rule, rule_id: draft.rule_code, version: version ?? '1.0', title: draft.title, rule_text: draft.body };
    if (original?.policy.rule.rule_text === rule.rule_text && original.policy.rule.title === rule.title)
      throw new AuditError('candidate_unchanged', '草稿正文和标题与生效版本相同。');
    const pending = await mkdtemp(join(tmpdir(), 'o2-rule-draft-'));
    try {
      const settings = original
        ? { general: original.policy.general, supplement: original.policy.supplement, model: original.policy.models.vision }
        : JSON.parse(await readFile(packagePath(runtime, '04_最小对接样例', 'config.json'), 'utf8'));
      const model = original ? { ...runtime.model, ...original.policy.models } : runtime.model;
      const source = join(pending, 'rule.jsonl');
      const config = join(pending, 'config.json');
      const target = join(pending, 'artifact');
      await Promise.all([atomicWrite(source, jsonl([rule])), atomicWrite(config, JSON.stringify(settings))]);
      await build({ ...runtime, model }, source, config, target);
      return await this.stageArtifact(stored, { kind:'draft', id:draft.id, revision:draft.revision, title:draft.title }, target, rule);
    } finally { await rm(pending, { recursive:true, force:true }); }
  }

  async stageBuild(source: { id: string; title: string; root: string; rule_id: string; version: string; digest: string }) {
    const stored = await this.state();
    if (this.digest(source.root) !== source.digest) throw new AuditError('candidate_changed', '构建产物摘要变化，请重新构建。');
    return this.stageArtifact(stored, { kind:'build', id:source.id, title:source.title }, source.root, source);
  }

  private async stageArtifact(stored: Stored, source: CandidateSource, root: string, rule: Pick<Rule, 'rule_id' | 'version'>) {
    const parentId = stored.state.active;
    const parent = this.releaseParent(stored.state, parentId);
    if (this.digest(parent.root) !== parent.digest) throw new AuditError('release_digest_changed', '来源版本产物摘要变化。');
    const { entry, policy } = loadArtifacts(root).resolve(rule.rule_id, rule.version);
    const previous = parent.snapshot.entries.find(r => ruleKey(r) === ruleKey(entry));
    if (previous?.sha256 === entry.sha256) throw new AuditError('candidate_unchanged', '这份构建产物已经生效，无需重复发布。');
    const reused = stored.state.candidates.find(version => version.source?.kind === source.kind && version.source.id === source.id &&
      version.source.revision === source.revision && version.parent_release === parentId && version.changes[0]?.after_sha256 === entry.sha256);
    if (reused) return reused;
    const id = randomUUID();
    const target = this.candidate(id);
    await mkdir(dirname(target), { recursive:true });
    try {
      await cp(parent.root, target, { recursive:true, errorOnExist:true, force:false });
      // A copied snapshot may include the parent feedback report, which belongs to that version.
      await rm(join(target, 'iteration_report.json'), { force:true });
      await atomicWrite(join(target, entry.path), readContained(root, entry.path, 1024 * 1024).toString('utf8'));
      const entries = [...parent.snapshot.entries.filter(r => ruleKey(r) !== ruleKey(entry)), entry];
      entries.sort((a,b) => a.path.localeCompare(b.path, 'en'));
      await atomicWrite(join(target, 'artifact_manifest.json'), JSON.stringify({ entries }, null, 2) + '\n');
      loadArtifacts(target).resolve(entry.rule_id, entry.rule_version);
      const change = { rule_id:entry.rule_id, rule_version:entry.rule_version, before_sha256:previous?.sha256 ?? '',
        after_sha256:entry.sha256, checks:policy.review ?? [] };
      const version: Version = { id, digest:this.digest(target), created_at:new Date().toISOString(), parent:parent.digest,
        parent_release:parentId, action:'changed', source, feedback_id:source.title, changes:[change] };
      stored.state.candidates.push(version);
      await this.save(stored);
      return version;
    } catch (error) { await rm(target, { recursive:true, force:true }); throw error; }
  }

  private iteration(id: string): IterationReport {
    return JSON.parse(readContained(this.candidate(id), 'iteration_report.json', 2 * 1024 * 1024).toString('utf8'));
  }

  async feedback(id: string) { await this.version(id); return this.iteration(id); }

  async sampleFeedback() {
    await this.references();
    const unit = this.units.find(([task]) => task.rule_id === 'R060')?.[0];
    const quote = '本规则及任务附件未定义“较小”的尺寸范围或判别方法。';
    if (!unit || !this.initial.resolve(unit.rule_id, unit.rule_version).policy.rule.rule_text.includes(quote)) {
      throw new AuditError('public_coverage_missing', '公开反馈样例所需规则不存在');
    }
    const { state } = await this.state();
    return { schema_version: '1.3.1', feedback_id: 'public-r060-threshold', base_artifact_sha256: state.baseline,
      items: [{ packet_id: 'public-r060-threshold-gap', audit_unit_id: unit.audit_unit_id,
        teacher_proposal: '复核原文：' + quote, teacher_source: '公开规则复核样例' }] };
  }

  private async version(id: unknown) {
    const current = await this.state();
    const version = current.state.candidates.find((entry) => entry.id === id);
    if (!version) throw new AuditError('candidate_missing', '候选版本不存在');
    return { current, version };
  }

  private async references() {
    const publicInput = packagePath(this.cfg, '03_公开开发集', 'inputs', 'audit_inputs.jsonl');
    if (await realpath(this.input) !== await realpath(publicInput)) throw new AuditError('public_input_required', '本机比较需要公开开发集');
    return packagePath(this.cfg, '03_公开开发集', 'references', 'audit_gold.jsonl');
  }

  async compareFiles(baseline: unknown, candidate: unknown) {
    if (typeof baseline !== 'string' || typeof candidate !== 'string' || !baseline.trim() || !candidate.trim()) {
      throw new AuditError('bad_request', '请选择两份预测 JSONL');
    }
    const refs = await this.references();
    const id = randomUUID();
    const folder = this.evaluation(id);
    const a = join(folder, 'baseline.jsonl');
    const b = join(folder, 'candidate.jsonl');
    await Promise.all([atomicWrite(a, baseline), atomicWrite(b, candidate)]);
    const comparison = official<Comparison>(this.cfg, 'compare', [this.input, a, b, refs]);
    const report = { id, source: 'public_files', comparison };
    await atomicWrite(join(folder, 'report.json'), JSON.stringify(report));
    const current = await this.state();
    current.state.last_comparison = id;
    await this.save(current);
    return report;
  }

  async check(runtime: Config, id: unknown, scope: unknown) {
    if (this.worker) throw new AuditError('check_busy', '已有回归校验正在运行');
    if (scope !== 'focused' && scope !== 'full') throw new AuditError('bad_request', '请选择校验范围');
    const { current, version } = await this.version(id);
    if (version.action === 'no_change') throw new AuditError('candidate_unchanged', '候选没有可校验的产物变更');
    if (this.digest(this.baselineRoot) !== current.state.baseline || this.digest(this.candidate(version.id)) !== version.digest) {
      throw new AuditError('release_digest_changed', '版本产物摘要变化');
    }
    const parent = this.releaseParent(current.state, version.parent_release ?? 'baseline');
    if (parent.digest !== version.parent || this.digest(parent.root) !== parent.digest)
      throw new AuditError('release_digest_changed', '回归基准版本已变化');
    const reference = await this.references();
    const scopeRows = comparableScope(this.units, new Set(version.changes.map(ruleKey)), scope === 'full');
    const job: Job = { id: randomUUID(), version: version.id, scope, state: 'running' };
    const plugins = { ...current.state.plugins };
    current.state.job = job;
    version.check = undefined;
    await this.save(current);
    this.telemetry.record({ level: 'info', action: 'release.check.start', message: scope, trace_id: job.id });
    this.worker = this.runCheck(runtime, job, parent, version, scopeRows, reference, plugins)
      .catch((error) => this.complete(job, undefined, undefined, error))
      .catch(() => { /* the persisted job is recoverable as interrupted */ })
      .finally(() => { this.worker = undefined; });
    return job;
  }

  private async runCheck(runtime: Config, job: Job, parent: ReturnType<Releases['releaseParent']>, version: Version, batches: ReturnType<typeof comparableScope>, refs: string,
    switches: Record<PluginId, boolean>) {
    const folder = this.evaluation(job.id);
    const after = this.open(version);
    const tasks = [...batches.repair, ...batches.protectedRows];
    const inputs = join(folder, 'inputs.jsonl');
    const materialRoot = dirname(this.input);
    await atomicWrite(inputs, jsonl(tasks.map(([task]) => task)));
    const run = (snapshot: VersionSnapshot) => mapConcurrent(tasks, runtime.modelConcurrency, ([task, visual]) =>
      auditUnit(runtime, task, visual, materialRoot, snapshot, this.stop.signal));
    const old = await run(parent.snapshot);
    const fresh = await run(after);
    if (this.stop.signal.aborted) throw new AuditError('check_interrupted', '校验已中断');
    const a = join(folder, 'baseline.jsonl');
    const b = join(folder, 'candidate.jsonl');
    const plan = join(folder, 'plan.json');
    const ids = (rows: Batch) => rows.map(([task]) => task.audit_unit_id);
    const versions = (snapshot: VersionSnapshot) => Object.fromEntries(snapshot.entries.map((entry) => [ruleKey(entry), entry.artifact_version]));
    await Promise.all([atomicWrite(a, jsonl(old.map((entry) => entry.prediction))), atomicWrite(b, jsonl(fresh.map((entry) => entry.prediction))),
      atomicWrite(join(folder, 'baseline.trace.jsonl'), jsonl(old.map((entry) => entry.trace))),
      atomicWrite(join(folder, 'candidate.trace.jsonl'), jsonl(fresh.map((entry) => entry.trace))),
      atomicWrite(plan, JSON.stringify({ repair_ids: ids(batches.repair), protected_ids: ids(batches.protectedRows),
        versions: { baseline: versions(parent.snapshot), candidate: versions(after) } }))]);
    const comparison = official<Comparison>(this.cfg, 'compare', [this.input, a, b, refs, plan]);
    const reports = await Promise.all(pluginIds.map(async (id): Promise<{ id: PluginId; enabled: boolean; report?: PluginReport }> => {
      if (!switches[id]) return { id, enabled: false };
      this.telemetry.record({ level: 'info', action: 'plugin.start', message: id, trace_id: job.id });
      const report = await runPlugin(runtime, id, inputs, b, refs, this.stop.signal, { materialRoot, scoped: true });
      this.telemetry.record({ level: report.errors.length ? 'error' : 'info', action: 'plugin.finish', message: id, trace_id: job.id, code: report.errors[0]?.code });
      return { id, enabled: true, report };
    }));
    const report = { id: job.id, source: 'public_regression', scope: job.scope, baseline:parent.digest, candidate: version.digest,
      version_id: version.id, samples: { repair: batches.repair.length, protected: batches.protectedRows.length }, comparison, plugins: reports };
    const reportBody = JSON.stringify(report);
    await atomicWrite(join(folder, 'report.json'), reportBody);
    await this.complete(job, comparison, sha256(reportBody));
  }

  private async complete(job: Job, comparison?: Comparison, reportDigest?: string, error?: unknown) {
    for (let retry = 0; retry < 4; retry++) {
      const { current, version } = await this.version(job.version);
      if (current.state.job?.id !== job.id) return;
      current.state.job = comparison ? { ...job, state: 'done' } : { ...job, state: 'error',
        code: error instanceof AuditError ? error.code : 'regression_failed', message: error instanceof AuditError ? error.message : '回归执行失败' };
      if (comparison && reportDigest) {
        version.check = { id: job.id, eligible: comparison.gate?.promotion_eligible === true, scope: job.scope, report_sha256: reportDigest };
        current.state.last_comparison = job.id;
      }
      if (await this.store.saveReleaseState(this.key, current.state, current.revision)) {
        this.telemetry.record({ level: comparison ? 'info' : 'error', action: 'release.check.finish',
          message: comparison?.gate?.promotion_eligible ? '回归通过' : '回归未通过', trace_id: job.id, code: current.state.job.code });
        return;
      }
    }
    throw new AuditError('release_conflict', '回归任务结果保存冲突');
  }

  async report(id: string) {
    return JSON.parse(await this.reportBody(id));
  }

  private async reportBody(id: string) {
    if (!uuid.test(id)) throw new AuditError('bad_request', '报告编号无效');
    try { return await readFile(join(this.evaluation(id), 'report.json'), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AuditError('report_missing', '报告不存在');
      throw error;
    }
  }

  async switch(target: unknown) {
    if (this.worker) throw new AuditError('check_busy', '请等待回归完成');
    const current = await this.state();
    const next = current.state.candidates.find((row) => row.id === target);
    if (this.digest(this.baselineRoot) !== current.state.baseline) throw new AuditError('baseline_changed', '基线产物摘要变化');
    if (target !== 'baseline') {
      if (!next?.check?.eligible) throw new AuditError('regression_blocked', '候选未通过公开回归');
      const parent = this.releaseParent(current.state, next.parent_release ?? 'baseline');
      if (parent.digest !== next.parent || this.digest(parent.root) !== parent.digest)
        throw new AuditError('release_digest_changed', '回归基准版本产物摘要变化');
      if (next.parent_release && current.state.active !== next.parent_release && current.state.active !== next.id &&
        !current.state.switches.some(event => event.to === next.id))
        throw new AuditError('release_conflict', '生效版本已变化，请基于当前版本重新生成候选。');
      const raw = await this.reportBody(next.check.id);
      if (sha256(raw) !== next.check.report_sha256) throw new AuditError('report_digest_changed', '回归报告摘要变化，请重新校验');
      const report = JSON.parse(raw);
      if (report.baseline !== next.parent || report.candidate !== next.digest || report.comparison.gate?.promotion_eligible !== true ||
        this.digest(this.candidate(next.id)) !== next.digest) throw new AuditError('release_digest_changed', '回归绑定的产物摘要变化');
    }
    const id = next?.id ?? 'baseline';
    if (current.state.active !== id) {
      current.state.switches.push({ id: randomUUID(), from: current.state.active, to: id, at: new Date().toISOString() });
      current.state.active = id;
      await this.save(current);
    }
    return { active: id, digest: next?.digest ?? current.state.baseline };
  }

  async close() { this.stop.abort(); await this.worker; }
}
