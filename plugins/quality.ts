import { official } from '../src/protocol.ts';
import type { PluginContext } from '../src/plugins.ts';

export function evaluate(_inputs: unknown[], _outputs: unknown[], _references: unknown[], context: PluginContext) {
  const { protocol, files, manifest, scoped } = context;
  return { plugin_id: manifest.plugin_id, plugin_version: manifest.plugin_version, input_schema_version: manifest.input_schema_version,
    metrics: official(protocol, scoped ? 'quality_subset' : 'quality', [files.inputs, files.outputs, files.references!]), diagnostics: [], errors: [] };
}
