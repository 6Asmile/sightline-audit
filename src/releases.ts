import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, posix } from 'node:path';
import { AuditError, type Config } from './config.ts';
import { agentExecutor, build, candidateExecutor, copyRuleDependencies, currentExecutor, loadArtifacts, usesAuditAgent, refreshBuildLedger, type Rule } from './artifacts.ts';
import { auditUnit, mapConcurrent, readImage } from './audit.ts';
import { validationZip } from './chat-intake.ts';
import { iterate, type GovernanceOptions, type IterationReport } from './operations.ts';
import { atomicWrite, jsonl, official, officialAsync, packagePath, readContained, sha256, type Prediction, type Task } from './protocol.ts';
import { availablePlugins, pluginIds, pluginManifestErrors, pluginSettings, runPlugin, type PluginId, type PluginReport } from './plugins.ts';
import type { PgRuns } from './store.ts';
import type { Telemetry } from './telemetry.ts';

import { paginate, type PageRequest } from './pagination.ts';

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ruleKey = (rule: Pick<Task, 'rule_id' | 'rule_version'>) => rule.rule_id + '@' + rule.rule_version;
type Batch = [Task, boolean][];
type Dataset = { input:string; units:Batch; labels?:string };
type Selection = { tasks:Batch; repairIds:string[]; controlIds:string[]; materialRoot:string; switches:Record<PluginId,boolean> };
type Comparison = {
  baseline: Record<string, unknown> & { outcomes: Record<string, string> }; candidate: Record<string, unknown> & { outcomes: Record<string, string> };
  fixed_ids: string[]; new_error_ids: string[]; unchanged_ids: string[];
  formal_eligible?: boolean;
  gate?: { promotion_eligible: boolean; comparison_inputs_valid: boolean; new_execution_failure_ids: string[]; sets: unknown };
};
type CandidateSource = { kind: 'draft' | 'build'; id: string; revision?: number; title: string };
type Version = { id: string; digest: string; created_at: string; parent: string; action: IterationReport['action'];
  source?: CandidateSource; parent_release?: string;
  note?: string; discarded_at?: string;
  feedback_id: string; changes: IterationReport['changes'];
  check?: { id: string; eligible: boolean; formal_eligible?: boolean; scope: string; mode?: 'labeled'|'trial'; coverage_checked?: boolean; report_sha256: string; accuracy?: number | null };
  correction?: boolean };
type Job = { id: string; version: string; scope: string; mode?: 'labeled'|'trial'; state: 'running' | 'done' | 'error' | 'cancelled' | 'interrupted'; code?: string; message?: string };
type ReleaseState = { initialized_at?: string; baseline: string; active: string; candidates: Version[]; plugins: Record<PluginId, boolean>;
  job?: Job; last_comparison?: string; switches: { id: string; from: string; to: string; at: string; notify?: boolean }[] };
type Stored = { revision: number; state: ReleaseState };
type VersionSnapshot = ReturnType<typeof loadArtifacts>;
const releaseName = (version?: Version) => !version ? '初始上线版本' : version.source?.title || (version.correction && version.feedback_id)
  || (version.changes.length ? '规则修订 · ' + version.changes.map(change => change.rule_id).join('、') : '商品规则纠偏');

