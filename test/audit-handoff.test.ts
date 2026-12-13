import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {TaskContext,attachmentRef} from '../src/agent/task-context.ts';
import {captureHandoff,forSpecialist,recordedFacts,specialistView} from '../src/agent/audit-handoff.ts';
import {userLimits} from '../src/chat-intent.ts';
import {traceJson,factTrail} from '../src/agent/decision-trace.ts';
import type {Task} from '../src/protocol.ts';

const file=()=>({name:randomUUID(),id:randomUUID(),media_type:'application/pdf',size:500,pages:3});
const message=(quote:string)=>({source:'message',quote});

test('typed quantities can cite different literal units only when the conversion is exact and supported',()=>{
  const t=new TaskContext(randomUUID(),'琴弓长 ０.５８ 米，松香净重为 1.020 千克，瓶装 0.37 L。',[]);
  t.update({declarations:{length_mm:580,weight_g:1020,volume_ml:370},
    sources:{length_mm:message('０.５８ 米'),weight_g:message('1.020 千克'),volume_ml:message('0.37 L')}});
  assert.deepEqual(t.metadata,{length_mm:580,weight_g:1020,volume_ml:370});
  assert.deepEqual(t.declared.map(f=>f.original_unit),['米','千克','L']);
  for(const [value,quote] of [[58,'０.５８ 米'],[580,'０.５８'],[1020,'1.020 千克'],[0.58,'０.５８ 米']]){
    assert.throws(()=>t.update({declarations:{length_mm:value},sources:{length_mm:message(String(quote))}}),{code:'task_fact_invalid'});
  }
  assert.equal(t.declared.length,3);
});

test('same keys cannot conceal altered values, reordered items, type changes or a different review day',()=>{
  const t=new TaskContext(randomUUID(),'审核日期是2029年7月1日，北馆 3 层。先看梦，再看泉。',[]);
  t.update({declarations:{hall:{floor:3},seats:['梦','泉']}});
  const h=captureHandoff(t,'single',{},userLimits(''));
  const task={metadata:t.metadata,review_date:t.date,materials:[]} as unknown as Task;
  assert.equal(recordedFacts(h,task)?.length,3);
  for(const patch of [{review_date:'2029-07-02'},...[
    {hall:{floor:'3'}},{hall:{floor:2}},{seats:['泉','梦']},{seats:['梦']}
  ].map(change=>({metadata:{...task.metadata,...change}}))]){
    const changed={...task,...patch};
    assert.equal(recordedFacts(h,changed)?.length,2);
    assert.throws(()=>forSpecialist(h,changed,false),{code:'handoff_inconsistent'});
  }
  const existing=captureHandoff(new TaskContext(randomUUID(),'核对馆内记录',[]),'single',{},userLimits(''));
  assert.equal(forSpecialist(existing,task,true).date_source,'商品记录');
});

test('a stated role may disagree with the role inferred from a specific page. Replacing its source invalidates that inference',()=>{
  const a=file(),b=file(),t=new TaskContext(randomUUID(),'第二页是证书。',[a,b]);
  t.observe('seen',{observation:'seen',file:a.id,page:2,scope:'box'});
  const subject={key:'kind',file:attachmentRef(a.id),meaning:'实物照片',page:2,uncertain:true,
    role:'product_photos',rationale:'照片里是舞台',observation_refs:['seen'],related_files:[b.id]};
  assert.throws(()=>t.update({interpretations:[{...subject,page:1}]}),{code:'task_fact_invalid'});
  assert.throws(()=>t.update({interpretations:[{...subject,file:b.id,related_files:[]}]}),{code:'task_fact_invalid'});
  t.update({interpretations:[subject,{key:'reported',file:a.id,page:2,meaning:'证明文件',role:'certificate_pages',
    rationale:'用户指定',citations:[message('第二页是证书')]}]});
  const h=captureHandoff(t,'single',{},userLimits(''));
  const x=specialistView(forSpecialist(h,{materials:[{material_id:a.id,page_index:2,role:'certificate_pages'}]} as Task,false));
  assert.deepEqual(x.role_differences?.[0].alternatives,[t.readings[0].ref]);
  assert.deepEqual(x.interpretations[0].observation_refs,['seen']);
  assert.deepEqual(x.interpretations[0].related_files,[b.id]);
  assert.equal(x.interpretations[0].uncertain,true);
  assert.deepEqual(x.interpretations[1].origins,['message']);
  assert.equal(t.declared.length,0);
  const key=t.fingerprint();
  t.observe('fresh',{observation:'fresh',file:a.id,page:2,scope:'box'});
  assert.notEqual(t.fingerprint(),key);
  assert.equal(t.readings.length,1);
  assert.equal(t.readings[0].role,'certificate_pages');
});

