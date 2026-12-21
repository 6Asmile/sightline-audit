import {deliveryView} from '../src/agent/review-decision.ts';
import {strict as assert} from 'node:assert';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {AuditError} from '../src/config.ts';
import {ToolRegistry} from '../src/react-tool-registry.ts';
import {RuleBindings} from '../src/rule-directory.ts';
import {TaskContext,type Amendment} from '../src/agent/task-context.ts';
import {RepairTracker} from '../src/agent/repair-tracker.ts';
import {explorationContext} from '../src/agent/exploration-context.ts';
import {progressState,taskBrief,reviewOpportunity,projectTask,type CompletionState} from '../src/agent/task-progress.ts';
import {RunBudget} from '../src/agent/budget.ts';
import {userLimits} from '../src/chat-intent.ts';
import type {AgentMessage} from '@earendil-works/pi-agent-core';

function session(text:string) {
  const t=new TaskContext(randomUUID(),text,[]);
  const grants=new Set<string>(),b=new RuleBindings();
  const events:{name:string;detail:object}[]=[];
  const tracker=new RepairTracker(()=>progressState(t,b,grants),(name,_,detail)=>events.push({name,detail}));
  const registry=new ToolRegistry(undefined,tracker);
  let entries=0;
  for(const name of ['update_audit_task','audit_uploaded_product','read_file','find_audit_rules','permission']) {
    registry.register({name,idempotent:false,timeoutMs:1000,description:'test',
      parameters:{type:'object',properties:{basis:{type:'string'},interpretations:{type:'array'},declarations:{type:'object'},metadata:{type:'object'},
        remove:{type:'array'},sources:{type:'object'},review_date:{type:'string'},use_default_date:{type:'boolean'},ref:{type:'string'}},additionalProperties:false},
      async execute(a) {
        entries++;
        if(name==='permission') throw new AuditError('denied','declined');
        if(name==='read_file') t.addSource(String(a.ref),'座舱图');
        else if(name==='find_audit_rules') t.candidates.add(String(a.ref));
        else t.update({...a,declarations:a.metadata??a.declarations} as Amendment);
        return {ok:true};
      },
    });
  }
  return {t,events,tracker,registry,entries:()=>entries,brief:()=>taskBrief(t,b,userLimits(''),new Set(),tracker,deliveryView(t,{current:()=>true,receipt:()=>false}))};
}
test('a failed value remains pending across unrelated reads, reordered arguments and different originating tools',async()=>{
  const {t,events,tracker,registry:r,entries}=session('荷载 18 千克，队名泉水。');
  const sources={payload_g:{source:t.messageRef,quote:'18 千克'}};
  const first=await r.dispatch('update_audit_task',{declarations:{payload_g:18},sources});
  assert.equal(first.ok,false);
  const bad=tracker.unresolved[0];
  assert.equal(bad.cause,'unit_mismatch');
  assert.equal(bad.field_path,'payload_g');
  assert.ok(bad.expected&&bad.signature&&bad.error_id&&bad.repair_options.length);
  await r.dispatch('read_file',{ref:randomUUID()});
  await r.dispatch('find_audit_rules',{ref:randomUUID()});
  assert.equal(tracker.unresolved[0].error_id,bad.error_id);
  const next=await r.dispatch('audit_uploaded_product',{sources,basis:'另一次描述',metadata:{club:'泉水',payload_g:18}});
  assert.equal(next.ok,false);
  assert.equal(tracker.unresolved[0].signature,bad.signature);
  assert.equal(tracker.unresolved[0].attempts,2);
  assert.ok(next.correction);
  const before=entries();
  const paused=await r.dispatch('update_audit_task',{declarations:{payload_g:18,club:'泉水'},sources});
  assert.equal(paused.paused,true);
  assert.equal(entries(),before);
  assert.equal(t.declared.length,0);
  const ok=await r.dispatch('audit_uploaded_product',{metadata:{payload_g:18000},sources});
  assert.equal(ok.ok,true);
  assert.equal(t.metadata.payload_g,18000);
  assert.equal(tracker.unresolved.length,0);
  for(const name of ['repair_attempted','loop_guard_triggered','repair_resolved','progress_detected'])
    assert.ok(events.some(e=>e.name===name),name);
});
test('independent invalid paths can be repaired separately, including after user correction',async()=>{
  const {t,tracker,registry:r}=session('出发点南池，审核日期2049-01-08。');
  const failed=await r.dispatch('audit_uploaded_product',{metadata:{dock:'南岸',guide:'许'},sources:{
    dock:{source:'message',quote:'南岸'},guide:{source:randomUUID(),quote:'许'}}});
  assert.equal(failed.ok,false);
  assert.deepEqual(tracker.unresolved.map(e=>e.field_path),['dock','guide']);
  await r.dispatch('update_audit_task',{declarations:{dock:'南池'}});
  assert.deepEqual(tracker.unresolved.map(e=>e.field_path),['guide']);
  t.addMessage('领队为许。',[]);
  tracker.changed();
  const fixed=await r.dispatch('update_audit_task',{declarations:{guide:'许'},sources:{guide:{source:t.messageRef,quote:'许'}}});
  assert.ok(fixed.ok);
  assert.deepEqual(t.metadata,{dock:'南池',guide:'许'});
  assert.equal(tracker.unresolved.length,0);
  await r.dispatch('update_audit_task',{review_date:'2044-08-05'});
  assert.equal(tracker.unresolved[0].field_path,'review_date');
  t.addMessage('改为审核日期 2051-03-05',[]);
  tracker.changed();
  assert.equal(tracker.unresolved.length,0);
});
test('a repeated two-tool read cycle surfaces remaining issues, while denial and timeouts stay outside the loop count',async()=>{
  const {t,tracker,registry:r,events,brief}=session('请核对。');
  const id=randomUUID();
  for(let n=0;n<3;n++){
    await r.dispatch('find_audit_rules',{ref:id});
    await r.dispatch('read_file',{ref:id});
  }
  assert.equal(brief().no_progress?.count,4);
  const guards=()=>events.filter(e=>e.name==='loop_guard_triggered').length;
  assert.equal(guards(),1);
  for(const code of ['denied','cancelled','model_http_503','agent_request_budget','tool_timeout']){
    for(let i=0;i<4;i++) tracker.after('io',{}, {ok:false,error_code:code},i);
  }
  assert.equal(tracker.unresolved.length,0);
  assert.equal(guards(),1);
  assert.equal(brief().no_progress?.count,4);
  t.candidates.add(randomUUID());
  await r.dispatch('find_audit_rules',{ref:id});
  assert.equal(brief().no_progress,undefined);
});
test('Pi schema errors reach the projected task, not the user transcript, and reordering fields cannot hide them',()=>{
  const {registry:r,brief,entries}=session('等候点北岸。');
  const error=r.rejectedByPi('update_audit_task',{declarations:'wrong'});
  assert.equal(error?.error_code,'invalid_tool_arguments');
  assert.equal(entries(),0);
  const b=new RunBudget({window:64000,output:4096,timeout:60000});
  const first:AgentMessage={role:'user',content:'等候点北岸。',timestamp:0};
  assert.deepEqual(projectTask([first],brief(),b,6,false),[first]);
  const last:AgentMessage={role:'toolResult',toolName:'read',isError:false,timestamp:0,toolCallId:randomUUID(),
    content:[{type:'text',text:'[{"n":1}]'}]};
  const rows=projectTask([first,last],brief(),b,5,false);
  assert.ok(JSON.stringify(rows).includes('type_mismatch'));
  assert.ok(JSON.stringify(rows).includes('declarations'));
  assert.equal(last.content[0].type==='text'&&last.content[0].text,'[{"n":1}]');
});
test('material discovery uses only the selected observation length and revokes prior scope after a restriction',()=>{
  const f={id:randomUUID(),name:randomUUID(),media_type:'application/pdf',pages:2,size:90};
  const t=new TaskContext(randomUUID(),'核对路线',[f]);
  const needle=randomUUID(),a=randomUUID(),b=randomUUID();
  for(const [id,page,token] of [[a,1,randomUUID()],[b,2,needle]] as const)
    t.observe(id,{observation:id,file:f.id,page,scope:id,summary:'首段'},'航行日志'.repeat(1589)+token);
  assert.equal(explorationContext(t,{}).fact_text,'');
  assert.equal(explorationContext(t,{use:['observations']}).fact_text,'首段');
  assert.ok(explorationContext(t,{fact_refs:[b],full_text:true}).fact_text.endsWith(needle));
  assert.ok(!JSON.stringify(t.snapshot()).includes(needle));
  assert.ok(!explorationContext(t,{use:['request'],full_text:true}).fact_text.includes(needle));
  assert.throws(()=>explorationContext(t,{fact_refs:[b],full_text:true},false),{code:'permission_denied'});
  t.restrictViews(false,1);
  assert.equal(t.resolveRefs([a])[0].text,'首段');
  assert.throws(()=>t.resolveRefs([b],true));
  t.restrictViews(true);
  assert.equal(t.observations.size,0);
  assert.throws(()=>t.resolveRefs([a],true));
});
test('review opportunity is restricted to unresolved, actionable formal requests',()=>{
  const state:CompletionState={intent:'audit',refused:false,changing:false,restricted:false,draft:false,
    issue:false,candidates:true,material:true,completed:false,clarification:'还有其他入口吗？',reconsider:true};
  assert.equal(reviewOpportunity(state),'open_evidence');
  for(const patch of [{intent:'preview'},{intent:'consult'},{reconsider:false},{restricted:true},
    {completed:true},{changing:true},{refused:true}] as const) assert.equal(reviewOpportunity({...state,...patch}),undefined);
});

