import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve, toNamespacedPath } from 'node:path';
import { AuditError, type Config } from './config.ts';
import { compileB001, type B001Sop } from './b001-sop.ts';
import { atomicWrite, official, readContained, sha256 } from './protocol.ts';
import { compileRulePlan, dependencyOrder, validRequiredMetadata, type RulePlan } from './rule-plan.ts';
import { capabilityAssets, verifyCapability, type ArtifactRef, type CapabilityRef, type FrozenCapability, type LoadedCapability } from './react-capabilities.ts';
import type { Rule as HistoricalRule, RulePolicy as HistoricalPolicy, BuildExecutor as HistoricalExecutor } from './audit-fallback-artifacts.ts';

export type Rule = HistoricalRule;
const gates = { input_schema: '1.3.1', promotion: 'official_quality_gate', rollback: 'restore_baseline_hash' } as const;
export type RulePolicy = Omit<HistoricalPolicy, 'dependencies'> & { rule_clauses?: Record<string, string>; react_revision?: number;
  artifact_schema?: 'react-build-1'; promotion_policy?: typeof gates; dependencies?: (ArtifactRef & { capability?: CapabilityRef['capability'] })[] };
export type BuildExecutor = HistoricalExecutor;
export const ruleIdentifier = /^[A-Z][A-Z0-9-]{0,31}$/;
const ruleVersion = /^\d+(?:\.\d+)*$/u;
const advancedRule = /^R(?:00[1-9]|0[1-5][0-9]|060)$/u;
export const currentExecutor = 'pi-agent-2' as const;
export const agentExecutor = currentExecutor;
export const candidateExecutor = currentExecutor;
export const usesAuditAgent = (_executor: unknown) => true;
export type FrozenRulePlan = RulePlan & { rule_id: string; rule_version: string; rule_source_sha256: string; structured_checks?: B001Sop };
type Entry = { rule_id: string; rule_version: string; artifact_version: string; path: string; sha256: string };
type BuildIssue = { line: number; rule_id: string | null; code: string };
type BuildRow = { line: number; rule: Partial<Rule> | null } | BuildIssue;
const keyFor = (rule: { rule_id: string; rule_version: string }) => `${rule.rule_id}@${rule.rule_version}`;
const ruleFile = (entry: Pick<Entry, 'rule_id' | 'rule_version'>) => `${entry.rule_id}-${entry.rule_version}.json`;
const tracePath = (entry: Entry) => `build-traces/${ruleFile(entry)}`;
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const maxBytes = 1024 * 1024;

export function frozenClauses(documents: string[]) {
  return Object.fromEntries([...new Set(documents.flatMap(text => text.split(/(?<=[。！？；\n])/u).map(text => text.trim()).filter(Boolean)))].map((text, i) => ['Q' + (i + 1), text]));
}

function compileSop(rule: Rule) {
  const structured = compileB001(rule.version, rule.rule_text);
  const { plan, capabilities } = compileRulePlan(rule.rule_text, rule.required_metadata, true, 'bound', true);
  const applicability = structured ? Object.entries(structured.applicability).map(([field, expected]) =>
    ({ field, operator: 'equals' as const, expected, quote: structured.source_quotes[0] })) : plan.applicability;
  const sop: FrozenRulePlan = { ...plan, rule_id: rule.rule_id, rule_version: rule.version, rule_source_sha256: sha256(rule.rule_text), applicability,
    ...(structured && { structured_checks: { ...structured, rule_id: rule.rule_id } }) };
  return { sop, capabilities };
}

function validRule(rule: Partial<Rule> | null): rule is Rule {
  return Boolean(rule && typeof rule.rule_id === 'string' && ruleIdentifier.test(rule.rule_id) &&
    typeof rule.version === 'string' && rule.version.length <= 32 && ruleVersion.test(rule.version) &&
    typeof rule.rule_text === 'string' && rule.rule_text.trim() && typeof rule.title === 'string' && rule.title.trim() &&
    validRequiredMetadata(rule.required_metadata));
}

