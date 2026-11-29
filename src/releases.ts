import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { AuditError, type Config } from './config.ts';
import { build, copyRuleDependencies, loadArtifacts, refreshBuildLedger, type Rule } from './artifacts.ts';
import { auditUnit, mapConcurrent } from './audit.ts';
import { iterate, type IterationReport } from './operations.ts';
import { atomicWrite, jsonl, official, packagePath, readContained, sha256, type Task } from './protocol.ts';
import { availablePlugins, pluginIds, pluginSettings, runPlugin, type PluginId, type PluginReport } from './plugins.ts';
import type { PgRuns } from './store.ts';
import type { Telemetry } from './telemetry.ts';

import { paginate, type PageRequest } from './pagination.ts';

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ruleKey = (rule: Pick<Task, 'rule_id' | 'rule_version'>) => rule.rule_id + '@' + rule.rule_version;
type Batch = [Task, boolean][];
type Comparison = {
  baseline: Record<string, unknown> & { outcomes: Record<string, string> }; candidate: Record<string, unknown> & { outcomes: Record<string, string> };
  fixed_ids: string[]; new_error_ids: string[]; unchanged_ids: string[];
  gate?: { promotion_eligible: boolean; comparison_inputs_valid: boolean; new_execution_failure_ids: string[]; sets: unknown };
};
type CandidateSource = { kind: 'draft' | 'build'; id: string; revision?: number; title: string };
type Version = { id: string; digest: string; created_at: string; parent: string; action: IterationReport['action'];
  source?: CandidateSource; parent_release?: string;
  note?: string; discarded_at?: string;
  feedback_id: string; changes: IterationReport['changes']; check?: { id: string; eligible: boolean; scope: string; report_sha256: string; accuracy?: number | null };
  integrity?: { id: string; report_sha256: string }; correction?: boolean };
type Job = { method?: 'integrity'; id: string; version: string; scope: string; state: 'running' | 'done' | 'error'; code?: string; message?: string };
type ReleaseState = { initialized_at?: string; baseline: string; active: string; candidates: Version[]; plugins: Record<PluginId, boolean>;
  job?: Job; last_comparison?: string; switches: { id: string; from: string; to: string; at: string; notify?: boolean; integrity?: { id: string; actor: string } }[] };
type Stored = { revision: number; state: ReleaseState };
type VersionSnapshot = ReturnType<typeof loadArtifacts>;
const releaseName = (version?: Version) => !version ? '初始上线版本' : version.source?.title || (version.correction && version.feedback_id)
  || (version.changes.length ? '规则修订 · ' + version.changes.map(change => change.rule_id).join('、') : '商品规则纠偏');

function comparableScope(rows: Batch, changed: Set<string>, full: boolean) {
  const repair = rows.filter(([task]) => changed.has(ruleKey(task)));
  const groups = new Map<string, number>();
  for (const [task] of repair) groups.set(ruleKey(task), (groups.get(ruleKey(task)) ?? 0) + 1);
  if (groups.size !== changed.size || [...groups.values()].some((count) => count < 2)) {
    throw new AuditError('public_coverage_missing', '本次改动的规则缺少足够的已标注商品。');
  }
  const unaffected = rows.filter(([task]) => !changed.has(ruleKey(task)));
  // The sampled gate includes all cases for each changed rule and two input-selected controls.
  const metadataControl = ([task]: Batch[number]) => task.rule_id === 'B001' &&
    Object.entries({ market: 'Q', category: '桌面灯', power_mode: '可充电' }).some(([key, value]) => task.metadata[key] !== value);
  const controls = unaffected.filter(metadataControl);
  const protectedRows = full ? unaffected : (controls.length >= 2 ? controls : unaffected).slice(0, 2);
  if (protectedRows.length < 2) throw new AuditError('public_coverage_missing', '可用于比较的其他商品不足。');
  return { repair, protectedRows };
}

export class Releases {
  private readonly live: () => Config;
  private readonly configuredReferences?: string;
  private get cfg() { return this.live(); }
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

