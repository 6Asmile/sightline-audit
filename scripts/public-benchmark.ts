import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { build, loadArtifacts } from '../src/artifacts.ts';
import { config } from '../src/config.ts';
import { annotate, infer } from '../src/operations.ts';
import { runPlugin } from '../src/plugins.ts';
import { atomicWrite, jsonl, official, packagePath, type Prediction, type Task } from '../src/protocol.ts';

const output = process.argv[2];
if (!output) throw new Error('Usage: node scripts/public-benchmark.ts OUTPUT_DIRECTORY');
const cfg = config();
for (const endpoint of [cfg.model.compatibleUrl, cfg.model.nativeUrl]) {
  const url = new URL(endpoint);
  if (!cfg.model.key || url.protocol !== 'https:' || !/^dashscope(?:-(?:intl|us))?\.aliyuncs\.com$/.test(url.hostname))
    throw new Error('Configure a DashScope key and official HTTPS endpoints before running this benchmark.');
}
const dir = resolve(output);
await mkdir(dir, {recursive:true});
const source = join(dir, 'rules.jsonl');
const artifacts = join(dir, 'artifacts');
const rules = ['基础规则版本.jsonl','进阶规则60条.jsonl'].map(file => packagePath(cfg,'01_规则包',file));
await atomicWrite(source, (await Promise.all(rules.map(file => readFile(file,'utf8')))).map(text => text.trim()).join('\n') + '\n');
const built = await build(cfg,source,packagePath(cfg,'04_最小对接样例','config.json'),artifacts);
console.log('Build', {count:built.count, digest:built.digest, engineDigest:built.engine_digest});
const inputs = packagePath(cfg,'03_公开开发集','inputs','audit_inputs.jsonl');
const references = packagePath(cfg,'03_公开开发集','references','audit_gold.jsonl');
const annotationInputs = packagePath(cfg,'03_公开开发集','标注样例','inputs','tasks.jsonl');
const targets = packagePath(cfg,'03_公开开发集','标注样例','inputs','targets.jsonl');
const annotationRefs = packagePath(cfg,'03_公开开发集','标注样例','references','annotation_gold.jsonl');
const predictions = join(dir,'predictions.jsonl');
const annotations = join(dir,'annotations.jsonl');
const stop = new AbortController();
process.once('SIGINT', () => stop.abort());
process.once('SIGTERM', () => stop.abort());

console.log('Infer', await infer(cfg,inputs,artifacts,predictions,stop.signal));
if (stop.signal.aborted) throw new Error('Benchmark cancelled');
console.log('Annotate', await annotate(cfg,annotationInputs,targets,artifacts,annotations,stop.signal));
if (stop.signal.aborted) throw new Error('Benchmark cancelled');

type Gold = Pick<Task,'audit_unit_id'|'rule_id'|'rule_version'> & {label:string;applicability:string};
type Metrics = {all:number;correct:number;accuracy:number|null;correct_decisive_coverage:number|null;quality:number|null;
  correct_ids:string[];issues:Record<string,string[]>;outcomes:Record<string,string>};
const gold = official<Gold[]>(cfg,'rows',[references]);
const tasks = official<Task[]>(cfg,'rows',[inputs]);
const outputs = official<Prediction[]>(cfg,'rows',[predictions]);
const versionMap = Object.fromEntries(loadArtifacts(artifacts).entries.map(entry => [entry.rule_id+'@'+entry.rule_version, entry.artifact_version]));
const families = [['B001@3.0',0,0],['B001@3.1',0,0],['材料覆盖',1,6],['型号一致性',7,12],['字段格式',13,18],
  ['位置约束',19,24],['图形识别',25,30],['说明与警示',31,36],['数值计算',37,42],['证明文件',43,49],
  ['跨资料一致性',50,54],['适用性与语义边界',55,60]] as const;
const plan = join(dir, 'score-plan.json');
const score = async (scope: Gold[]): Promise<Metrics> => {
  const ids = new Set(scope.map(row => row.audit_unit_id));
  const folder = join(dir, 'score-inputs');
  const files = [join(folder,'inputs.jsonl'), join(folder,'predictions.jsonl'), join(folder,'references.jsonl')];
  await Promise.all(files.map((file,index) => atomicWrite(file,jsonl([tasks.filter(row=>ids.has(row.audit_unit_id)),
    outputs.filter(row=>ids.has(row.audit_unit_id)), scope][index]))));
  const quality = await runPlugin(cfg,'quality',files[0],files[1],files[2],stop.signal);
  if (quality.errors.length) throw new Error('Quality plugin: ' + quality.errors.map(error => error.code).join(', '));
  return quality.metrics as Metrics;
};
const quality = await score(gold);
const percent = (value: number | null) => value === null ? '—' : (100*value).toFixed(2)+'%';
const metricLine = (name: string, m: Metrics) => [name,m.all,m.correct,percent(m.accuracy),
  percent(m.correct_decisive_coverage),percent(m.quality)].join(' | ');
