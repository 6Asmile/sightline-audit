import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {userLimits} from '../src/chat-intent.ts';
import {deliveryView} from '../src/agent/review-decision.ts';
import {TaskContext} from '../src/agent/task-context.ts';
import {excerpts,selectedLine} from '../src/agent/output-contract.ts';
import {dateOperator} from '../src/react-operators.ts';
import {ContextPages} from '../src/agent/budget.ts';
import {ToolRegistry} from '../src/react-tool-registry.ts';
import {sha256} from '../src/protocol.ts';

test('delivery | a disputed preview cannot count as a saved result',()=>{
  const t=new TaskContext(randomUUID(),'评阅材料',[]);
  t.stage({intent:'preview'},'single').apply();
  t.drafts.set('single',{id:randomUUID(),current:true,disputed:true});
  const v=deliveryView(t,{receipt:()=>false,current:()=>true});
  assert.equal(v.completed,false);
  assert.equal(v.items[0].status,'needs_review');
  assert.equal(deliveryView(t,{receipt:()=>false,current:()=>false}).items[0].done,false);
});

test('access | per-operation consent and multi-digit page limits are restrictive only',()=>{
  const limits=userLimits('每次操作都需要我同意。只看第十七页，先别入账。');
  assert.equal(limits.confirm,true);
  assert.equal(limits.page,17);
  assert.equal(limits.noChanges,true);
  assert.equal(userLimits('原文：“每次操作都需要我同意”').confirm,false);
});

test('evidence | compact row references bind text and observation and support previous handles',()=>{
  const file={id:randomUUID(),name:'scan.png',size:16,media_type:'image/png'};
  const t=new TaskContext(randomUUID(),'材料',[file]);
  const ref=randomUUID(),text='项目：'+randomUUID();
  t.observe(ref,{file:file.id,page:1,view:'ocr',scope:'full',observation:ref},text);
  const handle=excerpts(ref,text).items[0].ref;
  assert.ok(handle.length<=20);
  assert.equal(selectedLine(t,handle)?.text,text);
  assert.equal(selectedLine(t,ref+'~'+sha256(text).slice(0,16)+'~0')?.text,text);
  assert.equal(selectedLine(t,excerpts(randomUUID(),text).items[0].ref),undefined);
  t.restrictViews(true);
  assert.equal(selectedLine(t,handle),undefined);
});

test('dates | failed parsing cannot disprove a relationship, explicit validity remains binary',()=>{
  const date='2032-02-29';
  for(const op of ['date_order','in_closed_interval','elapsed_days','cutoff_date_compare'])
    assert.equal(dateOperator(op,['?',date],date,{threshold:2,cutoff:date}).passed,null);
  assert.equal(dateOperator('valid_gregorian',['2031-02-29'],date,{}).passed,false);
  assert.equal(dateOperator('in_closed_interval',[date,date],date,{}).passed,true);
});

test('access | folded content requires a fresh decision before each expansion',async()=>{
  const pages=new ContextPages(),reg=new ToolRegistry(),text=randomUUID();
  pages.fold({type:'text',text});
  const ids:string[]=[];
  const reader=reg.pageReader(pages,async(id:string)=>{ids.push(id);return ids.length===2;});
  const read=(id:string)=>reader.execute(id,{ref:sha256('text:'+text).slice(0,24)},undefined,undefined,
    {} as Parameters<typeof reader.execute>[4]);
  assert.ok(!JSON.stringify((await read('first')).content).includes(text));
  assert.ok(JSON.stringify((await read('second')).content).includes(text));
  assert.deepEqual(ids,['first','second']);
});

test('evidence | line handles resolve text-file offsets, never turn OCR into a declaration',()=>{
  const file={id:randomUUID(),name:'memo.txt',size:20,media_type:'text/plain'};
  const t=new TaskContext(randomUUID(),'材料',[file]),key=file.id+':0',text=randomUUID();
  t.addSource(key,text);
  const line=excerpts(key,text).items[0].ref;
  assert.equal(selectedLine(t,line)?.source,key);
  assert.equal(selectedLine(t,line+'0'),undefined);
  t.update({retire_files:[file.id]});
  assert.equal(selectedLine(t,line),undefined);
});

test('edit | only the pending revision accepts a scoped correction, retain stays exclusive',async()=>{
  const {normalizeEdit}=await import('../src/agent/decision-tools.ts');
  const review_ref=randomUUID(),note=randomUUID();
  const input={review_ref,facts:[{key:'name',value:note,source:'message',quote:note}]};
  const edit=normalizeEdit(input,'preview',review_ref);
  assert.deepEqual(Object.keys(edit).sort(),['declarations','sources']);
  assert.throws(()=>normalizeEdit(input,'preview',randomUUID()),{code:'revision_conflict'});
  assert.throws(()=>normalizeEdit({...input,retain:'same'},'preview',review_ref),{code:'revision_conflict'});
});

test('delivery | supplement preserves preview restrictions per issue, grants never transfer',()=>{
  const t=new TaskContext(randomUUID(),'复核材料',[]),other=randomUUID();
  t.issues.push({id:other,title:other});
  t.stage({intent:'preview'},other).apply();
  t.stage({intent:'audit'},'single').apply();
  for(const {id} of t.issues)t.drafts.set(id,{id:randomUUID(),issue:id,current:true});
  t.addMessage('另附说明',[]);
  assert.equal(t.forIssue(other).intent,'preview');
  assert.equal(t.intent,undefined);
  for(const draft of t.drafts.values()) assert.equal(draft.current,false);
  t.addMessage('停止，禁止试审',[]);
  assert.equal(t.forIssue(other).intent,undefined);
});