test('decision trace scopes roles to a viewed page and accounts for withdrawn or missing fields',()=>{
  const ticket=file(),other=file();
  const t=new TaskContext(randomUUID(),'剧场东门，第二页是展厅平面图。',[ticket,other]);
  t.update({declarations:{hall:{gate:'东门'}},interpretations:[{key:'page',file:ticket.id,page:2,role:'certificate_pages',
    meaning:'平面图',citations:[message('第二页是展厅平面图')],rationale:'员工注明页码'}]});
  t.observations.set('a',{file:ticket.id,page:1});
  t.observations.set('b',{file:ticket.id,page:2});
  t.observations.set('c',{file:other.id,page:2});
  assert.deepEqual(t.resolveRefs(['a','b','c']).map(r=>r.role),[undefined,'certificate_pages',undefined]);
  const h=captureHandoff(t,'single',{},userLimits(''));
  assert.deepEqual(recordedFacts(h,{metadata:{}} as Task),[]);
  assert.deepEqual(recordedFacts(h,{metadata:t.metadata} as Task),[[t.declared[0].ref,'hall.gate']]);
  const ref=t.declared[0].ref;
  t.update({retire_files:[ticket.id],remove:['hall.gate']});
  assert.deepEqual(t.observationRoles(),[]);
  assert.deepEqual(factTrail(t).withdrawn,[ref]);
  const detail=traceJson({note:'邮箱 demo@example.test',reasoning_content:'private',cookie:'private',
    data:{msg:'密码：private',other:'Bearer private',ok:2}});
  assert.equal(JSON.parse(detail).data.ok,2);
  assert.doesNotMatch(detail,/private|demo@|reasoning_content/);
});

test('trace identifiers survive phone-shaped digits without exempting secrets or user prose',()=>{
  const digits='1'+'7'.repeat(10);
  const hash='a'.repeat(21)+digits+'c'.repeat(32);
  const id='aaaaaaaa-bbbb-4ccc-8ddd-e'+digits;
  const ref='Fabcde'+digits;
  const identifiers={context:hash,requests:[hash],sources:[['entry',2,hash]],run:id,receipts:[id],
    written:[[ref,'width']],drafts:[id],read:[{text_sha256:hash}],audit:{digest:hash,ref}};
  const decoded=JSON.parse(traceJson({...identifiers,note:hash,other:[hash],comment:'请联系'+digits,
    phone:digits,invalid:{context:hash+'!',ref:digits,requests:[digits],digest:'密钥：'+hash},api_key:hash}));
  const {note,other,comment,phone,invalid,...actual}=decoded;
  assert.deepEqual(actual,identifiers);
  assert.equal(comment,'请联系[已隐去]');
  assert.equal(phone,'[已隐去]');
  assert.ok(!JSON.stringify([note,other,invalid]).includes(digits));
});

