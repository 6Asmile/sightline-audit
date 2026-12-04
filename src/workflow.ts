import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { agentExecutor, build, candidateExecutor, currentExecutor, loadArtifacts, usesAuditAgent, ruleIdentifier, type Rule, type RulePolicy } from './artifacts.ts';
import { AuditError, type Config } from './config.ts';
import { compileRulePlan, dependencyOrder, engine, validRequiredMetadata, type Capability } from './rule-plan.ts';
import { atomicWrite, jsonl, packagePath, sha256 } from './protocol.ts';
import type { BuildJob, PgRuns } from './store.ts';
import type { Telemetry } from './telemetry.ts';
import type { PageRequest } from './pagination.ts';
import { validDeclaredObservation } from './observations.ts';

function parseRule(line: string): Rule {
  const rule = JSON.parse(line);
  if (!rule || typeof rule.rule_id !== 'string' || !ruleIdentifier.test(rule.rule_id) ||
    typeof rule.version !== 'string' || rule.version.length > 32 || !/^\d+(\.\d+)*$/.test(rule.version) ||
    typeof rule.title !== 'string' || !rule.title.trim() || rule.title.length > 100 || typeof rule.rule_text !== 'string' || !rule.rule_text.trim() || rule.rule_text.length > 20000) {
    throw new Error('invalid rule');
  }
  if (!validRequiredMetadata(rule.required_metadata)) {
    throw new AuditError('invalid_required_metadata', '所需申报字段须为非空字段名组成的数组');
  }
  if (rule.observation!==undefined && !validDeclaredObservation(rule.observation,rule.rule_text)) {
    throw new AuditError('invalid_observation_plan','结构化观察的字段、算子或规则引文无效。');
  }
  return rule;
}

function parsedSummary(policy: RulePolicy) {
  return { guidance_count: policy.guidance?.length ?? 0, structured_check: policy.verification?.kind,
    has_steps: Boolean(policy.sop), has_visual_model: Boolean(policy.models.vision) };
}

export class CompetitionWorkflow {
  private readonly live: () => Config;
  private get cfg() { return this.live(); }
  private readonly store: PgRuns;
  private readonly telemetry: Telemetry;
  private readonly workspace: string;
  private worker?: Promise<void>;
  get busy() {return Boolean(this.worker);}
  private wake = false;
  private stopping = false;

  constructor(cfg: Config, store: PgRuns, telemetry: Telemetry, live = () => cfg) {
    this.live = live;
    this.store = store;
    this.telemetry = telemetry;
    this.workspace = sha256(cfg.data);
  }

  list() { return this.store.competitionStatus(this.workspace); }

  async impact(capability: unknown, ruleId?: string) {
    if (capability !== undefined && (typeof capability !== 'string' || !Object.hasOwn(engine,capability))) {
      throw new AuditError('bad_request', '请选择共享能力。');
    }
    const rules = await this.store.competitionRules(this.workspace);
    const ledger = new Map((await this.list()).map(row=>[row.rule_id,row]));
    const { versions } = await this.buildSettings(this.cfg);
    const definitions = Object.entries(engine).map(([id,row]) => ({
      id, version:versions[id as Capability] ?? row.version, requires:row.requires,
    }));
    const rows = rules.map(rule => {
      if (!validRequiredMetadata(rule.required_metadata)) {
        return {rule_id:rule.rule_id, version:rule.version, title:rule.title, dependencies:[],
          affected:false, sha256:null, error:'invalid_required_metadata'};
      }
      const dependencies = dependencyOrder(compileRulePlan(rule.rule_text, rule.required_metadata, true,'bound',true).capabilities);
      return {rule_id:rule.rule_id, version:rule.version, title:rule.title, dependencies,
        affected: capability !== undefined ? dependencies.includes(capability as Capability) : rule.rule_id === ruleId,
        sha256:ledger.get(rule.rule_id)?.result?.sha256 ?? null };
    });
    return {definitions, rows};
  }

  private async buildSettings(runtime:Config) {
    const configured=JSON.parse(await readFile(packagePath(runtime,'04_最小对接样例','config.json'),'utf8')) as {
      general:string; supplement:string; capability_versions?:Partial<Record<Capability,string>>;
    };
    const directory=join(this.cfg.data,'competition-capabilities.json');
    const saved=await readFile(directory,'utf8').then(text=>JSON.parse(text) as Partial<Record<Capability,string>>,
      (error:NodeJS.ErrnoException)=>{ if (error.code==='ENOENT') return {}; throw error; });
    return {...configured, directory, versions:{ ...configured.capability_versions, ...saved }};
  }