  constructor(cfg: Config, input: string | undefined, baseline: string, initial: VersionSnapshot, units: Batch, store: PgRuns, telemetry: Telemetry,
    live = () => cfg, configuredReferences?: string) {
    this.live = live;
    this.configuredReferences = configuredReferences;
    this.input = input ?? join(cfg.data, 'workspace-inputs.jsonl');
    this.baselineRoot = resolve(baseline);
    this.initial = initial;
    this.units = units;
    this.store = store;
    this.telemetry = telemetry;
    this.key = sha256(JSON.stringify([cfg.data, this.baselineRoot, this.input]));
    this.root = join(cfg.data, 'releases', this.key);
  }

  private get() { return this.store.releaseState<ReleaseState>(this.key); }
  private digest(path: string) { return official<string>(this.cfg, 'hash', [path]); }
  private candidate(id: string) { return join(this.root, 'candidates', id); }
  private evaluation(id: string) { return join(this.root, 'reports', id); }

  private async state(): Promise<Stored> {
    const current = await this.get();
    if (current) {
      current.state.plugins = { ...pluginSettings(), ...current.state.plugins };
      return current;
    }
    const baseline = this.digest(this.baselineRoot);
    await atomicWrite(join(this.root, 'initialized'), baseline);
    await this.store.saveReleaseState(this.key, { baseline, initialized_at: new Date().toISOString(), active: 'baseline', candidates: [], plugins: pluginSettings(), switches: [] });
    const created = await this.get();
    if (!created) throw new AuditError('release_state_missing', '暂时无法打开版本发布，请重试。');
    return created;
  }

  private async save(current: Stored) {
    if (!(await this.store.saveReleaseState(this.key, current.state, current.revision))) {
      throw new AuditError('release_conflict', '发布列表已更新，请刷新后重试。');
    }
  }

  async list() {
    const { state } = await this.state();
    return { ...state, plugin_catalog: availablePlugins(), candidates: state.candidates.filter(version => !version.discarded_at), job: state.job?.state === 'running' && !this.worker
      ? { ...state.job, state: 'error', code: 'check_interrupted', message: '校验已中断，可重新运行' } : state.job };
  }