test('an unrelated successful edit does not resolve a malformed declaration',async()=>{
  const {registry:r,tracker}=session('审核资料。');
  r.rejectedByPi('update_audit_task',{declarations:'bad'});
  await r.dispatch('update_audit_task',{});
  assert.equal(tracker.unresolved.length,1);
  await r.dispatch('update_audit_task',{declarations:{topic:'资料'}});
  assert.equal(tracker.unresolved.length,0);
});
test('all result forms and steering carry a current projection with no extra conversation turn',()=>{
  const {t,brief}=session('核验资料。');
  const budget=new RunBudget({window:64000,output:4096,timeout:60000});
  const initial:AgentMessage={role:'user',content:'核验资料。',timestamp:0};
  const text=(v:string)=>({type:'text' as const,text:v});
  const image={type:'image' as const,mimeType:'image/png',data:'AAAA'};
  for(const content of [[text('[]')],[text('[2,3]')],[text('说明文字')],[image],[text('{"ok":false}')],[text('已折叠')]]){
    const result:AgentMessage={role:'toolResult',content,toolCallId:randomUUID(),toolName:'inspect',timestamp:0,isError:true};
    const before=structuredClone(result);
    const projected=projectTask([initial,result],brief(),budget,5,false);
    assert.equal(projected.length,2);
    assert.deepEqual(result,before);
    assert.equal(projected[0],initial);
    assert.ok(JSON.stringify(projected[1]).includes(t.messageRef));
    assert.ok(JSON.stringify(projected[1]).includes(result.toolCallId));
    if(content[0].type==='image') assert.ok(JSON.stringify(projected[1]).includes('AAAA'));
  }
  t.addMessage('补充新要求。',[]);
  const steer:AgentMessage={...initial,content:'补充新要求。'};
  const updated=projectTask([initial,steer],brief(),budget,4,false);
  assert.equal(updated.length,2);
  assert.ok(JSON.stringify(updated[1]).includes(t.messageRef));
  assert.equal(steer.content,'补充新要求。');
});

