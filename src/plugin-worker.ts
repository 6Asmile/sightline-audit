import { config, AuditError } from './config.ts';
import { evaluateRegistered, pluginVersions } from './plugins.ts';

const [plugin, inputs, outputs, references, materialRoot, mode] = process.argv.slice(2);
try {
  const result = await evaluateRegistered(config(),plugin,inputs,outputs,references,undefined,{materialRoot,scoped:mode==='scoped'});
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stdout.write(JSON.stringify({ plugin_id:plugin,plugin_version:pluginVersions[plugin] ?? '0.1.0',input_schema_version:'1.3.1',
    metrics:{},diagnostics:[],errors:[{code:error instanceof AuditError ? error.code : 'plugin_failed'}] }));
}
