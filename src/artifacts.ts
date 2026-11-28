import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { AuditError, type Config } from './config.ts';
import { compileB001, type B001Sop } from './b001-sop.ts';
import { official, readContained, sha256 } from './protocol.ts';
import { reviewChecks, type ReviewCheck } from './review-checks.ts';
import { compileVerification, reviewGuidance, type Verification } from './verification.ts';

export const ruleIdentifier = /^[A-Z][A-Z0-9-]{0,31}$/;
export type Rule = { rule_id: string; version: string; title: string; rule_text: string; required_metadata?: string[]; material_role_candidates?: unknown };
export const currentExecutor = 'pi-visual-13' as const;
const buildExecutors = ['pi-visual-4', 'pi-visual-5', 'pi-visual-6', 'pi-visual-7', 'pi-visual-8', 'pi-visual-9', 'pi-visual-10', 'pi-visual-11', 'pi-visual-12', currentExecutor] as const;
export type BuildExecutor = typeof buildExecutors[number];
export type RulePolicy = {
  rule: Rule;
  ruleSourceSha: string;
  general: string;
  supplement: string;
  models: { vision: string; ocr: string; ocrTask: string };
  executor: 'pi-visual-1' | 'pi-visual-2' | 'pi-visual-3' | BuildExecutor;
  review?: ReviewCheck[];
  verification?: Verification;
  guidance?: string[];
  sop?: B001Sop;
};
type Entry = { rule_id: string; rule_version: string; artifact_version: string; path: string; sha256: string };

export async function build(cfg: Config, source: string, settingsFile: string, output: string) {
  const rules = official<Rule[]>(cfg, 'rows', [source]);
  const settings = official<{ general?: string; supplement?: string; model?: string; executor?: BuildExecutor }>(cfg, 'json', [settingsFile]);
  if (!rules.length || !settings || typeof settings.general !== 'string' || !settings.general.trim()) {
    throw new AuditError('invalid_build_input', '请提供规则正文和通用审核要求。');
  }
  const executor = settings.executor ?? currentExecutor;
  if (!buildExecutors.includes(executor)) {
    throw new AuditError('invalid_build_input', '无法解析此规则，请使用工作台支持的规则配置。');
  }
  const structured = executor !== 'pi-visual-4';
  const root = resolve(output);
  await mkdir(dirname(root), { recursive: true });
  const staging = await mkdtemp(`${root}.build-`);
  const entries: Entry[] = [];
  const seen = new Set<string>();
  try {
    await mkdir(join(staging, 'rules'));
    for (const rule of rules) {
      if (!rule || typeof rule.rule_id !== 'string' || !ruleIdentifier.test(rule.rule_id)
        || typeof rule.version !== 'string' || rule.version.length > 32 || !/^\d+(\.\d+)*$/.test(rule.version)
        || typeof rule.rule_text !== 'string' || !rule.rule_text.trim()) {
        throw new AuditError('invalid_rule', '请检查规则编号、版本和正文。');
      }
      const key = `${rule.rule_id}@${rule.version}`;
      if (seen.has(key)) throw new AuditError('duplicate_rule', `重复规则 ${key}`);
      seen.add(key);
      const policy: RulePolicy = {
        rule, ruleSourceSha: sha256(rule.rule_text), general: settings.general,
        supplement: typeof settings.supplement === 'string' ? settings.supplement : '',
        models: { vision: settings.model || cfg.model.vision, ocr: cfg.model.ocr, ocrTask: cfg.model.ocrTask },
        executor,
        verification: compileVerification(rule.rule_text),
        guidance: reviewGuidance(rule.rule_text, structured),
        sop: structured && rule.rule_id === 'B001' ? compileB001(rule.version, rule.rule_text) : undefined,
      };
      const body = `${JSON.stringify(policy, null, 2)}\n`;
      const digest = sha256(body);
      const path = `rules/${rule.rule_id}-${rule.version}.json`;
      await writeFile(join(staging, path), body);
      entries.push({ rule_id: rule.rule_id, rule_version: rule.version, path, sha256: digest, artifact_version: `pi-${digest.slice(0, 20)}` });
    }
    entries.sort((a, b) => a.path.localeCompare(b.path, 'en'));
    await writeFile(join(staging, 'artifact_manifest.json'), `${JSON.stringify({ entries }, null, 2)}\n`);
    const digest = official<string>(cfg, 'hash', [staging]);
    if (existsSync(root)) {
      if (official<string>(cfg, 'hash', [root]) !== digest) throw new AuditError('artifact_dir_exists', '目标目录已有另一份构建结果，请选择新目录。');
      return { count: entries.length, digest, reused: true };
    }
    await rename(staging, root);
    return { count: entries.length, digest, reused: false };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function loadArtifacts(root: string) {
  const entries = JSON.parse(readContained(root, 'artifact_manifest.json', 1024 * 1024).toString('utf8')).entries as Entry[];
  if (!Array.isArray(entries) || !entries.length) throw new AuditError('invalid_manifest', '找不到可用的规则版本。');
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
      if (policy.executor !== 'pi-visual-1' && (JSON.stringify(policy.verification) !== JSON.stringify(compileVerification(policy.rule.rule_text, policy.executor !== 'pi-visual-2'))
        || JSON.stringify(policy.guidance) !== JSON.stringify(reviewGuidance(policy.rule.rule_text, structured)))) {
        throw new AuditError('artifact_policy_mismatch', '核验要点与规则正文不一致，请重新解析规则。');
      }
      const expectedSop = structured && ruleId === 'B001' ? compileB001(version, policy.rule.rule_text) : undefined;
      if (JSON.stringify(policy.sop) !== JSON.stringify(expectedSop)) throw new AuditError('artifact_policy_mismatch', '这条规则的核验步骤与正文不一致，请重新解析。');
      if (policy.review && (!Array.isArray(policy.review) || policy.review.some((check) => !Object.hasOwn(reviewChecks, check)))) {
        throw new AuditError('artifact_policy_mismatch', '规则包含无法识别的复核步骤。');
      }
      return { entry, policy };
    },
  };
}
