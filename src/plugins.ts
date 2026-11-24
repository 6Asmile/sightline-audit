import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { projectDir, type Config } from './config.ts';
import { sha256 } from './protocol.ts';

export const pluginIds = ['quality', 'evidence'] as const;
export type PluginId = typeof pluginIds[number];
export const pluginVersions = { quality: '0.1.0', evidence: '0.2.1' } as const;
export type PluginReport = {
  plugin_id: string; plugin_version: string; input_schema_version: string;
  metrics: Record<string, unknown>; diagnostics: unknown[]; errors: { code: string }[];
};

export async function runPlugin(cfg: Config, plugin: string, inputs: string, outputs: string, references: string, signal?: AbortSignal, options: { materialRoot?: string; scoped?: boolean } = {}): Promise<PluginReport> {
  const failure = (code: string): PluginReport => ({ plugin_id: plugin, plugin_version: pluginVersions[plugin as PluginId] ?? '0.1.0', input_schema_version: '1.3.1',
    metrics: {}, diagnostics: [], errors: [{ code }] });
  const hasReferences = plugin === 'quality';
  const files = hasReferences ? [inputs, outputs, references] : [inputs, outputs];
  const hashes = () => Promise.all(files.map(async (file) => sha256(await readFile(file))));
  let before;
  try { before = await hashes(); } catch { return failure('plugin_input_unreadable'); }
  const deadline = AbortSignal.timeout(cfg.pluginTimeout);
  const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, LANG: process.env.LANG, AUDIT_PACKAGE_DIR: cfg.pack,
    AUDIT_DATA_DIR: cfg.data, AUDIT_MODEL_CONCURRENCY: String(cfg.modelConcurrency),
    AUDIT_PLUGIN_TIMEOUT_SECONDS: String(cfg.pluginTimeout / 1000), AUDIT_MODEL_TIMEOUT_SECONDS: String(cfg.modelTimeout / 1000) };
  if (plugin === 'evidence') Object.assign(env, { DASHSCOPE_API_KEY: cfg.model.key, OPENAI_BASE_URL: cfg.model.compatibleUrl, AUDIT_VISION_MODEL: cfg.model.vision });
  const child = spawn(process.execPath, [join(projectDir, 'src', 'plugin-worker.ts'), plugin, inputs, outputs, hasReferences ? references : '', options.materialRoot ?? '', options.scoped ? 'scoped' : ''],
    { env, stdio: ['ignore', 'pipe', 'ignore'], signal: abort });
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
    if (stdout.length > 32 * 1024 * 1024) child.kill();
  });
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  child.on('error', () => { /* close still fires, including spawn failure and abort */ });
  const exit = await closed;
  if (signal?.aborted) return failure('cancelled');
  if (deadline.aborted) return failure('plugin_timeout');
  try { if ((await hashes()).some((value, index) => value !== before[index])) return failure('plugin_input_changed'); }
  catch { return failure('plugin_input_changed'); }
  if (exit !== 0) return failure('plugin_exit');
  try {
    const report = JSON.parse(stdout) as PluginReport;
    if (report.plugin_id !== plugin || typeof report.plugin_version !== 'string' || report.input_schema_version !== '1.3.1' ||
      !report.metrics || Array.isArray(report.metrics) || !Array.isArray(report.diagnostics) || !Array.isArray(report.errors)) return failure('plugin_invalid_output');
    return report;
  } catch { return failure('plugin_invalid_output'); }
}
