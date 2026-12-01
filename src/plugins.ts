import { spawn } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { readdirSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { AuditError, projectDir, type Config } from './config.ts';
import { official, readContained, sha256 } from './protocol.ts';

type Manifest = {
  plugin_id: string; plugin_version: string; input_schema_version: string; entrypoint: string; title?: string;
  requires_references?: boolean; needs_model?: boolean; enabled_by_default?: boolean;
};

const pluginRoot = process.env.AUDIT_PLUGIN_DIR ? resolve(process.env.AUDIT_PLUGIN_DIR) : join(projectDir, 'plugins');
const registry = new Map<string, Manifest>();
export const pluginManifestErrors: { file?: string; code: string }[] = [];
let manifests: string[] = [];
try { manifests = readdirSync(pluginRoot).filter(name => name.endsWith('.json')).sort(); }
catch { pluginManifestErrors.push({ code: 'plugin_directory_unreadable' }); }
for (const file of manifests) {
  try {
    const value = JSON.parse(readContained(pluginRoot, file, 65536).toString('utf8')) as Manifest;
    if (typeof value?.plugin_id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(value.plugin_id) ||
        typeof value.plugin_version !== 'string' || !/^\d+\.\d+\.\d+$/.test(value.plugin_version) ||
        value.input_schema_version !== '1.3.1' || typeof value.entrypoint !== 'string' ||
        !/^\.\/[a-zA-Z0-9_-]+\.(ts|js|mjs)$/.test(value.entrypoint) || registry.has(value.plugin_id)) {
      throw new AuditError('plugin_manifest_invalid', '评估插件清单无效。');
    }
    registry.set(value.plugin_id, value);
  } catch { pluginManifestErrors.push({ file, code: 'plugin_manifest_invalid' }); }
}
export const pluginIds = [...registry.keys()];
export type PluginId = string;
export const pluginVersions = Object.fromEntries([...registry].map(([id,manifest]) => [id,manifest.plugin_version]));
export const pluginSettings = () => Object.fromEntries([...registry].map(([id,manifest])=>[id,manifest.enabled_by_default===true]));
export const availablePlugins = () => [...registry.values()].map(({plugin_id,title})=>({id:plugin_id,title:title || plugin_id}));

export type PluginReport = {
  plugin_id: string; plugin_version: string; input_schema_version: string;
  metrics: Record<string, unknown>; diagnostics: unknown[]; errors: { code: string }[];
};
export type PluginContext = {
  protocol: Pick<Config, 'pack' | 'pluginTimeout'>;
  modelRuntime?: Pick<Config, 'model' | 'modelConcurrency' | 'modelTimeout' | 'data' | 'pack' | 'pluginTimeout'>;
  files: {inputs:string;outputs:string;references?:string}; schema_version:'1.3.1';
  purpose:'evaluation'; manifest:Manifest; materialRoot:string; scoped:boolean; signal?:AbortSignal;
};

export async function evaluateRegistered(cfg: Config, id: string, inputs: string, outputs: string, references: string,
  signal?: AbortSignal, options: {materialRoot?:string;scoped?:boolean} = {}) {
  const manifest = registry.get(id);
  if (!manifest) throw new AuditError('plugin_unknown', '未知评估插件。');
  const pathname = manifest.entrypoint.slice(2);
  readContained(pluginRoot, pathname, 1024 * 1024);
  const evaluator = (await import(pathToFileURL(join(pluginRoot,pathname)).href)).evaluate;
  if (typeof evaluator !== 'function') throw new AuditError('plugin_invalid_output', '插件缺少评价入口。');
  const rows = (path: string) => official<unknown[]>(cfg,'rows',[path]);
  const labels = manifest.requires_references ? references : undefined;
  return evaluator(rows(inputs),rows(outputs),labels ? rows(labels) : [],{
    protocol: { pack: cfg.pack, pluginTimeout: cfg.pluginTimeout },
    ...(manifest.needs_model ? { modelRuntime: { model: {...cfg.model}, modelConcurrency: cfg.modelConcurrency,
      modelTimeout: cfg.modelTimeout, data: cfg.data, pack: cfg.pack, pluginTimeout: cfg.pluginTimeout } } : {}),
    files:{inputs,outputs,references:labels}, schema_version:'1.3.1', purpose:'evaluation', manifest, signal,
    materialRoot:options.materialRoot ?? dirname(inputs), scoped:options.scoped === true,
  } satisfies PluginContext) as Promise<PluginReport> | PluginReport;
}

export async function runPlugin(cfg: Config, plugin: string, inputs: string, outputs: string, references: string, signal?: AbortSignal,
  options: {materialRoot?:string;scoped?:boolean} = {}): Promise<PluginReport> {
  const manifest = registry.get(plugin);
  const failure = (code: string): PluginReport => ({ plugin_id:plugin, plugin_version:manifest?.plugin_version ?? '0.1.0',
    input_schema_version:'1.3.1', metrics:{}, diagnostics:[], errors:[{code}] });
  if (!manifest) {
    const issue = pluginManifestErrors.find(error => !error.file || error.file === plugin + '.json');
    return failure(issue?.code ?? 'plugin_unknown');
  }
  if (signal?.aborted) return failure('cancelled');
  const originals = manifest.requires_references ? [inputs, outputs, references] : [inputs, outputs];
  let inputBytes: Buffer[];
  try { inputBytes = await Promise.all(originals.map(file=>readFile(file))); }
  catch { return failure('plugin_input_unreadable'); }
  const expected = inputBytes.map(bytes=>sha256(bytes));
  const work = await mkdtemp(join(tmpdir(),'o2-plugin-'));
  const copies = originals.map((file,index)=>join(work,index+'-'+basename(file)));
  try {
    await Promise.all(copies.map(async (file,index) => {
      await writeFile(file,inputBytes[index],{flag:'wx',mode:0o444});
      await chmod(file,0o444);
    }));
    const deadline = AbortSignal.timeout(cfg.pluginTimeout);
    const stop = signal ? AbortSignal.any([signal,deadline]) : deadline;
    const env: NodeJS.ProcessEnv = { PATH:process.env.PATH, LANG:process.env.LANG, AUDIT_PACKAGE_DIR:cfg.pack, AUDIT_PLUGIN_DIR:pluginRoot,
      AUDIT_DATA_DIR:work, AUDIT_MODEL_CONCURRENCY:String(cfg.modelConcurrency),
      AUDIT_PLUGIN_TIMEOUT_SECONDS:String(Math.ceil(cfg.pluginTimeout/1000)), AUDIT_MODEL_TIMEOUT_SECONDS:String(Math.ceil(cfg.modelTimeout/1000)) };
    if (manifest.needs_model) Object.assign(env,{DASHSCOPE_API_KEY:cfg.model.key, OPENAI_BASE_URL:cfg.model.compatibleUrl,
      DASHSCOPE_BASE_URL:cfg.model.nativeUrl,AUDIT_VISION_MODEL:cfg.model.vision,AUDIT_OCR_MODEL:cfg.model.ocr,AUDIT_OCR_TASK:cfg.model.ocrTask});
    const child = spawn(process.execPath,[join(projectDir,'src','plugin-worker.ts'),plugin,copies[0],copies[1],copies[2] ?? '',
      options.materialRoot ?? dirname(inputs),options.scoped ? 'scoped' : ''],{cwd:work,env,stdio:['ignore','pipe','ignore'],signal:stop});
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',(chunk:string) => {
      stdout += chunk;
      if (stdout.length>32*1024*1024) child.kill();
    });
    const closed = new Promise<number|null>(resolve=>child.once('close',resolve));
    child.on('error',()=>{});
    let force: ReturnType<typeof setTimeout> | undefined;
    const reap = () => {
      force = setTimeout(() => {
        child.kill('SIGKILL');
        child.stdout.destroy();
      }, 1_500);
    };
    stop.addEventListener('abort', reap, { once: true });
    if (stop.aborted) reap();
    const exit = await closed.finally(() => {
      stop.removeEventListener('abort', reap);
      clearTimeout(force);
    });
    if (signal?.aborted) return failure('cancelled');
    if (deadline.aborted) return failure('plugin_timeout');
    try {
      const values = await Promise.all([...copies,...originals].map(async file=>sha256(await readFile(file))));
      if (values.some((value,index)=>value!==expected[index%expected.length])) return failure('plugin_input_changed');
    } catch { return failure('plugin_input_changed'); }
    if (exit !== 0) return failure('plugin_exit');
    try {
      const report = JSON.parse(stdout) as PluginReport;
      if (report.plugin_id!==plugin || report.plugin_version!==manifest.plugin_version ||
          report.input_schema_version!=='1.3.1' || !report.metrics || typeof report.metrics!=='object' || Array.isArray(report.metrics) ||
          !Array.isArray(report.diagnostics) || !Array.isArray(report.errors)) return failure('plugin_invalid_output');
      return report;
    } catch { return failure('plugin_invalid_output'); }
  } finally {
    await Promise.allSettled(copies.map(file=>chmod(file,0o600)));
    await rm(work,{recursive:true,force:true});
  }
}
