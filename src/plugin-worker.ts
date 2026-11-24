import { readFile } from 'node:fs/promises';
import { config, AuditError } from './config.ts';
import { evaluatePlugin } from './operations.ts';
import { sha256 } from './protocol.ts';
import { pluginVersions, type PluginId } from './plugins.ts';

const [plugin, inputs, outputs, references, materialRoot, mode] = process.argv.slice(2);
try {
  const hash = async () => plugin === 'quality' ? sha256(await readFile(references)) : '';
  const before = await hash();
  const result = await evaluatePlugin(config(), plugin, inputs, outputs, references, undefined, { materialRoot: materialRoot || undefined, scoped: mode === 'scoped' });
  if (before !== await hash()) throw new AuditError('plugin_input_changed', '评估标签在运行期间变更');
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stdout.write(JSON.stringify({ plugin_id: plugin, plugin_version: pluginVersions[plugin as PluginId] ?? '0.1.0', input_schema_version: '1.3.1',
    metrics: {}, diagnostics: [], errors: [{ code: error instanceof AuditError ? error.code : 'plugin_failed' }] }));
}