test('source-only edits require typed values before handoff and cannot silently retain superseded facts',async()=>{
  for(const wrapper of ['metadata.','declarations.','']) {
    const field='room_'+randomUUID().slice(0,7);
    const {t,tracker,registry}=session('房间 西厅');
    t.update({declarations:{[field]:'西厅'}});
    const previous=t.declared[0].ref;
    t.addMessage('改为北厅，新层级为二层',[]);
    tracker.changed();
    const before=t.fingerprint();
    const fields={[wrapper+field]:{source:t.messageRef,quote:'北厅'},[wrapper+'building.floor']:{source:'message',quote:'二层'}};
    const result=await registry.dispatch('update_audit_task',{sources:fields,declarations:{stage:'北厅'}});
    assert.equal(result.ok,false);
    assert.deepEqual(tracker.missingValues().map(p=>[p.field_path,p.cause]),[[field,'declaration_missing'],['building.floor','declaration_missing']]);
    assert.equal(t.fingerprint(),before);
    assert.equal(t.metadata.stage,undefined);
    assert.equal(tracker.missingValues({metadata:{[field]:'北厅'}},'audit_uploaded_product').length,1);
    assert.equal((await registry.dispatch('update_audit_task',{declarations:{[field]:'南厅'}})).ok,false);
    assert.equal(tracker.missingValues().length,2);
    assert.equal((await registry.dispatch('update_audit_task',{sources:fields,declarations:{building:{floor:'二层'},[field]:'北厅'}})).ok,true);
    assert.equal(tracker.missingValues().length,0);
    assert.deepEqual(t.metadata,{building:{floor:'二层'},[field]:'北厅'});
    assert.equal(t.declared.find(f=>f.key===field)?.replaces,previous);
  }
});
test('intent sources may be verified independently and a spurious proposed field can be withdrawn',async()=>{
  const {t,registry,tracker}=session('只核对场地');
  const citation={source:'message',quote:'场地'};
  assert.equal((await registry.dispatch('update_audit_task',{sources:{goal:citation,requested_scope:citation}})).ok,true);
  assert.equal((await registry.dispatch('update_audit_task',{sources:{'metadata.goal':citation}})).ok,false);
  assert.equal(tracker.missingValues().length,1);
  assert.equal((await registry.dispatch('update_audit_task',{remove:['goal']})).ok,true);
  assert.equal(tracker.missingValues().length,0);
  assert.deepEqual(t.metadata,{});
});