test('literal leaves can use separate declarations, semantic readings never masquerade as supplied attributes',()=>{
  const paper=file(),pic=file();
  const t=new TaskContext(randomUUID(),'这批样机只供室外展览。配件包括曲柄和单簧管，单簧管 3 支。',[pic,paper]);
  const source=paper.id+':0';
  t.addSource(source,'曲柄 12 件，载重 1.4 kg，另附陶片。');
  t.update({intent:'audit',goal:'核实陈列说明',declarations:{parts:[{name:'曲柄',n:12},{name:'单簧管',n:3}],
      objects:['曲柄','陶片'],limit_g:'1.4 kg'},
    sources:{'parts.0.n':{source,quote:'12 件'},objects:{...message('曲柄'),fragments:[{source,quote:'陶片'}]},
      limit_g:{source,quote:'载重 1.4 kg'}},
    interpretations:[{key:'usage',meaning:'户外展示',rationale:'用户限定展览场所',citations:[message('只供室外展览')]}]});
  assert.deepEqual(t.metadata,{parts:[{name:'曲柄',n:12},{name:'单簧管',n:3}],objects:['曲柄','陶片'],limit_g:1400});
  const {ref,spans}=t.readings[0];
  assert.equal(spans[0].quote,'只供室外展览');
  assert.equal(t.resolveRefs([ref])[0].text,'户外展示');
  assert.equal(t.declared.find(f=>f.key==='limit_g')?.original_unit,'kg');
  const prev=t.fingerprint();
  assert.throws(()=>t.update({declarations:{untrusted:'陶片'},interpretations:[{key:'usage',meaning:'abc',rationale:'abc',citations:[message('虚构来源')]}]}));
  assert.equal(prev,t.fingerprint());
  t.update({hypotheses:[{topic:'展览场地',refs:[ref],status:'open'}]});
  t.update({retire_files:[paper.id]});
  assert.deepEqual(t.metadata,{});
  assert.equal(t.hypotheses.length,1);
  t.update({interpretations:[]});
  assert.throws(()=>t.resolveRefs([ref]));
  assert.equal(t.hypotheses.length,0);
});

test('handoff preserves user goals and page roles across amendments. Inactive facts and foreign observations cannot carry over',()=>{
  const a=file(),b=file(),request='核对展馆标识。第一份第二页是展厅平面示意，编号为舟。';
  const t=new TaskContext(randomUUID(),request,[a,b]);
  t.update({goal:'展馆标识',requested_scope:'展厅',declarations:{mark:'舟'},interpretations:[{
    file:attachmentRef(a.id),page:2,key:'purpose',meaning:'示意图',rationale:'用户指定',citations:[message('第一份第二页是展厅平面示意')]
  }]});
  const before=t.fingerprint(),prior=t.declared[0].ref;
  t.addMessage('编号改用槐',[]);
  t.update({declarations:{mark:'槐'}});
  assert.equal(t.declared[0].replaces,prior);
  assert.equal(t.declared[0].value,'槐');
  assert.notEqual(t.fingerprint(),before);
  t.observations.set('first',{file:a.id,page:2,observation:'first'});
  t.observations.set('foreign',{file:b.id,page:1,observation:'foreign'});
  const snapshot=captureHandoff(t,'single',{basis:'核对展厅平面'},userLimits(request));
  const product:Task={audit_unit_id:'new',sample_id:'new',rule_id:'exhibition',rule_version:'v',
    review_date:t.date,metadata:t.metadata,materials:[{material_id:a.id,page_index:2,media_type:a.media_type,relative_path:'chat:'+a.id,role:'certificate_pages'}]};
  const view=specialistView(forSpecialist(snapshot,product,false));
  assert.equal(view.requests.length,2);
  assert.equal(view.goal,'展馆标识');
  assert.equal(view.interpretations[0].page,2);
  assert.equal(view.materials[0].ref,attachmentRef(a.id));
  assert.deepEqual(view.observations.map(o=>o.observation),['first']);
  assert.equal(view.declarations[0].excerpt,'槐');
  assert.equal(view.selection.basis,'核对展厅平面');
  assert.equal(view.interpretations[0].quotes[0],'第一份第二页是展厅平面示意');
  t.update({retire_files:[a.id]});
  assert.equal(t.readings.length,0);
  assert.equal(snapshot.interpretations.length,1);
  assert.throws(()=>t.update({hypotheses:[{topic:'旧材料',refs:['first'],status:'open'}]}));
});

