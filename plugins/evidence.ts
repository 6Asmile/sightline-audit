import { evaluateEvidence } from '../src/evidence.ts';
import type { PluginContext } from '../src/plugins.ts';

export function evaluate(_inputs: unknown[], _outputs: unknown[], _references: unknown[], context: PluginContext) {
  const { cfg, files, signal, materialRoot } = context;
  return evaluateEvidence(cfg, files.inputs, files.outputs, signal, materialRoot);
}