export async function build(cfg: Config, source: string, settingsFile: string, output: string, options: { previous?: string; signal?: AbortSignal } = {}) {
  const rows = official<BuildRow[]>(cfg, 'build_rule_rows', [source]);
  const settings = official<{ general: string; supplement?: string; model?: string; capability_versions?: unknown }>(cfg, 'json', [settingsFile]);
  if (!settings || typeof settings.general !== 'string' || !settings.general.trim() ||
      settings.supplement !== undefined && typeof settings.supplement !== 'string' || settings.model !== undefined && typeof settings.model !== 'string')
    throw new AuditError('invalid_build_input', '请提供规则正文和有效的构建配置。');
  const report: BuildIssue[] = [];
  const valid: Rule[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if ('code' in row) { report.push(row); continue; }
    const { line, rule } = row;
    const id = typeof rule?.rule_id === 'string' && ruleIdentifier.test(rule.rule_id) ? rule.rule_id : null;
    if (!validRule(rule)) {
      report.push({ line, rule_id: id, code: validRequiredMetadata(rule?.required_metadata) ? 'invalid_rule' : 'invalid_required_metadata' });
      continue;
    }
    const key = rule.rule_id + '@' + rule.version;
    if (seen.has(key)) { report.push({ line, rule_id: rule.rule_id, code: 'duplicate_rule' }); continue; }
    seen.add(key);
    valid.push(rule);
  }
  if (!valid.length) throw new AuditError('invalid_build_input', `没有可构建规则。${report.map(row => `第 ${row.line} 行 ${row.rule_id ?? ''} ${row.code}`).join('；').slice(0, 600)}`);
  const assets = capabilityAssets(settings.capability_versions);
  const root = resolve(output);
  const reuseDirectory = existsSync(root);
  const previous = options.previous ? loadArtifacts(options.previous) : undefined;
  const oldEntries = new Map(previous?.entries.map(entry => [keyFor(entry), entry]));
  const entries: Entry[] = [];
  const rebuilt: string[] = [], reused_rules: string[] = [];
  const measurements: { rule_id: string; rule_version: string; build_seconds: number }[] = [];
  await mkdir(dirname(root), { recursive: true });
  const staging = await mkdtemp(toNamespacedPath(root + '.build-'));
  try {
    for (const { reference, body } of assets.values()) await atomicWrite(join(staging, reference.path), body);
    for (const ruleSource of valid) {
      if (options.signal?.aborted) throw new AuditError('cancelled', '构建已取消');
      const started = performance.now();
      const { rule_id, version, title, rule_text, required_metadata, material_role_candidates } = ruleSource;
      const rule: Rule = { rule_id, version, title, rule_text,
        ...(required_metadata && { required_metadata }), ...(material_role_candidates !== undefined && { material_role_candidates }) };
      const { sop, capabilities } = compileSop(rule);
      const filename = ruleFile({ rule_id, rule_version: version });
      const sopBody = json(sop);
      const plan = { path: `sop/${filename}`, sha256: sha256(sopBody) };
      const dependencies = dependencyOrder(capabilities).map(capability => assets.get(capability)!.reference);
      const supplement = settings.supplement ?? '';
      const policy: RulePolicy = { rule, ruleSourceSha: sop.rule_source_sha256, general: settings.general, supplement,
        models: { vision: settings.model || cfg.model.vision, ocr: cfg.model.ocr, ocrTask: cfg.model.ocrTask }, executor: currentExecutor,
        react_revision: 1, artifact_schema: 'react-build-1', rule_clauses: frozenClauses([rule_text, settings.general, supplement]),
        plan, dependencies, atomic_capabilities: capabilities, promotion_policy: gates };
      const body = json(policy), digest = sha256(body);
      const entry = { rule_id, rule_version: version, path: `policy/${filename}`, sha256: digest, artifact_version: 'pi-' + digest.slice(0, 20) };
      const key = keyFor(entry);
      const unchanged = oldEntries.get(key)?.sha256 === digest;
      let build_seconds: number;
      if (unchanged && previous && options.previous) {
        previous.resolve(rule_id, version);
        for (const path of [entry.path, plan.path, tracePath(entry)])
          await atomicWrite(join(staging, path), readContained(options.previous, path, maxBytes).toString('utf8'));
        build_seconds = buildTime(staging, entry) ?? 0;
      } else {
        await atomicWrite(join(staging, plan.path), sopBody);
        await atomicWrite(join(staging, entry.path), body);
        build_seconds = (performance.now() - started) / 1000;
        await writeBuildTrace(staging, entry, policy, build_seconds);
      }
      (unchanged ? reused_rules : rebuilt).push(key);
      entries.push(entry);
      measurements.push({ rule_id, rule_version: version, build_seconds });
    }
    entries.sort((a, b) => a.path.localeCompare(b.path, 'en'));
    await atomicWrite(join(staging, 'artifact_manifest.json'), json({ entries }));
    if (report.length) await atomicWrite(join(staging, 'build_errors.json'), json({ input_rows: rows.length, built: entries.length, errors: report }));
    await writeLedger(staging, entries);
    const removed = previous?.entries.filter(entry => !seen.has(keyFor(entry))).map(keyFor) ?? [];
    const engine_digest = sha256(json([...assets.values()].map(asset => asset.reference)));
    if (reuseDirectory) {
      const published = loadArtifacts(root);
      if (json(published.entries) !== json(entries) || json(official(cfg, 'hash', [join(root, 'engine')])) !== json(official(cfg, 'hash', [join(staging, 'engine')])) ||
          (report.length > 0) !== existsSync(join(root, 'build_errors.json')) ||
          report.length && readContained(root, 'build_errors.json', maxBytes).toString('utf8') !== readContained(staging, 'build_errors.json', maxBytes).toString('utf8'))
        throw new AuditError('artifact_dir_exists', '目标目录已有其他构建结果。');
      for (const entry of entries) published.resolve(entry.rule_id, entry.rule_version);
    } else await rename(staging, root);
    const digest = official<string>(cfg, 'hash', [root]);
    return { count: entries.length, digest, reused: reuseDirectory, rebuilt, reused_rules, removed, regression_scope: [...rebuilt, ...removed], engine_digest,
      measurements, failed: report.length, ...(report.length && { error_report: 'build_errors.json' }) };
  } finally { await rm(staging, { recursive: true, force: true }); }
}