test('an invalid citation does not hide a missing value, and an explicit date choice can close a date-only repair',async()=>{
  const {registry,tracker,t}=session('本次使用平台日期。');
  const src=(quote:string)=>({source:'message',quote});
  const bad=await registry.dispatch('update_audit_task',{sources:{review_date:src('无此引文')}});
  assert.equal(bad.ok,false);
  assert.equal(tracker.missingValues().length,1);
  assert.equal(tracker.missingValues({use_default_date:true}).length,0);
  assert.ok((await registry.dispatch('update_audit_task',{use_default_date:true})).ok);
  assert.equal(tracker.missingValues().length,0);
  assert.equal(t.snapshot().date_source,'平台日期');
  await registry.dispatch('update_audit_task',{sources:{review_date:src('平台日期')}});
  t.addMessage('审核日期为 2029-02-21',[]);
  tracker.changed();
  assert.equal(t.date,'2029-02-21');
  assert.equal(tracker.missingValues().length,0);
});
test('restoring a checkpoint preserves source spans, searchable observations and candidates but never a read grant',()=>{
  const id=randomUUID();
  const file={id:randomUUID(),name:'view.png',media_type:'image/png',size:123,pages:1};
  const t=new TaskContext(id,'北区', [file]);
  t.update({declarations:{region:'北区'}});
  t.observe('view',{file:file.id,observation:'view',page:1,summary:'标题'},'标题及其余字段');
  t.candidates.add('catalog-item');
  t.addMessage('更正为东区',[]);
  t.update({declarations:{region:'东区'}});
  t.candidates.add('new-item');
  const saved=JSON.parse(JSON.stringify(t.checkpoint()));
  const input=t.messages.join('\n\n');
  const restored=new TaskContext(id,input,[file]);
  restored.restore(saved);
  assert.equal(restored.fingerprint(),t.fingerprint());
  assert.deepEqual(restored.resolveRefs(['view'],true),t.resolveRefs(['view'],true));
  assert.deepEqual(restored.sourceDirectory(),t.sourceDirectory());
  assert.deepEqual(restored.metadata,{region:'东区'});
  assert.deepEqual([...restored.candidates],['new-item']);
  assert.equal(restored.selections.size,0);
  assert.ok(!('grants' in saved)&&!('read_grants' in saved));
  for(const other of [new TaskContext(id,input,[]),new TaskContext(id,input+'!', [file]),new TaskContext(randomUUID(),input,[file])])
    assert.throws(()=>other.restore(saved),{code:'revision_conflict'});
});

