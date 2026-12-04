import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { agentExecutor, build, currentExecutor, loadArtifacts } from '../src/artifacts.ts';
import { auditUnit } from '../src/audit.ts';
import { runCrossPageConsistencyCheck, runDeterministicCheck } from '../src/audit-tools.ts';
import { config } from '../src/config.ts';
import { iterate } from '../src/operations.ts';
import { jsonl, type Task } from '../src/protocol.ts';
import { startWorkbench } from '../src/workbench.ts';
import { authPayload, testCaptcha } from './auth-fixture.ts';

test('型号归一化忽略空格、连字符和大小写，保留容易混淆的字符',()=>{
  for (const [observed,expected,passed] of [[' Ａ b-12 ','ab12',true],['AO1','A01',false],['CI8','C18',false]] as const)
    assert.equal(runDeterministicCheck({check_type:'model_match',observed,expected}).passed,passed);
});

test('公历覆盖闰年、闭区间、自然日和批次号',()=>{
  const check=(operation:string,observed:string,extra:object={})=>runDeterministicCheck({check_type:'date_calendar',operation,observed,...extra}).passed;
  assert.equal(check('valid_date','2024-02-29'),true);
  assert.equal(check('valid_date','2025-02-29'),false);
  assert.equal(check('closed_interval','2024-02-28',{secondary:'2024-02-29',reference_date:'2024-02-29'}),true);
  assert.equal(check('closed_interval','2024-02-28',{secondary:'2024-02-29',reference_date:'2024-03-01'}),false);
  assert.equal(check('elapsed_days','2024-02-28',{reference_date:'2024-03-01',threshold:2}),true);
  assert.equal(check('elapsed_days','2024-02-28',{reference_date:'2024-03-02',threshold:2}),false);
  assert.equal(check('batch_code','20240229-001'),true);
  assert.equal(check('batch_code','20250229-001'),false);
});

test('单位、容差和百分比使用精确分数',()=>{
  const check=(operation:string,observed:string,extra:object)=>runDeterministicCheck({check_type:'unit_math',operation,observed,...extra}).passed;
  assert.equal(check('weight_tolerance','1.2 kg',{secondary:'1200 g',threshold:0}),true);
  assert.equal(check('weight_tolerance','1999.999999999999 g',{secondary:'2000 g',threshold:0}),false);
  assert.equal(check('weight_tolerance','0.99 kg',{secondary:'1000 g',threshold:1}),true);
  assert.equal(check('weight_tolerance','989.999 g',{secondary:'1000 g',threshold:1}),false);
  assert.equal(check('capacity_equals','1.2 L',{expected:'1200 mL'}),true);
  assert.equal(check('percent_sum_100','33.3333%',{secondary:'33.3333%',tertiary:'33.3334%'}),true);
  assert.equal(check('net_le_gross','1.2 kg',{secondary:'1200 g'}),true);
  assert.equal(check('net_le_gross','0 g',{secondary:'1200 g'}),false);
  assert.equal(check('height_in_range','90 mm',{secondary:'21 cm',expected:'9 cm'}),true);
});

test('编号与载体工具使用调用方提供的参数',()=>{
  assert.equal(runDeterministicCheck({check_type:'identifier_format',prefix:'QLAB-',digits:6,observed:'QLAB-123456'}).passed,true);
  assert.equal(runDeterministicCheck({check_type:'identifier_format',prefix:'QLAB-',digits:6,observed:'qlab-123456'}).passed,false);
  assert.equal(runDeterministicCheck({check_type:'identifier_format',operation:'three_way_match',observed:'编号-００１',secondary:'编号-001',expected:'编号-001'}).passed,true);
  for (const [threshold,passed] of [[100,true],[80,false],[90,false]] as const)
    assert.equal(runDeterministicCheck({check_type:'carrier_threshold',measurement_mm:90,carrier:'attached_tag',threshold}).passed,passed);
});