test('transaction | supplement and operator decision roll back and replay together',
  {skip:process.env.AUDIT_RESILIENCE_ACCEPTANCE!=='1'},async()=>{
    const {Pool}=await import('pg');
    const {PgRuns}=await import('../src/store.ts');
    const {ChatStore}=await import('../src/chat-store.ts');
    const admin=new Pool(),schema='review_'+randomUUID().replaceAll('-','');
    await admin.query('CREATE SCHEMA '+schema);
    const settings={options:'-c search_path='+schema};
    const db=new Pool(settings),runs=new PgRuns(undefined,settings),chat=new ChatStore(settings);
    const runId=randomUUID(),owner=randomUUID(),key=randomUUID();
    try {
      await runs.runReviews(runId);
      await db.query("INSERT INTO audit_runs(run_id,audit_unit_id,rule_id,rule_version,state) VALUES ($1,$2,$3,$4,'completed')",[runId,key,key,key]);
      const review={runId,id:randomUUID(),reviewer:owner,reviewerName:owner,decision:'return_for_supplement' as const,note:key};
      const open:NonNullable<Parameters<typeof runs.recordRunReview>[1]>=client=>chat.openSupplierCase(owner,key,{
        unit:key,rule:key,version:key,artifact:key,ruleTitle:key,ruleText:key,material:key,page:1,role:'packaging',issue:'blurred',note:key,letter:key
      },client);
      await assert.rejects(runs.recordRunReview(review,async client=>{
        await open(client);
        throw new Error('interrupt');
      }),/interrupt/);
      assert.equal((await db.query('SELECT * FROM o2_supplier_cases')).rowCount,0);
      assert.equal((await db.query('SELECT * FROM o2_chat_sessions')).rowCount,0);
      const [a,b]=await Promise.all([runs.recordRunReview(review,open),runs.recordRunReview({...review,id:randomUUID()},open)]);
      assert.equal(a.id,b.id);
      assert.ok(a.supplier_case_id);
      assert.equal((await runs.runReviews(runId)).length,1);
      assert.equal((await db.query('SELECT * FROM o2_supplier_cases')).rowCount,1);
    } finally {
      await Promise.all([db.end(),chat.close(),runs.close()]);
      await admin.query('DROP SCHEMA '+schema+' CASCADE');
      await admin.end();
    }
  });

test('capacity | the model sees the same limits as the action after paying for this turn',async()=>{
  const {decisionWindow}=await import('../src/agent/decision-budget.ts');
  const {admission}=await import('../src/agent/budget-policy.ts');
  const {RunBudget}=await import('../src/agent/budget.ts');
  const meter=new RunBudget({timeout:90000,window:64000,output:4096,reserveReview:true,maxTurns:18,maxToolCalls:20,maxTokens:72000}).snapshot();
  const work={stable:false,pages:2,cached:0,uncovered:2,review:1,approval:true};
  const policy={review:2,confirmation:2};
  for(let n=2;n<=10;n++){
    const state=(remaining:number)=>({...meter,requests:{...meter.requests,remaining}});
    const planned=decisionWindow(state(n),{available:2,approval:true},new Set(),policy);
    assert.equal(planned.fresh_trial_and_review,!admission('audit',work,state(n-1),policy).error);
  }
});

test('access | an approval limited to a write does not gate discovery',async()=>{
  const {accessDecision,capabilities}=await import('../src/chat-intent.ts');
  const limits=userLimits('完成后，在写入前由我确认。');
  const decide=(tool:string)=>accessDecision(capabilities.get(tool),'employee','full',limits,'propose');
  assert.equal(decide('find_audit_rules'),'read');
  assert.equal(decide('commit_audit'),'confirm');
});

test('facts | a broken fragment identifies the precise field and keeps the task unchanged',()=>{
  const prompt=randomUUID(),t=new TaskContext(randomUUID(),prompt,[]);
  const before=t.checkpoint();
  assert.throws(()=>t.update({declarations:{name:prompt},sources:{name:{source:'message',quote:prompt,
    fragments:[{source:'message',quote:randomUUID()}]}}}), (error:any)=>
    !!error.issues?.some((i:any)=>i.field_path==='name.fragments.0'));
  assert.deepEqual(t.checkpoint(),before);
});

test('material selection binds a live observation to one page and never picks a page or role on behalf of the caller',()=>{
  const file={id:randomUUID(),name:'sample.pdf',media_type:'application/pdf',pages:4,size:64};
  const id=randomUUID(),role='certificate_pages';
  const t=new TaskContext(randomUUID(),randomUUID(),[file]);
  t.observe(id,{file:file.id,observation:id,page:3,view:'image'});
  assert.deepEqual(t.auditPages([{id,role}]),[{id:file.id,role,page:3}]);
  assert.deepEqual(t.auditPages([{id:file.id,role}]),[{id:file.id,role,page:undefined}]);
  assert.throws(()=>t.auditPages([]),{code:'chat_file_missing'});
  assert.throws(()=>t.auditPages([{id,role,page:1}]),{code:'task_fact_invalid'});
  t.restrictViews(false,1);
  assert.throws(()=>t.auditPages([{id,role}]),{code:'chat_file_missing'});
});
