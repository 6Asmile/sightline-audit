import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID,randomInt} from 'node:crypto';
import {createReactTools, type ReactToolDependencies} from '../src/react-tools.ts';
import {config} from '../src/config.ts';
import type {Task} from '../src/protocol.ts';
import type {RunEvent} from '../src/runtime.ts';
import type {RunBudget} from '../src/agent/budget.ts';
import {verifyChecks} from '../src/agent/check-identity.ts';

export function linkedTools(){
  const id=randomUUID(),key='s'+randomUUID().slice(0,7),mark=randomUUID().slice(0,10),n=randomInt(11,800);
  const task:Task={review_date:'2025-11-08',audit_unit_id:id,sample_id:id,rule_id:'T'+key,rule_version:'1.0',
    metadata:{[key]:mark},materials:[{material_id:id,page_index:1,media_type:'image/png',role:'package_photos',relative_path:'sample.png'}]};
  const events:RunEvent[]=[];
  const deps:ReactToolDependencies={cfg:config({}),task,
    policy:{rule:{title:key,version:task.rule_version,rule_id:task.rule_id,rule_text:'请检查存根记录。装订边距至少 '+n+' cm。'},
      ruleSourceSha:'',executor:'pi-agent-2',models:{vision:'',ocr:'',ocrTask:''},general:'其他间距 '+n+' mm。',supplement:''},
    visualRequired:true,image:async()=>{throw Error('no images');},
    base:()=>({audit_unit_id:id,artifact_version:'local',rule_id:task.rule_id,rule_version:task.rule_version,
      trace_id:randomUUID(),latency_ms:0,cost_units:null}),onEvent:e=>events.push(e)};
  const lab=createReactTools(deps);
  const add=(text:string)=>lab.state.evidence.addOcr([{text,bbox:[0.1,0.2,0.4,0.3],material_id:id,page_index:1}],'package_photos')[0].id;
  const after=()=>lab.progress.afterTurn({requests:{remaining:16},remaining_tokens:null} as ReturnType<RunBudget['snapshot']>);
  return {...lab,add,task,key,n,mark,events,after};
}

test('tool links | a unique selector can identify its own source and cannot contradict an explicit reference',async()=>{
  const {registry,state,add,key,mark}=linkedTools();
  const src=add(randomUUID()+' | '+mark),other=add(randomUUID());
  const args={operation:'exact_equals',metadata_field:key,quote_id:'Q1',selectors:[{source_id:src,quote:mark}]};
  const result=await registry.dispatch('check_text_and_id',args);
  assert.equal(result.passed,true);
  assert.equal(state.checks.length,1);
  const wrong=await registry.dispatch('check_text_and_id',{...args,source_ids:[other]});
  assert.equal(wrong.ok,false);
  assert.equal(state.checks.length,1);
});

test('tool links | unambiguous literal and offset selectors preserve the precise operation subject',async()=>{
  const {registry,state,add,key,mark,task}=linkedTools();
  const prefix='索引 '+randomUUID()+' — ',src=add(prefix+mark+' / '+mark);
  const args={operation:'exact_equals',source_ids:[src],quote_id:'Q1',metadata_field:key};
  const check=(extra:object,b?:unknown)=>registry.dispatch('check_text_and_id',{...args,selectors:[{source_id:src,...extra}],...(b?{replaces_check_id:b}:{})});
  const duplicate=await check({quote:mark});
  assert.equal(duplicate.error_code,'selector_ambiguous');
  const candidate=(duplicate.available as {readings:{ref:string}[]}).readings;
  assert.equal(candidate[0].ref,src);
  const first=await check({quote:mark,start:prefix.length});
  assert.equal(first.passed,true);
  const second=await check({start:prefix.length+mark.length+3,end:prefix.length+2*mark.length+3},first.check_id);
  assert.equal(second.error_code,'check_replacement_invalid');
  assert.deepEqual(state.checks[0].binding?.slots[0].span,[prefix.length,prefix.length+mark.length]);
  verifyChecks(task,state.checks,state.evidence.index(),true);
  assert.equal((await check({pattern:'(.)',quote:mark})).error_code,'invalid_selector');
  assert.equal((await check({start:0,end:3,quote:mark})).error_code,'selector_no_match');
});

