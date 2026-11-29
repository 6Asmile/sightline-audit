import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { build, loadArtifacts } from '../src/artifacts.ts';
import { config, projectDir } from '../src/config.ts';
import { availablePlugins, runPlugin } from '../src/plugins.ts';
import { atomicWrite, jsonl, official, packagePath, sha256, type Prediction, type Task } from '../src/protocol.ts';
import { compileRulePlan, evaluateApplicability } from '../src/rule-plan.ts';
import { compileVerification } from '../src/verification.ts';
import { evaluateObservation } from '../src/observations.ts';
import { modelCost } from '../src/costs.ts';
import { anchorTranscriptions, literalFieldValues } from '../src/ocr-verification.ts';

test('A-INCR-02 rebuilds transitive date dependencies and preserves unrelated policy hashes', {skip:!process.env.AUDIT_PACKAGE_DIR}, async t => {
  const cfg = config();
  const root = await mkdtemp(join(tmpdir(),'o2-incremental-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const source = join(root,'rules.jsonl');
  const settings = join(root,'settings.json');
  await atomicWrite(source,jsonl([
    {rule_id:'DATES',version:'1.0',title:'有效期',rule_text:'证明文件有效起始日与截止日须合法且有序，审核基准日期须位于闭区间内。'},
    {rule_id:'FORMAT',version:'1.0',title:'格式',rule_text:'批次号必须是非空且符合格式。'},
    {rule_id:'WORDS',version:'1.0',title:'文案',rule_text:'需出现“仅供练习使用”。'},
  ]));
  const first = join(root,'first');
  await atomicWrite(settings,JSON.stringify({general:'按规则正文审核。'}));
  const created = await build(cfg,source,settings,first);
  const second = join(root,'second');
  await atomicWrite(settings,JSON.stringify({general:'按规则正文审核。',capability_versions:{date_calendar:'1.0.1'}}));
  const plan = await build(cfg,source,settings,second,{previous:first});
  assert.deepEqual(plan.rebuilt,['DATES@1.0','FORMAT@1.0']);
  assert.deepEqual(plan.reused_rules,['WORDS@1.0']);
  assert.deepEqual(plan.regression_scope,plan.rebuilt);
  assert.deepEqual(loadArtifacts(first).resolve('WORDS','1.0').entry, loadArtifacts(second).resolve('WORDS','1.0').entry);
  const rebuilt = await build(cfg,source,settings,join(root,'clean'));
  assert.equal(plan.digest,rebuilt.digest);
  assert.notEqual(created.digest,rebuilt.digest);
  const result = loadArtifacts(second).resolve('DATES','1.0');
  await writeFile(join(second,result.policy.plan!.path),'{}');
  assert.throws(() => loadArtifacts(second).resolve('DATES','1.0'),{code:'artifact_hash_mismatch'});
});

test('all 60 official rules compile to a typed check or source-backed observation strategy',{skip:!process.env.AUDIT_PACKAGE_DIR}, () => {
  const cfg=config();
  const rules=official<{rule_id:string;rule_text:string}[]>(cfg,'rows',[packagePath(cfg,'01_规则包','进阶规则60条.jsonl')]);
  assert.equal(new Set(rules.map(rule=>rule.rule_id)).size,60);
  for(const rule of rules) {
    const {plan}=compileRulePlan(rule.rule_text,[],true);
    assert.ok(plan.strategy || plan.observation || compileVerification(rule.rule_text,true,true),rule.rule_id);
    assert.ok(plan.source_quotes.every(quote=>rule.rule_text.includes(quote)),rule.rule_id);
    if(plan.observation) assert.ok(rule.rule_text.includes(plan.observation.source_quote),rule.rule_id);
  }
});

test('triangular marks reject a clearly missing dot even when another observation is unknown', () => {
  const {plan}=compileRulePlan('“三角点标”由闭合三角形边框与框内一个实心点组成。',[],true);
  const file={material_id:'photo',page_index:1,media_type:'image/png',relative_path:'a.png',role:'package_photos'} as const;
  const task:Task={audit_unit_id:'a',sample_id:'s',rule_id:'T',rule_version:'1.0',review_date:'2026-11-29',metadata:{},materials:[file]};
  const observations=[{field:'outline',value:true,fact:'三条边首尾闭合。'},
    {field:'internalDots',value:0,fact:'清楚可见的三角形内部为空白。'}, {field:'allDots',value:null,fact:'图形组外部被裁切。'}]
    .map(row=>({...row,evidence:[{image_index:1,fact:row.fact}]}));
  assert.equal(evaluateObservation(plan.observation!,{observations},task)?.label,'reject');
});

test('usage applies only the requested versioned rate', () => {
  const rates=JSON.stringify({version:'fixture-1',models:{vision:{input_per_million:3,output_per_million:6}}});
  assert.deepEqual(modelCost('vision',{input:1000,output:500},rates),{version:'fixture-1',units:.006});
  assert.equal(modelCost('other',{input:1000,output:500},rates),undefined);
});

test('explicit applicability is evaluated before visual judgment and accepts unknown as a separate state', () => {
  const power = compileRulePlan('仅当 category 为“桌面灯”且 power_mode 为“可充电”时，包装须包含“充电前阅读说明”。').plan;
  const task: Task = {audit_unit_id:'power-test',sample_id:'test',rule_id:'R055',rule_version:'3.0',
    review_date:'2026-11-29',materials:[],metadata:{category:'台扇'}};
  assert.equal(evaluateApplicability(task,power)?.applicability,'not_applicable');
  task.metadata = {category:'桌面灯'};
  assert.equal(evaluateApplicability(task,power)?.applicability,'unknown');
  task.metadata.power_mode = '可充电';
  assert.equal(evaluateApplicability(task,power),undefined);
});

test('OCR fields resolve adjacent table cells and reject unrelated decoration', () => {
  const page = {material_id:'p',page_index:1};
  const rows = [
    {...page,text:'主型号',bbox:[.1,.1,.25,.15]},
    {...page,text:'EDU-037',bbox:[.28,.105,.4,.148]},
    {...page,text:'档案号：16 主型号 EDU-999',bbox:[.1,.3,.5,.35]},
    {...page,text:'运输记录 批次号 20290101-001',bbox:[.1,.4,.5,.45]},
  ];
  assert.deepEqual(literalFieldValues(rows,'主型号',/^EDU-\d{3}$/).map(row=>row.value),['EDU-037']);
  assert.deepEqual(literalFieldValues(rows,'批次号',/^\d{8}-\d{3}$/),[]);
  assert.deepEqual(literalFieldValues(rows,'主型号',/^EDU-\d{3}$/)[0].line.bbox,[.1,.1,.4,.15]);
  const inline = [{...page,text:'主型号：edu 753 兼容型号：EDU-268',bbox:[.1,.1,.7,.15]}];
  assert.equal(literalFieldValues(inline,'主型号',/^[A-Za-z][A-Za-z0-9 -]+$/,8)[0].value,'edu 753');
});

test('same-page OCR anchors a quoted field independently from a cross-source conclusion', () => {
  const source = {material_id:'document',page_index:1};
  const fact = { ...source, fact:'证明文件含「覆盖型号：A-107」，与申报型号一致；但包装字段无法确认。' };
  const printed = {...source,text:'覆盖型号：A-107',bbox:[.1,.2,.4,.25]};
  assert.deepEqual(anchorTranscriptions([fact],[printed]),[{...source,fact:'覆盖型号：A-107',bbox:printed.bbox}]);
  assert.deepEqual(anchorTranscriptions([fact],[{...printed,page_index:2}]),[fact]);
  assert.deepEqual(anchorTranscriptions([fact],[{...printed,text:'覆盖型号：A-108'}]),[fact]);
});

test('L-FUNC-01–09 quality vectors and L-FUNC-16 comparison use the published denominator', {skip:!process.env.AUDIT_PACKAGE_DIR}, async t => {
  const cfg = config();
  const root = await mkdtemp(join(tmpdir(),'o2-quality-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const base = packagePath(cfg,'03_公开开发集');
  const inputs = join(base,'inputs','audit_inputs.jsonl');
  const labels = join(base,'references','audit_gold.jsonl');
  const rows = official<Prediction[]>(cfg,'rows',[join(base,'reference_predictions.jsonl')]);
  const truth = official<Prediction[]>(cfg,'rows',[labels]);
  const outputs = join(root,'predictions.jsonl');
  const evaluate = async (predictions: unknown[], inFile=inputs, refs=labels) => {
    await atomicWrite(outputs,jsonl(predictions));
    const result = await runPlugin(cfg,'quality',inFile,outputs,refs);
    assert.deepEqual(result.errors, []);
    return result.metrics;
  };
  const normal = rows.filter(row=>['pass','reject'].includes(row.label!)).slice(0,8);
  const amb = rows.filter(row=>row.label==='ambiguous' && row.applicability==='applicable').slice(0,2);
  const subset = new Set([...normal,...amb].map(row=>row.audit_unit_id));
  const mini = join(root,'mini.jsonl');
  const miniLabels = join(root,'mini-gold.jsonl');
  await atomicWrite(mini,jsonl(official<Task[]>(cfg,'rows',[inputs]).filter(row=>subset.has(row.audit_unit_id))));
  await atomicWrite(miniLabels,jsonl(truth.filter(row=>subset.has(row.audit_unit_id))));
  const model = (row: Prediction,label: string,applicability = row.applicability) => ({...row,label,applicability,reason_code:'model_review'});
  const regular = [...normal.slice(0,5),model(normal[5],normal[5].label==='pass'?'reject':'pass'),
    model(normal[6],'ambiguous'),model(normal[7],'ambiguous'),amb[0],model(amb[1],'ambiguous','unknown')];
  let metrics = await evaluate(regular,mini,miniLabels);
  assert.equal(metrics.accuracy,0.6);
  assert.equal(metrics.machine_review_rate,0.6);
  assert.equal(metrics.machine_accuracy,5/6);
  metrics = await evaluate(rows.map(row=>model(row,'ambiguous','applicable')));
  assert.equal(metrics.all,64);
  assert.equal(metrics.correct,12);
  assert.equal(metrics.invalid,0);
  assert.equal(metrics.machine_accuracy,null);
  assert.ok(Math.abs(Number(metrics.quality)-.13125)<1e-12);
  metrics = await evaluate([]);
  assert.equal(metrics.missing,64);
  assert.equal(metrics.accuracy,0);
  assert.equal(metrics.machine_review_rate,0);
  metrics = await evaluate([rows[0],rows[0], {...rows[1],execution_status:'error',label:null,applicability:null,error_code:'fixture_timeout',evidence:[]},
    {...rows[2],label:'unsupported'},{...rows[3],rule_version:'999.0'},{...rows[4],audit_unit_id:'out-of-cohort'}]);
  assert.equal(metrics.invalid,3);
  assert.equal(metrics.error,1);
  assert.equal(metrics.extraneous,1);
  assert.equal(metrics.all,64);
  const blank = join(root,'blank.jsonl');
  await atomicWrite(blank,'');
  metrics = await evaluate([],blank,blank);
  assert.equal(metrics.accuracy,null);
  assert.equal(metrics.machine_review_rate,null);
  const baseline = join(root,'baseline.jsonl');
  await atomicWrite(baseline,jsonl(rows.slice(1)));
  await atomicWrite(outputs,jsonl([rows[0],...rows.slice(2)]));
  const compare = official<Record<string,string[]>>(cfg,'compare',[inputs,baseline,outputs,labels]);
  assert.deepEqual(compare.fixed_ids,[rows[0].audit_unit_id]);
  assert.deepEqual(compare.new_error_ids,[rows[1].audit_unit_id]);
  assert.equal(compare.unchanged_ids.length,62);
});

test('L-FUNC-10–11 reports unknown evidence pages and invalid coordinates separately', {skip:!process.env.AUDIT_PACKAGE_DIR}, async t => {
  const cfg = config();
  cfg.model.key = undefined;
  const root = await mkdtemp(join(tmpdir(),'o2-evidence-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const inputs = packagePath(cfg,'03_公开开发集','inputs','audit_inputs.jsonl');
  const source = packagePath(cfg,'03_公开开发集','reference_predictions.jsonl');
  const [valid,badPage,badBox] = official<Prediction[]>(cfg,'rows',[source]).filter(row=>row.evidence.length);
  const predictions = join(root,'predictions.jsonl');
  await atomicWrite(predictions,jsonl([valid,{...badPage,evidence:[{...badPage.evidence[0],page_index:999}]},
    {...badBox,evidence:[{...badBox.evidence[0],bbox:[0,.2,1.2,.6]}]}]));
  const result = await runPlugin(cfg,'evidence',inputs,predictions,'unavailable-truth-file');
  assert.equal(result.metrics.valid_structure_count,1);
  assert.equal(result.metrics.structural_issue_rows,2);
  const issues = result.diagnostics.flatMap(item => (item as {issues?:string[]}).issues ?? []);
  assert.ok(issues.includes('evidence_material_page_not_in_input'));
  assert.ok(issues.includes('invalid_bbox'));
  assert.ok(result.errors.some(row=>row.code==='model_key_missing'));
});

test('L-STRUCT dynamic plugins, original file hashes, process crashes, timeout and disabled zero calls', async t => {
  const root = await mkdtemp(join(tmpdir(),'o2-plugin-contract-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const files = ['input.jsonl','output.jsonl','truth.jsonl'].map(name => join(root,name));
  for (const file of files) await writeFile(file,'{}\n');
  const expected = 'sha256:' + sha256(await readFile(files[0]));
  const registry = join(root,'registry');
  await mkdir(registry);
  const report = "({plugin_id:context.manifest.plugin_id,plugin_version:context.manifest.plugin_version,input_schema_version:'1.3.1',metrics:{copiesReadOnly:locked,noLabels:references.length===0&&!context.files.references,narrowContext:!context.cfg&&!context.modelRuntime},diagnostics:[],errors:[]})";
  const entries = {
    healthy: "import {writeFile} from 'node:fs/promises'; export async function evaluate(inputs,outputs,references,context){let locked=false;try{await writeFile(context.files.outputs,'temporary mutation')}catch{locked=true}return "+report+"}",
    crash: 'export function evaluate(){process.exit(23)}',
    timeout: 'export async function evaluate(){await new Promise(resolve=>setTimeout(resolve,4000))}',
    disabled: "import {writeFile} from 'node:fs/promises'; export async function evaluate(){await writeFile(process.argv[4], 'disabled executed')}",
  };
  for (const [plugin_id,source] of Object.entries(entries)) {
    await atomicWrite(join(registry,plugin_id+'.mjs'),source);
    await atomicWrite(join(registry,plugin_id+'.json'),JSON.stringify({plugin_id,plugin_version:'2.3.4',
      input_schema_version:'1.3.1',entrypoint:'./'+plugin_id+'.mjs',enabled_by_default:plugin_id!=='disabled'}));
  }
  const runner = join(root,'run.mjs');
  const pluginModule = new URL('../src/plugins.ts',import.meta.url).href;
  await atomicWrite(runner,[
    'import {availablePlugins,pluginSettings,runPlugin} from '+JSON.stringify(pluginModule),
    'const files='+JSON.stringify(files),
    'const cfg={model:{},pluginTimeout:1200,modelConcurrency:1,modelTimeout:1000,pack:process.env.AUDIT_PACKAGE_DIR}',
    "console.log(JSON.stringify(await Promise.all(availablePlugins().map(({id})=>pluginSettings()[id]?runPlugin(cfg,id,...files):{plugin_id:id,disabled:true}))))",
  ].join('\n'));
  if (!process.env.AUDIT_PACKAGE_DIR) {t.skip('requires published protocol fixture'); return;}
  const {stdout} = await promisify(execFile)(process.execPath,[runner],{cwd:projectDir,env:{...process.env,AUDIT_PLUGIN_DIR:registry}});
  const registryReports = JSON.parse(stdout) as {plugin_id:string;plugin_version:string;input_schema_version:string;metrics:Record<string,boolean>;errors:{code:string}[];disabled?:boolean}[];
  const items = new Map(registryReports.map(row=>[row.plugin_id,row]));
  assert.deepEqual(items.get('crash')?.errors,[{code:'plugin_exit'}]);
  assert.deepEqual(items.get('timeout')?.errors,[{code:'plugin_timeout'}]);
  assert.deepEqual(items.get('disabled'),{plugin_id:'disabled',disabled:true});
  const healthy = items.get('healthy')!;
  assert.equal(healthy.plugin_version,'2.3.4');
  assert.equal(healthy.input_schema_version,'1.3.1');
  if (healthy.errors.length) assert.deepEqual(healthy.errors,[{code:'plugin_input_changed'}]);
  else assert.deepEqual(healthy.metrics,{copiesReadOnly:true,noLabels:true,narrowContext:true});
  for (const file of files) assert.equal('sha256:'+sha256(await readFile(file)),expected);
  assert.ok(availablePlugins().some(plugin=>plugin.id==='quality'));
});