  private capabilityChange?: Promise<unknown>;
  updateCapability(runtime:Config, id:unknown, version:unknown, expected:unknown) {
    if (this.capabilityChange) throw new AuditError('busy','共享能力正在更新。');
    if (typeof id !== 'string' || !Object.hasOwn(engine,id) || typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
      throw new AuditError('bad_request','请选择能力并填写版本号。');
    }
    const capability=id as Capability;
    this.capabilityChange=(async()=>{
      const impact=await this.impact(capability);
      if (impact.definitions.find(row=>row.id===id)?.version!==expected || version===expected)
        throw new AuditError('revision_conflict','能力版本已更新或未变更。');
      const ids=new Set(impact.rows.filter(row=>row.affected).map(row=>row.rule_id));
      if (!ids.size) throw new AuditError('build_rules_missing','当前导入的规则没有引用这项能力。');
      const rules=(await this.store.competitionRules(this.workspace)).filter(rule=>ids.has(rule.rule_id));
      const settings=await this.buildSettings(runtime);
      const versions={...settings.versions,[capability]:version};
      const result=await this.enqueue(runtime,rules,versions);
      await atomicWrite(settings.directory,JSON.stringify(versions));
      return {...result, affected:[...ids]};
    })().finally(()=>{this.capabilityChange=undefined;});
    return this.capabilityChange;
  }
  async page(query: string, state: string, request: PageRequest) {
    const result = await this.store.competitionPage(this.workspace, query, state, request);
    for (const row of result.items) {
      if (row.state !== 'built' || !row.result || row.result.summary?.capabilities) continue;
      try {
        const snapshot = loadArtifacts(join(this.cfg.data, 'competition-builds', row.id, 'artifact'));
        const {policy,dependencies}=snapshot.resolve(row.rule_id,row.version);
        row.result.summary = {...parsedSummary(policy), capabilities:dependencies.map(item=>item.capability)};
      } catch { row.result.summary_unavailable = true; }
    }
    return result;
  }
  counts() { return this.store.competitionCounts(this.workspace); }
  lastImport() { return this.store.lastImport(this.workspace); }

  async built(id: string) {
    const row = await this.store.readyCompetitionBuild(this.workspace, id);
    if (!row?.result?.digest) throw new AuditError('candidate_missing', '找不到已完成解析的规则。');
    return { id, title:String(row.title), rule_id:String(row.rule_id), version:String(row.version),
      root:join(this.cfg.data, 'competition-builds', id, 'artifact'), digest:String(row.result.digest) };
  }

  async source(id: string) { return (await this.store.competitionRules(this.workspace, id))[0]; }

  async edit(input: Record<string, unknown>) {
    const { id, version, title, body, expected } = input;
    if (typeof id !== 'string' || !ruleIdentifier.test(id) || typeof version !== 'string' || version.length > 32 || !/^\d+(\.\d+)*$/.test(version)
      || typeof title !== 'string' || !title.trim() || title.length > 100 || typeof body !== 'string' || !body.trim() || body.length > 20000)
      throw new AuditError('bad_request', '请填写版本、标题和规则正文。');
    const original = await this.source(id);
    if (!original || expected !== sha256(JSON.stringify(original))) throw new AuditError('revision_conflict', '这条规则已更新，请重新打开。');
    const next = { ...original, version, title: title.trim(), rule_text: body.trim() };
    if (next.rule_text!==original.rule_text) delete next.audit_contract;
    if (next.observation && !validDeclaredObservation(next.observation,next.rule_text))
      throw new AuditError('invalid_observation_plan','新正文需要保留该结构化观察引用的条款。');
    if (!await this.store.editCompetitionRule(this.workspace, original, next)) throw new AuditError('revision_conflict', '这条规则已更新，请重新打开。');
    return next;
  }