test('source options preserve message order, scope observations to chosen pages and never turn rule pointers into facts',()=>{
  const a=file(),b=file(),t=new TaskContext(randomUUID(),'工坊在东馆。',[a,b]);
  const first=t.messageRef;
  t.addSource(a.id+':0','凭条序号为唐。');
  t.addMessage('更正为西馆，请查看说明。',[]);
  t.update({declarations:{studio:'西馆'}});
  const second=t.messageRef;
  const facts=t.declared.map(f=>f.ref);
  const [front,other]=[randomUUID(),randomUUID()];
  t.observe(front,{observation:front,page:1,file:a.id,summary:'入场凭条'});
  t.observe(other,{observation:other,page:2,file:b.id,summary:'登记资料'});
  const hypothesis={topic:'复核地点',refs:[first,second],status:'open' as const};
  t.update({hypotheses:[hypothesis],interpretations:[{key:'sheet',meaning:'这是登记资料',rationale:'页首文字',observation_refs:[other]}]});
  const options=t.factOptions();
  assert.deepEqual(options.messages,[first,second]);
  assert.deepEqual(options.declarations,facts);
  assert.deepEqual(options.observations,[front,other]);
  assert.deepEqual(options.interpretations,[t.readings[0].ref]);
  assert.equal(t.resolveRefs([first,second])[0].text,'工坊在东馆。');
  const rule=randomUUID();
  assert.throws(()=>t.resolveRefs([first,rule,'unknown'],false,'supporting',id=>id===rule),(e:unknown)=>{
    const {issues}=e as {issues:{field_path:string;cause:string;available_refs:string[]}[]};
    assert.deepEqual(issues.map(v=>[v.field_path,v.cause]),[['supporting.1','reference_kind'],['supporting.2','source_missing']]);
    assert.ok(issues.every(i=>i.available_refs.includes(front)&&!i.available_refs.includes(rule)));
    return true;
  });
  assert.ok(!t.factOptions(false).observations);
  assert.throws(()=>t.resolveRefs([options.documents[0]],true,'fact_refs',undefined,false),{code:'permission_denied'});
  const h=captureHandoff(t,'single',{supporting:[first,second,front,other,...facts,t.readings[0].ref]},userLimits(''));
  const selected={metadata:t.metadata,review_date:t.date,materials:[{material_id:a.id,page_index:1,role:'certificate_pages'}]} as Task;
  const view=specialistView(forSpecialist(h,selected,false));
  assert.deepEqual(view.request_refs,[first,second]);
  assert.deepEqual(view.selection.supporting,[first,second,front,...facts]);
  assert.deepEqual(view.observations.map(x=>x.observation),[front]);
  assert.equal(view.interpretations.length,0);
  assert.deepEqual(view.hypotheses,[hypothesis]);
  assert.ok(h.selection.supporting?.includes(other));
  t.restrictViews(false,1);
  assert.throws(()=>t.resolveRefs([other]));
  assert.deepEqual(t.factOptions().observations,[front]);
});

test('an active message stays selectable after history loading and only cited excerpts travel with the assignment',()=>{
  const a=file(),t=new TaskContext(randomUUID(),'请核对这份登记资料。',[a]);
  for(let i=0;i<10;i++) t.addSource('turn:'+randomUUID(),'先前的说明 '+i);
  t.addSource(a.id+':0','本次登记要求。');
  t.addSource(a.id+':1','另一处未引用的说明。');
  const {messages,documents}=t.factOptions();
  assert.equal(messages.length,6);
  assert.equal(messages.at(-1),t.messageRef);
  const supporting=[t.messageRef,documents[0],messages[0]];
  const h=captureHandoff(t,'single',{supporting},userLimits(''));
  const selected={metadata:t.metadata,review_date:t.date,materials:[{material_id:a.id,page_index:1,role:'certificate_pages'}]} as Task;
  const view=specialistView(forSpecialist(h,selected,false));
  assert.deepEqual(view.supporting_sources?.map(s=>s.ref).sort(),[documents[0],messages[0]].sort());
  assert.equal(view.supporting_sources?.find(s=>s.kind==='declaration')?.excerpt,'本次登记要求。');
  assert.ok(!JSON.stringify(view).includes('另一处未引用的说明'));
  assert.deepEqual(view.request_refs,[t.messageRef]);
});
