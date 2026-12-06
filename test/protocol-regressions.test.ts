import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Benchmarks } from '../src/benchmarks.ts';
import { build } from '../src/artifacts.ts';
import { compileB001 } from '../src/b001-sop.ts';
import { config } from '../src/config.ts';
import { iterate } from '../src/operations.ts';
import { atomicWrite, checkEvidence, checkSchema, jsonl, official, officialAsync, type Prediction, type Task } from '../src/protocol.ts';
import type { Telemetry } from '../src/telemetry.ts';
import { CompetitionWorkflow } from '../src/workflow.ts';
import type { PgRuns } from '../src/store.ts';

const task: Task = {
  audit_unit_id: 'unit', sample_id: 'unit', rule_id: 'R049', rule_version: '3.0',
  review_date: '2026-12-01', metadata: {}, materials: [],
};
const artificialPrediction = (input: Task, label: 'pass' | 'reject' = 'pass'): Prediction => ({
  audit_unit_id: input.audit_unit_id, rule_id: input.rule_id, rule_version: input.rule_version,
  artifact_version: 'fixture', trace_id: 'fixture', latency_ms: 1, cost_units: null,
  execution_status: 'completed', label, applicability: 'applicable', reason_code: 'fixture',
  reason: 'Observed', evidence: [],
});
const rule = { rule_id: 'R049', version: '3.0', title: 'Matching', rule_text: 'Compare the material number.' };