test('tool links | an echoed declaration does not change the identity of a correction',async()=>{
  for(const echoFirst of [false,true]){
    const {registry,state,add,key,mark,task}=linkedTools();
    const src=add(randomUUID()+' = '+mark);
    const common={operation:'exact_equals',quote_id:'Q1',metadata_field:key};
    const first=await registry.dispatch('check_text_and_id',{...common,source_ids:[src],...echoFirst&&{expected:mark}});
    assert.equal(first.passed,false);
    const correct={...common,replaces_check_id:first.check_id,selectors:[{source_id:src,quote:mark}]};
    const moved=await registry.dispatch('check_text_and_id',{...correct,selectors:[{source_id:src,quote:mark.slice(1)}]});
    assert.equal(moved.error_code,'check_replacement_invalid');
    const different=await registry.dispatch('check_text_and_id',{...correct,expected:randomUUID()});
    assert.equal(different.error_code,'check_replacement_invalid');
    assert.equal(state.checks[0].active,true);
    const fixed=await registry.dispatch('check_text_and_id',{...correct,...!echoFirst&&{expected:mark}});
    assert.equal(fixed.passed,true,JSON.stringify(fixed));
    assert.deepEqual(state.checks.map(c=>c.active),[false,true]);
    assert.equal(state.checks[0].binding!.subject,state.checks[1].binding!.subject);
    const stale=await registry.dispatch('check_text_and_id',{...common,source_ids:[src],...echoFirst&&{expected:mark}});
    assert.equal(stale.error_code,'check_superseded');
    verifyChecks(task,state.checks,state.evidence.index(),true);
    task.metadata[key]=randomUUID();
    assert.throws(()=>verifyChecks(task,state.checks,state.evidence.index(),true),{code:'audit_snapshot_mismatch'});
  }
});

test('tool links | a frozen position identifies a constant across clauses and units; an unrelated position cannot',async()=>{
  const {registry,state,add,n}=linkedTools();
  const src=add(n+' cm');
  const args={operation:'at_least',minimum:n,source_ids:[src],quote_id:'Q1'};
  const calc=(quote_id:string,index=1)=>registry.dispatch('check_unit_math',{...args,parameter_refs:{minimum:{quote_id,index}}});
  const unresolved=await registry.dispatch('check_unit_math',args);
  assert.equal(unresolved.error_code,'unit_missing');
  const options=(unresolved.available as {constants:{quote_id:string;index:number;unit:string}[]}).constants;
  assert.deepEqual(options.map(k=>k.unit),['cm','mm']);
  assert.equal((await calc('Q1')).error_code,'rule_parameter_unbound');
  assert.equal((await calc('Q2',2)).error_code,'rule_parameter_unbound');
  const fixed=await calc('Q2');
  assert.equal(fixed.passed,true,JSON.stringify(fixed));
  assert.equal(state.checks.length,1);
  assert.equal((fixed.operands as {bounds:{origin:{quote_id:string}}[]}).bounds[0].origin.quote_id,'Q2');
  assert.equal((await registry.dispatch('check_unit_math',{...args,minimum:n+' mm',parameter_refs:{minimum:{quote_id:'Q2',index:1}}})).error_code,'rule_parameter_unbound');
});

