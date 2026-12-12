import {strict as assert} from 'node:assert';
import {randomInt,randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {TaskContext,attachmentRef} from '../src/agent/task-context.ts';
import {ValidationError} from '../src/agent/tool-problems.ts';
import {captureHandoff,forSpecialist} from '../src/agent/audit-handoff.ts';
import {userLimits} from '../src/chat-intent.ts';
import type {Task} from '../src/protocol.ts';

const clock=new Date('2043-04-08T19:18:00Z');
const file=()=>({id:randomUUID(),name:randomUUID(),media_type:'text/plain',size:150,pages:1});
const context=(text:string)=>new TaskContext(randomUUID(),text,[],clock);
const issues=(run:()=>unknown)=>{
  try {run();}
  catch(error) {
    assert.ok(error instanceof ValidationError,String(error));
    return error.issues;
  }
  return assert.fail('an unsupported declaration must not pass');
};
test('platform day is inherited, cannot become a user citation and is stable across updates',()=>{
  const t=context('请核实本次展览的场地安排。');
  assert.equal(t.date,'2043-04-09');
  const before=t.fingerprint();
  t.update({review_date:t.defaultDate});
  assert.equal(t.declared.length,0);
  assert.equal(t.fingerprint(),before);
  assert.equal(t.snapshot().date_source,'平台日期');
  assert.equal(issues(()=>t.update({review_date:t.defaultDate,sources:{
    review_date:{source:t.messageRef,quote:t.defaultDate}}}))[0].cause,'environment_as_fact');
  assert.equal(issues(()=>t.update({review_date:t.date,sources:{
    review_date:{source:'unavailable',quote:t.date}}}))[0].cause,'source_missing');
  assert.equal(t.fingerprint(),before);
  t.addMessage('审核日期为'+t.defaultDate,[]);
  assert.equal(t.declared.length,1);
  assert.equal(t.snapshot().declarations[0].source_ref,t.messageRef);
  assert.throws(()=>t.update({use_default_date:true}));
});
test('dates have separate meanings, ambiguous dates cannot be silently replaced by a clock',()=>{
  const t=context('签发日期为2042-09-03，有效期至2047-11-29');
  assert.equal(t.date,t.defaultDate);
  for(const day of ['2042-09-03','2047-11-29'])
    assert.equal(issues(()=>t.update({review_date:day}))[0].cause,'date_role_conflict');
  t.addMessage('审核日期 2045-02-29',[]);
  assert.equal(t.snapshot().review_date,null);
  assert.equal(issues(()=>t.update({review_date:'2045-02-29'}))[0].cause,'invalid_calendar');
  t.addMessage('审核日期 2048-02-29 或审核日期 2048-03-01',[]);
  assert.throws(()=>t.update({review_date:t.defaultDate}));
  assert.throws(()=>t.update({use_default_date:true}));
  assert.throws(()=>t.date);
  t.addMessage('确认审核日期 2048-02-29',[]);
  assert.equal(t.date,'2048-02-29');
  assert.equal(t.declared[0].value,t.date);
  t.addSource('file:1','2048-02-29');
  assert.throws(()=>t.update({review_date:t.date,sources:{review_date:{source:t.aliasOf('file:1'),quote:t.date}}}));
});
test('a labelled review date keeps its own span and stable source even if a separate date has the same value',()=>{
  const day='2032-06-16';
  const t=context('签发日期 '+day+'，审核日期为'+day+'。');
  const ref=t.messageRef;
  assert.equal(t.date,day);
  assert.equal(t.snapshot().date_source,ref);
  assert.ok(t.declared[0].quote.includes('审核日期'));
  assert.ok(t.declared[0].offset>0);
  t.addMessage('再核实一下对应的厅号。',[]);
  assert.equal(t.snapshot().date_source,ref);
  assert.equal(captureHandoff(t,'single',{},userLimits('')).date_source,ref);
  assert.notEqual(t.messageRef,ref);
  assert.throws(()=>t.update({review_date:day,sources:{review_date:{source:ref,quote:'签发日期 '+day}}}));
});

test('each fact binds to one stable message, including after a same-field correction and withdrawal',()=>{
  const n=randomInt(26,90),key='prop_'+randomUUID().slice(0,6)+'_mm';
  const t=context('可用长度 '+n+' cm，舞台东侧，联络处在北门。');
  const old=t.messageRef;
  t.update({declarations:{[key]:n*10,position:'东侧'},sources:{[key]:{source:old,quote:n+' cm'}}});
  const [length,position]=t.declared;
  assert.equal(length.original_unit,'cm');
  assert.equal(length.unit,'mm');
  assert.equal(length.raw,n*10);
  t.addMessage('长度修正为 '+n+' mm。',[]);
  const current=t.messageRef;
  assert.notEqual(current,old);
  assert.ok(t.sourceDirectory().some(m=>m.ref===old&&!m.current));
  const wrong=issues(()=>t.update({declarations:{place:'北门'},sources:{place:{source:current,quote:'北门'}}}));
  assert.equal(wrong[0].cause,'wrong_message');
  assert.deepEqual(wrong[0].available_refs,[old]);
  t.update({declarations:{position:'东侧',[key]:n,place:'北门'},sources:{place:{source:old,quote:'北门'},
    [key]:{source:current,quote:n+' mm'}}});
  const replacement=t.declared.find(f=>f.key===key)!;
  assert.equal(replacement.replaces,length.ref);
  assert.equal(replacement.original_unit,'mm');
  assert.equal(t.declared.find(f=>f.key==='position')!.ref,position.ref);
  assert.equal(t.metadata[key],n);
  assert.equal(t.metadata.place,'北门');
  assert.throws(()=>t.resolveRefs([length.ref]));
  assert.throws(()=>t.update({declarations:{[key]:n*10},sources:{[key]:{source:old,quote:n+' cm'}}}));
  t.update({remove:[key]});
  assert.equal(t.metadata[key],undefined);
  assert.throws(()=>t.update({declarations:{[key]:n},sources:{[key]:{source:current,quote:n+' mm'}}}));
  t.addMessage('已重测，长度确实为 '+n+' mm。',[]);
  t.update({declarations:{[key]:n}});
  assert.equal(t.metadata[key],n);
  assert.throws(()=>context('北门').update({declarations:{place:'北门'},sources:{place:{source:old,quote:'北门'}}}));
});
test('a failed preflight returns every independent problem, including nested paths, and changes nothing',()=>{
  const t=context('剧目甲。梅厅 37 厘米，未有灯带。');
  const before=structuredClone(t.snapshot());
  const errors=issues(()=>t.stage({goal:'新增',
    declarations:{program:'甲',aisle_g:37,studio:{has_strip:true},partners:[{room:'梅厅'},{room:'钟厅'}],owner:'天池'},
    sources:{aisle_g:{source:'message',quote:'37 厘米'},'studio.has_strip':{source:'message',quote:'未有灯带'},
      owner:{source:randomUUID(),quote:'天池'}}}));
  assert.deepEqual(errors.map(i=>[i.field_path,i.cause]),[
    ['aisle_g','unit_mismatch'],['studio.has_strip','type_mismatch'],['partners.1.room','quote_mismatch'],['owner','source_missing']]);
  assert.deepEqual(t.snapshot(),before);
  assert.throws(()=>t.update({declarations:{floor:'梅厅','floor.name':'甲'}}));
  const staged=t.stage({declarations:{program:'甲'}});
  t.addMessage('剧目改成乙。',[]);
  assert.throws(staged.apply,{code:'revision_conflict'});
  assert.equal(t.metadata.program,undefined);
});
test('distinct keys are never collapsed, envelope aliases are unambiguous, echoed values keep their refs',()=>{
  const t=context('主馆 73 cm，分馆 82 cm。');
  t.update({declarations:{main:{width_mm:730},extension:{width_mm:820}},
    sources:{'metadata.main.width_mm':{source:'message',quote:'73 cm'},
      'declarations.extension.width_mm':{source:'message',quote:'82 cm'}}});
  assert.deepEqual(t.metadata,{main:{width_mm:730},extension:{width_mm:820}});
  const before=t.declared.map(f=>f.ref);
  t.addMessage('按这两个值继续。',[]);
  t.update({declarations:{extension:{width_mm:820}}});
  assert.deepEqual(t.declared.map(f=>f.ref),before);
  assert.throws(()=>t.update({declarations:{main:{width_mm:730}},sources:{
    'metadata.main.width_mm':{source:t.messageRef,quote:'73 cm'}}}));
});
test('conflicting observations are distinct from declarations, and all linked references retire together',()=>{
  const a=file(),b=file();
  const t=new TaskContext(randomUUID(),'核验展厅通道',[a,b],clock);
  const refs=[a,b].map((f,i)=>{
    const id=randomUUID();
    t.observe(id,{observation:id,file:f.id,page:1,scope:f.id,summary:['东门','西门'][i]});
    return id;
  });
  t.addSource(a.id+':0','指定入口为北门');
  t.update({hypotheses:[{topic:'位置冲突',status:'conflict',refs}],
    declarations:{door:'北门'},sources:{door:{source:t.aliasOf(a.id+':0'),quote:'北门'}}});
  assert.throws(()=>t.update({declarations:{door:'东门'},sources:{door:{source:refs[0],quote:'东门'}}}));
  assert.equal(t.hypotheses.length,1);
  assert.deepEqual(t.metadata,{door:'北门'});
  t.update({retire_files:[attachmentRef(a.id)]});
  assert.equal(t.hypotheses.length,0);
  assert.throws(()=>t.file(a.id));
  assert.throws(()=>t.resolveRefs([refs[0]]));
  assert.equal(t.resolveRefs([refs[1]])[0].text,'西门');
  assert.deepEqual(t.metadata,{});
  assert.throws(()=>t.update({declarations:{door:'北门'},sources:{door:{source:a.id+':0',quote:'北门'}}}));
});
test('specialist receives selected, scoped material and cannot substitute a different typed value or date',()=>{
  const a=file(),b=file(),t=new TaskContext(randomUUID(),'核验日期 2047-11-19，东厅 47 盏灯。',[a,b]);
  t.update({declarations:{lamp_count:47}});
  for(const f of [a,b]) t.observe(f.id,{observation:f.id,file:f.id,page:1,scope:f.id,summary:'设备表'});
  const h=captureHandoff(t,'single',{},userLimits(''));
  const task={metadata:t.metadata,review_date:t.date,materials:[{material_id:a.id,page_index:1,role:'other'}]} as Task;
  assert.throws(()=>forSpecialist(h,{...task,metadata:{lamp_count:'47'}},false),{code:'handoff_inconsistent'});
  assert.throws(()=>forSpecialist(h,{...task,review_date:'2044-01-05'},true),{code:'handoff_inconsistent'});
  const handed=forSpecialist(h,task,false);
  assert.deepEqual(handed.observations.map(o=>o.file),[a.id]);
  assert.equal(handed.effective_date,t.date);
});

test('hidden stale references and extra paths cannot smuggle in an invalid citation',()=>{
  const a=file(), t=new TaskContext(randomUUID(),'确认会场。',[a],clock);
  t.addSource(a.id+':0','西港');
  const source=t.aliasOf(a.id+':0');
  t.update({declarations:{place:'西港'},sources:{place:{source,quote:'西港'}}});
  const invalid={source:'missing-origin',quote:'西港'};
  const original=t.fingerprint();
  assert.throws(()=>t.update({declarations:{place:'西港'},retire_files:[a.id]}),ValidationError);
  assert.equal(t.fingerprint(),original);
  assert.throws(()=>t.update({review_date:t.defaultDate,sources:{'metadata.review_date':invalid}}),ValidationError);
  assert.throws(()=>t.update({declarations:{place:'西港'},sources:{place:{source,quote:'西港'},'place.3':invalid}}),ValidationError);
  assert.equal(t.fingerprint(),original);
  t.update({retire_files:[a.id]});
  assert.equal(t.facts.length,1);
  assert.equal(t.declared.length,0);
});
test('resolving a previously ambiguous date publishes exactly one valid revision',()=>{
  const t=context('记录里有 2046-11-02 和 2046-11-04。');
  assert.throws(()=>t.date);
  assert.throws(()=>t.fingerprint(),ValidationError);
  const patch=t.stage({review_date:'2046-11-02',sources:{
    review_date:{source:t.messageRef,quote:'2046-11-02'}}});
  const resolved=patch.state.fingerprint();
  assert.throws(()=>t.fingerprint(),ValidationError);
  assert.equal(t.snapshot().review_date,null);
  patch.apply();
  assert.equal(t.date,'2046-11-02');
  assert.equal(t.fingerprint(),resolved);
  assert.throws(()=>patch.apply(),{code:'revision_conflict'});
});