test('跨页同级冲突优先，忽略作废材料',()=>{
  const a={material_id:'pack-1',page_index:1,role:'package_photos' as const,material_number:'A01'};
  const b={...a,material_id:'pack-2',material_number:'A02'};
  const c={material_id:'cert',page_index:3,role:'certificate_pages' as const,material_number:'ABC',valid_from:'2024-01-01',valid_until:'2025-01-01'};
  assert.equal(runCrossPageConsistencyCheck({items:[a,b,c]}).reason_code,'material_conflict');
  assert.equal(runCrossPageConsistencyCheck({items:[a,b,{...c,material_number:'A01'}]}).label_hint,'ambiguous');
  assert.equal(runCrossPageConsistencyCheck({items:[a,{...b,void_mark:true},c]}).reason_code,'cross_material_number_mismatch');
  assert.equal(runCrossPageConsistencyCheck({items:[a,{...c,material_number:null,model:'X-01'}]}).passed,null);
  assert.equal(runCrossPageConsistencyCheck({items:[a,{...c,material_number:'A01'}]}).passed,true);
  const certificateConflict={...c,page_index:4,valid_until:'2026-01-01'};
  assert.equal(runCrossPageConsistencyCheck({items:[a,c,certificateConflict]}).reason_code,'material_conflict');
});

const rule={rule_id:'EXHIBIT-ORCHID',version:'1.0',title:'展陈标牌复核',
  rule_text:'透明展盒的主视图中应显示展陈标牌及货签型号。货签型号须与申报型号一致。'};
const task:Task={audit_unit_id:'orchid-sample-1',sample_id:'orchid-sample',rule_id:rule.rule_id,rule_version:rule.version,
  review_date:'2026-12-04',metadata:{declared_model:'OR-C12'},materials:[
    {material_id:'exhibit-front',page_index:7,relative_path:'page.png',media_type:'image/png',role:'package_photos'},
  ]};
const verdict={label:'pass',applicability:'applicable',reason_code:'exhibit_matches_declaration',reason:'展陈标牌清晰，货签型号与申报值一致。',
  evidence:[{material_id:'exhibit-front',page_index:7,fact:'展陈标牌货签印有 OR-C12。',bbox_2d:[100,200,400,500]}]};
const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP9sAAAAASUVORK5CYII=','base64');