test('tool links | comparisons are available only for live direct declarations and wrong outcomes remain rejected',async()=>{
  const {registry,state,add,key,mark,events,after}=linkedTools();
  const left=add(mark),right=add('second');
  const check=(ids:string[],extra={})=>registry.dispatch('check_text_and_id',{operation:'exact_equals',source_ids:ids,quote_id:'Q1',...extra});
  const cross=await check([left,right]);
  const direct=await check([left],{metadata_field:key});
  assert.equal((cross.use as {relation:string}).relation,'observations');
  assert.equal((cross.use as {comparison?:unknown}).comparison,undefined);
  assert.deepEqual((direct.use as {comparison:unknown}).comparison,{check_id:direct.check_id,passed:true});
  after();
  const submit=(comparison:object)=>registry.dispatch('submit_verdict',{label:'reject',reason:'两处原文不同。',reason_code:'different',
    applicability:'applicable',comparison_refs:[comparison],evidence_refs:[left,right].map(source_id=>({source_id,quote_id:'Q1'}))});
  const bad=await submit({check_id:cross.check_id,passed:false});
  assert.equal(bad.error_code,'comparison_invalid');
  assert.deepEqual((bad.available as {comparisons:{check_id:string}[]}).comparisons.map(v=>v.check_id),[direct.check_id]);
  after();
  assert.equal((await submit({check_id:direct.check_id,passed:false})).error_code,'comparison_invalid');
  after();
  assert.equal((await submit({check_id:direct.check_id})).accepted,true);
  assert.equal(state.findings?.comparisons?.[0].passed,true);
  assert.ok(events.some(e=>e.type==='repair_progress'&&e.code==='resolved'&&e.tool==='submit_verdict'));
});

test('tool links | dropping one failed comparison does not credit a different valid comparison',async()=>{
  const {registry,add,key,mark,events,after}=linkedTools();
  const left=add(mark),second=add(mark+' ?');
  const run=(id:string)=>registry.dispatch('check_text_and_id',{operation:'exact_equals',source_ids:[id],quote_id:'Q1',metadata_field:key});
  const bad=await run(second),ok=await run(left);
  assert.equal(bad.passed,false);
  assert.equal(ok.passed,true);
  after();
  const submit=(refs:object[])=>registry.dispatch('submit_verdict',{label:'reject',reason:'两项登记中有一项存在差异。',reason_code:'different',
    applicability:'applicable',comparison_refs:refs,evidence_refs:[left,second].map(source_id=>({source_id,quote_id:'Q1'}))});
  const attempt=await submit([{check_id:ok.check_id,passed:true},{check_id:bad.check_id,passed:true}]);
  assert.equal(attempt.error_code,'comparison_invalid');
  after();
  const next=await submit([{check_id:ok.check_id,passed:true}]);
  assert.equal(next.accepted,true,JSON.stringify(next).slice(0,300));
  const lifecycle=events.filter(e=>e.type==='repair_progress'&&e.tool==='submit_verdict');
  assert.ok(lifecycle.some(e=>e.code==='retired'));
  assert.ok(!lifecycle.some(e=>e.code==='resolved'));
});

test('tool links | row and column refer to the original source, including skipped cells and CRLF boundaries',async()=>{
  const {registry,add,key,mark}=linkedTools();
  const text='column A\tcolumn B\tcolumn C\r\n'+mark+'\t\t '+mark+' ';
  const src=add(text);
  const check=(row:number,column:number,extra={})=>registry.dispatch('check_text_and_id',{
    operation:'exact_equals',metadata_field:key,quote_id:'Q1',source_ids:[src],...extra,
    selectors:[{source_id:src,row,column,quote:mark}]});
  const blank=await check(2,2);
  assert.equal(blank.error_code,'selector_no_match');
  const choices=(blank.available as {readings:{cells:{row:number;column:number;start:number}[]}[]}).readings[0].cells;
  assert.equal(choices.find(c=>c.row===2&&c.column===3)?.start,text.lastIndexOf(mark));
  const actual=await check(2,3);
  assert.equal(actual.passed,true);
  assert.equal((actual.use as {check_type:string}).check_type,'text');
  const moved=await check(2,1,{replaces_check_id:actual.check_id});
  assert.equal(moved.ok,false);
  assert.equal((await check(2,3,{replaces_check_id:actual.check_id})).ok,true);
});

