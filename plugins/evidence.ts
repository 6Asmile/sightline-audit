import { evaluateEvidence } from '../src/evidence.ts';
import type { PluginContext } from '../src/plugins.ts';

export function evaluate(_inputs: unknown[], _outputs: unknown[], _references: unknown[], context: PluginContext) {
  const { modelRuntime, files, signal, materialRoot } = context;
  if (!modelRuntime) throw new Error('Evidence evaluation needs a visual model context.');
  return evaluateEvidence(modelRuntime, files.inputs, files.outputs, signal, materialRoot);
}