function comparableScope(rows: Batch, changed: Set<string>, full: boolean) {
  const repair = rows.filter(([task]) => changed.has(ruleKey(task)));
  const unaffected = rows.filter(([task]) => !changed.has(ruleKey(task)));
  const protectedRows = full ? unaffected : unaffected.slice(0, 2);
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
  private worker?: { id: string; controller: AbortController; finished: Promise<void> };
  get busy() {return Boolean(this.worker);}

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
      for (const version of current.state.candidates) {
        const legacy = version as Version & {integrity?: {id:string;report_sha256:string}};
        if (!legacy.check && legacy.integrity) {
          const body = await this.reportBody(legacy.integrity.id).catch(()=>'');
          if (body && sha256(body)===legacy.integrity.report_sha256) {
            const report = JSON.parse(body);
            if (report.source==='rule_validation' && report.errors===0 ||
                report.source==='rule_integrity' && current.state.switches.some(event=>event.to===version.id))
              legacy.check = {...legacy.integrity,eligible:true,scope:'focused',mode:'trial'};
          }
        }
        delete legacy.integrity;
      }
      return current;
    }
    const baseline = this.digest(this.baselineRoot);
    await atomicWrite(join(this.root, 'initialized'), baseline);
    await this.store.saveReleaseState(this.key, { baseline, initialized_at: new Date().toISOString(), active: 'baseline', candidates: [], plugins: pluginSettings(), switches: [] });
    const created = await this.get();
    if (!created) throw new AuditError('release_state_missing', '暂时无法打开版本发布，请重试。');
    return created;
  }

  private async save(current: Stored, publishedDraft?: string) {
    if (!(await this.store.saveReleaseState(this.key, current.state, current.revision, publishedDraft))) {
      throw new AuditError('release_conflict', '发布列表已更新，请刷新后重试。');
    }
  }

  async list() {
    const worker = this.worker;
    const { state } = await this.state();
    // A terminal row can be visible before the worker's final telemetry read releases the switch lock.
    if (worker && worker === this.worker && state.job?.id === worker.id && state.job.state !== 'running') {
      await worker.finished;
    }
    return { ...state, plugin_catalog: availablePlugins(), plugin_errors: pluginManifestErrors, candidates: state.candidates.filter(version => !version.discarded_at), job: state.job?.state === 'running' && !this.worker
      ? { ...state.job, state: 'interrupted', code: 'check_interrupted', message: '校验已中断，可继续运行' } : state.job };
  }

  async paged(request: PageRequest, query: string, status: string, pinned?: string | null) {
    const { candidates, ...state } = await this.list();
    const activeVersion = candidates.find(row => row.id === state.active);
    const recentPluginReport = state.job?.state === 'done' && state.job.mode !== 'trial' ? state.job.id
      : candidates.findLast(row => row.check)?.check?.id;
    const parents = new Set(candidates.map(row => row.parent_release));
    const published = new Set(state.switches.map(row => row.to));
    const ready = (row: Version) => row.check?.eligible && (row.check.mode!=='trial' || row.check.coverage_checked);
    const prepared = candidates.filter(row => row.id !== state.active && ready(row) && !published.has(row.id));
    const needle = query.toLowerCase();
    const matches = candidates.slice().reverse().filter(row =>
      (!status || (status === 'ready' ? prepared.includes(row) : status === 'unchecked' ? !row.check && row.action === 'changed' : row.action === 'changed' && row.check && !ready(row))) &&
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

  async generate(runtime: Config, feedback: unknown, forOperations = false, current?: Stored, customTasks?: Task[], governance?:GovernanceOptions, signal?:AbortSignal) {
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
      let feedbackInput = forOperations ? this.input : (await this.dataset()).input;
      if (customTasks?.length) {
        feedbackInput = join(pending, 'inputs.jsonl');
        const normalized = customTasks.map((task) => ({
          ...task,
          materials: task.materials.map((m) => ({
            ...m,
            relative_path: m.relative_path.replace(/^[A-Za-z]+:/, 'uploaded/'),
            media_type: ['image/png', 'image/jpeg', 'application/pdf'].includes(m.media_type) ? m.media_type : 'image/png',
          })),
        }));
        await atomicWrite(feedbackInput, jsonl(normalized));
      }
      await iterate(runtime, parent.root, file, feedbackInput, this.candidate(id), signal ? AbortSignal.any([signal,this.stop.signal]) : this.stop.signal, governance);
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

  async correct(runtime: Config, unitId: unknown, author: unknown, proposal: unknown, customTask?: Task, governance?:GovernanceOptions, signal?:AbortSignal) {
    const task = customTask ?? this.units.find(([item]) => item.audit_unit_id === unitId)?.[0];
    if (!task || typeof author !== 'string' || !author.trim() || author.trim().length > 200 ||
      typeof proposal !== 'string' || !proposal.trim() || proposal.trim().length > 2000) {
      throw new AuditError('bad_request', '请选择商品并填写提出人和纠偏说明。');
    }
    const current = await this.state();
    const parent = this.releaseParent(current.state, current.state.active);
    const { policy } = parent.snapshot.resolve(task.rule_id, task.rule_version);
    return this.generate(runtime, { schema_version: '1.3.1', feedback_id: policy.rule.title.slice(0, 128),
      base_artifact_sha256: parent.digest, items: [{ packet_id: randomUUID(), audit_unit_id: task.audit_unit_id,
        teacher_proposal: proposal.trim(), teacher_source: author.trim() }] }, true, current, customTask ? [customTask] : undefined, governance, signal);
  }

  private releaseParent(state: ReleaseState, id: string) {
    if (id === 'baseline') return { snapshot: this.initial, root: this.baselineRoot, digest: state.baseline };
    const version = state.candidates.find(row => row.id === id);
    if (!version) throw new AuditError('candidate_missing', '找不到这次修订所依据的线上版本。');
    return { snapshot: this.open(version), root: this.candidate(id), digest: version.digest };
  }

  async stageDraft(runtime: Config, draft: { id: string; revision: number; rule_code: string; title: string; body: string;
    source?: { version: string; artifact: string } | null; executor?:'pi-agent-1'|'pi-agent-2'|'pi-visual-18'|null }) {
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
    if (original && original.policy.rule.rule_text!==rule.rule_text) delete rule.audit_contract;
    if (original?.policy.rule.rule_text === rule.rule_text && original.policy.rule.title === rule.title &&
        (!draft.executor || draft.executor===original.policy.executor))
      throw new AuditError('candidate_unchanged', '草稿正文和标题与生效版本相同。');
    const pending = await mkdtemp(join(tmpdir(), 'o2-rule-draft-'));
    try {
      const template = parent.snapshot.entries[0];
      const inherited = original ?? (template && parent.snapshot.resolve(template.rule_id, template.rule_version));
      const defaults = inherited ? inherited.policy : JSON.parse(await readFile(packagePath(runtime,'04_最小对接样例','config.json'),'utf8'));
      const settings = { general: defaults.general, supplement: defaults.supplement,
        executor:draft.executor ?? (original ? (original.policy.executor===candidateExecutor ? candidateExecutor : usesAuditAgent(original.policy.executor) ? agentExecutor : currentExecutor) : agentExecutor),
        ...(inherited?.dependencies.length && { capability_versions: Object.fromEntries(inherited.dependencies.map(dep => [dep.capability, dep.version])) }),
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
      const trace = `build-traces/${entry.rule_id}-${entry.rule_version}.json`;
      if (policy.artifact_schema) await atomicWrite(join(target, trace), readContained(root, trace, 1024 * 1024).toString('utf8'));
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
    const {units}=await this.dataset();
    const unit=units.find(([task])=>this.initial.entries.some(entry=>ruleKey(task)===ruleKey(entry)))?.[0];
    if (!unit) throw new AuditError('task_missing','请添加一件匹配基线规则的验证商品。');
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
        || current.state.job?.version === id && current.state.job.state === 'running' && this.worker)
        throw new AuditError('release_conflict', '只能废弃未发布、未被引用的版本。');
      if (current.state.job?.version === id && current.state.job.state === 'running')
        current.state.job = {...current.state.job,state:'cancelled'};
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

  async annotationInput() { return (await this.dataset()).input; }

  private async dataset(): Promise<Dataset> {
    const active = await readFile(join(this.root,'validation-current'),'utf8').catch((error:NodeJS.ErrnoException)=>{
      if (error.code==='ENOENT') return '';
      throw error;
    });
    if (uuid.test(active)) {
      const input=join(this.root,'validation-sets',active,'inputs.jsonl');
      const labels=join(dirname(input),'labels.jsonl');
      const uploaded=await realpath(labels).then(()=>labels,(error:NodeJS.ErrnoException)=>{
        if (error.code==='ENOENT') return undefined;
        throw error;
      });
      return {input,units:official<Batch>(this.cfg,'tasks',[input]),labels:uploaded};
    }
    const saved=await realpath(join(this.root,'validation-labels.jsonl')).catch((error:NodeJS.ErrnoException)=>{
      if (error.code==='ENOENT') return undefined;
      throw error;
    });
    let labels=saved ?? this.configuredReferences;
    if (!labels && this.units.length) {
      const standard=packagePath(this.cfg,'03_公开开发集','inputs','audit_inputs.jsonl');
      const files=await Promise.all([this.input,standard].map(path=>realpath(path).catch(()=>undefined)));
      if (files[0] && files[0]===files[1]) labels=packagePath(this.cfg,'03_公开开发集','references','audit_gold.jsonl');
    }
    return {input:this.input,units:this.units,labels};
  }

  async saveDataset(body: Record<string,unknown>) {
    const {inputs,labels} = body;
    let assets = body.assets;
    if (typeof body.zip === 'string') assets = await validationZip(body.zip);
    if (this.worker) throw new AuditError('check_busy','请等本轮验证结束再更新材料。');
    if (labels!==undefined && (typeof labels!=='string' || !labels.trim()))
      throw new AuditError('bad_request','请选择有效的标注 JSONL。');
    const data=await this.dataset();
    if (inputs===undefined && !labels) throw new AuditError('bad_request','请选择验证商品或标注文件。');
    if (inputs!==undefined && (typeof inputs!=='string' || !inputs.trim() || !Array.isArray(assets) || assets.length>2000))
      throw new AuditError('bad_request','请选择任务清单及对应材料。');
    const id=randomUUID();
    const root=join(this.root,'validation-sets',id);
    await mkdir(root,{recursive:true});
    try {
      const input=typeof inputs==='string' ? join(root,'inputs.jsonl') : data.input;
      const refs=join(root,'labels.jsonl');
      const blank=join(root,'blank.jsonl');
      if (typeof inputs==='string') await atomicWrite(input,inputs);
      const units=typeof inputs==='string' ? official<Batch>(this.cfg,'tasks',[input]) : data.units;
      if (!units.length || units.length>2000) throw new AuditError('bad_request','一次需要 1 至 2000 件验证商品。');
      if (typeof inputs==='string') {
        const required = new Set(units.flatMap(([task])=>task.materials.map(material=>material.relative_path)));
        const safe=(path:string)=>!path.includes('\\') && path.length<320 && !path.includes(':') &&
          !posix.isAbsolute(path) && path.split('/').every(part=>part && part!=='.' && part!=='..') &&
          path!=='inputs.jsonl' && path!=='labels.jsonl' && path!=='blank.jsonl';
        if ([...required].some(path=>!safe(path))) throw new AuditError('bad_request','任务清单中有无效的材料相对路径。');
        for (const asset of assets as {path:unknown;data:unknown}[]) {
          if (!asset || typeof asset.path!=='string' || !required.has(asset.path) || typeof asset.data!=='string' ||
              !/^[A-Za-z0-9+/]+={0,2}$/.test(asset.data)) throw new AuditError('bad_request','材料和任务清单不匹配。');
          const bytes=Buffer.from(asset.data,'base64');
          if (!bytes.length || bytes.length>12*1024*1024) throw new AuditError('bad_request','单份材料最多 12 MiB。');
          const target=join(root,asset.path);
          await mkdir(dirname(target),{recursive:true});
          await writeFile(target,bytes,{flag:'wx',mode:0o600});
          required.delete(asset.path);
        }
        if (required.size) throw new AuditError('bad_request','缺少 '+required.size+' 份验证材料。');
      }
      let count=0;
      if (typeof labels==='string') {
        await Promise.all([atomicWrite(refs,labels),atomicWrite(blank,'')]);
        count=official<{all:number}>(this.cfg,'quality',[input,blank,refs]).all;
        if (!count) throw new AuditError('bad_request','标注没有可验证商品。');
        await rm(blank,{force:true});
      }
      if (typeof inputs==='string') await Promise.all([
        atomicWrite(join(this.root,'validation-current'),id),atomicWrite(join(this.root,'validation-uploaded'),id),
      ]);
      else {
        const target=input===this.input ? join(this.root,'validation-labels.jsonl') : join(dirname(input),'labels.jsonl');
        await atomicWrite(target,labels as string);
        await rm(root,{recursive:true,force:true});
      }
      return { count, tasks:units.length };
    } catch (error) {
      await rm(root,{recursive:true,force:true});
      throw error;
    }
  }

  async datasetStatus() {
    const active=await this.dataset();
    const uploaded=await readFile(join(this.root,'validation-uploaded'),'utf8').catch((error:NodeJS.ErrnoException)=>{
      if (error.code==='ENOENT') return '';
      throw error;
    });
    return { current: active.input===this.input?'configured':'uploaded', uploaded: uuid.test(uploaded) || active.input!==this.input,
      task_count:active.units.length, has_labels:Boolean(active.labels) };
  }

  async selectDataset(source: unknown) {
    if (this.worker) throw new AuditError('check_busy','请等本轮验证结束再切换材料。');
    if (!['configured','uploaded'].includes(source as string)) throw new AuditError('bad_request','请选择验证商品来源。');
    const active=await this.dataset();
    const marker=join(this.root,'validation-uploaded');
    if (active.input!==this.input) await atomicWrite(marker,basename(dirname(active.input)));
    const selected=source==='configured'?'configured':await readFile(marker,'utf8').catch(()=> '');
    if (source==='uploaded' && !uuid.test(selected)) throw new AuditError('task_missing','请先上传验证材料。');
    await atomicWrite(join(this.root,'validation-current'),selected);
    return this.datasetStatus();
  }

  private async reportSelection(id: string) {
    await this.report(id);
    const folder=this.evaluation(id);
    const selection=await readFile(join(folder,'selection.json'),'utf8').then(text=>JSON.parse(text) as Pick<Selection,'tasks'|'materialRoot'> & { materialRoots?: Record<string,string> },
      (error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT') return undefined; throw error;});
    return selection ?? {tasks:this.units,materialRoot:dirname(this.input)};
  }

  async reportTasks(id:string) {
    return new Map((await this.reportSelection(id)).tasks.map(([task])=>[task.audit_unit_id,task]));
  }

  async reportItem(id:string,unit:string) {
    const task=(await this.reportTasks(id)).get(unit);
    if (!task) throw new AuditError('task_missing','找不到这件验证商品。');
    const folder=this.evaluation(id);
    const output = async (name:string) => {
      const body=await readFile(join(folder,name+'.jsonl'),'utf8').catch((error:NodeJS.ErrnoException)=>{
        if (error.code==='ENOENT') return '';
        throw error;
      });
      return body.split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line) as Prediction).find(row=>row.audit_unit_id===unit);
    };
    const [baseline,candidate]=await Promise.all([output('baseline'),output('candidate')]);
    return {rule_id:task.rule_id,rule_version:task.rule_version,baseline,candidate};
  }

  async reportImage(id:string,unit:string,materialId:string,page:string) {
    const scope=await this.reportSelection(id);
    const material=scope.tasks.find(([task])=>task.audit_unit_id===unit)?.[0].materials
      .find(row=>row.material_id===materialId && String(row.page_index)===page);
    if (!material) throw new AuditError('material_missing','找不到验证材料原页。');
    return readImage(scope.materialRoots?.[unit] ?? scope.materialRoot,material);
  }

  async compareFiles(baseline: unknown, candidate: unknown) {
    if (typeof baseline!=='string' || typeof candidate!=='string' || !baseline.trim() || !candidate.trim())
      throw new AuditError('bad_request','请选择当前版本和待发布版本的两份结果文件。');
    const data=await this.dataset();
    const id=randomUUID();
    const folder=this.evaluation(id);
    const a=join(folder,'baseline.jsonl'), b=join(folder,'candidate.jsonl');
    const selected=join(folder,'inputs.jsonl'), labels=join(folder,'labels.jsonl');
    let comparison: Comparison;
    try {
      await Promise.all([atomicWrite(a,baseline),atomicWrite(b,candidate)]);
      const files = await Promise.all([a,b].map(path=>officialAsync<Partial<Prediction>[]>(this.cfg,'rows',[path])));
      const ids = new Set(files.flatMap(rows=>rows.flatMap(row=>typeof row?.audit_unit_id==='string' ? [row.audit_unit_id] : [])));
      if (!ids.size) throw new AuditError('bad_request','结果文件中没有商品编号。');
      const selectedTasks = new Map<string, { unit: Batch[number]; label: Prediction; root: string }>();
      async function add(source: Dataset, cfg: Config) {
        if (!source.labels) return;
        const units = new Map(source.units.map(unit=>[unit[0].audit_unit_id,unit]));
        for (const label of await officialAsync<Prediction[]>(cfg,'rows',[source.labels])) {
          const unit = units.get(label.audit_unit_id);
          if (unit && ids.has(label.audit_unit_id) && !selectedTasks.has(label.audit_unit_id) && ruleKey(unit[0])===ruleKey(label))
            selectedTasks.set(label.audit_unit_id,{unit,label,root:dirname(source.input)});
        }
      }
      await add(data,this.cfg);
      if (selectedTasks.size < ids.size) {
        const dev = packagePath(this.cfg,'03_公开开发集');
        const input = join(dev,'inputs','audit_inputs.jsonl'), refs = join(dev,'references','audit_gold.jsonl');
        if (await realpath(refs).catch(()=>undefined))
          await add({input,labels:refs,units:await officialAsync<Batch>(this.cfg,'tasks',[input])},this.cfg);
      }
      const missing = [...ids].filter(unit=>!selectedTasks.has(unit));
      if (missing.length) throw new AuditError('validation_labels_missing',`${missing.length} 件商品缺少匹配标注，例如 ${missing.slice(0,3).join('、')}。`);
      const cohort = [...selectedTasks.values()];
      await Promise.all([atomicWrite(selected,jsonl(cohort.map(row=>row.unit[0]))),atomicWrite(labels,jsonl(cohort.map(row=>row.label))),
        atomicWrite(join(folder,'selection.json'),JSON.stringify({tasks:cohort.map(row=>row.unit),materialRoot:dirname(data.input),
          materialRoots:Object.fromEntries(cohort.map(row=>[row.unit[0].audit_unit_id,row.root]))}))]);
      comparison=await officialAsync<Comparison>(this.cfg,'compare',[selected,a,b,labels]);
    } catch (error) { await rm(folder,{recursive:true,force:true}); throw error; }
    const report={id,source:'public_files',comparison};
    await atomicWrite(join(folder,'report.json'),JSON.stringify(report));
    const current=await this.state();
    current.state.last_comparison=id;
    await this.save(current);
    return report;
  }

  async retryPlugin(runtime: Config, reportId: string, plugin: unknown, signal?: AbortSignal) {
    if (typeof plugin !== 'string' || !pluginIds.includes(plugin as PluginId)) throw new AuditError('bad_request','请选择要重新运行的评估。');
    const original = await this.report(reportId);
    if (!original.plugins?.some((item: { id: string; enabled: boolean })=>item.enabled && item.id===plugin))
      throw new AuditError('task_missing','这项评估没有可重试的记录。');
    const scope = await this.reportSelection(reportId);
    const folder = this.evaluation(reportId);
    const report = await runPlugin(runtime,plugin,join(folder,'inputs.jsonl'),join(folder,'candidate.jsonl'),join(folder,'labels.jsonl'),
      signal,{materialRoot:scope.materialRoot,scoped:true});
    await atomicWrite(join(folder,`plugin-retry-${plugin}.json`),JSON.stringify(report));
    return report;
  }

  private checkVersions(current: Stored, version: Version) {
    const parent=this.releaseParent(current.state,version.parent_release ?? 'baseline');
    if (this.digest(this.baselineRoot)!==current.state.baseline || parent.digest!==version.parent ||
        this.digest(parent.root)!==parent.digest || this.digest(this.candidate(version.id))!==version.digest)
      throw new AuditError('release_digest_changed','版本已更改，请重新验证。');
    const snapshot=this.open(version);
    for (const entry of snapshot.entries) snapshot.resolve(entry.rule_id,entry.rule_version);
    return {parent,snapshot};
  }

  async check(runtime: Config, id: unknown, scope: unknown) {
    if (this.worker) throw new AuditError('check_busy','已有版本正在验证。');
    if (scope!=='focused' && scope!=='full') throw new AuditError('bad_request','请选择验证范围。');
    const {current,version}=await this.version(id);
    if (version.action==='no_change') throw new AuditError('candidate_unchanged','这版规则无变更。');
    const {parent,snapshot}=this.checkVersions(current,version);
    const data=await this.dataset();
    const changed=new Set(version.changes.map(ruleKey));
    const keys=new Set(snapshot.entries.map(ruleKey));
    const parentKeys=new Set(parent.snapshot.entries.map(ruleKey));
    const available=data.units.filter(([task])=>keys.has(ruleKey(task)));
    const truth=data.labels ? official<{audit_unit_id:string}[]>(runtime,'rows',[data.labels]) : [];
    const lab=new Set(truth.map(row=>row.audit_unit_id));
    const scoped=comparableScope(available.filter(([task])=>lab.has(task.audit_unit_id)),changed,scope==='full');
    const covered=new Set(scoped.repair.map(([task])=>ruleKey(task)));
    const trials=scope==='full' ? available : available.filter(([task])=>changed.has(ruleKey(task)));
    const mode=covered.size && trials.every(([task])=>lab.has(task.audit_unit_id)) &&
      [...changed].every(key=>covered.has(key)) ? 'labeled' : 'trial';
    const trialsMissing=[...changed].filter(key=>!trials.some(([task])=>ruleKey(task)===key));
    if (mode==='trial' && trialsMissing.length>0)
      throw new AuditError('validation_coverage_missing','有改动规则缺少验证商品，请补齐任务材料。');
    const job:Job={id:randomUUID(),version:version.id,scope,state:'running',mode};
    const folder=this.evaluation(job.id);
    const protectedRows=scoped.protectedRows.filter(([task])=>parentKeys.has(ruleKey(task)));
    const selected=mode==='labeled' ? [...scoped.repair,...protectedRows]
      : [...trials,...protectedRows.filter(([task])=>!trials.some(([trial])=>trial.audit_unit_id===task.audit_unit_id))];
    const selection:Selection={tasks:selected,repairIds:scoped.repair.map(([task])=>task.audit_unit_id),
      controlIds:scoped.protectedRows.filter(([task])=>parentKeys.has(ruleKey(task))).map(([task])=>task.audit_unit_id),
      materialRoot:dirname(data.input),switches:{...current.state.plugins}};
    const selectedIds=new Set(selected.map(([task])=>task.audit_unit_id));
    await Promise.all([atomicWrite(join(folder,'selection.json'),JSON.stringify(selection)),
      atomicWrite(join(folder,'inputs.jsonl'),jsonl(selected.map(([task])=>task))),
      atomicWrite(join(folder,'labels.jsonl'),jsonl(truth.filter(row=>selectedIds.has(row.audit_unit_id))))]);
    current.state.job=job;
    version.check=undefined;
    await this.save(current);
    this.launch(runtime,job,parent,snapshot,version,selection);
    return job;
  }

  async cancel(id: unknown) {
    const current=await this.state();
    const active=current.state.job;
    if (!active || active.id!==id || !['running','interrupted'].includes(active.state)) throw new AuditError('bad_request','找不到正在验证的任务。');
    if (this.worker?.id === active.id) this.worker.controller.abort();
    else {current.state.job={...active,state:'cancelled'};await this.save(current);}
    return {id:active.id};
  }

  async resume(runtime: Config,id:unknown) {
    if (this.worker) throw new AuditError('check_busy','已有版本正在验证。');
    const current=await this.state();
    const previous=current.state.job;
    if (!previous || previous.id!==id || !previous.mode || previous.state==='done') throw new AuditError('bad_request','找不到可继续的验证任务。');
    const version=current.state.candidates.find(row=>row.id===previous.version && !row.discarded_at);
    if (!version) throw new AuditError('candidate_missing','找不到待发布版本。');
    const {parent,snapshot}=this.checkVersions(current,version);
    const selection=JSON.parse(await readFile(join(this.evaluation(previous.id),'selection.json'),'utf8')) as Selection;
    const job:Job={id:previous.id,version:version.id,mode:previous.mode,scope:previous.scope,state:'running'};
    current.state.job=job;
    await this.save(current);
    this.launch(runtime,job,parent,snapshot,version,selection);
    return job;
  }

  private launch(runtime:Config,job:Job,parent:ReturnType<Releases['releaseParent']>,snapshot:VersionSnapshot,version:Version,selection:Selection) {
    const controller=new AbortController();
    const started=performance.now();
    this.telemetry.record({level:'info',action:'release.start',message:'开始版本验证',trace_id:job.id});
    const signal=AbortSignal.any([this.stop.signal,controller.signal]);
    const finished=this.runCheck(runtime,job,parent,snapshot,version,selection,signal).catch(error=>
      this.complete(job,undefined,this.stop.signal.aborted ? 'interrupted' : controller.signal.aborted ? 'cancelled' : 'error',error))
      .catch(error=>this.telemetry.record({level:'error',action:'release.check.save',message:'验证结果暂未保存',trace_id:job.id,
        code:error instanceof AuditError ? error.code : 'regression_failed'}))
      .finally(async ()=>{
        const outcome=await this.get().catch(()=>undefined);
        const state=outcome?.state.job?.state;
        this.telemetry.record({level:state==='done'?'info':'warn',action:'release.finish',message:'版本验证结束',
          state:state==='done'?'completed':state==='error'?'error':state==='cancelled'?'cancelled':'interrupted',
          trace_id:job.id,duration_ms:performance.now()-started});
        if (this.worker?.controller === controller) this.worker = undefined;
      });
    this.worker = { id: job.id, controller, finished };
  }

  private async runCheck(runtime:Config,job:Job,parent:ReturnType<Releases['releaseParent']>,snapshot:VersionSnapshot,
    version:Version,selection:Selection,signal:AbortSignal) {
    const folder=this.evaluation(job.id);
    const inputs=join(folder,'inputs.jsonl'), refs=join(folder,'labels.jsonl');
    const baselineKeys=new Set(parent.snapshot.entries.map(ruleKey));
    type Result=Awaited<ReturnType<typeof auditUnit>>;
    const phase=async(name:string,artifacts:VersionSnapshot,selected:Batch) => (await mapConcurrent(selected,runtime.modelConcurrency,async([task,visual])=>{
      if (signal.aborted) return;
      const file=join(folder,'stages',name,sha256(task.audit_unit_id)+'.json');
      const existing=await readFile(file,'utf8').then(body=>JSON.parse(body) as Result,(error:NodeJS.ErrnoException)=>{
        if (error.code==='ENOENT') return undefined;
        throw error;
      });
      if (existing?.prediction.execution_status==='completed') return existing;
      if (signal.aborted) return;
      const result=await auditUnit(runtime,task,visual,selection.materialRoot,artifacts,signal,{
        onEvent:event=>this.telemetry.runtime('release.agent',event,job.id,task.audit_unit_id),
      });
      if (!signal.aborted) await atomicWrite(file,JSON.stringify(result));
      return result;
    })).filter((row):row is Result=>Boolean(row));
    const old=await phase('baseline',parent.snapshot,selection.tasks.filter(([task])=>baselineKeys.has(ruleKey(task))));
    const fresh=await phase('candidate',snapshot,selection.tasks);
    if (signal.aborted) throw new AuditError('check_interrupted','验证已停止。');
    const a=join(folder,'baseline.jsonl'), b=join(folder,'candidate.jsonl');
    await Promise.all([atomicWrite(a,jsonl(old.map(row=>row.prediction))),atomicWrite(b,jsonl(fresh.map(row=>row.prediction))),
      atomicWrite(join(folder,'baseline.trace.jsonl'),jsonl(old.map(row=>row.trace))),
      atomicWrite(join(folder,'candidate.trace.jsonl'),jsonl(fresh.map(row=>row.trace)))]);
    const metadata={id:job.id,scope:job.scope,baseline:parent.digest,candidate:version.digest,version_id:version.id};
    let report:Record<string,unknown>;
    let eligible:boolean;
    let formalEligible=false;
    let accuracy:number|null=null;
    if (job.mode==='labeled') {
      const versions=(group:VersionSnapshot)=>Object.fromEntries(group.entries.map(entry=>[ruleKey(entry),entry.artifact_version]));
      const plan=join(folder,'plan.json');
      const allowNew = version.changes.some(change => !baselineKeys.has(ruleKey(change)));
      await atomicWrite(plan,JSON.stringify({repair_ids:selection.repairIds,protected_ids:selection.controlIds,allow_new:allowNew,workbench:true,
        versions:{baseline:versions(parent.snapshot),candidate:versions(snapshot)}}));
      const comparison=await officialAsync<Comparison>(runtime,'compare',[inputs,a,b,refs,plan]);
      const reports=await Promise.all(pluginIds.map(async(id):Promise<{id:PluginId;enabled:boolean;report?:PluginReport}> => {
        if (!selection.switches[id]) return {id,enabled:false};
        const report=await runPlugin(runtime,id,inputs,b,refs,signal,{materialRoot:selection.materialRoot,scoped:true});
        this.telemetry.record({level:report.errors.length?'error':'info',action:'plugin.finish',message:id,trace_id:job.id,code:report.errors[0]?.code});
        return {id,enabled:true,report};
      }));
      eligible=comparison.gate?.promotion_eligible===true;
      formalEligible=comparison.formal_eligible===true;
      accuracy=typeof comparison.candidate.accuracy==='number' ? comparison.candidate.accuracy : null;
      report={...metadata,source:'public_regression',eligible,formal_eligible:formalEligible,comparison,plugins:reports,samples:{repair:selection.repairIds.length,protected:selection.controlIds.length}};
    } else {
      const originals=new Map(old.map(row=>[row.prediction.audit_unit_id,row.prediction]));
      const answers=new Map((await readFile(refs,'utf8')).split(/\r?\n/).filter(line=>line.trim()).map(line=>{
        const answer=JSON.parse(line) as Pick<Prediction,'audit_unit_id'|'label'|'applicability'>;
        return [answer.audit_unit_id,answer] as const;
      }));
      const samples=fresh.map(({prediction:next})=>{
        const before=originals.get(next.audit_unit_id);
        const answer=answers.get(next.audit_unit_id);
        return {unit:next.audit_unit_id,rule:ruleKey(next),before:before?.label,after:next.label,state:next.execution_status,
          before_applicability:before?.applicability,after_applicability:next.applicability,error_code:next.error_code,
          ...(answer && {expected:answer.label,expected_applicability:answer.applicability,
            matches_answer:next.execution_status==='completed' && answer.label===next.label && answer.applicability===next.applicability})};
      });
      const errors=samples.filter(row=>row.state==='error').length;
      const mismatches=samples.filter(row=>row.matches_answer===false).map(row=>row.unit);
      const changedRules=new Set(version.changes.map(ruleKey));
      const blocked=samples.filter(row=>row.matches_answer===false &&
        (changedRules.has(row.rule) || row.before===row.expected && row.before_applicability===row.expected_applicability)).map(row=>row.unit);
      const trialIds=selection.tasks.filter(([task])=>!answers.has(task.audit_unit_id)).map(([task])=>task.audit_unit_id);
      const coverage={labeled:answers.size,trial:trialIds.length,mismatch_ids:mismatches,blocking_ids:blocked,unlabeled_ids:trialIds};
      eligible=errors===0 && !blocked.length && samples.length>0 && samples.length===selection.tasks.length;
      report={...metadata,source:'rule_validation',eligible,formal_eligible:false,checked_rules:snapshot.entries.length,changed_rules:version.changes.length,
        scope_rules:version.changes.map(ruleKey),coverage,samples,errors,created_at:new Date().toISOString()};
    }
    if (signal.aborted) throw new AuditError('check_interrupted','验证已停止。');
    const body=JSON.stringify(report);
    await atomicWrite(join(folder,'report.json'),body);
    await this.complete(job,{id:job.id,scope:job.scope,mode:job.mode,coverage_checked:true,eligible,formal_eligible:formalEligible,report_sha256:sha256(body),accuracy},'done');
  }

  private async complete(job:Job,check:Version['check'],state:Job['state'],error?:unknown) {
    for (let retry=0;retry<4;retry++) {
      const {current,version}=await this.version(job.version);
      if (current.state.job?.id!==job.id) return;
      const finished:Job={...job,state,...(error!==undefined && {code:error instanceof AuditError ? error.code : 'regression_failed',
        message:state==='cancelled'?'验证已取消':state==='interrupted'?'验证已中断，可继续运行':error instanceof AuditError ? error.message : '验证执行失败'})};
      current.state.job=finished;
      if (check) {
        version.check=check;
        current.state.last_comparison=job.id;
      }
      if (await this.store.saveReleaseState(this.key,current.state,current.revision)) {
        this.telemetry.record({level:state==='done'?'info':state==='error'?'error':'warn',action:'release.check.finish',
          message:check?.eligible?'发布前验证通过':finished.message ?? '发布前验证未通过',trace_id:job.id,code:finished.code});
        return;
      }
    }
    throw new AuditError('release_conflict','验证结果保存冲突。');
  }

  async report(id: string) {
    return JSON.parse(await this.reportBody(id));
  }

  async reportWithPluginRetries(id: string) {
    const report = await this.report(id);
    for (const entry of report.plugins ?? []) {
      if (!entry.enabled || !pluginIds.includes(entry.id)) continue;
      try {
        entry.report = JSON.parse(await readFile(join(this.evaluation(id),`plugin-retry-${entry.id}.json`),'utf8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return report;
  }

  private async reportBody(id: string) {
    if (!uuid.test(id)) throw new AuditError('bad_request', '报告编号无效');
    try { return await readFile(join(this.evaluation(id), 'report.json'), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AuditError('report_missing', '报告不存在');
      throw error;
    }
  }

  async switch(target: unknown, notifyEmployees = false, formal = false) {
    if (this.worker) throw new AuditError('check_busy', '请等本次测试结束再切换版本。');
    const current = await this.state();
    const next = current.state.candidates.find((row) => row.id === target && !row.discarded_at);
    if (this.digest(this.baselineRoot) !== current.state.baseline) throw new AuditError('baseline_changed', '初始版本已更改。');
    if (target !== 'baseline') {
      if (next?.check?.mode==='trial' && !next.check.coverage_checked)
        throw new AuditError('regression_blocked','请重新检查试审商品和已有人工结论。');
      if (!next?.check?.eligible) throw new AuditError('regression_blocked', '请先通过发布前验证。');
      const parent = this.releaseParent(current.state, next.parent_release ?? 'baseline');
      if (parent.digest !== next.parent || this.digest(parent.root) !== parent.digest)
        throw new AuditError('release_digest_changed', '对照版本已更改。');
      if (next.parent_release && current.state.active !== next.parent_release && current.state.active !== next.id &&
        !current.state.switches.some(event => event.to === next.id))
        throw new AuditError('release_conflict', '线上版本已更新，请基于当前规则重新提交修改。');
      const verification = next.check;
      const raw = await this.reportBody(verification.id);
      if (sha256(raw) !== verification.report_sha256) throw new AuditError('report_digest_changed', '检查结果已更新，请重新测试。');
      const report = JSON.parse(raw);
      if (formal && (verification.mode !== 'labeled' || report.formal_eligible !== true)) {
        throw new AuditError('regression_blocked', '正式发布需要通过含保护样本的人工结论核对。');
      }
      const verified = verification.mode === 'trial' ? report.version_id === next.id &&
        report.source === 'rule_validation' && report.errors === 0 && Array.isArray(report.samples) &&
        Array.isArray(report.coverage?.blocking_ids) && report.coverage.blocking_ids.length === 0 &&
        !report.samples.some((sample:{rule:string;matches_answer?:boolean})=>
          sample.matches_answer===false && next.changes.some(change=>ruleKey(change)===sample.rule)) &&
        next.changes.every(change => report.samples.some((sample:{rule:string;state:string}) => sample.rule === ruleKey(change) && sample.state === 'completed'))
        : report.comparison?.gate?.promotion_eligible === true;
      if (!verified || report.baseline !== next.parent || report.candidate !== next.digest ||
        this.digest(this.candidate(next.id)) !== next.digest) throw new AuditError('release_digest_changed', '规则版本已更新，请重新测试。');
    }
    const id = next?.id ?? 'baseline';
    if (current.state.active !== id) {
      current.state.switches.push({ id: randomUUID(), from: current.state.active, to: id, at: new Date().toISOString(), ...(notifyEmployees && { notify: true }) });
      current.state.active = id;
      await this.save(current,next?.source?.kind === 'draft' ? next.source.id : undefined);
    }
    return { active: id, digest: next?.digest ?? current.state.baseline };
  }

  async close() { this.stop.abort(); await this.worker?.finished; }
}
