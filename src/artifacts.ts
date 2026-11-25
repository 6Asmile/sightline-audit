import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { AuditError, type Config } from './config.ts';
import { compileB001, type B001Sop } from './b001-sop.ts';
import { official, readContained, sha256 } from './protocol.ts';
import { reviewChecks, type ReviewCheck } from './review-checks.ts';
import { compileVerification, reviewGuidance, type Verification } from './verification.ts';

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
    throw new AuditError('invalid_build_input', '需要规则记录和非空 general 总则');
  }
  const executor = settings.executor ?? currentExecutor;
  if (!buildExecutors.includes(executor)) {
    throw new AuditError('invalid_build_input', '不支持指定的构建执行器');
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
      if (!rule || typeof rule.rule_id !== 'string' || !/^[A-Z][A-Z0-9]{0,31}$/.test(rule.rule_id)
        || typeof rule.version !== 'string' || !/^\d+(\.\d+)*$/.test(rule.version)
        || typeof rule.rule_text !== 'string' || !rule.rule_text.trim()) {
        throw new AuditError('invalid_rule', '规则记录缺少合法 ID、版本或正文');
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
      if (official<string>(cfg, 'hash', [root]) !== digest) throw new AuditError('artifact_dir_exists', '已有产物内容不同，请使用新目录');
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
  if (!Array.isArray(entries) || !entries.length) throw new AuditError('invalid_manifest', '规则产物清单无可用条目');
  const byRule = new Map<string, Entry>();
  for (const entry of entries) {
    const key = `${entry.rule_id}@${entry.rule_version}`;
    if (byRule.has(key) || !/^[0-9a-f]{64}$/.test(entry.sha256)) throw new AuditError('invalid_manifest', `清单条目错误 ${key}`);
    byRule.set(key, entry);
  }
  return {
    entries,
    resolve(ruleId: string, version: string) {
      const entry = byRule.get(`${ruleId}@${version}`);
      if (!entry) throw new AuditError('rule_not_built', `缺少指定产物 ${ruleId}@${version}`);
      const bytes = readContained(root, entry.path, 1024 * 1024);
      if (sha256(bytes) !== entry.sha256 || entry.artifact_version !== `pi-${entry.sha256.slice(0, 20)}`) {
        throw new AuditError('artifact_hash_mismatch', '规则产物摘要与清单不一致');
      }
      const policy = JSON.parse(bytes.toString('utf8')) as RulePolicy;
      const structured = buildExecutors.some((executor) => executor === policy.executor && executor !== 'pi-visual-4');
      if (!['pi-visual-1', 'pi-visual-2', 'pi-visual-3', ...buildExecutors].includes(policy.executor) || policy.rule.rule_id !== ruleId || policy.rule.version !== version
        || sha256(policy.rule.rule_text) !== policy.ruleSourceSha) throw new AuditError('artifact_policy_mismatch', '规则产物内容与请求版本不一致');
      if (policy.executor !== 'pi-visual-1' && (JSON.stringify(policy.verification) !== JSON.stringify(compileVerification(policy.rule.rule_text, policy.executor !== 'pi-visual-2'))
        || JSON.stringify(policy.guidance) !== JSON.stringify(reviewGuidance(policy.rule.rule_text, structured)))) {
        throw new AuditError('artifact_policy_mismatch', '确定性核验配置与规则原文不一致');
      }
      const expectedSop = structured && ruleId === 'B001' ? compileB001(version, policy.rule.rule_text) : undefined;
      if (JSON.stringify(policy.sop) !== JSON.stringify(expectedSop)) throw new AuditError('artifact_policy_mismatch', 'B001 SOP 与规则原文不一致');
      if (policy.review && (!Array.isArray(policy.review) || policy.review.some((check) => !Object.hasOwn(reviewChecks, check)))) {
        throw new AuditError('artifact_policy_mismatch', '产物含未知复核动作');
      }
      return { entry, policy };
    },
  };
}
