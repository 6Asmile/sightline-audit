import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, toNamespacedPath } from 'node:path';
import { AuditError, type Config } from './config.ts';
import { compileB001, type B001Sop } from './b001-sop.ts';
import { atomicWrite, official, readContained, sha256 } from './protocol.ts';
import { capabilityDefinition, compileRulePlan, dependencyOrder, extractionFields, manifestFile, validRequiredMetadata, type Capability, type DependencyMode, type RulePlan } from './rule-plan.ts';
import { reviewChecks, type ReviewCheck } from './review-checks.ts';
import { compileVerification, reviewGuidance, type Verification } from './verification.ts';
import { compileAuditContract, validAuditContract, type AuditContract } from './audit-contract.ts';
import { validDeclaredObservation, type ObservationPlan } from './observations.ts';

export const ruleIdentifier = /^[A-Z][A-Z0-9-]{0,31}$/;
export type Rule = { rule_id: string; version: string; title: string; rule_text: string; required_metadata?: string[]; material_role_candidates?: unknown; observation?:ObservationPlan; audit_contract?:AuditContract };
export const currentExecutor = 'pi-visual-18' as const;
export const agentExecutor = 'pi-agent-1' as const;
export const candidateExecutor = 'pi-agent-2' as const;
export const usesAuditAgent = (executor: unknown) => executor === agentExecutor || executor === candidateExecutor;
const dependencyMode = (executor:unknown):DependencyMode => executor===currentExecutor || executor==='pi-visual-17'?'bound':executor==='pi-visual-16'?'v16':'legacy';
const hasObservationPlan = (executor: unknown) => executor === 'pi-visual-15' || executor === 'pi-visual-16' || executor === 'pi-visual-17' || executor === currentExecutor;
const buildExecutors = ['pi-visual-4', 'pi-visual-5', 'pi-visual-6', 'pi-visual-7', 'pi-visual-8', 'pi-visual-9', 'pi-visual-10', 'pi-visual-11', 'pi-visual-12', 'pi-visual-13', 'pi-visual-14', 'pi-visual-15', 'pi-visual-16', 'pi-visual-17', currentExecutor, agentExecutor, candidateExecutor] as const;
const hasPolicyPlan = (executor: unknown) => executor === 'pi-visual-14' || hasObservationPlan(executor);
export type BuildExecutor = typeof buildExecutors[number];
export type RulePolicy = {
  rule: Rule;
  ruleSourceSha: string;
  general: string;
  supplement: string;
  models: { vision: string; ocr: string; ocrTask: string };
  executor: 'pi-visual-1' | 'pi-visual-2' | 'pi-visual-3' | BuildExecutor;
  audit_contract?:AuditContract;
  review?: ReviewCheck[];
  verification?: Verification;
  guidance?: string[];
  clarifications?: import('./rule-plan.ts').RuleClarification[];
  sop?: B001Sop;
  plan?: Dependency;
  dependencies?: Dependency[];
  atomic_capabilities?: Capability[];
};
const engineParameters = {
  applicability: { equals:'typed', integerAbove:'positiveSafeInteger', missing:'unknown', combine:'all' },
  text_exact: { unicode:'NFKC', trim:true, caseSensitive:true },
  model_norm: { unicode:'NFKC', ignore:['asciiSpace','hyphen','latinCase'], preserve:['O/0','I/1'] },
  date_calendar: { calendar:'gregorian', interval:'closed', dateSource:'review_date' },
  identifier_format: { comparison:'exact', missing:'unknown' },
  unit_math: { representation:'rational', defaultTolerance:0 },
  visual_matrix: { coordinateSpace:'normalized', cellStates:['present','absent','unreadable'] },
  carrier_threshold: { measurementSource:'metadata', undefinedThreshold:'ambiguous', alternatives:'independent' },
} as const;
type Dependency = { path: string; sha256: string };
type BuildOptions = {previous?: string;signal?:AbortSignal};
type Entry = { rule_id: string; rule_version: string; artifact_version: string; path: string; sha256: string };

