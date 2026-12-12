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
      parameters:{type:'object',properties:{basis:{type:'string'},declarations:{type:'object'},metadata:{type:'object'},
        remove:{type:'array'},sources:{type:'object'},review_date:{type:'string'},ref:{type:'string'}},additionalProperties:false},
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
  return {t,events,tracker,registry,entries:()=>entries,brief:()=>taskBrief(t,b,userLimits(''),new Set(),()=>true,tracker)};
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