test('obsolete drafts expose no withdrawn observations when a new request or retirement invalidates their review',()=>{
  for(const amend of [true,false]){
    const file={id:randomUUID(),name:'view.png',media_type:'image/png',size:123,pages:1};
    const t=new TaskContext(randomUUID(),'请查阅材料',[file]);
    const id=randomUUID();
    t.drafts.set('single',{id,issue:'single',revision:1,rule:'archive',version:'1',examined:'withdrawn',questions:['withdrawn']});
    if(amend) t.addMessage('以新要求为准',[]);
    else t.stage({retire_files:[file.id]}).apply();
    const [old]=t.snapshot().drafts;
    assert.equal(old.id,id);
    assert.equal(old.current,false);
    assert.ok(!JSON.stringify(old).includes('withdrawn'));
  }
});

test('page observations bind to one live page; wrong or missing provenance is repairable without repeating dispatch',async()=>{
  const {t,tracker,registry,entries,events,brief}=session('请核对展馆分区。');
  const file={id:randomUUID(),name:'导览表',media_type:'application/pdf',size:86,pages:4};
  t.include(file);
  const [front,back,detail]=[1,4,1].map((page,i)=>{
    const id=randomUUID();
    t.observe(id,{observation:id,file:file.id,page,scope:'tile'+i,summary:'分区'});
    return id;
  });
  const row={key:'area',meaning:'区域名称',rationale:'名称栏',role:'other'};
  const update=(p:object)=>registry.dispatch('update_audit_task',{interpretations:[{...row,...p}]});
  const none=await update({file:file.id,page:1});
  assert.equal(none.error_code,'task_fact_invalid');
  assert.equal(tracker.unresolved[0].field_path,'interpretations.0.observation_refs');
  assert.deepEqual(tracker.unresolved[0].available_refs,[front,detail]);
  const bad={observation_refs:[front],page:4};
  await update(bad);
  assert.equal(tracker.unresolved.at(-1)?.field_path,'interpretations.0.page');
  assert.deepEqual(tracker.unresolved.at(-1)?.available_refs,['1']);
  assert.equal((await registry.dispatch('update_audit_task',{})).ok,true);
  assert.ok(tracker.unresolved.length);
  await update({...bad,rationale:'换种说法'});
  const count=entries();
  assert.equal((await update(bad)).paused,true);
  assert.equal(entries(),count);
  assert.equal((await update({observation_refs:[front,back]})).ok,false);
  assert.equal(t.readings.length,0);
  assert.equal((await update({observation_refs:[front,detail]})).ok,true);
  assert.equal(tracker.unresolved.length,0);
  assert.equal(t.readings[0].page,1);
  assert.equal(t.readings[0].file,file.id);
  assert.equal(t.declared.length,0);
  assert.ok(events.some(e=>e.name==='progress_detected'&&JSON.stringify(e.detail).includes('interpretation')));
  await update({observation_refs:[detail,front],meaning:'分区标题'});
  assert.equal(events.at(-1)?.name,'no_progress_detected');
  t.observe('fresh',{observation:'fresh',scope:'tile0',file:file.id,page:1});
  assert.equal(t.readings.length,0);
  assert.equal((await update({observation_refs:[front]})).ok,false);
  assert.equal(brief().problems?.[0]?.cause,'observation_missing');
  assert.equal((await update({observation_refs:['fresh']})).ok,true);
  assert.equal(tracker.unresolved.length,0);
  assert.throws(()=>t.update({retire_files:[file.id],interpretations:[{...row,observation_refs:['fresh']}]}));
  assert.equal(t.file(file.id).id,file.id);
});

