import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve, toNamespacedPath } from 'node:path';
import { AuditError, type Config } from './config.ts';
import { atomicWrite, official, readContained, sha256 } from './protocol.ts';
import type { Rule as HistoricalRule, RulePolicy as HistoricalPolicy, BuildExecutor as HistoricalExecutor } from './audit-fallback-artifacts.ts';
export type Rule = HistoricalRule;
export type RulePolicy = HistoricalPolicy & { rule_clauses?: Record<string, string>; react_revision?: number };
export type BuildExecutor = HistoricalExecutor;
export const ruleIdentifier = /^[A-Z][A-Z0-9-]{0,31}$/;
export const currentExecutor = 'pi-agent-2' as const;
export const agentExecutor = currentExecutor;
export const candidateExecutor = currentExecutor;
export const usesAuditAgent = (_executor: unknown) => true;
type Entry = { rule_id: string; rule_version: string; artifact_version: string; path: string; sha256: string };
export function frozenClauses(documents: string[]) {
  return Object.fromEntries([...new Set(documents.flatMap(text => text.split(/(?<=[。！？；\n])/u).map(text => text.trim()).filter(Boolean)))].map((text, i) => ['Q' + (i + 1), text]));
}
export async function build(cfg: Config, source: string, settingsFile: string, output: string, options: { previous?: string; signal?: AbortSignal } = {}) {
  const rows = official<Rule[]>(cfg, 'rows', [source]);
  const settings = official<{ general: string; supplement?: string; model?: string }>(cfg, 'json', [settingsFile]);
  if (!rows.length || !settings.general?.trim()) throw new AuditError('invalid_build_input', '请提供规则正文和总则。');
  const root = resolve(output);
  await mkdir(dirname(root), { recursive: true });
  const staging = await mkdtemp(toNamespacedPath(root + '.build-'));
  const previous = options.previous ? loadArtifacts(options.previous) : undefined;
  const entries: Entry[] = [], rebuilt: string[] = [], reused_rules: string[] = [], measurements: { rule_id: string; rule_version: string; build_seconds: number }[] = [];
  const seen = new Set<string>();
  try {
    for (const sourceRule of rows) {
      if (options.signal?.aborted) throw new AuditError('cancelled', '构建已取消');
      const started = performance.now();
      if (!ruleIdentifier.test(sourceRule.rule_id) || !/^\d+(\.\d+)*$/u.test(sourceRule.version) || !sourceRule.rule_text?.trim() ||
        sourceRule.required_metadata !== undefined && (!Array.isArray(sourceRule.required_metadata) || sourceRule.required_metadata.some(item => typeof item !== 'string' || !item.trim()))) throw new AuditError('invalid_rule', '规则编号、版本、原文或申报字段无效。');
      const key = sourceRule.rule_id + '@' + sourceRule.version;
      if (seen.has(key)) throw new AuditError('duplicate_rule', key);
      seen.add(key);
      // Freeze source only; drop historical rule-specific programs and observations.
      const rule: Rule = { rule_id: sourceRule.rule_id, version: sourceRule.version, title: sourceRule.title, rule_text: sourceRule.rule_text,
        ...(sourceRule.required_metadata && { required_metadata: sourceRule.required_metadata }),
        ...(sourceRule.material_role_candidates !== undefined ? { material_role_candidates: sourceRule.material_role_candidates } : {}) };
      const supplement = settings.supplement ?? '';
      const policy: RulePolicy = { rule, ruleSourceSha: sha256(rule.rule_text), general: settings.general, supplement,
        models: { vision: settings.model || cfg.model.vision, ocr: cfg.model.ocr, ocrTask: cfg.model.ocrTask }, executor: currentExecutor,
        react_revision: 1, rule_clauses: frozenClauses([rule.rule_text, settings.general, supplement]) };
      const body = JSON.stringify(policy, null, 2) + '\n', digest = sha256(body), path = `rules/${rule.rule_id}-${rule.version}.json`;
      const entry = { rule_id: rule.rule_id, rule_version: rule.version, path, sha256: digest, artifact_version: 'pi-' + digest.slice(0, 20) };
      await atomicWrite(join(staging, path), body);
      await atomicWrite(join(staging, `build-traces/${rule.rule_id}-${rule.version}.json`), JSON.stringify({ ...entry, artifact_sha256: digest, executor: currentExecutor, source_sha256: policy.ruleSourceSha, rule_clauses: policy.rule_clauses }) + '\n');
      const old = previous?.entries.find(row => row.rule_id === rule.rule_id && row.rule_version === rule.version);
      (old?.sha256 === digest ? reused_rules : rebuilt).push(key);
      entries.push(entry); measurements.push({ rule_id: rule.rule_id, rule_version: rule.version, build_seconds: (performance.now() - started) / 1000 });
    }
    entries.sort((a, b) => a.path.localeCompare(b.path, 'en'));
    await atomicWrite(join(staging, 'artifact_manifest.json'), JSON.stringify({ entries }, null, 2) + '\n');
    await writeLedger(staging, entries);
    const digest = official<string>(cfg, 'hash', [staging]), reused = existsSync(root);
    if (reused && official<string>(cfg, 'hash', [root]) !== digest) throw new AuditError('artifact_dir_exists', '目标目录已有其他构建结果。');
    if (!reused) await rename(staging, root);
    const removed = previous?.entries.filter(entry => !seen.has(entry.rule_id + '@' + entry.rule_version)).map(entry => entry.rule_id + '@' + entry.rule_version) ?? [];
    return { count: entries.length, digest, reused, rebuilt, reused_rules, removed, regression_scope: [...rebuilt, ...removed], engine_digest: undefined, measurements };
  } finally { await rm(staging, { recursive: true, force: true }); }
}
async function writeLedger(root: string, entries: Entry[]) {
  const header = 'rule_id,rule_version,build_status,artifact_version,artifact_sha256,trace_path,shared_capabilities,build_seconds,manual_edit_count,accuracy,machine_review_rate';
  await atomicWrite(join(root, 'build_ledger.csv'), header + '\n' + entries.map(entry => [entry.rule_id, entry.rule_version, 'completed', entry.artifact_version, entry.sha256,
    `build-traces/${entry.rule_id}-${entry.rule_version}.json`, 'react-tool-registry', '', '0', '', ''].join(',')).join('\n') + '\n');
}
export async function refreshBuildLedger(root: string) { await writeLedger(root, loadArtifacts(root).entries); }
export async function copyRuleDependencies(source: string, target: string, policy: RulePolicy) {
  for (const dependency of [policy.plan, ...policy.dependencies ?? []]) if (dependency) {
    const bytes = readContained(source, dependency.path, 1024 * 1024);
    if (sha256(bytes) !== dependency.sha256) throw new AuditError('artifact_hash_mismatch', '依赖摘要不一致');
    await atomicWrite(join(target, dependency.path), bytes.toString('utf8'));
  }
}
export function loadArtifacts(root: string, allowEmpty = false) {
  const manifest = JSON.parse(readContained(root, 'artifact_manifest.json', 1024 * 1024).toString('utf8')) as { entries: Entry[] };
  if (!Array.isArray(manifest.entries) || !allowEmpty && !manifest.entries.length) throw new AuditError('invalid_manifest', '规则清单为空或损坏');
  const byRule = new Map<string, Entry>();
  for (const entry of manifest.entries) {
    const key = entry.rule_id + '@' + entry.rule_version;
    if (byRule.has(key) || !/^[a-f0-9]{64}$/u.test(entry.sha256)) throw new AuditError('invalid_manifest', '规则清单重复或摘要无效');
    byRule.set(key, entry);
  }
  return { entries: manifest.entries, resolve(ruleId: string, version: string) {
    const entry = byRule.get(ruleId + '@' + version);
    if (!entry) throw new AuditError('rule_not_built', '找不到指定规则版本');
    const bytes = readContained(root, entry.path, 1024 * 1024);
    if (sha256(bytes) !== entry.sha256 || entry.artifact_version !== 'pi-' + entry.sha256.slice(0, 20)) throw new AuditError('artifact_hash_mismatch', '规则产物摘要不一致');
    const policy = JSON.parse(bytes.toString('utf8')) as RulePolicy;
    if (policy.rule.rule_id !== ruleId || policy.rule.version !== version || sha256(policy.rule.rule_text) !== policy.ruleSourceSha || typeof policy.general !== 'string' ||
      typeof policy.supplement !== 'string' || !policy.models) throw new AuditError('artifact_policy_mismatch', '规则内容与版本不一致');
    if (policy.react_revision === 1 && (policy.executor !== currentExecutor || policy.audit_contract !== undefined || policy.rule.observation !== undefined ||
      JSON.stringify(policy.rule_clauses) !== JSON.stringify(frozenClauses([policy.rule.rule_text, policy.general, policy.supplement])))) throw new AuditError('artifact_policy_mismatch', '原文引文表或 ReAct 产物无效');
    if (policy.clarifications?.some(item => !['verify', 'clarify'].includes(item.action) || typeof item.quote !== 'string' || !item.quote.trim() || !policy.rule.rule_text.includes(item.quote)))
      throw new AuditError('artifact_policy_mismatch', '反馈引用不在冻结规则原文中');
    return { entry, policy, plan: undefined as import('./rule-plan.ts').RulePlan | undefined, dependencies: [] as { capability: string; version: string; sha256: string; requires: readonly string[] }[] };
  } };
}