  async paged(request: PageRequest, query: string, status: string, pinned?: string | null) {
    const { candidates, ...state } = await this.list();
    const activeVersion = candidates.find(row => row.id === state.active);
    const recentPluginReport = state.job?.state === 'done' && !state.job.method ? state.job.id
      : candidates.findLast(row => row.check)?.check?.id;
    const parents = new Set(candidates.map(row => row.parent_release));
    const published = new Set(state.switches.map(row => row.to));
    const prepared = candidates.filter(row => row.id !== state.active && (row.check?.eligible || row.integrity) && !published.has(row.id));
    const needle = query.toLowerCase();
    const matches = candidates.slice().reverse().filter(row =>
      (!status || (status === 'ready' ? prepared.includes(row) : status === 'unchecked' ? !row.check && !row.integrity && row.action === 'changed' : row.action === 'changed' && row.check && !row.check.eligible)) &&
      (!needle || [row.source?.title, row.feedback_id, row.note, ...row.changes.map(change => change.rule_id)].some(value => value?.toLowerCase().includes(needle))));
    const position = pinned && request.page === 1 ? matches.findIndex(row => row.id === pinned) : -1;
    const size = request.pageSize;
    const page = position >= 0 ? Math.floor(position / size) + 1 : request.page;
    const results = paginate(matches.map(row => ({ ...row, historical: published.has(row.id),
      removable: row.id !== state.active && !published.has(row.id) && !parents.has(row.id) &&
        !(state.job?.state === 'running' && state.job.version === row.id) })), { ...request, page });
    const { switches: _switches, ...current } = state;
    const lastSwitch = state.switches.at(-1);
    const previous = candidates.find(row => row.id === lastSwitch?.from);
    const currentRelease = {
      title: releaseName(activeVersion),
      since: lastSwitch?.at ?? state.initialized_at ?? null,
      ruleCount: activeVersion ? this.open(activeVersion).entries.length : this.initial.entries.length,
    };
    const rollback = lastSwitch && (previous || lastSwitch.from === 'baseline') ? {
      id: lastSwitch.from, title: releaseName(previous),
      integrity: previous?.integrity,
    } : null;
    return { ...current, activeVersion, currentRelease, rollback, recentPluginReport, ready: prepared.length, candidates: results };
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
    throw new AuditError('artifact_version_missing', '找不到这份历史规则版本。');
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
      if (this.digest(this.candidate(version.id)) !== version.digest) throw new AuditError('candidate_changed', '待发布版本校验信息已变更');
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

  async generate(runtime: Config, feedback: unknown, forOperations = false, current?: Stored) {
    if (!feedback || typeof feedback !== 'object' || Array.isArray(feedback)) throw new AuditError('bad_request', '请选择审单纠偏文件。');
    current ??= await this.state();
    const parentId = forOperations ? current.state.active : 'baseline';
    const parent = this.releaseParent(current.state, parentId);
    if (this.digest(parent.root) !== parent.digest) throw new AuditError('baseline_changed', '来源规则版本已更改，请刷新后重试。');
    const id = randomUUID();
    const pending = await mkdtemp(join(tmpdir(), 'o2-feedback-'));
    try {
      const file = join(pending, 'feedback.json');
      await atomicWrite(file, JSON.stringify(feedback));
      await iterate(runtime, parent.root, file, this.input, this.candidate(id), this.stop.signal);
      const report = this.iteration(id);
      const version: Version = { id, digest: this.digest(this.candidate(id)), created_at: new Date().toISOString(),
        parent: parent.digest, action: report.action, changes: report.changes, feedback_id: report.feedback_id,
        ...(forOperations ? { parent_release: parentId, correction: true as const } : {}) };
      current.state.candidates.push(version);
      await this.save(current);
      return version;
    } catch (error) {
      await rm(this.candidate(id), { recursive: true, force: true });
      throw error;
    } finally { await rm(pending, { recursive: true, force: true }); }
  }

  async correct(runtime: Config, unitId: unknown, author: unknown, proposal: unknown) {
    const task = this.units.find(([item]) => item.audit_unit_id === unitId)?.[0];
    if (!task || typeof author !== 'string' || !author.trim() || author.trim().length > 200 ||
      typeof proposal !== 'string' || !proposal.trim() || proposal.trim().length > 2000) {
      throw new AuditError('bad_request', '请选择商品并填写提出人和纠偏说明。');
    }
    const current = await this.state();
    const parent = this.releaseParent(current.state, current.state.active);
    const { policy } = parent.snapshot.resolve(task.rule_id, task.rule_version);
    return this.generate(runtime, { schema_version: '1.3.1', feedback_id: policy.rule.title.slice(0, 128),
      base_artifact_sha256: parent.digest, items: [{ packet_id: randomUUID(), audit_unit_id: task.audit_unit_id,
        teacher_proposal: proposal.trim(), teacher_source: author.trim() }] }, true, current);
  }

  private releaseParent(state: ReleaseState, id: string) {
    if (id === 'baseline') return { snapshot: this.initial, root: this.baselineRoot, digest: state.baseline };
    const version = state.candidates.find(row => row.id === id);
    if (!version) throw new AuditError('candidate_missing', '找不到这次修订所依据的线上版本。');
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
    const original = version && choices.some(entry => entry.rule_version === version) ? parent.snapshot.resolve(draft.rule_code, version) : undefined;
    if (draft.source && original?.entry.artifact_version !== draft.source.artifact)
      throw new AuditError('revision_conflict', '生效规则已经更新，请基于当前版本另开草稿。');
    const rule: Rule = { ...original?.policy.rule, rule_id: draft.rule_code, version: version ?? '1.0', title: draft.title, rule_text: draft.body };
    if (original?.policy.rule.rule_text === rule.rule_text && original.policy.rule.title === rule.title)
      throw new AuditError('candidate_unchanged', '草稿正文和标题与生效版本相同。');
    const pending = await mkdtemp(join(tmpdir(), 'o2-rule-draft-'));
    try {
      const template = parent.snapshot.entries[0];
      const inherited = original ?? (template && parent.snapshot.resolve(template.rule_id, template.rule_version));
      const defaults = inherited ? inherited.policy : JSON.parse(await readFile(packagePath(runtime,'04_最小对接样例','config.json'),'utf8'));
      const settings = { general: defaults.general, supplement: defaults.supplement,
        ...(original && { model: original.policy.models.vision }) };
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
    if (this.digest(source.root) !== source.digest) throw new AuditError('candidate_changed', '解析结果已更新，请重新解析后提交。');
    return this.stageArtifact(stored, { kind:'build', id:source.id, title:source.title }, source.root, source);
  }

  private async stageArtifact(stored: Stored, source: CandidateSource, root: string, rule: Pick<Rule, 'rule_id' | 'version'>) {
    const parentId = stored.state.active;
    const parent = this.releaseParent(stored.state, parentId);
    if (this.digest(parent.root) !== parent.digest) throw new AuditError('release_digest_changed', '来源版本已更改，请重新打开。');
    const { entry, policy } = loadArtifacts(root).resolve(rule.rule_id, rule.version);
    const previous = parent.snapshot.entries.find(r => ruleKey(r) === ruleKey(entry));
    if (previous?.sha256 === entry.sha256) throw new AuditError('candidate_unchanged', '这版规则已经生效。');
    const reused = stored.state.candidates.find(version => !version.discarded_at && version.source?.kind === source.kind && version.source.id === source.id &&
      version.source.revision === source.revision && version.parent_release === parentId && version.changes[0]?.after_sha256 === entry.sha256);
    if (reused) return reused;
    const id = randomUUID();
    const target = this.candidate(id);
    await mkdir(dirname(target), { recursive:true });
    try {
      await cp(parent.root, target, { recursive:true, errorOnExist:true, force:false });
      // A copied snapshot may include the parent feedback report, which belongs to that version.
      await rm(join(target, 'iteration_report.json'), { force:true });
      await copyRuleDependencies(root, target, policy);
      await atomicWrite(join(target, entry.path), readContained(root, entry.path, 1024 * 1024).toString('utf8'));
      const entries = [...parent.snapshot.entries.filter(r => ruleKey(r) !== ruleKey(entry)), entry];
      entries.sort((a,b) => a.path.localeCompare(b.path, 'en'));
      await atomicWrite(join(target, 'artifact_manifest.json'), JSON.stringify({ entries }, null, 2) + '\n');
      loadArtifacts(target).resolve(entry.rule_id, entry.rule_version);
      await refreshBuildLedger(target);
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

  async correctionDetails(id: string) {
    const { current, version } = await this.version(id);
    const report = this.iteration(id);
    const source = this.releaseParent(current.state, version.parent_release ?? 'baseline').snapshot;
    const products = new Map(this.units.map(([task]) => [task.audit_unit_id, task]));
    return report.decisions.map((decision, index) => {
      const task = products.get(decision.audit_unit_id);
      const name = [task?.metadata.product_name, task?.metadata.sku].find(value => typeof value === 'string' && value.trim());
      const rule = task && source.resolve(task.rule_id, task.rule_version).policy.rule;
      return { product: typeof name === 'string' && name.trim() ? name : task ? `商品 ${task.audit_unit_id.slice(-8).toUpperCase()}` : `商品 ${index + 1}`,
        rule_title: rule?.title, rule_id: rule?.rule_id, rule_version: rule?.version,
        author: decision.teacher_source, description: decision.teacher_proposal, status: decision.decision,
        reason: decision.reason, quotations: decision.rule_citations };
    });
  }

  async sampleFeedback(forOperations = false) {
    if (forOperations) {
      const { state } = await this.state();
      const parent = this.releaseParent(state, state.active);
      const task = this.units.find(([item]) => parent.snapshot.entries.some(entry => ruleKey(entry) === ruleKey(item)))?.[0];
      if (!task) throw new AuditError('task_missing', '请先添加可用于纠偏的商品。');
      return { schema_version: '1.3.1', feedback_id: '商品判定纠偏', base_artifact_sha256: parent.digest,
        items: [{ packet_id: randomUUID(), audit_unit_id: task.audit_unit_id,
          teacher_proposal: '请替换为实际遇到的误判和正确判法。', teacher_source: '请填写提出人' }] };
    }
    const unit = this.units.find(([task]) => this.initial.entries.some(entry => ruleKey(task) === ruleKey(entry)))?.[0];
    if (!unit) {
      throw new AuditError('public_coverage_missing', '找不到纠偏示例对应的规则。');
    }
    const { state } = await this.state();
    return { schema_version: '1.3.1', feedback_id: '规则修订', base_artifact_sha256: state.baseline,
      items: [{ packet_id: randomUUID(), audit_unit_id: unit.audit_unit_id,
        teacher_proposal: '请填写误判原因及原文依据。', teacher_source: '请填写提出人' }] };
  }

  private async version(id: unknown) {
    const current = await this.state();
    const version = current.state.candidates.find((entry) => entry.id === id && !entry.discarded_at);
    if (!version) throw new AuditError('candidate_missing', '找不到这个待发布版本。');
    return { current, version };
  }

  async updateCandidate(id: string, note: unknown, discard = false) {
    const { current, version } = await this.version(id);
    if (discard) {
      if (current.state.active === id || current.state.switches.some(event => event.to === id)
        || current.state.candidates.some(row => row.parent_release === id && !row.discarded_at)
        || current.state.job?.version === id && current.state.job.state === 'running')
        throw new AuditError('release_conflict', '只能废弃未发布、未被引用的版本。');
      version.discarded_at = new Date().toISOString();
    } else {
      if (typeof note !== 'string' || note.trim().length > 1000) throw new AuditError('bad_request', '备注最多 1000 字。');
      version.note = note.trim();
    }
    await this.save(current);
    return { id, note: version.note, discarded: Boolean(version.discarded_at) };
  }

  async versionDiff(id: string) {
    const { current, version } = await this.version(id);
    const parent = this.releaseParent(current.state, version.parent_release ?? 'baseline').snapshot;
    const after = this.open(version);
    return version.changes.map(change => {
      const rule = after.resolve(change.rule_id, change.rule_version).policy.rule;
      const previous = parent.entries.some(row => ruleKey(row) === ruleKey(change)) ? parent.resolve(change.rule_id, change.rule_version).policy.rule : null;
      return { rule_id: change.rule_id, rule_version: change.rule_version, title: rule.title,
        before_title: previous?.title ?? '', before: previous?.rule_text ?? '', after: rule.rule_text };
    });
  }

  async updates() {
    const saved = await this.get();
    return (saved?.state.switches ?? []).filter(event => event.notify).slice(-24).reverse()
      .map(({ id, at }) => ({ id, at }));
  }

  private async references() {
    const uploaded = join(this.root, 'validation-labels.jsonl');
    try { await realpath(uploaded); return uploaded; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (this.configuredReferences) return this.configuredReferences;
    const standard = packagePath(this.cfg, '03_公开开发集', 'inputs', 'audit_inputs.jsonl');
    const canonical = (path: string) => realpath(path).catch(() => undefined);
    const [input, expected] = await Promise.all([canonical(this.input), canonical(standard)]);
    if (input && input === expected) return packagePath(this.cfg, '03_公开开发集', 'references', 'audit_gold.jsonl');
    throw new AuditError('validation_labels_missing', '请上传这批商品的验证标注。');
  }

  async saveReferences(labels: unknown) {
    if (this.worker) throw new AuditError('check_busy', '请等本轮验证结束再更新标注。');
    if (typeof labels !== 'string' || !labels.trim() || !this.units.length)
      throw new AuditError('bad_request', '请选择与已载入商品对应的标注 JSONL。');
    const temp = await mkdtemp(join(tmpdir(),'o2-labels-'));
    try {
      const file = join(temp,'labels.jsonl');
      const noPredictions = join(temp,'predictions.jsonl');
      await Promise.all([atomicWrite(file,labels), atomicWrite(noPredictions,'')]);
      const {all} = official<{all:number}>(this.cfg,'quality',[this.input,noPredictions,file]);
      if (!all) throw new AuditError('bad_request', '标注文件没有商品记录。');
      await atomicWrite(join(this.root,'validation-labels.jsonl'), labels);
      return { count: all };
    } finally { await rm(temp,{recursive:true,force:true}); }
  }

  async compareFiles(baseline: unknown, candidate: unknown) {
    if (typeof baseline !== 'string' || typeof candidate !== 'string' || !baseline.trim() || !candidate.trim()) {
      throw new AuditError('bad_request', '请选择当前版本和待发布版本的两份结果文件。');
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

  async check(runtime: Config, id: unknown, scope: unknown, forOperations = false) {
    if (this.worker) throw new AuditError('check_busy', '已有版本正在测试，请稍后再试。');
    if (scope !== 'focused' && scope !== 'full') throw new AuditError('bad_request', '请选择发布前测试范围。');
    const { current, version } = await this.version(id);
    if (version.action === 'no_change') throw new AuditError('candidate_unchanged', '这版规则无变更。');
    if (this.digest(this.baselineRoot) !== current.state.baseline || this.digest(this.candidate(version.id)) !== version.digest) {
      throw new AuditError('release_digest_changed', '规则版本已更新，请重新测试。');
    }
    const parent = this.releaseParent(current.state, version.parent_release ?? 'baseline');
    if (parent.digest !== version.parent || this.digest(parent.root) !== parent.digest)
      throw new AuditError('release_digest_changed', '本次测试对应的线上版本已变化。');
    let labelRows: {audit_unit_id:string}[];
    let scopeRows: ReturnType<typeof comparableScope>;
    try {
      const reference = await this.references();
      labelRows = official<{audit_unit_id:string}[]>(runtime,'rows',[reference]);
      const labels = new Set(labelRows.map(row => row.audit_unit_id));
      scopeRows = comparableScope(this.units.filter(([task]) => labels.has(task.audit_unit_id)), new Set(version.changes.map(ruleKey)), scope === 'full');
    } catch (error) {
      if (!forOperations || !(error instanceof AuditError) || !['public_coverage_missing', 'validation_labels_missing'].includes(error.code)) throw error;
      return this.checkIntegrity(runtime, current, version, parent, scope === 'full');
    }
    const job: Job = { id: randomUUID(), version: version.id, scope, state: 'running' };
    const plugins = { ...current.state.plugins };
    const reference = join(this.evaluation(job.id), 'labels.jsonl');
    await atomicWrite(reference, jsonl(labelRows));
    current.state.job = job;
    version.check = undefined;
    version.integrity = undefined;
    await this.save(current);
    this.telemetry.record({ level: 'info', action: 'release.check.start', message: scope === 'full' ? '开始测试所有已标注商品' : '开始测试本次改动和抽查商品', trace_id: job.id });
    this.worker = this.runCheck(runtime, job, parent, version, scopeRows, reference, plugins)
      .catch((error) => this.complete(job, undefined, undefined, error))
      .catch(() => { /* the persisted job is recoverable as interrupted */ })
      .finally(() => { this.worker = undefined; });
    return job;
  }

  private async checkIntegrity(runtime: Config, current: Stored, version: Version,
    parent: ReturnType<Releases['releaseParent']>, full: boolean) {
    if (version.check) throw new AuditError('regression_blocked', '请按此版本已有的标注验证结果处理。');
    const snapshot = loadArtifacts(this.candidate(version.id));
    for (const entry of snapshot.entries) snapshot.resolve(entry.rule_id, entry.rule_version);
    for (const change of version.changes) {
      if (snapshot.resolve(change.rule_id, change.rule_version).entry.sha256 !== change.after_sha256)
        throw new AuditError('release_digest_changed', '待发布规则已发生变更，请重新提交。');
    }
    const id = randomUUID();
    const job: Job = { id, version: version.id, scope: full ? 'full' : 'focused', method: 'integrity', state: 'running' };
    const changed = new Set(version.changes.map(ruleKey));
    const available = new Set(snapshot.entries.map(ruleKey));
    const tasks = this.units.filter(([task]) => available.has(ruleKey(task)) && (full || changed.has(ruleKey(task))));
    current.state.job = job;
    version.integrity = undefined;
    await this.save(current);

    const run = async () => {
      const oldKeys = new Set(parent.snapshot.entries.map(ruleKey));
      const rows = await mapConcurrent(tasks, runtime.modelConcurrency, async ([task, visual]) => {
        const inspect = (artifacts: VersionSnapshot) => auditUnit(runtime, task, visual, dirname(this.input), artifacts, this.stop.signal);
        const old = oldKeys.has(ruleKey(task)) ? (await inspect(parent.snapshot)).prediction : undefined;
        const next = (await inspect(snapshot)).prediction;
        return { unit: task.audit_unit_id, rule: ruleKey(task), before: old?.label, after: next.label, state: next.execution_status,
          before_applicability:old?.applicability,after_applicability:next.applicability,error_code: next.error_code };
      });
      if (this.stop.signal.aborted) throw new AuditError('check_interrupted','规则验证已中断。');
      const failed = rows.filter(row => row.state === 'error').length;
      const report = { id, source: 'rule_validation', version_id: version.id, baseline: version.parent, candidate: version.digest,
        checked_rules: snapshot.entries.length, changed_rules: version.changes.length, samples: rows, errors: failed,
        created_at: new Date().toISOString() };
      const body = JSON.stringify(report);
      await atomicWrite(join(this.evaluation(id), 'report.json'), body);
      for (let attempt=0;attempt<4;attempt++) {
        const latest = await this.version(version.id);
        if (latest.current.state.job?.id !== id) return;
        latest.version.integrity = failed ? undefined : {id,report_sha256:sha256(body)};
        latest.current.state.job = failed ? {...job,state:'error',code:'validation_run_failed',message:'部分商品执行失败。'} : {...job,state:'done'};
        latest.current.state.last_comparison = id;
        if (await this.store.saveReleaseState(this.key,latest.current.state,latest.current.revision)) return;
      }
      throw new AuditError('release_conflict','规则验证报告保存冲突。');
    };
    this.worker = run().catch(error => this.complete(job,undefined,undefined,error)).catch(() => {}).finally(() => { this.worker = undefined; });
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
        version.check = { id: job.id, eligible: comparison.gate?.promotion_eligible === true, scope: job.scope, report_sha256: reportDigest,
          accuracy: typeof comparison.candidate.accuracy === 'number' ? comparison.candidate.accuracy : null };
        current.state.last_comparison = job.id;
      }
      if (await this.store.saveReleaseState(this.key, current.state, current.revision)) {
        this.telemetry.record({ level: comparison ? 'info' : 'error', action: 'release.check.finish',
          message: comparison?.gate?.promotion_eligible ? '发布前测试通过' : '发布前测试未通过', trace_id: job.id, code: current.state.job.code });
        return;
      }
    }
    throw new AuditError('release_conflict', '测试结果保存时发生冲突，请重试。');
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

  async switch(target: unknown, notifyEmployees = false, confirmation?: { id: unknown; actor: string }) {
    if (this.worker) throw new AuditError('check_busy', '请等本次测试结束再切换版本。');
    const current = await this.state();
    const next = current.state.candidates.find((row) => row.id === target && !row.discarded_at);
    if (this.digest(this.baselineRoot) !== current.state.baseline) throw new AuditError('baseline_changed', '初始版本已更改。');
    if (target !== 'baseline') {
      const integrity = next?.check ? undefined : next?.integrity;
      if (!next || !next.check?.eligible && !integrity) throw new AuditError('regression_blocked', '请先通过发布前测试。');
      const parent = this.releaseParent(current.state, next.parent_release ?? 'baseline');
      if (parent.digest !== next.parent || this.digest(parent.root) !== parent.digest)
        throw new AuditError('release_digest_changed', '对照版本已更改。');
      if (next.parent_release && current.state.active !== next.parent_release && current.state.active !== next.id &&
        !current.state.switches.some(event => event.to === next.id))
        throw new AuditError('release_conflict', '线上版本已更新，请基于当前规则重新提交修改。');
      const verification = (next.check ?? integrity)!;
      const raw = await this.reportBody(verification.id);
      if (sha256(raw) !== verification.report_sha256) throw new AuditError('report_digest_changed', '检查结果已更新，请重新测试。');
      const report = JSON.parse(raw);
      const verified = integrity ? report.version_id === next.id && (report.source === 'rule_validation' && report.errors === 0 ||
          report.source === 'rule_integrity' && (confirmation?.id === integrity.id || current.state.switches.some(event => event.to === next.id)))
        : report.comparison?.gate?.promotion_eligible === true;
      if (!verified || report.baseline !== next.parent || report.candidate !== next.digest ||
        this.digest(this.candidate(next.id)) !== next.digest) throw new AuditError('release_digest_changed', '规则版本已更新，请重新测试。');
    }
    const id = next?.id ?? 'baseline';
    if (current.state.active !== id) {
      current.state.switches.push({ id: randomUUID(), from: current.state.active, to: id, at: new Date().toISOString(), ...(notifyEmployees && { notify: true }),
        ...(next?.integrity && confirmation?.id === next.integrity.id ? { integrity: { id: next.integrity.id, actor: confirmation.actor } } : {}) });
      current.state.active = id;
      await this.save(current);
    }
    return { active: id, digest: next?.digest ?? current.state.baseline };
  }

  async close() { this.stop.abort(); await this.worker; }
}