const rows = [metricLine('全部',quality)];
for (const [name,start,end] of families) {
  const selection = gold.filter(row => start ? row.rule_id.startsWith('R') &&
    Number(row.rule_id.slice(1)) >= start && Number(row.rule_id.slice(1)) <= end : row.rule_id+'@'+row.rule_version === name);
  rows.push(metricLine(name,await score(selection)));
}
const annotation = official<{total:number;correct:number;details:unknown[]}>(cfg,'annotation_score',[annotationInputs,annotations,annotationRefs]);
const annotationScore = annotation.correct*7/annotation.total;
await atomicWrite(plan, JSON.stringify({versions:versionMap},null,2));
await atomicWrite(join(dir,'quality.json'),JSON.stringify(quality,null,2));
await atomicWrite(join(dir,'annotation-score.json'),JSON.stringify({...annotation,score7:annotationScore},null,2));
const actual = new Map(outputs.map(row => [row.audit_unit_id,row]));
const correct = new Set(quality.correct_ids);
const timings=new Map(built.measurements.map(row=>[row.rule_id+'@'+row.rule_version,row.build_seconds]));
const annotated=Map.groupBy(gold,row=>row.rule_id+'@'+row.rule_version);
const ledger=(await readFile(join(artifacts,'build_ledger.csv'),'utf8')).trimEnd().split(/\r?\n/);
const measured=ledger.slice(1).filter(row=>/^R(?:00[1-9]|0[1-5]\d|060),/.test(row)).map(row=>{
  const cells=row.split(',');
  const key=cells[0]+'@'+cells[1];
  const cohort=annotated.get(key) ?? [];
  const decisions=cohort.filter(item=>['pass','reject'].includes(quality.outcomes[item.audit_unit_id]));
  const right=cohort.filter(item=>correct.has(item.audit_unit_id));
  cells[7]=timings.get(key)?.toFixed(6) ?? '';
  cells[9]=cohort.length ? String(right.length/cohort.length) : '';
  cells[10]=cohort.length ? String(decisions.length/cohort.length) : '';
  return cells.join(',');
});
await atomicWrite(join(dir,'build_ledger.csv'),[ledger[0],...measured].join('\n')+'\n');
const cases = gold.filter(row => !correct.has(row.audit_unit_id)).map(row => ({rule:row.rule_id+'@'+row.rule_version,
  id:row.audit_unit_id, expected:row.label+'/'+row.applicability, actual:quality.outcomes[row.audit_unit_id]+'/'+(actual.get(row.audit_unit_id)?.applicability ?? '—'),
  code:actual.get(row.audit_unit_id)?.error_code ?? actual.get(row.audit_unit_id)?.reason_code, issues:quality.issues[row.audit_unit_id] ?? [],
  reason:actual.get(row.audit_unit_id)?.reason}));
await atomicWrite(join(dir,'badcases.jsonl'),jsonl(cases));
const markdown = [
  '# 公开开发集实测', '', '规则产物摘要 ' + built.digest, '', '共享依赖摘要 ' + built.engine_digest, '', '仅使用公开开发集与公开标注样例。真值留在本地评分步骤。', '',
  '| 规则组 | 样本 | 正确 | A | U | Q |', '| --- | ---: | ---: | ---: | ---: | ---: |',
  ...rows.map(row => '| '+row+' |'), '', '## 标注', '', annotation.correct+' / '+annotation.total+'，score7 = '+annotationScore.toFixed(4), '',
  '## 错例', '', ...cases.map(row => '- '+row.rule+' '+row.id+'，期望 '+row.expected+'，实际 '+row.actual+'，'+
    [row.code,...row.issues,row.reason].filter(Boolean).map(item=>String(item).replace(/\s+/g,' ')).join('。')), '',
];
await atomicWrite(join(dir,'report.md'),markdown.join('\n'));
console.log('Quality', {accuracy:quality.accuracy, decisive:quality.correct_decisive_coverage, quality:quality.quality, annotationScore});
console.log('Evidence plugin started');
const evidence = await runPlugin({...cfg,pluginTimeout:Math.max(cfg.pluginTimeout,600000)},'evidence',inputs,predictions,references,stop.signal);
await atomicWrite(join(dir,'evidence.json'),JSON.stringify(evidence,null,2));
console.log('Evidence plugin', {errors:evidence.errors, grounded:evidence.metrics.grounded_rate});
await atomicWrite(join(dir,'report.md'),markdown.concat([
  '## 证据内容复核', '', '已复核主张 ' + String(evidence.metrics.judged ?? '—') + ' 项，其中有依据 ' +
  String(evidence.metrics.supported ?? '—') + ' 项。内容支撑率 ' +
  percent(typeof evidence.metrics.grounded_rate === 'number' ? evidence.metrics.grounded_rate : null) + '。', '',
  ...(evidence.errors.length ? ['插件执行异常 ' + evidence.errors.map(error => error.code).join('、'), ''] : []),
]).join('\n'));
if (!evidence.errors.length) await atomicWrite(join(dir,'completed.json'),JSON.stringify({at:new Date().toISOString()}));