  async archive(kind: 'rule' | 'build', id: string) {
    const removed = kind === 'rule' ? await this.store.archiveCompetitionRule(this.workspace, id) : await this.store.archiveBuild(this.workspace, id);
    if (!removed) throw new AuditError('revision_conflict', '当前无法移除，请刷新任务状态。');
    return { archived: true };
  }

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
        if (error instanceof AuditError) {
          result.errors.push({ line: index + 1, code: error.code, message: error.message });
          continue;
        }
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
      state:result.errors.length && !result.imported && !result.reused ? 'error':'completed',message: `新增 ${result.imported} · 已有 ${result.reused} · 错误 ${result.errors.length}` });
    return { ...result, id: importId };
  }

  async queue(runtime: Config, id?: unknown, executor?:unknown) {
    if (id !== undefined && (typeof id !== 'string' || !ruleIdentifier.test(id))) throw new AuditError('bad_request', '规则编号无效。');
    return this.enqueue(runtime, await this.store.competitionRules(this.workspace, id),undefined,this.selectedExecutor(executor));
  }

  async queueSelected(runtime: Config, ids: unknown, executor?:unknown) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 300 || ids.some(id => typeof id !== 'string' || !ruleIdentifier.test(id))) {
      throw new AuditError('bad_request', '请选择要构建的规则。');
    }
    const unique = new Set(ids);
    const rules = (await this.store.competitionRules(this.workspace)).filter(rule => unique.has(rule.rule_id));
    if (rules.length !== unique.size) throw new AuditError('revision_conflict', '所选规则已变更，请刷新后再试。');
    return this.enqueue(runtime, rules,undefined,this.selectedExecutor(executor));
  }

  private selectedExecutor(executor:unknown) {
    if (executor===undefined || executor===currentExecutor) return currentExecutor;
    if (executor===agentExecutor || executor===candidateExecutor) return executor;
    throw new AuditError('bad_request','请选择支持的审核执行器。');
  }

  private async enqueue(runtime: Config, rules: Rule[], override?: Partial<Record<Capability,string>>,
    executor:typeof agentExecutor|typeof candidateExecutor|typeof currentExecutor=currentExecutor) {
    if (!rules.length) throw new AuditError('build_rules_missing', '请先导入规则。');
    const invalid = rules.filter(rule => !validRequiredMetadata(rule.required_metadata));
    const valid = rules.filter(rule => validRequiredMetadata(rule.required_metadata));
    if (!valid.length) throw new AuditError('invalid_required_metadata', '所选规则的申报字段无效，请更正后重新导入。');
    const { general, supplement, versions: configured } = await this.buildSettings(runtime);
    const { vision, ocr, ocrTask } = runtime.model;
    const jobs = valid.map((rule) => {
      const previousInput = { rule, general, supplement, vision, ocr, ocrTask };
      const capabilities = usesAuditAgent(executor) ? [] : compileRulePlan(rule.rule_text, rule.required_metadata, true,'bound',true).capabilities;
      const versions = Object.fromEntries(dependencyOrder(capabilities).map(id => [id,(override ?? configured)[id] ?? engine[id].version]));
      const input: BuildJob['input'] = { ...previousInput, executor, ...(executor===currentExecutor && {capability_versions:versions}) };
      return { id: randomUUID(), rule_id: rule.rule_id, signature: sha256(JSON.stringify(input)), input,
        legacy_signature: sha256(JSON.stringify(executor===currentExecutor ? previousInput : input)) };
    });
    const queued = await this.store.queueBuilds(this.workspace, jobs);
    this.kick();
    return { queued, existing: jobs.length - queued,
      ...(invalid.length && {errors:invalid.map(rule => ({rule_id:rule.rule_id, code:'invalid_required_metadata'}))}) };
  }

  kick() {
    if (this.stopping) return;
    if (this.worker) { this.wake = true; return; }
    this.worker = this.store.withBuildLease(this.workspace, async signal => {
      while (!this.stopping && !signal.aborted) {
        const job = await this.store.claimBuild(this.workspace);
        if (!job || signal.aborted) break;
        await this.execute(job,signal);
      }
    }).catch(() => { /* Jobs remain persisted for the next worker. */ }).finally(() => {
      this.worker = undefined;
      if (this.wake) { this.wake = false; this.kick(); }
    });
  }

  async close() { this.stopping = true; await this.worker; }

  private async execute(job: BuildJob, signal: AbortSignal) {
    const { rule, general, supplement, vision, ocr, ocrTask, capability_versions, executor = 'pi-visual-4' } = job.input;
    const directory = join(this.cfg.data, 'competition-builds', job.id);
    const source = join(directory, 'source.jsonl');
    const config = join(directory, 'config.json');
    const target = join(directory, 'artifact');
    const detail = { trace_id: job.id, unit_id: job.rule_id };
    const started=performance.now();
    this.telemetry.record({ level: 'info', action: 'build.start', message: '开始解析规则', ...detail });
    let result = null;
    let failure;
    try {
      await Promise.all([atomicWrite(source, jsonl([rule])), atomicWrite(config, JSON.stringify({ general, supplement, model: vision, executor, capability_versions }))]);
      const built = await build({ ...this.cfg, model: { ...this.cfg.model, ocr, ocrTask } }, source, config, target,{signal});
      const { entry, policy, dependencies } = loadArtifacts(target).resolve(rule.rule_id, rule.version);
      result = { artifact_version: entry.artifact_version, sha256: entry.sha256, digest: built.digest,
        summary: { ...parsedSummary(policy), capabilities: dependencies.map(item=>item.capability),
          build_seconds:built.measurements[0]?.build_seconds } };
    } catch (error) {
      failure = error instanceof AuditError ? error : new AuditError('build_failed', '规则解析失败，请检查规则内容后重试。');
    }
    if (signal.aborted) return;
    await this.store.finishBuild(job.id, result, failure);
    this.telemetry.record({ level: failure ? 'error' : 'info', action: 'build.finish', message: failure?.message ?? '规则解析完成',
      state: failure ? 'error' : 'completed', code: failure?.code, duration_ms:performance.now()-started, ...detail });
  }
}