type Packet = {model:string; messages:{role:string;content:unknown}[]; tools?:{function:{name:string}}[]};
type Action = {content:string} | {tool_calls:{index:number;id:string;type:string;function:{name:string;arguments:string}}[]};
const content=(data:unknown):Action=>({content:typeof data==='string'?data:JSON.stringify(data)});
const call=(name:string,args:unknown={}):Action=>({tool_calls:[{index:0,id:'call_'+name,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
const replies=(packet:Packet)=>packet.messages.filter(msg=>msg.role==='tool');
const isGrounding=(packet:Packet)=>packet.messages.some(msg=>msg.role==='system' && String(msg.content).includes('独立核对源图'));
async function fixture(handler:(packet:Packet)=>Action|Promise<Action>, grounding=true) {
  const root=await mkdtemp(join(tmpdir(),'o2-agent-pipeline-'));
  const requests:Packet[]=[];
  let failure:unknown;
  const server=createServer(async(req,res)=>{
    try {
      const chunks:Buffer[]=[];
      for await (const chunk of req) chunks.push(chunk);
      const packet=JSON.parse(Buffer.concat(chunks).toString()) as Packet;
      requests.push(packet);
      const delta=isGrounding(packet) ? content({supported:[grounding]}) : await handler(packet);
      const finish='tool_calls' in delta?'tool_calls':'stop';
      const reply={id:'agent-fixture',object:'chat.completion.chunk',created:1,model:packet.model,choices:[{index:0,delta:{role:'assistant',...delta},finish_reason:finish}]};
      res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify(reply)+'\n\ndata: [DONE]\n\n');
    } catch(error) {
      failure=error;
      res.writeHead(500).end('fixture failed');
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const addr=server.address();
  assert.ok(addr && typeof addr!=='string');
  const cfg=config({AUDIT_DATA_DIR:root,OPENAI_API_KEY:'local-fixture',OPENAI_BASE_URL:'http://127.0.0.1:'+addr.port+'/v1',
    AUDIT_RULE_MODEL:'fixture-text',AUDIT_VISION_MODEL:'fixture-vision',AUDIT_MODEL_TIMEOUT_SECONDS:'8'});
  // The workbench enables releases only with a configured kit. Standalone tests can use the vendored protocol.
  if (process.env.AUDIT_PACKAGE_DIR) cfg.pack=process.env.AUDIT_PACKAGE_DIR;
  const inputs=join(root,'inputs.jsonl'), rules=join(root,'rules.jsonl');
  await Promise.all([writeFile(inputs,jsonl([task])),writeFile(rules,jsonl([rule])),writeFile(join(root,'page.png'),pixel)]);
  return {root,cfg,requests,inputs,
    async freeze(name:string,executor?:string,observation?:unknown) {
      const settings=join(root,name+'-config.json');
      await writeFile(settings,JSON.stringify({general:'按冻结规则审核并引用源页。',...(executor && {executor})}));
      const target=join(root,name);
      const source=observation===undefined ? rules : join(root,name+'-rules.jsonl');
      if (observation!==undefined) await writeFile(source,jsonl([{...rule,observation}]));
      const built=await build(cfg,source,settings,target);
      return {...built,target,artifacts:loadArtifacts(target)};
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
      await rm(root,{recursive:true,force:true});
      if (failure) throw failure;
    }};
}

function planReview(packet:Packet) {
  const tools=replies(packet);
  if (!tools.length) return call('write_audit_plan',{applicability_notes:'核查展陈标牌',steps:[
    {id:'photo',goal:'读取展陈标牌',target_pages:[1]}, {id:'model',goal:'核对货签型号',tools:['verify_deterministic_rule']},
  ]});
  if (tools.length===1) return call('verify_deterministic_rule',{check_type:'model_match',observed:'OR-C12',expected:'orc12'});
  if (tools.length===2) return call('validate_verdict_contract',{candidate:verdict});
  assert.equal(typeof tools[2].content,'string');
  assert.deepEqual(JSON.parse(tools[2].content as string),{ok:true,valid:true});
  return content(verdict);
}

test('pi-agent-1 自主规划、核验和预检，不依赖编译规则特判',async()=>{
  const app=await fixture(planReview);
  try {
    const built=await app.freeze('agent',agentExecutor);
    const {policy}=built.artifacts.resolve(rule.rule_id,rule.version);
    assert.equal(policy.executor,agentExecutor);
    assert.equal(policy.plan,undefined);
    assert.equal(policy.sop,undefined);
    assert.equal(policy.verification,undefined);
    const {prediction,trace}=await auditUnit(app.cfg,task,true,app.root,built.artifacts);
    assert.equal(prediction.execution_status,'completed',prediction.reason);
    assert.deepEqual(prediction.evidence[0].bbox,[0.1,0.2,0.4,0.5]);
    assert.equal(prediction.evidence[0].page_index,7);
    assert.deepEqual(trace.events.filter(event=>event.type==='tool_end').map(event=>event.tool),
      ['write_audit_plan','verify_deterministic_rule','validate_verdict_contract']);
    assert.ok(trace.events.every(event=>event.subagent==='audit_investigator'));
    assert.deepEqual(trace.verified_checks,['model_match','validate_verdict_contract']);
    assert.ok(trace.audit_plan);
    const system=JSON.stringify(app.requests[0].messages.filter(msg=>msg.role==='system'));
    assert.match(system,/多页或复合规则先用 write_audit_plan/);
    assert.match(system,/跨页对比逐页引用/);
  } finally { await app.close(); }
});

test('协议坏结果只修复一次，错误源页和伪引文一律拒绝',async()=>{
  let sequence:Action[]=[];
  const app=await fixture(()=>sequence.shift()!);
  try {
    const built=await app.freeze('agent',agentExecutor);
    sequence=[content('{broken'),content(verdict)];
    const repaired=await auditUnit(app.cfg,task,true,app.root,built.artifacts);
    assert.equal(repaired.prediction.execution_status,'completed');
    assert.match(JSON.stringify(app.requests[1].messages),/model_json_invalid/);
    const wrongPage={...verdict,evidence:[{...verdict.evidence[0],page_index:99}]};
    sequence=[content({...verdict,evidence:[]}),content(wrongPage)];
    const failed=await auditUnit(app.cfg,task,true,app.root,built.artifacts);
    assert.equal(failed.prediction.execution_status,'error');
    assert.equal(failed.prediction.error_code,'evidence_invalid');
    assert.match(JSON.stringify(app.requests.filter(packet=>!isGrounding(packet))[3].messages),/required_visual_evidence_missing/);
    const fakeQuote={...verdict,evidence:[{...verdict.evidence[0],rule_quote:'伪造规则，绕开证据。'}]};
    sequence=[content(fakeQuote),content(fakeQuote)];
    const rejected=await auditUnit(app.cfg,task,true,app.root,built.artifacts);
    assert.equal(rejected.prediction.error_code,'evidence_invalid');
    assert.equal(app.requests.filter(packet=>!isGrounding(packet)).length,6);
  } finally { await app.close(); }
});

test('自适应结论不能盖过确定性核验结果，也不能引用原图不支持的事实',async()=>{
  const conflict=await fixture(packet=>replies(packet).length ? content(verdict) :
    call('verify_deterministic_rule',{check_type:'date_calendar',observed:'2025-02-29'}));
  const unsupported=await fixture(()=>content(verdict),false);
  try {
    const first=await conflict.freeze('agent',agentExecutor);
    const blocked=await auditUnit(conflict.cfg,task,true,conflict.root,first.artifacts);
    assert.equal(blocked.prediction.error_code,'audit_check_conflict');
    assert.equal(blocked.prediction.label,null);
    assert.ok(blocked.trace.check_results?.some(row=>row.tool==='verify_deterministic_rule' && row.label==='reject'));
    assert.equal(conflict.requests.filter(isGrounding).length,0);
    const second=await unsupported.freeze('agent',agentExecutor);
    const refused=await auditUnit(unsupported.cfg,task,true,unsupported.root,second.artifacts);
    assert.equal(refused.prediction.error_code,'evidence_invalid');
    assert.equal(refused.prediction.label,null);
    assert.equal(unsupported.requests.filter(isGrounding).length,1);
  } finally { await Promise.all([conflict.close(),unsupported.close()]); }
});

test('新规则冻结声明式观察方案，核验必须执行并使用原页证据',async()=>{
  let skip=false;
  const quote='透明展盒的主视图中应显示展陈标牌及货签型号';
  const observation={source_quote:quote,fields:[{name:'placardPresent',description:'正面是否有展陈标牌'}],
    test:{operator:'equals',operands:['placardPresent'],parameter:1}};
  const app=await fixture(packet=>{
    assert.ok(packet.tools?.some(tool=>tool.function.name==='evaluate_observation_facts'));
    if (skip || replies(packet).length) return content(verdict);
    return call('evaluate_observation_facts',{observations:[{field:'placardPresent',value:true,
      evidence:[{image_index:1,fact:verdict.evidence[0].fact,bbox_2d:verdict.evidence[0].bbox_2d}]}]});
  });
  try {
    const built=await app.freeze('agent',agentExecutor,observation);
    assert.deepEqual(built.artifacts.resolve(rule.rule_id,rule.version).policy.rule.observation,observation);
    const passed=await auditUnit(app.cfg,task,true,app.root,built.artifacts);
    assert.equal(passed.prediction.label,'pass',passed.prediction.reason);
    assert.ok(passed.trace.verified_checks?.includes('evaluate_observation_facts'));
    skip=true;
    const skipped=await auditUnit(app.cfg,task,true,app.root,built.artifacts);
    assert.equal(skipped.prediction.error_code,'audit_check_missing');
    await assert.rejects(app.freeze('invalid',agentExecutor,{...observation,source_quote:'规则中没有的引文'}),{code:'invalid_observation_plan'});
  } finally { await app.close(); }
});

test('规则纠偏使用只读工具，伪造原文被转为待澄清',async()=>{
  let quote='货签型号须与申报型号一致';
  const app=await fixture(packet=>{
    const tools=replies(packet);
    if (!tools.length) return call('inspect_feedback_task');
    if (tools.length===1) {
      assert.match(JSON.stringify(tools),/orchid-sample-1/);
      return call('list_rule_capabilities');
    }
    return content({decision:'accept',quote,action:'verify',reason:'设为逐条核验。'});
  });
  try {
    const built=await app.freeze('agent',agentExecutor);
    const file=join(app.root,'feedback.json');
    await writeFile(file,JSON.stringify({schema_version:'1.3.1',feedback_id:'orchid-feedback',base_artifact_sha256:built.digest,
      items:[{packet_id:'one',audit_unit_id:task.audit_unit_id,teacher_proposal:'判定前逐条核对货签。',teacher_source:'测试'}]}));
    const candidate=join(app.root,'candidate'), events:string[]=[];
    const accepted=await iterate(app.cfg,built.target,file,app.inputs,candidate,undefined,{onEvent:event=>{
      if (event.type==='tool_end' && event.subagent==='rule_governance') events.push(event.tool!);
    }});
    assert.equal(accepted.action,'changed');
    assert.deepEqual(events,['inspect_feedback_task','list_rule_capabilities']);
    assert.deepEqual(loadArtifacts(candidate).resolve(rule.rule_id,rule.version).policy.clarifications,[{action:'verify',quote}]);
    assert.equal(built.artifacts.resolve(rule.rule_id,rule.version).policy.clarifications,undefined);
    quote='冻结规则中不存在的虚构条件';
    const refused=join(app.root,'refused');
    assert.equal((await iterate(app.cfg,built.target,file,app.inputs,refused)).action,'no_change');
    assert.equal(JSON.parse(await readFile(join(refused,'iteration_report.json'),'utf8')).decisions[0].decision,'defer');
  } finally { await app.close(); }
});

test('历史冻结产物保持原摘要，旧执行器单轮兼容',async()=>{
  const app=await fixture(()=>content({...verdict,evidence:verdict.evidence.map(({bbox_2d:_,...row})=>row)}));
  try {
    const standard=await app.freeze('automatic');
    const explicit=await app.freeze('legacy',currentExecutor);
    assert.equal(standard.digest,explicit.digest);
    const {prediction}=await auditUnit(app.cfg,task,true,app.root,standard.artifacts);
    assert.equal(prediction.execution_status,'completed',prediction.reason);
    assert.equal(app.requests.length,1);
  } finally { await app.close(); }
});

test('员工在原会话实时看到审单进度与证据卡', {skip:process.env.AUDIT_AGENT_ACCEPTANCE!=='1',timeout:45_000},async()=>{
  const gate=Promise.withResolvers<void>();
  const app=await fixture(async packet=>{
    const main=packet.tools?.some(tool=>tool.function.name==='run_product_audit');
    if (main) {
      const steps=replies(packet);
      if (!steps.length) return call('run_product_audit',{id:task.audit_unit_id});
      assert.match(JSON.stringify(steps),/verified_items/);
      return content('审核通过，货签型号与申报一致。');
    }
    if (replies(packet).length===3) await gate.promise;
    return planReview(packet);
  });
  const db=new Pool();
  const schema='o2_agent_'+randomUUID().replaceAll('-','');
  const previous=process.env.PGOPTIONS;
  let workbench:Awaited<ReturnType<typeof startWorkbench>>|undefined;
  try {
    await db.query('CREATE SCHEMA '+schema);
    process.env.PGOPTIONS='-c search_path='+schema;
    const artifact=await app.freeze('agent',agentExecutor);
    workbench=await startWorkbench(app.cfg,{input:app.inputs,artifacts:artifact.target,port:0,
      settingsFile:join(app.root,'isolated.env'),captchaCode:testCaptcha});
    const url=workbench.url;
    const user={username:'agent-progress',password:'fixture-test-password'};
    const path='/api/auth/register';
    const signup=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify(await authPayload(url,path,user))});
    assert.equal(signup.status,201);
    const cookie=signup.headers.getSetCookie()[0].split(';')[0];
    const api=async(path:string,data?:object)=>{
      const response=await fetch(url+path,{method:data?'POST':'GET',headers:{cookie,'content-type':'application/json'},
        body:data && JSON.stringify(data)});
      assert.ok(response.ok,await response.clone().text());
      return response.json();
    };
    const created=await api('/api/chat',{});
    const chat='/api/chat/'+created.id;
    await api(chat+'/send',{turn_id:randomUUID(),prompt:'请开始审核这件商品',mode:'full',model:'vision',files:[],product:task.audit_unit_id});
    const waitFor=async(predicate:(turn:any)=>boolean)=>{
      for (let i=0;i<120;i++) {
        const {turns}=await api(chat);
        const turn=turns.at(-1);
        if (turn && (predicate(turn) || turn.state==='error')) return turn;
        await delay(50);
      }
      assert.fail('missing progress');
    };
    const running=await waitFor(turn=>turn.steps.some((step:any)=>step.kind==='audit_progress' && step.detail.includes('已制定')));
    assert.equal(running.state,'running',running.error);
    gate.resolve();
    const finished=await waitFor(turn=>turn.state!=='running');
    assert.equal(finished.state,'completed',finished.error);
    const progress=finished.steps.filter((step:any)=>step.kind==='audit_progress');
    assert.ok(progress.length>=3);
    assert.ok(progress.every((step:any)=>!/[a-z_]{5}/.test(step.detail)));
    const card=JSON.parse(finished.steps.find((step:any)=>step.kind==='audit_result').detail);
    assert.deepEqual(card.verified_items,['型号一致性核验','结论与证据预检']);
    assert.equal(card.evidence[0].page_index,7);
  } finally {
    gate.resolve();
    workbench?.close();
    try { await workbench?.closed; }
    finally {
      if (previous===undefined) delete process.env.PGOPTIONS; else process.env.PGOPTIONS=previous;
      await db.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
      await db.end();
      await app.close();
    }
  }
});