function buildTime(root: string, entry: Entry): number | undefined {
  if (!existsSync(join(root, tracePath(entry)))) return;
  return (JSON.parse(readContained(root, tracePath(entry), maxBytes).toString('utf8')) as { build_seconds?: number }).build_seconds;
}

export async function writeBuildTrace(root: string, entry: Entry, policy: RulePolicy, build_seconds: number) {
  await atomicWrite(join(root, tracePath(entry)), json({ ...entry, artifact_sha256: entry.sha256, executor: policy.executor,
    source_sha256: policy.ruleSourceSha, rule_clauses: policy.rule_clauses, plan: policy.plan, dependencies: policy.dependencies, build_seconds }));
}

async function writeLedger(root: string, entries: Entry[]) {
  const header = 'rule_id,rule_version,build_status,artifact_version,artifact_sha256,trace_path,shared_capabilities,build_seconds,manual_edit_count,accuracy,machine_review_rate';
  const rows = entries.filter(entry => advancedRule.test(entry.rule_id)).map(entry => {
    const policy = JSON.parse(readContained(root, entry.path, maxBytes).toString('utf8')) as RulePolicy;
    return [entry.rule_id, entry.rule_version, 'completed', entry.artifact_version, entry.sha256, tracePath(entry),
      policy.dependencies?.map(ref => ref.capability).filter(Boolean).join('|') ?? '', buildTime(root, entry) ?? '', '0', '', ''].join(',');
  });
  await atomicWrite(join(root, 'build_ledger.csv'), [header, ...rows].join('\n') + '\n');
}

export async function refreshBuildLedger(root: string) { await writeLedger(root, loadArtifacts(root).entries); }

function readAsset(root: string, ref: ArtifactRef) {
  const bytes = readContained(root, ref.path, maxBytes);
  if (sha256(bytes) !== ref.sha256) throw new AuditError('artifact_hash_mismatch', '规则产物或依赖摘要不一致。');
  return bytes.toString('utf8');
}