test('bundled protocol, output semantics, official promotion and family mapping', async t => {
  const root = await mkdtemp(join(tmpdir(),'o2-validation-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const cfg = config({});
  const material = { material_id:'original', relative_path:'fixture.png', media_type:'image/png', role:'original', page_index:1 };
  const withMaterial = {...task,materials:[material]};
  const blank = {...artificialPrediction(withMaterial),evidence:[{material_id:material.material_id,page_index:1,fact:'Observed',rule_quote:'  '}]};
  const input = join(root,'input.jsonl'), out = join(root,'output.jsonl');
  await atomicWrite(input,jsonl([withMaterial]));
  await atomicWrite(out,jsonl([blank]));
  checkSchema(cfg,'output',blank);
  assert.throws(() => checkEvidence(withMaterial,blank.evidence),{code:'blank_rule_quote'});
  const officialErrors = await officialAsync<[Prediction,string[]][]>(cfg,'evidence',[input,out]);
  assert.deepEqual(officialErrors[0][1],['blank_rule_quote']);

  const units = ['repair-1','repair-2','repair-3','protected'].map(audit_unit_id => ({...task,audit_unit_id}));
  const answers = units.map(row => artificialPrediction(row));
  const baseline = units.map((row,index) => artificialPrediction(row,index < 2 ? 'reject' : 'pass'));
  const candidate = units.map((row,index) => artificialPrediction(row,index === 2 ? 'reject' : 'pass'));
  const old = join(root,'old.jsonl'), refs = join(root,'refs.jsonl'), plan = join(root,'plan.json');
  await Promise.all([[input,jsonl(units)],[old,jsonl(baseline)],[out,jsonl(candidate)],[refs,jsonl(answers)]]
    .map(([file,data]) => atomicWrite(file,data)));
  const compare = () => official<{gate:{promotion_eligible:boolean};formal_eligible?:boolean;families:{group:string}[]}>(cfg,'compare',[input,old,out,refs,plan]);
  await atomicWrite(plan,JSON.stringify({repair_ids:units.slice(0,3).map(row=>row.audit_unit_id),protected_ids:['protected']}));
  const good = compare();
  assert.equal(good.gate.promotion_eligible,true);
  assert.equal(good.formal_eligible,true);
  assert.equal(good.families[0].group,'F09');
  await atomicWrite(plan,JSON.stringify({repair_ids:['repair-1'],protected_ids:[]}));
  assert.equal(compare().gate.promotion_eligible,false);
});

test('mixed rule import and legacy malformed metadata leave valid rules available', async t => {
  const root = await mkdtemp(join(tmpdir(),'o2-rules-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const bad = {...rule,rule_id:'R050',required_metadata:{}};
  const cfg = {...config({}),pack:root,data:root};
  await atomicWrite(join(root,'04_最小对接样例','config.json'),JSON.stringify({general:'Use provided evidence.'}));
  const store = {
    importRule: async () => 'imported',
    recordImport: async () => {},
    competitionRules: async () => [rule,bad],
    competitionStatus: async () => [],
    queueBuilds: async (_workspace: string, jobs: unknown[]) => jobs.length,
    withBuildLease: async () => {},
  } as unknown as PgRuns;
  const workflow = new CompetitionWorkflow(cfg,store,{record(){}} as unknown as Telemetry);
  const imported = await workflow.importRules(jsonl([rule,bad]));
  assert.equal(imported.imported,1);
  assert.deepEqual(imported.errors.map(({line,code}) => [line,code]),[[2,'invalid_required_metadata']]);
  const queued = await workflow.queue(cfg);
  assert.equal(queued.queued,1);
  assert.deepEqual(queued.errors,[{rule_id:'R050',code:'invalid_required_metadata'}]);
  assert.equal((await workflow.impact(undefined)).rows.find(row=>row.rule_id==='R050')?.error,'invalid_required_metadata');
  await workflow.close();
});

test('build ledger links to a construction trace and iteration exposes model failure', async t => {
  const root = await mkdtemp(join(tmpdir(),'o2-build-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const cfg = {...config({}),data:root};
  const rules = join(root,'rules.jsonl'), settings = join(root,'config.json'), baseline = join(root,'baseline');
  await atomicWrite(rules,jsonl([rule]));
  await atomicWrite(settings,JSON.stringify({general:'Use provided evidence.'}));
  const built = await build(cfg,rules,settings,baseline);
  const ledger = (await readFile(join(baseline,'build_ledger.csv'),'utf8')).trimEnd().split('\n')[1].split(',');
  assert.equal(ledger[5],'build-traces/R049-3.0.json');
  const trace = JSON.parse(await readFile(join(baseline,ledger[5]),'utf8'));
  assert.equal(trace.artifact_sha256,ledger[4]);
  assert.equal(trace.executor, 'pi-agent-2');
  assert.equal(trace.plan.path, 'sop/R049-3.0.json');
  assert.ok(trace.build_seconds > 0);
  assert.deepEqual(ledger[6].split('|'), ['applicability', 'text_exact']);
  assert.ok(Object.keys(trace.rule_clauses).length > 0);
  assert.equal((await build(cfg,rules,settings,baseline)).reused,true);
  const input = join(root,'tasks.jsonl'), feedback = join(root,'feedback.json'), candidate = join(root,'candidate');
  await atomicWrite(input,jsonl([task]));
  await atomicWrite(feedback,JSON.stringify({
    schema_version:'1.3.1',feedback_id:randomUUID(),base_artifact_sha256:built.digest,
    items:[{packet_id:'p',audit_unit_id:task.audit_unit_id,teacher_proposal:'Please review this proposal.',teacher_source:'fixture'}],
  }));
  await assert.rejects(iterate(cfg,baseline,feedback,input,candidate),{code:'model_key_missing'});
  await assert.rejects(readFile(join(candidate,'iteration_report.json')),{code:'ENOENT'});
});

test('B001 punctuation variants and benchmark evidence failure', async t => {
  const text = [
    '1. 适用于练习市场 Q', '2. 包装最长边不小于 120 毫米时', '3. 第三条',
    '4. 第四条', '5. 第五条', '6. 第六条', '7. 先检查第 5 项定义的冲突',
  ].join('\n');
  for (const punctuation of ['.', '、', '．']) {
    assert.equal(compileB001('3.0',text.replace(/^(\d)\. /gm,'$1'+punctuation))?.carrier.min_outer_mm,120);
  }
  const root = await mkdtemp(join(tmpdir(),'o2-benchmark-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const round = join(root,'public-benchmark-20261201-r1');
  const benchmarks = new Benchmarks(()=>({...config({}),data:root}),{} as Telemetry);
  await Promise.all(Object.entries({'quality.json':'{"all":1}','build_ledger.csv':'x','predictions.jsonl':'{}','annotation-score.json':'{}'})
    .map(([file,data]) => atomicWrite(join(round,file),data)));
  assert.equal((await benchmarks.list())[0].evidenceStatus,'missing');
  await atomicWrite(join(round,'evidence.json'),JSON.stringify({errors:[{code:'model_failed'}]}));
  const [report] = await benchmarks.list();
  assert.equal(report.evidenceStatus,'error');
  assert.equal(report.evidenceErrors,1);
});