export async function build(cfg: Config, source: string, settingsFile: string, output: string, options: BuildOptions = {}) {
  const rules = official<Rule[]>(cfg, 'rows', [source]);
  if (rules.some(rule => !validRequiredMetadata(rule?.required_metadata))) {
    throw new AuditError('invalid_required_metadata', '所需申报字段须为非空字段名组成的数组');
  }
  const settings = official<{ general?: string; supplement?: string; model?: string; executor?: BuildExecutor; capability_versions?: Partial<Record<Capability,string>> }>(cfg, 'json', [settingsFile]);
  if (!rules.length || !settings || typeof settings.general !== 'string' || !settings.general.trim()) {
    throw new AuditError('invalid_build_input', '请提供规则正文和通用审核要求。');
  }
  const executor = settings.executor ?? currentExecutor;
  if (!buildExecutors.includes(executor)) {
    throw new AuditError('invalid_build_input', '无法解析此规则，请使用 sightline-audit 支持的规则配置。');
  }
  const structured = executor !== 'pi-visual-4';
  const root = resolve(output);
  await mkdir(dirname(root), { recursive: true });
  const staging = await mkdtemp(toNamespacedPath(`${root}.build-`));
  const entries: Entry[] = [];
  const seen = new Set<string>();
  const previous = options.previous ? loadArtifacts(options.previous) : undefined;
  const oldEntries = new Map(previous?.entries.map(entry => [entry.path, entry]));
  const affected: string[] = [];
  const reusedRules: string[] = [];
  const written = new Set<string>();
  const writeAsset = async (asset: ReturnType<typeof manifestFile>) => {
    if (!written.has(asset.path)) {
      await atomicWrite(join(staging, asset.path), asset.contents);
      written.add(asset.path);
    }
    return { path: asset.path, sha256: asset.sha256 };
  };
  const ledger: string[][] = [];
  const measurements: {rule_id:string;rule_version:string;build_seconds:number}[]=[];
  try {
    await mkdir(join(staging, 'rules'));
    for (const rule of rules) {
      const started=performance.now();
      if (!rule || typeof rule.rule_id !== 'string' || !ruleIdentifier.test(rule.rule_id)
        || typeof rule.version !== 'string' || rule.version.length > 32 || !/^\d+(\.\d+)*$/.test(rule.version)
        || typeof rule.rule_text !== 'string' || !rule.rule_text.trim()) {
        throw new AuditError('invalid_rule', '请检查规则编号、版本和正文。');
      }
      const key = `${rule.rule_id}@${rule.version}`;
      if (usesAuditAgent(executor) && rule.observation!==undefined && !validDeclaredObservation(rule.observation,rule.rule_text))
        throw new AuditError('invalid_observation_plan','结构化观察的字段、算子或规则引文无效。');
      if (seen.has(key)) throw new AuditError('duplicate_rule', `重复规则 ${key}`);
      seen.add(key);
      const supplement = typeof settings.supplement === 'string' ? settings.supplement : '';
      let auditContract:AuditContract|undefined;
      if (executor===candidateExecutor) {
        auditContract = rule.audit_contract ?? await compileAuditContract(cfg,rule,settings.general,supplement,options.signal);
        if (!validAuditContract(auditContract,rule.rule_text))
          throw new AuditError('invalid_audit_contract','候选核验清单的必做项、算子或原文引文无效。');
      }
      const policy: RulePolicy = {
        rule, ruleSourceSha: sha256(rule.rule_text), general: settings.general,
        supplement,
        ...(auditContract && {audit_contract:auditContract}),
        models: { vision: settings.model || cfg.model.vision, ocr: cfg.model.ocr, ocrTask: cfg.model.ocrTask },
        executor,
        ...(!usesAuditAgent(executor) && {
          verification: compileVerification(rule.rule_text, true, hasPolicyPlan(executor),executor===currentExecutor),
          guidance: reviewGuidance(rule.rule_text, structured),
          sop: structured && (hasObservationPlan(executor) || rule.rule_id==='B001') ? compileB001(rule.version,rule.rule_text) : undefined,
        }),
      };
      if (hasPolicyPlan(executor)) {
        const { plan, capabilities } = compileRulePlan(rule.rule_text, rule.required_metadata, hasObservationPlan(executor), dependencyMode(executor),executor===currentExecutor,Boolean(policy.sop));
        policy.plan = await writeAsset(manifestFile('sop', rule.rule_id + '-' + rule.version, plan));
        policy.atomic_capabilities = capabilities;
        const dependencyFiles = new Map<Capability, Dependency>();
        for (const id of dependencyOrder(capabilities,dependencyMode(executor))) {
          const component = capabilityDefinition(id,dependencyMode(executor));
          const version = settings.capability_versions?.[id] ?? component.version;
          if (!/^\d+\.\d+\.\d+$/.test(version)) throw new AuditError('invalid_engine_version', '共享能力版本格式无效。');
          const dependencies = component.requires.map(parent => dependencyFiles.get(parent as Capability)!);
          const parameters = hasObservationPlan(executor) ? engineParameters[id] : undefined;
          dependencyFiles.set(id, await writeAsset(manifestFile('engine', id, { id, version, dependencies, parameters })));
        }
        policy.dependencies = [...dependencyFiles.values()];
      }
      const body = `${JSON.stringify(policy, null, 2)}\n`;
      const digest = sha256(body);
      const path = `${policy.plan ? 'policy' : 'rules'}/${rule.rule_id}-${rule.version}.json`;
      const oldEntry = oldEntries.get(path);
      if (oldEntry?.sha256 === digest && options.previous) {
        previous!.resolve(rule.rule_id, rule.version);
        await atomicWrite(join(staging, path), readContained(options.previous, path, 1024 * 1024).toString('utf8'));
        reusedRules.push(key);
      } else {
        await atomicWrite(join(staging, path), body);
        affected.push(key);
      }
      const artifactVersion = 'pi-' + digest.slice(0, 20);
      const entry = { rule_id: rule.rule_id, rule_version: rule.version, path, sha256: digest, artifact_version: artifactVersion };
      entries.push(entry);
      if (policy.plan || usesAuditAgent(executor)) {
        const tracePath = await writeBuildTrace(staging, entry, policy);
        ledger.push([rule.rule_id, rule.version, 'completed', artifactVersion, digest, tracePath,
          policy.atomic_capabilities?.join('|') ?? '', '', '0', '', '']);
      }
      measurements.push({rule_id:rule.rule_id,rule_version:rule.version,build_seconds:(performance.now()-started)/1000});
    }
    entries.sort((a, b) => a.path.localeCompare(b.path, 'en'));
    if (ledger.length) await writeLedger(staging, ledger);
    const removed = previous?.entries.filter(entry => !seen.has(entry.rule_id + '@' + entry.rule_version))
      .map(entry => entry.rule_id + '@' + entry.rule_version) ?? [];
    const engineDigest = hasPolicyPlan(executor) ? official<string>(cfg,'hash',[join(staging,'engine')]) : undefined;
    const impact = { rebuilt: affected, reused_rules: reusedRules, removed, regression_scope: [...affected, ...removed], engine_digest:engineDigest, measurements };
    await writeFile(join(staging, 'artifact_manifest.json'), `${JSON.stringify({ entries }, null, 2)}\n`);
    const digest = official<string>(cfg, 'hash', [staging]);
    if (existsSync(root)) {
      if (official<string>(cfg, 'hash', [root]) !== digest) throw new AuditError('artifact_dir_exists', '目标目录已有另一份构建结果，请选择新目录。');
      return { count: entries.length, digest, reused: true, ...impact };
    }
    await rename(staging, root);
    return { count: entries.length, digest, reused: false, ...impact };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

const ledgerHeader = 'rule_id,rule_version,build_status,artifact_version,artifact_sha256,trace_path,shared_capabilities,build_seconds,manual_edit_count,accuracy,machine_review_rate';

async function writeLedger(root: string, rows: string[][]) {
  rows.sort((a, b) => (a[0] + '@' + a[1]).localeCompare(b[0] + '@' + b[1], 'en'));
  await atomicWrite(join(root, 'build_ledger.csv'), [ledgerHeader, ...rows.map(row => row.join(','))].join('\n') + '\n');
}

async function writeBuildTrace(root: string, entry: Entry, policy: RulePolicy) {
  const tracePath = `build-traces/${entry.rule_id}-${entry.rule_version}.json`;
  await atomicWrite(join(root, tracePath), JSON.stringify({
    rule_id: entry.rule_id, rule_version: entry.rule_version, source_sha256: policy.ruleSourceSha,
    executor: policy.executor, artifact_version: entry.artifact_version, artifact_sha256: entry.sha256,
    policy_path: entry.path, plan: policy.plan, dependencies: policy.dependencies,
  }) + '\n');
  return tracePath;
}

export async function refreshBuildLedger(root: string) {
  const artifacts = loadArtifacts(root);
  const rows: string[][] = [];
  for (const entry of artifacts.entries) {
    const { policy } = artifacts.resolve(entry.rule_id, entry.rule_version);
    if (!policy.plan && !usesAuditAgent(policy.executor)) continue;
    const tracePath = await writeBuildTrace(root, entry, policy);
    rows.push([entry.rule_id, entry.rule_version, 'completed', entry.artifact_version, entry.sha256, tracePath,
      policy.atomic_capabilities?.join('|') ?? '', '', String(policy.clarifications?.length ?? 0), '', '']);
  }
  if (rows.length) await writeLedger(root, rows);
}

function dependencyBytes(root: string, dependency: Dependency) {
  const contents = readContained(root, dependency.path, 1024 * 1024);
  if (sha256(contents) !== dependency.sha256) throw new AuditError('artifact_hash_mismatch', '规则依赖校验失败，请重新构建。');
  return contents.toString('utf8');
}

export async function copyRuleDependencies(source: string, target: string, policy: RulePolicy) {
  for (const dependency of [policy.plan, ...policy.dependencies ?? []]) {
    if (dependency) await atomicWrite(join(target, dependency.path), dependencyBytes(source, dependency));
  }
}

export function loadArtifacts(root: string, allowEmpty = false) {
  const entries = JSON.parse(readContained(root, 'artifact_manifest.json', 1024 * 1024).toString('utf8')).entries as Entry[];
  if (!Array.isArray(entries) || (!entries.length && !allowEmpty)) throw new AuditError('invalid_manifest', '找不到可用的规则版本。');
  const byRule = new Map<string, Entry>();
  for (const entry of entries) {
    const key = `${entry.rule_id}@${entry.rule_version}`;
    if (byRule.has(key) || !/^[0-9a-f]{64}$/.test(entry.sha256)) throw new AuditError('invalid_manifest', `规则 ${entry.rule_id} 的 ${entry.rule_version} 版无法读取，请重新解析。`);
    byRule.set(key, entry);
  }
  return {
    entries,
    resolve(ruleId: string, version: string) {
      const entry = byRule.get(`${ruleId}@${version}`);
      if (!entry) throw new AuditError('rule_not_built', `找不到 ${ruleId} 的 ${version} 版规则。`);
      const bytes = readContained(root, entry.path, 1024 * 1024);
      if (sha256(bytes) !== entry.sha256 || entry.artifact_version !== `pi-${entry.sha256.slice(0, 20)}`) {
        throw new AuditError('artifact_hash_mismatch', '规则版本校验失败，请重新构建。');
      }
      const policy = JSON.parse(bytes.toString('utf8')) as RulePolicy;
      const structured = buildExecutors.some((executor) => executor === policy.executor && executor !== 'pi-visual-4');
      if (!['pi-visual-1', 'pi-visual-2', 'pi-visual-3', ...buildExecutors].includes(policy.executor) || policy.rule.rule_id !== ruleId || policy.rule.version !== version
        || sha256(policy.rule.rule_text) !== policy.ruleSourceSha) throw new AuditError('artifact_policy_mismatch', '规则内容与所选版本不一致，请重新构建。');
      if (usesAuditAgent(policy.executor)) {
        if (policy.executor===candidateExecutor && !validAuditContract(policy.audit_contract,policy.rule.rule_text) ||
            !validRequiredMetadata(policy.rule.required_metadata) ||
            policy.rule.observation!==undefined && !validDeclaredObservation(policy.rule.observation,policy.rule.rule_text) ||
            typeof policy.general!=='string' || !policy.general.trim() || typeof policy.supplement!=='string' ||
            !policy.models || Object.values({vision:policy.models.vision,ocr:policy.models.ocr,ocrTask:policy.models.ocrTask}).some(value=>typeof value!=='string') ||
            policy.review!==undefined && (!Array.isArray(policy.review) || policy.review.some(check=>!Object.hasOwn(reviewChecks,check))) ||
            policy.clarifications!==undefined && (!Array.isArray(policy.clarifications) || policy.clarifications.some(item=>!item ||
              !['verify','clarify'].includes(item.action) || typeof item.quote!=='string' || item.quote.length<6 || !policy.rule.rule_text.includes(item.quote))))
          throw new AuditError('artifact_policy_mismatch','自适应执行器的规则或修订引用无效。');
        return {entry,policy,plan:undefined,dependencies:[]};
      }
      if (policy.executor !== 'pi-visual-1' && (JSON.stringify(policy.verification) !== JSON.stringify(compileVerification(policy.rule.rule_text, policy.executor !== 'pi-visual-2', hasPolicyPlan(policy.executor),policy.executor===currentExecutor))
        || JSON.stringify(policy.guidance) !== JSON.stringify(reviewGuidance(policy.rule.rule_text, structured)))) {
        throw new AuditError('artifact_policy_mismatch', '核验要点与规则正文不一致，请重新解析规则。');
      }
      const usesSop = structured && (hasObservationPlan(policy.executor) || ruleId==='B001');
      const storedSop = JSON.stringify(policy.sop);
      const expectedSop = usesSop ? compileB001(version,policy.rule.rule_text) : undefined;
      const legacySop = usesSop ? compileB001(version,policy.rule.rule_text,true) : undefined;
      const matchesCurrentSop = storedSop === JSON.stringify(expectedSop);
      if (!matchesCurrentSop && storedSop !== JSON.stringify(legacySop)) {
        throw new AuditError('artifact_policy_mismatch', '这条规则的核验步骤与正文不一致，请重新解析。');
      }
      if (policy.review && (!Array.isArray(policy.review) || policy.review.some((check) => !Object.hasOwn(reviewChecks, check)))) {
        throw new AuditError('artifact_policy_mismatch', '规则包含无法识别的复核步骤。');
      }
      let plan: RulePlan | undefined;
      const dependencies:{capability:Capability;version:string;sha256:string;requires:readonly Capability[]}[]=[];
      if (hasPolicyPlan(policy.executor)) {
        if (!policy.plan || !policy.dependencies?.length || !policy.atomic_capabilities?.length)
          throw new AuditError('artifact_policy_mismatch', '规则缺少执行计划或共享依赖。');
        const expected = compileRulePlan(policy.rule.rule_text, policy.rule.required_metadata, hasObservationPlan(policy.executor), dependencyMode(policy.executor),policy.executor===currentExecutor,Boolean(policy.sop) && matchesCurrentSop);
        const stored = JSON.parse(dependencyBytes(root, policy.plan));
        if (JSON.stringify(stored) !== JSON.stringify(expected.plan) ||
            JSON.stringify(policy.atomic_capabilities) !== JSON.stringify(expected.capabilities))
          throw new AuditError('artifact_policy_mismatch', '执行计划与冻结原文不一致。');
        const permitted = new Map<string, string>();
        const mode=dependencyMode(policy.executor);
        const ordered = dependencyOrder(policy.atomic_capabilities,mode);
        if (ordered.length !== policy.dependencies.length) throw new AuditError('artifact_policy_mismatch', '共享依赖不完整。');
        for (const [index, dependency] of policy.dependencies.entries()) {
          const descriptor = JSON.parse(dependencyBytes(root, dependency));
          if (descriptor.id !== ordered[index] || !Array.isArray(descriptor.dependencies) ||
              hasObservationPlan(policy.executor) && JSON.stringify(descriptor.parameters) !== JSON.stringify(engineParameters[ordered[index]]) ||
              JSON.stringify(descriptor.dependencies.map((ref: Dependency) => ref.path.split('/').at(-1)?.split('-').slice(0, -1).join('-'))) !== JSON.stringify(capabilityDefinition(ordered[index],mode).requires) ||
              descriptor.dependencies.some((ref: Dependency) => permitted.get(ref.path) !== ref.sha256))
            throw new AuditError('artifact_policy_mismatch', '共享依赖不完整或版本不一致。');
          permitted.set(dependency.path, dependency.sha256);
          dependencies.push({capability:ordered[index],version:descriptor.version,sha256:dependency.sha256,requires:capabilityDefinition(ordered[index],mode).requires});
        }
        if (policy.clarifications?.some(item => !['verify','clarify','extract'].includes(item.action) ||
            typeof item.quote !== 'string' || item.quote.length < 6 || !policy.rule.rule_text.includes(item.quote) ||
            item.action==='extract' && !extractionFields(expected.plan,item.quote,item.fields)))
          throw new AuditError('artifact_policy_mismatch', '修订动作与冻结原文不一致。');
        plan = { ...expected.plan, clarifications: [...expected.plan.clarifications, ...policy.clarifications ?? []] };
      }
      return { entry, policy, plan, dependencies };
    },
  };
}
