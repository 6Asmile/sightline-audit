import { join, resolve } from 'node:path';
import { config } from '../src/config.ts';
import { annotate, infer } from '../src/operations.ts';
import { runPlugin } from '../src/plugins.ts';
import { atomicWrite, jsonl, official, type Prediction } from '../src/protocol.ts';

const root=resolve(process.argv[2] ?? 'var/rule-stress');
const artifacts=resolve(process.argv[3] ?? 'var/rule-stress/artifacts');
const cfg=config();
for (const endpoint of [cfg.model.compatibleUrl,cfg.model.nativeUrl]) {
  const url=new URL(endpoint);
  if (!cfg.model.key || url.protocol!=='https:' || !/^dashscope(?:-(?:intl|us))?\.aliyuncs\.com$/.test(url.hostname))
    throw new Error('Configure official DashScope HTTPS endpoints and a model key.');
}
const input=join(root,'inputs.jsonl'), labels=join(root,'labels.jsonl'), output=join(root,'predictions.jsonl');
const stop=new AbortController();
process.once('SIGINT',()=>stop.abort());
process.once('SIGTERM',()=>stop.abort());
if (!process.argv.includes('--reuse-predictions')) console.log('Infer',await infer(cfg,input,artifacts,output,stop.signal));
const quality=await runPlugin(cfg,'quality',input,output,labels,stop.signal);
if (quality.errors.length || !quality.metrics) throw new Error('Scoring failed: '+JSON.stringify(quality.errors));
await atomicWrite(join(root,'quality.json'),JSON.stringify(quality.metrics,null,2));
const families=official(cfg,'quality_families',[input,output,labels]);
await atomicWrite(join(root,'families.json'),JSON.stringify(families,null,2));
const correct=new Set(quality.metrics.correct_ids as string[]);
const expected=new Map(official<Prediction[]>(cfg,'rows',[labels]).map(row=>[row.audit_unit_id,row]));
const predictions=official<Prediction[]>(cfg,'rows',[output]);
await atomicWrite(join(root,'badcases.jsonl'),jsonl(predictions.filter(row=>!correct.has(row.audit_unit_id))
  .map(row=>({audit_unit_id:row.audit_unit_id,rule:row.rule_id,expected:expected.get(row.audit_unit_id)?.label,actual:row.label,
    reason:row.reason,error:row.error_code,issues:(quality.metrics.issues as Record<string,string[]> | undefined)?.[row.audit_unit_id]}))));
console.log('Quality',{all:quality.metrics.all,correct:quality.metrics.correct,accuracy:quality.metrics.accuracy,
  coverage:quality.metrics.correct_decisive_coverage,quality:quality.metrics.quality,
  errors:quality.metrics.error,invalid:quality.metrics.invalid});
console.log('Annotate',await annotate(cfg,input,join(root,'targets.jsonl'),artifacts,join(root,'annotations.jsonl'),stop.signal));
const evidence=await runPlugin({...cfg,pluginTimeout:Math.max(cfg.pluginTimeout,600000)},'evidence',input,output,labels,stop.signal);
await atomicWrite(join(root,'evidence.json'),JSON.stringify(evidence,null,2));
console.log('Evidence',evidence.metrics);