test('withdrawn interpretations do not earn repair credit, validation of another field is independent',async()=>{
  for(const withdraw of [true,false]) {
    const {t,registry,tracker,events}=session('入口分区已标在图上');
    const file={id:randomUUID(),name:'分区',media_type:'image/png',size:97,pages:1};
    t.include(file);
    t.observe('visible',{observation:'visible',file:file.id,page:1,scope:'view'});
    const display={key:'area',meaning:'分区图',rationale:'正面',file:file.id};
    const edit=(items:object[])=>registry.dispatch('update_audit_task',{interpretations:items});
    assert.equal((await edit([display])).ok,false);
    const signature=tracker.unresolved[0].signature;
    const newRow={...display,observation_refs:['visible'],key:'poster'};
    assert.equal((await edit(withdraw?[]:[newRow])).ok,true);
    assert.equal(tracker.unresolved.length,0);
    const resolved=events.find(e=>e.name==='repair_resolved');
    assert.deepEqual((resolved?.detail as {signature:string}).signature,signature);
    assert.equal((resolved?.detail as {reason:string}).reason,'withdrawn');
  }
});

test('repair ownership | a different matter cannot erase an omitted value or a unit problem',()=>{
  const {tracker}=session('登记值随后提供');
  const report=(issue:string,cause:string)=>tracker.after('update_audit_task',{issue,sources:{tyre:{source:'message',quote:'样件'}}},
    {ok:false,error_code:'task_fact_invalid',issues:[{cause,field_path:'tyre',retryable:true,repair_options:[]}]},1);
  report('single','declaration_missing');
  const first=tracker.unresolved[0];
  report('second','declaration_missing');
  assert.equal(tracker.missingValues().length,2);
  tracker.after('update_audit_task',{issue:'second',remove:['tyre']},{ok:true},2);
  assert.equal(tracker.missingValues().length,1);
  report('single','unit_missing');
  assert.equal(tracker.unresolved[0].error_id,first.error_id);
  assert.equal(tracker.unresolved[0].attempts,2);
  tracker.after('update_audit_task',{issue:'single',declarations:{tyre:'24'}},{ok:true},3);
  assert.equal(tracker.unresolved.length,1);
  assert.equal(tracker.missingValues().length,1);
  tracker.after('update_audit_task',{remove:['tyre']},{ok:true},4);
  assert.equal(tracker.unresolved.length,0);
});

test('the same tool on another page does not close an unresolved read',()=>{
  const {tracker}=session('检查同一份多页材料');
  const read=(page:number,ok:boolean)=>tracker.after('read_chat_attachment',{id:'file',page,view:'image'},
    {ok,error_code:ok?undefined:'invalid_page'},page);
  read(1,false);read(2,true);
  assert.equal(tracker.unresolved.length,1);
  read(1,true);
  assert.equal(tracker.unresolved.length,0);
});

test('an observation used as a textual citation reports the correct source kind without transferring it',()=>{
  const f={id:randomUUID(),name:randomUUID(),media_type:'image/png',pages:1,size:456};
  const t=new TaskContext(randomUUID(),'请核对我附上的材料。',[f]);
  const id=randomUUID(),token=randomUUID();
  t.observe(id,{observation:id,file:f.id,page:1,scope:id,summary:token});
  const item={key:'标识',meaning:token,rationale:'见原图',file:f.id,page:1};
  const before=t.fingerprint();
  assert.throws(()=>t.update({interpretations:[{...item,citations:[{source:id,quote:token}]}]}),(e:unknown)=>{
    const issue=(e as {issues:{cause:string;field_path:string}[]}).issues[0];
    assert.equal(issue.cause,'observation_as_text');
    assert.equal(issue.field_path,'interpretations.0.citations.0');
    return true;
  });
  assert.equal(t.fingerprint(),before);
  assert.equal(t.readings.length,0);
  t.update({interpretations:[{...item,observation_refs:[id]}]});
  assert.deepEqual(t.readings[0].observation_refs,[id]);
  assert.deepEqual(t.metadata,{});
});