test('compact measurements bind complete source spans and reject conflicting positions',async()=>{
  const {registry,add,n}=linkedTools();
  const source_id=add('3 / '+n+' cm');
  const calc=(index:number,pattern?:string)=>{
    const args={operation:'at_least',minimum:n,quote_id:'Q1',parameter_refs:{minimum:{quote_id:'Q2',index:1}},
      selectors:[{source_id,index,...(pattern&&{pattern})}]};
    return registry.dispatch('check_unit_math',args).then(result=>{
      assert.equal('source_ids' in args,false);
      return result;
    });
  };
  const first=await calc(2);
  assert.equal(first.passed,true,JSON.stringify(first));
  assert.equal((await calc(2,'/ ([0-9]+)')).passed,true);
  assert.equal((await calc(1,'/ ([0-9]+)')).error_code,'invalid_selector');
});

test('direct comparison citations recover only the executed operands and clause',async()=>{
  for(const equal of [true,false]){
    const {registry,state,add,key,mark}=linkedTools();
    const source=add(equal?mark:randomUUID());
    const check=await registry.dispatch('check_text_and_id',{operation:'exact_equals',metadata_field:key,quote_id:'Q1',source_ids:[source]});
    assert.equal(check.passed,equal);
    const submit=(check_id:unknown)=>registry.dispatch('submit_verdict',{label:equal?'pass':'reject',applicability:'applicable',
      reason_code:'comparison',reason:'已按原始来源比对。',evidence_refs:[{check_id}]});
    assert.equal((await submit('C987')).error_code,'comparison_invalid');
    assert.equal((await submit(check.check_id)).accepted,true);
    assert.equal(state.findings?.comparisons?.[0].passed,equal);
    assert.deepEqual(state.findings?.comparisons?.[0].source_ids,[source]);
    assert.equal(state.verdict?.evidence[0].rule_quote,state.evidence.context().quotes.Q1);
  }
});

test('an unsupported visual absence preserves the comparison and identifies the failing claim',async()=>{
  const {registry,add,key}=linkedTools(),source=add(randomUUID());
  const check=await registry.dispatch('check_text_and_id',{operation:'exact_equals',metadata_field:key,quote_id:'Q1',source_ids:[source]});
  const args={label:'reject',applicability:'applicable',reason_code:'difference',reason:'值不同。',
    evidence_refs:[{source_id:source,quote_id:'Q1'}],comparison_refs:[{check_id:check.check_id}]};
  const invalid=await registry.dispatch('submit_verdict',{...args,claims:[{kind:'absent',subject:randomUUID(),extent:'page',source_ids:[source]}]});
  assert.equal(invalid.error_code,'evidence_scope_mismatch');
  assert.ok((invalid.issues as any[])?.some(p=>p.field_path==='claims.0'&&p.available_refs.includes(check.check_id)));
  assert.equal((await registry.dispatch('submit_verdict',args)).accepted,true);
});

test('fact review reports every invalid reference with its exact index',async()=>{
  const {registry,add}=linkedTools();
  const reply=await registry.dispatch('submit_verdict',{label:'pass',applicability:'applicable',reason_code:'read',reason:'核对原文。',
    evidence_refs:[{source_id:add(randomUUID()),quote_id:'Q1'}],review:{fact_refs:[randomUUID(),randomUUID()]}});
  assert.equal(reply.error_code,'fact_reference_invalid');
  assert.deepEqual((reply.issues as any[])?.map(r=>r.field_path),['review.fact_refs.0','review.fact_refs.1']);
});

test('ordinary comparisons expand to observations without inventing a declared field',async()=>{
  const {registry,add,state}=linkedTools();
  const ids=[add(randomUUID()),add(randomUUID())];
  const check=await registry.dispatch('check_text_and_id',{operation:'exact_equals',source_ids:ids,quote_id:'Q1'});
  assert.equal(check.passed,false);
  const outcome=await registry.dispatch('submit_verdict',{label:'reject',reason_code:'distinct',reason:'对照内容不同。',
    applicability:'applicable',evidence_refs:[check.check_id,{check_id:check.check_id},ids[0]+'@Q1']});
  assert.equal(outcome.accepted,true,JSON.stringify(outcome).slice(0,400));
  assert.equal(state.verdict?.evidence.length,2);
  assert.ok(!state.findings?.comparisons?.length);
});

