import { appendFile, mkdir, open, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { config, projectDir } from '../src/config.ts';
import { build, loadArtifacts } from '../src/artifacts.ts';
import { auditUnit, mapConcurrent } from '../src/audit.ts';
import { auditInputs } from '../src/operations.ts';
import { runPlugin } from '../src/plugins.ts';
import { atomicWrite, jsonl, official, readContained, sha256, type Prediction } from '../src/protocol.ts';

const modelFile = resolve('var/react-model.local.json');
let localModel: { key: string; endpoint: string; model: string; nativeOcr: boolean } | undefined;
try { localModel = JSON.parse(await readFile(modelFile, 'utf8')) as typeof localModel; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
const cfg = localModel ? config({ ...process.env, OPENAI_API_KEY: localModel.key, DASHSCOPE_API_KEY: localModel.key, OPENAI_BASE_URL: localModel.endpoint,
  AUDIT_VISION_MODEL: localModel.model, AUDIT_RULE_MODEL: localModel.model, AUDIT_OCR_MODEL: localModel.nativeOcr && new URL(localModel.endpoint).hostname.includes('dashscope') ? 'qwen3.5-ocr' : localModel.model }) : config();
if (!cfg.pack) throw new Error('AUDIT_PACKAGE_DIR is required.');
const mode = process.argv[2];
if (!['smoke', 'public', 'stress'].includes(mode)) throw new Error('Usage: react-benchmark.ts smoke|public|stress OUTPUT [STRESS_INPUT]');
const root = resolve(process.argv[3]);
await mkdir(root, { recursive: true });
// Exclusive ledger prevents accidental reruns or overwriting the first result.
const lock = await open(join(root, 'started.lock'), 'wx'); await lock.close();
cfg.data = join(root, 'runtime');
const input = mode === 'stress' ? resolve(process.argv[4]) : join(cfg.pack, '03_公开开发集/inputs/audit_inputs.jsonl');
const allTasks = auditInputs(cfg, input);
const publicTasks = auditInputs(cfg, join(cfg.pack, '03_公开开发集/inputs/audit_inputs.jsonl'));
const publicRules = new Set(publicTasks.map(([task]) => task.rule_id));
const tasks = mode === 'smoke' ? allTasks.slice(0, 2) : mode === 'stress' ? allTasks.filter(([task]) => !publicRules.has(task.rule_id)) : allTasks;
const sources = await Promise.all(['基础规则版本.jsonl', '进阶规则60条.jsonl'].map(name => readFile(join(cfg.pack!, '01_规则包', name), 'utf8')));
const rulesFile = join(root, 'rules.jsonl');
await atomicWrite(rulesFile, sources.map(text => text.trim()).join('\n') + '\n');
const general = await readFile(join(cfg.pack, '01_规则包/规则总则.md'), 'utf8');
const supplement = await readFile(join(cfg.pack, '01_规则包/规则口径补充说明.md'), 'utf8');
const settingsFile = join(root, 'build-settings.json');
await atomicWrite(settingsFile, JSON.stringify({ executor: 'pi-agent-2', general, supplement }));
const artifactRoot = join(root, 'artifacts');
const built = await build(cfg, rulesFile, settingsFile, artifactRoot);
console.log('Build', JSON.stringify({ count: built.count, digest: built.digest }));
const artifacts = loadArtifacts(artifactRoot);
const codeFiles = (await readdir(join(projectDir, 'src'), { recursive: true, withFileTypes: true })).filter(file => file.isFile() && file.name.endsWith('.ts'))
  .map(file => join(file.parentPath, file.name));
const codeHashes = Object.fromEntries(await Promise.all(codeFiles.map(async file => [file.slice(projectDir.length), sha256(await readFile(file))])));
await atomicWrite(join(root, 'frozen-run.json'), JSON.stringify({ executor: 'pi-agent-2', mode, memory: 'noop', started: new Date().toISOString(),
  tasks: tasks.map(([task]) => task.audit_unit_id), input_sha256: sha256(await readFile(input)), source_sha256: sha256(sources.join('\n')),
  model: cfg.model.vision, ocr: cfg.model.ocr, concurrency: cfg.modelConcurrency, git_head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  lock_sha256: sha256(await readFile(join(projectDir, 'package-lock.json'))), codeHashes }, null, 2));
const started = performance.now(), stop = new AbortController();
process.once('SIGINT', () => stop.abort()); process.once('SIGTERM', () => stop.abort());
let completed = 0;
const rows = await mapConcurrent(tasks, cfg.modelConcurrency, async ([task, required]) => {
  const result = await auditUnit(cfg, task, required, dirname(input), artifacts, stop.signal, { onEvent: event => {
    if (event.type === 'registry_dispatch' || event.type === 'fallback_triggered') console.log(JSON.stringify({ unit: task.audit_unit_id,
      type: event.type, tool: event.tool, ok: event.ok, code: event.code, duration_ms: event.duration_ms }));
  } });
  await appendFile(join(root, 'completed.trace.jsonl'), jsonl([result.trace]));
  await appendFile(join(root, 'completed.predictions.jsonl'), jsonl([result.prediction]));
  console.log('Completed', ++completed, '/', tasks.length, task.rule_id, result.prediction.execution_status, result.prediction.label, 'turns', result.trace.react_turns_used, 'fallback', result.trace.fallback_used);
  return result;
});
const wallMs = performance.now() - started;
const predictions = rows.map(row => row.prediction), pure: Prediction[] = rows.map(row => row.trace.fallback_used ? { ...row.prediction, execution_status: 'error', label: null, applicability: null,
  evidence: [], reason_code: 'execution_error', error_code: 'react_failed_before_fallback', reason: row.trace.fallback_reason ?? 'ReAct failure' } : row.prediction);
await atomicWrite(join(root, 'predictions.jsonl'), jsonl(predictions));
await atomicWrite(join(root, 'pure.predictions.jsonl'), jsonl(pure));
await atomicWrite(join(root, 'trace.jsonl'), jsonl(rows.map(row => row.trace)));
const ids = new Set(tasks.map(([task]) => task.audit_unit_id));
const tasksFile = join(root, 'scoring-inputs.jsonl');
await atomicWrite(tasksFile, jsonl(tasks.map(([task]) => task)));
for (const material of new Map(tasks.flatMap(([task]) => task.materials).map(row => [row.relative_path, row])).values()) {
  const target = join(root, material.relative_path); await mkdir(dirname(target), { recursive: true });
  await writeFile(target, readContained(dirname(input), material.relative_path, 12 * 1024 * 1024));
}
const references = mode === 'stress' ? join(dirname(input), 'labels.jsonl') : join(cfg.pack, '03_公开开发集/references/audit_gold.jsonl');
const labels = official<Prediction[]>(cfg, 'rows', [references]).filter(row => ids.has(row.audit_unit_id));
const refFile = join(root, 'scoring-labels.jsonl'); await atomicWrite(refFile, jsonl(labels));
// Labels are first opened after inference. They are never passed to the audit engine.
const scoreCfg = { ...cfg, pluginTimeout: Math.max(cfg.pluginTimeout, 600000) };
const combined = await runPlugin(scoreCfg, 'quality', tasksFile, join(root, 'predictions.jsonl'), refFile);
const react = await runPlugin(scoreCfg, 'quality', tasksFile, join(root, 'pure.predictions.jsonl'), refFile);
await atomicWrite(join(root, 'quality.json'), JSON.stringify({ pure: react, combined }, null, 2));
const evidence = mode === 'smoke' ? undefined : {
  pure: await runPlugin(scoreCfg, 'evidence', tasksFile, join(root, 'pure.predictions.jsonl'), refFile),
  combined: await runPlugin(scoreCfg, 'evidence', tasksFile, join(root, 'predictions.jsonl'), refFile),
};
if (evidence) await atomicWrite(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
const turns = rows.map(row => row.trace.react_turns_used).sort((a, b) => a - b);
const events = rows.flatMap(row => row.trace.events), dispatches = events.filter(event => event.type === 'registry_dispatch');
const toolCounts: Record<string, number> = {}; for (const event of dispatches) toolCounts[event.tool!] = (toolCounts[event.tool!] ?? 0) + 1;
const summary = { units: rows.length, wall_ms: wallMs, pure: react, combined, evidence, fallback_count: rows.filter(row => row.trace.fallback_used).length,
  fallback_rate: rows.filter(row => row.trace.fallback_used).length / rows.length,
  turns: { min: turns[0], mean: turns.reduce((a, b) => a + b, 0) / turns.length, p95: turns[Math.ceil(turns.length * .95) - 1], max: turns.at(-1) },
  context_compactions: events.filter(event => event.type === 'context_compacted').length, loop_guards: events.filter(event => event.type === 'loop_guard_triggered').length,
  tools: toolCounts, failures: rows.filter(row => row.trace.fallback_used || row.prediction.execution_status === 'error').map(row => ({ unit: row.prediction.audit_unit_id,
    rule: row.prediction.rule_id, error: row.prediction.error_code ?? row.trace.fallback_reason, tools: row.trace.events.filter(event => event.type === 'registry_dispatch').map(event => event.tool) })) };
await atomicWrite(join(root, 'summary.json'), JSON.stringify(summary, null, 2));
console.log('SUMMARY', JSON.stringify(summary));