export async function copyRuleDependencies(source: string, target: string, policy: RulePolicy) {
  for (const dependency of [policy.plan, ...policy.dependencies ?? []]) if (dependency) {
    const bytes = readAsset(source, dependency);
    if (dependency.path.startsWith('engine/') && existsSync(join(target, dependency.path)) &&
        sha256(readContained(target, dependency.path, maxBytes)) !== dependency.sha256)
      throw new AuditError('artifact_dependency_mismatch', '共享能力版本变更需要重新构建受影响规则。');
    await atomicWrite(join(target, dependency.path), bytes);
  }
}

export function loadArtifacts(root: string, allowEmpty = false) {
  const manifest = JSON.parse(readContained(root, 'artifact_manifest.json', maxBytes).toString('utf8')) as { entries: Entry[] };
  if (!Array.isArray(manifest.entries) || !allowEmpty && !manifest.entries.length) throw new AuditError('invalid_manifest', '规则清单为空或损坏');
  const byRule = new Map<string, Entry>();
  for (const entry of manifest.entries) {
    const key = keyFor(entry);
    if (byRule.has(key) || !ruleIdentifier.test(entry.rule_id) || !ruleVersion.test(entry.rule_version) || !/^[a-f0-9]{64}$/u.test(entry.sha256))
      throw new AuditError('invalid_manifest', '规则清单重复或摘要无效');
    byRule.set(key, entry);
  }
  return { entries: manifest.entries, resolve(ruleId: string, version: string) {
    const entry = byRule.get(`${ruleId}@${version}`);
    if (!entry) throw new AuditError('rule_not_built', '找不到指定规则版本');
    const policy = JSON.parse(readAsset(root, entry)) as RulePolicy;
    if (entry.artifact_version !== 'pi-' + entry.sha256.slice(0, 20)) throw new AuditError('artifact_hash_mismatch', '规则产物版本摘要不一致');
    if (policy.rule.rule_id !== ruleId || policy.rule.version !== version || sha256(policy.rule.rule_text) !== policy.ruleSourceSha || typeof policy.general !== 'string' ||
        typeof policy.supplement !== 'string' || !policy.models) throw new AuditError('artifact_policy_mismatch', '规则内容与版本不一致');
    if (policy.react_revision === 1 && (policy.executor !== currentExecutor || policy.audit_contract !== undefined || policy.rule.observation !== undefined ||
        json(policy.rule_clauses) !== json(frozenClauses([policy.rule.rule_text, policy.general, policy.supplement]))))
      throw new AuditError('artifact_policy_mismatch', '原文引文表或 ReAct 产物无效');
    if (policy.clarifications?.some(item => !['verify', 'clarify'].includes(item.action) || typeof item.quote !== 'string' || !item.quote.trim() || !policy.rule.rule_text.includes(item.quote)))
      throw new AuditError('artifact_policy_mismatch', '反馈引用不在冻结规则原文中');
    const dependencies: LoadedCapability[] = [];
    if (!policy.artifact_schema && (policy.react_revision !== 1 || !entry.path.startsWith('policy/'))) return { entry, policy, plan: undefined, dependencies };
    if (policy.artifact_schema !== 'react-build-1' || policy.react_revision !== 1 || policy.plan?.path !== `sop/${ruleFile(entry)}` ||
        !Array.isArray(policy.dependencies) || !Array.isArray(policy.atomic_capabilities) || json(policy.promotion_policy) !== json(gates))
      throw new AuditError('artifact_policy_mismatch', 'SOP 或建设策略未绑定到规则产物。');
    const plan = JSON.parse(readAsset(root, policy.plan)) as FrozenRulePlan;
    const compiled = compileSop(policy.rule);
    if (json(plan) !== json(compiled.sop) || json(policy.atomic_capabilities) !== json(compiled.capabilities) ||
        json(policy.dependencies.map(ref => ref.capability)) !== json(dependencyOrder(compiled.capabilities)))
      throw new AuditError('artifact_dependency_mismatch', '结构化 SOP 与冻结规则或能力列表不一致。');
    const parents = new Map<CapabilityRef['capability'], CapabilityRef>();
    for (const ref of policy.dependencies as CapabilityRef[]) {
      dependencies.push(verifyCapability(ref, JSON.parse(readAsset(root, ref)) as FrozenCapability, parents));
      parents.set(ref.capability, ref);
    }
    return { entry, policy, plan, dependencies };
  } };
}