test('all unresolved citations reported together; an ambiguous raw observation needs a clause',async()=>{
  const {registry,add,state}=linkedTools();
  const id=add(randomUUID());
  const send=(evidence_refs:unknown[])=>registry.dispatch('submit_verdict',{label:'pass',reason_code:'verified',
    reason:'核对存根。',applicability:'applicable',evidence_refs});
  const bad=await send([id,'C916','O783@Q2',id+'@Q904']);
  assert.equal(bad.ok,false);
  const paths=(bad.issues as {field_path:string}[]).map(i=>i.field_path);
  for(let i=0;i<4;i++) assert.ok(paths.some(p=>p.startsWith('evidence_refs.'+i)),JSON.stringify(paths));
  assert.equal(Boolean(state.verdict),false);
  assert.equal((await send([id+'@Q1',id+'@Q2'])).accepted,true);
  assert.equal(state.verdict?.evidence.length,2);
});

test('an explicit frozen clause outranks identical numerals from unrelated dimensions',async()=>{
  const {registry,add,n}=linkedTools();
  const input={operation:'at_least',minimum:n,quote_id:'Q2',source_ids:[add(n+' cm')]};
  assert.equal((await registry.dispatch('check_unit_math',input)).passed,true);
  const other=await registry.dispatch('check_unit_math',{...input,quote_id:'Q3',minimum:n+' cm',parameter_refs:{minimum:{quote_id:'Q3',index:1}}});
  assert.equal(other.error_code,'rule_parameter_unbound');
});

test('an unbound exploratory literal is repairable without manufacturing a required calculation',async()=>{
  const {registry,add,pendingRanges}=linkedTools();
  const ids=[add('43'),add('71')];
  const wrong=await registry.dispatch('check_unit_math',{operation:'value_in_range',minimum:'883431',maximum:'941105',source_ids:ids,quote_id:'Q1'});
  assert.equal(wrong.error_code,'rule_parameter_unbound');
  assert.equal(wrong.blocking,false);
  assert.equal(pendingRanges.size,0);
  const fact=await registry.dispatch('check_text_and_id',{operation:'exact_equals',source_ids:ids,quote_id:'Q1'});
  assert.equal(fact.passed,false);
  assert.equal((await registry.dispatch('submit_verdict',{label:'reject',reason_code:'different',reason:'两个编码不同。',applicability:'applicable',evidence_refs:[fact.check_id]})).accepted,true);
});

test('a value correction across readers requires the same labelled field and physical location, including replay',async()=>{
  for(const same of [true,false]){
    const {state,registry,task,add,key,mark}=linkedTools();
    const fact='片号：'+mark,ocr=add(fact);
    const visual=state.evidence.addVision({facts:[{fact,state:'readable',bbox_2d:same?[102,198,402,299]:[100,550,400,650]}]},task.materials[0])[0].id;
    const args={operation:'exact_equals',metadata_field:key,quote_id:'Q1'};
    const first=await registry.dispatch('check_text_and_id',{...args,source_ids:[visual]});
    assert.equal(first.passed,false);
    const next=await registry.dispatch('check_text_and_id',{...args,selectors:[{source_id:ocr,quote:mark}],replaces_check_id:first.check_id});
    assert.equal(next.ok,same,JSON.stringify(next).slice(0,360));
    assert.equal(state.checks[0].active,!same);
    if(same){
      assert.equal(next.passed,true);
      verifyChecks(task,state.checks,state.evidence.index(),true);
      const stale=await registry.dispatch('submit_verdict',{label:'pass',reason_code:'test',reason:'已核对。',applicability:'applicable',evidence_refs:[first.check_id]});
      assert.equal(stale.ok,false);
    }
  }
});
