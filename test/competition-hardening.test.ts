// Historical executor regressions run against the isolated fallback; current ReAct coverage is in react-agent.test.ts.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { build, loadArtifacts } from '../src/audit-fallback-artifacts.ts';
import { config, projectDir } from '../src/config.ts';
import { availablePlugins, runPlugin } from '../src/plugins.ts';
import { atomicWrite, jsonl, official, packagePath, sha256, type Prediction, type Task } from '../src/protocol.ts';
import { compileRulePlan, dependencyOrder, evaluateApplicability } from '../src/rule-plan.ts';
import { aggregateConflicts } from '../src/b001-conflicts.ts';
import { compileB001 } from '../src/b001-sop.ts';
import { compileVerification, verifyReadings } from '../src/verification.ts';
import { compileObservation, evaluateObservation } from '../src/observations.ts';
import { modelCost } from '../src/costs.ts';
import { anchorTranscriptions, checkCarrierReadings, extractExactFields, literalFieldValues } from '../src/ocr-verification.ts';
import { iterate } from '../src/operations.ts';
import { confirmMissingCarrier } from '../src/visual-review.ts';

test('A-INCR-02 rebuilds transitive date dependencies and preserves unrelated policy hashes', {skip:!process.env.AUDIT_PACKAGE_DIR}, async t => {
  const cfg = config();
  const root = await mkdtemp(join(tmpdir(),'o2-incremental-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const source = join(root,'rules.jsonl');
  const settings = join(root,'settings.json');
  await atomicWrite(source,jsonl([
    {rule_id:'DATES',version:'1.0',title:'有效期',rule_text:'证明文件有效起始日与截止日须合法且有序，审核基准日期须位于闭区间内。'},
    {rule_id:'FORMAT',version:'1.0',title:'格式',rule_text:'批次号必须含真实公历日期 YYYYMMDD、一个半角连字符、3 位数字流水号。'},
    {rule_id:'ID',version:'1.0',title:'材料号',rule_text:'材料编号由大写 QLAB- 后接恰好 6 位数字组成。'},
    {rule_id:'WORDS',version:'1.0',title:'文案',rule_text:'需出现“仅供练习使用”。'},
  ]));
  const first = join(root,'first');
  await atomicWrite(settings,JSON.stringify({general:'按规则正文审核。'}));
  const created = await build(cfg,source,settings,first);
  const second = join(root,'second');
  await atomicWrite(settings,JSON.stringify({general:'按规则正文审核。',capability_versions:{date_calendar:'1.0.1'}}));
  const plan = await build(cfg,source,settings,second,{previous:first});
  assert.deepEqual(plan.rebuilt,['DATES@1.0','FORMAT@1.0']);
  assert.deepEqual([...plan.reused_rules].sort(),['ID@1.0','WORDS@1.0']);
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

test('shared techniques agree with the frozen verification and their transitive dependencies',{skip:!process.env.AUDIT_PACKAGE_DIR}, () => {
  const cfg=config();
  const rules=official<{rule_id:string;rule_text:string}[]>(cfg,'rows',[packagePath(cfg,'01_规则包','进阶规则60条.jsonl')]);
  const byId=new Map(rules.map(rule=>[rule.rule_id,dependencyOrder(compileRulePlan(rule.rule_text,[],true).capabilities)]));
  for (const id of ['R037','R038','R039','R040','R041']) assert.ok(byId.get(id)?.includes('unit_math'),id);
  for (const id of ['R022','R057']) assert.ok(byId.get(id)?.includes('carrier_threshold'),id);
  for (const id of ['R025','R026','R028']) assert.ok(byId.get(id)?.includes('visual_matrix'),id);
  for (const id of ['R043','R049','R057']) assert.ok(byId.get(id)?.includes('identifier_format'),id);
  assert.ok(!byId.get('R017')?.includes('visual_matrix'));
  assert.ok(!byId.get('R058')?.includes('unit_math'));
  assert.deepEqual(byId.get('R022'),['applicability','text_exact','visual_matrix','carrier_threshold']);
  assert.deepEqual(byId.get('R043'),['applicability','text_exact','visual_matrix','identifier_format']);
  assert.deepEqual(byId.get('R044'),['applicability','text_exact','date_calendar']);
});

test('the whole rule pack rebuilds only its exact unit, carrier and calendar closures',{skip:!process.env.AUDIT_PACKAGE_DIR}, async t => {
  const cfg=config();
  const root=await mkdtemp(join(tmpdir(),'o2-full-impact-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const rules=join(root,'rules.jsonl');
  const sources=['基础规则版本.jsonl','进阶规则60条.jsonl'].map(file=>packagePath(cfg,'01_规则包',file));
  await atomicWrite(rules,(await Promise.all(sources.map(file=>readFile(file,'utf8')))).map(data=>data.trim()).join('\n')+'\n');
  const settings=join(root,'settings.json');
  const base=join(root,'original');
  await atomicWrite(settings,JSON.stringify({general:'按冻结规则核验。'}));
  await build(cfg,rules,settings,base);
  const initial=loadArtifacts(base);
  assert.equal(initial.entries.length,62);
  const expectedClosures={
    unit_math:['R037@3.0','R038@3.0','R039@3.0','R040@3.0','R041@3.0'],
    carrier_threshold:['B001@3.0','B001@3.1','R022@3.0','R057@3.0','R060@3.0'],
    date_calendar:['B001@3.0','B001@3.1','R014@3.0','R017@3.0','R042@3.0','R044@3.0','R048@3.0','R058@3.0'],
  };
  for (const capability of ['unit_math','carrier_threshold','date_calendar'] as const) {
    await atomicWrite(settings,JSON.stringify({general:'按冻结规则核验。',capability_versions:{[capability]:'1.0.1'}}));
    const target=join(root,capability);
    const result=await build(cfg,rules,settings,target,{previous:base});
    const current=loadArtifacts(target);
    const expected:string[]=[];
    for (const entry of initial.entries) {
      const imported=initial.resolve(entry.rule_id,entry.rule_version);
      const next=current.resolve(entry.rule_id,entry.rule_version).entry;
      if (imported.dependencies.some(row=>row.capability===capability)) {
        expected.push(entry.rule_id+'@'+entry.rule_version);
        assert.notEqual(next.sha256,entry.sha256);
      } else assert.equal(next.sha256,entry.sha256);
    }
    assert.deepEqual(expected.sort(),expectedClosures[capability]);
    assert.deepEqual(result.rebuilt.sort(),expected.sort());
    assert.equal(result.reused_rules.length+expected.length,initial.entries.length);
  }
});

test('multiple packaging labels need original-page material numbers before they can conflict',{skip:!process.env.AUDIT_PACKAGE_DIR}, () => {
  const cfg=config();
  const [rule]=official<{version:string;rule_text:string}[]>(cfg,'rows',[packagePath(cfg,'01_规则包','基础规则版本.jsonl')]);
  const sop=compileB001(rule.version,rule.rule_text)!;
  const m={material_id:'img',page_index:1,relative_path:'a.png',role:'package_photos',media_type:'image/png'};
  const mark=(number:string,voided=false)=>({number,void:voided,linked:true,bbox_2d:[100,100,900,900]});
  const page=(records:unknown[])=>[{material:m,observed:{records}}];
  const text=(number:string)=>({material_id:m.material_id,page_index:1,text:'材料编号 '+number,bbox:[.2,.2,.4,.3]});
  assert.equal(aggregateConflicts(sop,page([mark('A-13'),mark('QLAB-101122')])),undefined);
  const both=page([mark('QLAB-101122'),mark('QLAB-101123')]);
  assert.equal(aggregateConflicts(sop,both,[text('QLAB-101122')]),undefined);
  assert.equal(aggregateConflicts(sop,both,[text('QLAB-101122'),text('QLAB-101123')])?.reason_code,'material_conflict');
  assert.equal(aggregateConflicts(sop,page([mark('QLAB-101122'),mark('QLAB-101123',true)])),undefined);
});

test('B001 ties split certificate fields to the correct source pages only',{skip:!process.env.AUDIT_PACKAGE_DIR}, () => {
  const cfg=config();
  const [rule]=official<{version:string;rule_text:string}[]>(cfg,'rows',[packagePath(cfg,'01_规则包','基础规则版本.jsonl')]);
  const sop=compileB001(rule.version,rule.rule_text)!;
  const material=(material_id:string,relative_path:string,page_index:number)=>({
    material_id,relative_path,page_index,role:'certificate_pages',media_type:'application/pdf'});
  const first=material('first','a.pdf',1), second=material('second','a.pdf',2), other=material('other','b.pdf',1);
  const number='QLAB-101122';
  const page=(source:ReturnType<typeof material>,fields:Record<string,string>)=>({material:source,
    observed:{records:[{void:false,bbox_2d:[100,100,900,900],...fields}]}});
  const split=[page(first,{number}),page(second,{start:'2026-01-01',end:'2026-12-31'}),
    page(other,{number,start:'2026-02-01',end:'2026-12-31'})];
  const ocr=split.flatMap(({material,observed})=>Object.entries(observed.records[0]).flatMap(([key,value])=>{
    const titles:Record<string,string>={number:'材料编号',start:'有效起始日',end:'有效截止日'};
    const title=titles[key];
    return title ? [{material_id:material.material_id,page_index:material.page_index,text:title+' '+value,bbox:[.2,.2,.5,.32]}] : [];
  }));
  const result=aggregateConflicts(sop,split,ocr);
  assert.equal(result?.reason_code,'material_conflict');
  assert.ok(result?.evidence.some(row=>row.page_index===2 && row.fact.includes('2026-01-01') && row.bbox?.[0]===.2));
  assert.equal(aggregateConflicts(sop,[split[0],{...split[1],material:material('second','unrelated.pdf',2)},split[2]],ocr),undefined);
  assert.equal(aggregateConflicts(sop,split,ocr.filter(row=>!row.text.includes('2026-01-01'))),undefined);
  const task:Task={audit_unit_id:'split',sample_id:'split',rule_id:'B001',rule_version:rule.version,review_date:'2026-08-31',metadata:{},
    materials:[first,second,other]};
  const observed=[{material:first,observed:{page_void:false,records:[]}},
    {material:second,observed:{page_void:false,records:[]}},split[2]];
  assert.equal(aggregateConflicts(sop,observed,ocr,task)?.reason_code,'material_conflict');
  assert.equal(aggregateConflicts(sop,[observed[0],{material:second,observed:{page_void:true}},split[2]],ocr,task),undefined);
  const png=(material:typeof first)=>({...material,relative_path:material.material_id+'.png',media_type:'image/png',page_index:1});
  const keyed=[{material:png(first),observed:{records:[
    {...split[0].observed.records[0],record_id:'CERT-A',printed_page:1},
    {number:'QLAB-654321',void:true,record_id:'CERT-B',printed_page:1},
  ]}},{material:png(second),observed:{records:[{...split[1].observed.records[0],record_id:'CERT-A',printed_page:2}]}},split[2]];
  const keyedOcr=[...ocr.map(row=>({...row,page_index:1})),...[first,second].flatMap((material,index)=>[
    {material_id:material.material_id,page_index:1,text:'证明编号 CERT-A',bbox:[.3,.2,.5,.3]},
    {material_id:material.material_id,page_index:1,text:'第 '+(index+1)+' 页',bbox:[.3,.2,.5,.3]},
  ])];
  assert.equal(aggregateConflicts(sop,keyed,keyedOcr,{...task,materials:keyed.map(row=>row.material)})?.reason_code,'material_conflict');
  const missingProof=keyedOcr.filter(row=>row.material_id!=='second'||!row.text.includes('CERT-A'));
  assert.equal(aggregateConflicts(sop,keyed,missingProof,{...task,materials:keyed.map(row=>row.material)}),undefined);
});

test('triangular marks reject a clearly missing dot even when another observation is unknown', () => {
  const {plan}=compileRulePlan('“三角点标”由闭合三角形边框与框内一个实心点组成。',[],true);
  const file={material_id:'photo',page_index:1,media_type:'image/png',relative_path:'a.png',role:'package_photos'} as const;
  const task:Task={audit_unit_id:'a',sample_id:'s',rule_id:'T',rule_version:'1.0',review_date:'2026-11-29',metadata:{},materials:[file]};
  const observations=[{field:'outline',value:true,fact:'三条边首尾闭合。'},
    {field:'internalDots',value:0,fact:'清楚可见的三角形内部为空白。'}, {field:'allDots',value:null,fact:'图形组外部被裁切。'}]
    .map(row=>({...row,evidence:[{image_index:1,fact:row.fact}]}));
  assert.equal(evaluateObservation(plan.observation!,{observations},task)?.label,'reject');
  const contradictory = [{...observations[0],value:false,evidence:[{image_index:1,fact:'边框有缺口。'}]},...observations.slice(1)];
  assert.deepEqual(evaluateObservation(plan.observation!,{observations:contradictory},task)?.evidence.map(item=>item.fact),
    ['三角形区域内未见实心点。']);
});

test('rule text drives thresholds, quotes and date parameters, while OCR transcribes raw values', () => {
  const material={material_id:'m',relative_path:'m.png',page_index:1,media_type:'image/png',role:'package_photos'};
  const task:Task={audit_unit_id:'a',sample_id:'s',rule_id:'EDIT',rule_version:'2.0',review_date:'2026-08-16',
    metadata:{declared_height_cm:15},materials:[material]};
  const ocr=(text:string)=>({...material,text,bbox:[.2,.3,.7,.36]});
  const verify=(text:string,lines:ReturnType<typeof ocr>[])=>{
    const spec=compileVerification(text,true,true,true);
    assert.ok(spec?.kind==='exact');
    const raw=extractExactFields(spec,task,lines);
    assert.ok(raw);
    return verifyReadings(spec,raw,task,text)?.label;
  };
  const id='包装“材料编号”须为大写 QLAB- 后接恰好 6 位数字。';
  assert.equal(verify(id,[ocr('材料编号 QLAB-004127')]),'pass');
  assert.equal(verify(id,[ocr('材料编号 qlab-004127')]),'reject');
  assert.equal(verify(id.replace('6 位','7 位'),[ocr('材料编号 QLAB-004127')]),'reject');
  const elapsed='审核基准日期须不早于生产日且不晚于生产日加 15 个自然日。';
  assert.equal(verify(elapsed,[ocr('生产日 2026-08-01')]),'pass');
  assert.equal(verify(elapsed.replace('15','14'),[ocr('生产日 2026-08-01')]),'reject');
  assert.equal(verify('包装须包含“保持通风”。',[ocr('保持通风')]),'pass');
  const size='package_longest_edge_mm 小于 95 时，材料编号可位于固定附签；大于或等于 95 时须在外包装。';
  assert.equal(compileObservation(size,true)?.test.parameter,95);
  assert.equal(verify('包装声明的可调高度区间须包含 declared_height_cm。',[ocr('可调高度 10–20 cm')]),'pass');
  const bilingual='同时提供“产品名称”和“Product Name”两个非空字段。';
  const bilingualSpec=compileVerification(bilingual,true,true,true)!;
  const readings=[{field:'zh_name',state:'readable',value:''},{field:'en_name',state:'readable',value:'Lamp'}]
    .map(row=>({...material,...row,bbox:[.1,.2,.4,.24]}));
  assert.equal(verifyReadings(bilingualSpec,{readings},task,bilingual)?.label,'reject');
});

test('artifact hashing uses full Windows deep paths',{skip:process.platform!=='win32'||!process.env.AUDIT_PACKAGE_DIR},async t=>{
  const root=await mkdtemp(join(tmpdir(),'o2-deep-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const deep=join(root,...Array.from({length:7},(_,i)=>'layer-'+i+'-abcdefghijklmnopqrstuvwx'));
  await mkdir(deep,{recursive:true});
  const source=join(deep,'rule.jsonl'),configFile=join(deep,'config.json');
  await atomicWrite(source,jsonl([{rule_id:'D',version:'1.0',title:'长路径',rule_text:'包装须包含“保持通风”。'}]));
  await atomicWrite(configFile,JSON.stringify({general:'按规则核对包装。'}));
  const project=config(), target=join(deep,'artifacts');
  const built=await build(project,source,configFile,target);
  assert.ok(join(target,loadArtifacts(target).entries[0].path).length>260);
  assert.equal(official(project,'hash',[target]),built.digest);
  const feedback=join(deep,'feedback.json');
  await atomicWrite(feedback,JSON.stringify({schema_version:'1.3.1',base_artifact_sha256:built.digest,feedback_id:'deep-path',items:[]}));
  const candidate=join(deep,'candidate');
  const input=packagePath(project,'03_公开开发集','inputs','audit_inputs.jsonl');
  assert.equal((await iterate(project,target,feedback,input,candidate)).action,'no_change');
  assert.equal(loadArtifacts(candidate).entries[0].sha256,loadArtifacts(target).entries[0].sha256);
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
  const comparison = {...source,fact:'证明文件中‘覆盖型号：A-107’与申报型号一致，‘材料编号：QLAB-123456’匹配包装编号，审核基准日处于有效期内。'};
  const identifier = {...source,text:'材料编号：QLAB-123456',bbox:[.1,.3,.45,.35]};
  assert.deepEqual(anchorTranscriptions([comparison],[printed,identifier],true),[
    {...source,fact:'覆盖型号：A-107',bbox:printed.bbox},
    {...source,fact:'材料编号：QLAB-123456',bbox:identifier.bbox},
  ]);
  const prose={...source,fact:"证明文件上‘覆盖型号’字段值为：'A-107'，材料编号为'QLAB-123456'"};
  assert.deepEqual(anchorTranscriptions([prose],[printed,identifier],true).map(item=>item.fact),['覆盖型号：A-107','材料编号：QLAB-123456']);
  assert.deepEqual(anchorTranscriptions([comparison],[printed,{...identifier,page_index:2}],true),[comparison]);
  const obscured={...comparison,fact:comparison.fact+'另有一处字段被遮挡。'};
  assert.deepEqual(anchorTranscriptions([obscured],[printed,identifier],true),[obscured]);
  const missing={...source,field:'outer_model',state:'missing',bbox:[.06,.19,.5,.3]};
  const covered={...source,text:'型号：',bbox:[.1,.2,.2,.25]};
  assert.deepEqual(checkCarrierReadings({readings:[missing]},[covered]),{readings:[{...missing,state:'unreadable',value:undefined}]});
  assert.deepEqual(checkCarrierReadings({readings:[missing]},[{...covered,page_index:2}]),{readings:[missing]});
  assert.deepEqual(checkCarrierReadings({readings:[missing]},[{...covered,bbox:[.6,.2,.7,.25]}]),{readings:[missing]});
});

test('a missing model proof comes from a clear view of the requested carrier', async () => {
  const outer={material_id:'outer',page_index:1,role:'package_photos',relative_path:'p.png',media_type:'image/png'};
  const tag={...outer,material_id:'tag'};
  const box=[100,200,750,450];
  const missing={state:'missing',bbox_2d:box};
  const result=await confirmMissingCarrier('tag_model',[outer,tag],async index=>index===0?{state:'not_visible'}:missing);
  assert.deepEqual(result,{field:'tag_model',state:'missing',material_id:'tag',page_index:1,bbox:[.1,.2,.75,.45]});
  assert.equal(await confirmMissingCarrier('tag_model',[tag,outer],async index=>index===0?missing:{state:'uncertain'}),undefined);
  assert.equal(await confirmMissingCarrier('tag_model',[outer,tag],async()=>({state:'not_visible'})),undefined);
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
    timeout: "export async function evaluate(){process.on('SIGTERM',()=>{});await new Promise(resolve=>setTimeout(resolve,12000))}",
    disabled: "import {writeFile} from 'node:fs/promises'; export async function evaluate(){await writeFile(process.argv[4], 'disabled executed')}",
  };
  for (const [plugin_id,source] of Object.entries(entries)) {
    await atomicWrite(join(registry,plugin_id+'.mjs'),source);
    await atomicWrite(join(registry,plugin_id+'.json'),JSON.stringify({plugin_id,plugin_version:'2.3.4',
      input_schema_version:'1.3.1',entrypoint:'./'+plugin_id+'.mjs',enabled_by_default:plugin_id!=='disabled'}));
  }
  await atomicWrite(join(registry,'broken.json'),'{');
  const runner = join(root,'run.mjs');
  const pluginModule = new URL('../src/plugins.ts',import.meta.url).href;
  await atomicWrite(runner,[
    'import {availablePlugins,pluginManifestErrors,pluginSettings,runPlugin} from '+JSON.stringify(pluginModule),
    'const files='+JSON.stringify(files),
    'const cfg={model:{},pluginTimeout:1200,modelConcurrency:1,modelTimeout:1000,pack:process.env.AUDIT_PACKAGE_DIR}',
    "console.log(JSON.stringify({reports:await Promise.all(availablePlugins().map(({id})=>pluginSettings()[id]?runPlugin(cfg,id,...files):{plugin_id:id,disabled:true})),manifestErrors:pluginManifestErrors}))",
  ].join('\n'));
  if (!process.env.AUDIT_PACKAGE_DIR) {t.skip('requires published protocol fixture'); return;}
  const {stdout} = await promisify(execFile)(process.execPath,[runner],{cwd:projectDir,timeout:10000,env:{...process.env,AUDIT_PLUGIN_DIR:registry}});
  const { reports, manifestErrors } = JSON.parse(stdout);
  assert.deepEqual(manifestErrors,[{file:'broken.json',code:'plugin_manifest_invalid'}]);
  const registryReports = reports as {plugin_id:string;plugin_version:string;input_schema_version:string;metrics:Record<string,boolean>;errors:{code:string}[];disabled?:boolean}[];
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
