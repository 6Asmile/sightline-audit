import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {DraftFeedback} from '../src/agent/draft-feedback.ts';
import {RunBudget} from '../src/agent/budget.ts';
import {RequestPool} from '../src/agent/request-meter.ts';
import {call,returns,reviewThenCommit,startLab,type Packet} from './decision-gateway.ts';

const live={skip:process.env.AUDIT_AGENT_ACCEPTANCE!=='1',timeout:60000};
const lookup=()=>call('find_audit_rules',{query:'',full:true});
const last=(p:Packet)=>returns(p).at(-1)!;
const read=(p:Packet)=>returns(p).flatMap(v=>v.matches??[])[0];

test('user updates never reset spent calls, model requests, clock or the hard limit',()=>{
  const b=new RunBudget({window:64000,output:4000,timeout:60000,maxToolCalls:9,maxTurns:3,pool:new RequestPool(7,7)});
  b.turns=3;b.calls=4;
  const before=b.snapshot(),end=b.end;
  b.acceptUpdate(6);
  b.acceptUpdate(6);
  assert.equal(b.snapshot().remaining_turns,3);
  assert.equal(b.end,end);
  assert.equal(b.snapshot().remaining_calls,before.remaining_calls);
  assert.deepEqual(b.snapshot().requests,before.requests);
  b.turns=6;
  b.acceptUpdate(6);
  assert.equal(b.snapshot().remaining_turns,0);
});

test('Pi keeps a queued update at the initial boundary and registers only the reviewed draft',live,async t=>{
  const pool=new RequestPool(24,24);
  const lab=await startLab('sliding',{pool,standardLimits:true,initialTurns:3});
  t.after(lab.close);
  const c=await lab.open();
  const update='回复请使用短句。'+randomUUID();
  c.script.actions.push(lookup,p=>call('audit_uploaded_product',{ref:read(p).ref,
    intent:'audit',files:[{id:c.files.ticket,role:'package_photos'}]}),
    ()=>call('update_audit_task',{wait_for_user:true}));
  const {id}=await c.send('核对所附凭证并登记，登记前暂停。');
  await c.wait(true);
  const [saved]=await c.records(id);
  assert.ok(saved&&!saved.run_id);
  const prior=c.script.specialist.length;
  c.script.actions.push(p=>{
    assert.ok(JSON.stringify(p.input).includes(update));
    return call('inspect_audit_draft',{});
  },p=>{
    const row=last(p)[0];
    assert.equal(row.draft_id,saved.id);
    assert.ok(row.review_ref&&row.pending_messages.length===1);
    return reviewThenCommit({draft_id:row.draft_id,review_ref:row.review_ref,retain:'只改变回复形式。'});
  },()=> '完成。');
  await lab.api(c.path+'/steer',{target:id,turn_id:randomUUID(),files:[],prompt:update});
  const turn=await c.wait(),rows=await c.records(id);
  assert.equal(turn.state,'completed',turn.error);
  assert.equal(rows.length,1);
  assert.equal(rows[0].run_id,saved.id);
  assert.equal(rows[0].aligned,true);
  assert.equal(c.script.specialist.length,prior);
  const receipt=turn.steps.filter((s:Packet)=>s.kind==='user_update_delivered');
  assert.equal(receipt.length,1);
  assert.equal(JSON.parse(receipt[0].detail).revision,2);
  assert.ok(!receipt[0].detail.includes(update));
  assert.equal((await lab.ledger(id)).audit_receipts.length,1);
  assert.equal(c.script.packets.length,pool.total);
});

test('a stale message, tool echo or guessed revision cannot confirm an update',()=>{
  const events:string[]=[],feedback=new DraftFeedback(kind=>events.push(kind));
  const text=randomUUID(),ref=randomUUID();
  feedback.expectUpdate(3,ref,text);
  const wire=(role:string,revision:number,key:string,body=text)=>JSON.stringify({input:[{role,content:[
    {type:'input_text',text:body},{type:'input_text',text:JSON.stringify({task_state:{revision,current_message:key}})}
  ]}]});
  for(const body of [wire('tool',3,ref),wire('assistant',3,ref),wire('user',2,ref),wire('user',3,randomUUID()),wire('user',3,ref,randomUUID())])
    feedback.sent(body);
  assert.deepEqual(events,[]);
  feedback.sent(wire('user',3,ref));
  feedback.sent(wire('user',3,ref));
  assert.deepEqual(events,['user_update_delivered']);
});

test('a changed declaration at the soft limit invalidates the old draft and binds the sole receipt to its revision',live,async t=>{
  const lab=await startLab('sliding',{standardLimits:true,initialTurns:3});
  t.after(lab.close);
  const c=await lab.open(),key='length_'+randomUUID().slice(0,5)+'_mm';
  const first=100+Number.parseInt(randomUUID().slice(0,3),16);
  const revise=(value:number)=>(p:Packet)=>call('audit_uploaded_product',{
    ref:last(p).matches.find((r:Packet)=>r.title===lab.rules.seat.title).ref,intent:'audit',
    metadata:{[key]:value},sources:{[key]:{source:'message',quote:value+' mm'}},
    files:[{id:c.files.ticket,role:'package_photos'}]});
  c.script.actions.push(lookup,revise(first),()=>call('update_audit_task',{wait_for_user:true}));
  const {id}=await c.send('审核通行牌并保存结论，先等我确认。'+key+' = '+first+' mm');
  await c.wait(true);
  const [old]=await c.records(id);
  assert.ok(old&&!old.committed);
  const prompt='更新后登记。'+key+' = '+(first+3)+' mm';
  c.script.actions.push(p=>{
    assert.ok(JSON.stringify(p.input).includes(prompt));
    return call('commit_audit',{draft_id:old.id});
  },p=>{
    assert.ok(last(p).error_code);
    return lookup();
  },revise(first+3),p=>{
    assert.ok(last(p).draft_id&&last(p).draft_id!==old.id,JSON.stringify(last(p)).slice(0,240));
    return call('commit_audit',{draft_id:last(p).draft_id});
  },()=>'完成。');
  await lab.api(c.path+'/steer',{target:id,turn_id:randomUUID(),files:[],prompt});
  const turn=await c.wait(),rows=await c.records(id);
  assert.equal(turn.state,'completed',turn.error);
  assert.equal(rows.length,2);
  assert.equal(rows[0].run_id,null);
  assert.deepEqual(rows[0].result,old.result);
  assert.equal(rows[1].aligned,true);
  assert.equal(rows[1].chat_task.task.metadata[key],first+3);
  assert.equal((await lab.ledger(id)).audit_receipts.length,1);
});

test('rewriting a plan never grants permission or buys repeated decision retries',live,async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open('manual');
  const plan=()=>call('update_audit_task',{intent:'preview',confirm_each:true,plan:[randomUUID()]});
  c.script.actions.push(()=>'先确认。',plan,()=>'等候确认。',plan,()=>'仍在等待。');
  const {id}=await c.send('核对上传材料并保留草稿，逐项确认。');
  const turn=await c.wait();
  assert.equal(c.script.main.length,5);
  assert.equal(turn.steps.filter((s:Packet)=>s.kind==='completion_check').length,2);
  assert.equal(turn.steps.filter((s:Packet)=>s.kind==='approval_wait').length,0);
  assert.equal((await c.records(id)).length,0);
});

test('a planning reply may still request an operation, never grants one or loops on refusal',live,async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open('manual');
  c.script.actions.push(()=>'先等待授权。',p=>{
    assert.equal(p.tool_choice,'required');
    return call('update_audit_task',{intent:'preview',confirm_each:true,plan:[randomUUID()]});
  },()=>'准备好了。',p=>{
    assert.equal(p.tool_choice,'required');
    return call('read_chat_attachment',{id:c.files.ticket,view:'image'});
  },()=>'停止。');
  const {id}=await c.send('按步骤核对凭证并留一份草稿，每一步请我确认。');
  const [card]=(await c.wait(true)).approvals;
  assert.equal(card.tool,'read_chat_attachment');
  await lab.api(c.path+'/approval',{id:card.id,allow:false});
  const turn=await c.wait();
  assert.deepEqual(c.script.decisions,['update_audit_task','read_chat_attachment']);
  assert.ok(!turn.steps.some((s:Packet)=>s.kind==='material_view'));
  assert.equal((await c.records(id)).length,0);
});

test('wire schema hides the legacy version assertion while mismatches remain enforceable',live,async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open();
  const selection=(p:Packet)=>({ref:read(p).ref,intent:'preview',files:[{id:c.files.ticket,role:'package_photos'}]});
  c.script.actions.push(lookup,p=>{
    const tool=p.tools.find((x:Packet)=>x.name==='audit_uploaded_product');
    assert.ok(tool.parameters.properties.ref);
    assert.ok(!Object.hasOwn(tool.parameters.properties,'artifact'));
    return call('audit_uploaded_product',{...selection(p),artifact:randomUUID()});
  },p=>{
    const problem=last(p).issues[0];
    assert.equal(problem.cause,'rule_binding_mismatch');
    assert.equal(problem.field_path,'artifact');
    assert.deepEqual(problem.available_refs,[read(p).ref]);
    return call('audit_uploaded_product',selection(p));
  },p=>{
    assert.ok(last(p).draft_id);
    assert.ok(!last(p).task_state?.problems?.some((i:Packet)=>i.cause==='rule_binding_mismatch'));
    return '完成。';
  });
  const {id}=await c.send('核对附件，只保存草稿。');
  const turn=await c.wait();
  assert.equal(turn.state,'completed',turn.error);
  const rows=await c.records(id);
  assert.equal(rows.length,1);
  assert.equal(rows[0].run_id,null);
  assert.equal(rows[0].saved.artifact,read(c.script.main[1]).artifact);
});

test('manual decision resumes after a new task error and a plain reply, never approving text',live,async t=>{
  const lab=await startLab();t.after(lab.close);
  const c=await lab.open('manual');
  const key='x_'+randomUUID().slice(0,6),word=randomUUID();
  c.script.actions.push(()=>'准备检查。',()=>call('update_audit_task',{sources:{[key]:{source:'message',quote:word}}}),
    ()=>'需要确认。',p=>{
      assert.equal(p.tool_choice,'required');
      return call('read_chat_attachment',{id:c.files.ticket,view:'image'});
    },()=>'结束。');
  const {id}=await c.send('请看附件，逐项征得许可。'+word);
  const [card]=(await c.wait(true)).approvals;
  assert.equal(card.tool,'read_chat_attachment');
  assert.equal((await lab.approvals(id)).length,1);
  await lab.api(c.path+'/approval',{id:card.id,allow:false});
  const final=await c.wait();
  assert.ok(!final.steps.some((s:Packet)=>s.kind==='material_view'));
  assert.equal((await lab.approvals(id))[0].state,'skipped');
  assert.equal((await c.records(id)).length,0);
});

test('manual open operation remains pending in the final ledger when text exhausts reconsideration',live,async t=>{
  const lab=await startLab();t.after(lab.close);
  const c=await lab.open('manual');
  c.script.actions.push(()=>'请先授权。',()=>'等候。',()=>'等候。');
  const {id}=await c.send(randomUUID()+' 逐项确认后核验附件。');
  const result=await c.wait();
  const end=JSON.parse(result.steps.findLast((s:Packet)=>s.kind==='task_ended').detail);
  assert.deepEqual(end.pending_issues,['single']);
  assert.equal((await lab.approvals(id)).length,0);
  assert.ok(c.script.main.length<=3);
});

test('atomic field entries and conflicting retention point to the exact edit rather than stale data',live,async t=>{
  const lab=await startLab();t.after(lab.close);
  const c=await lab.open(),value=randomUUID(),key='x'+randomUUID().slice(0,6);
  c.script.actions.push(()=>call('update_audit_task',{facts:[{key,value,source:'message',quote:value}]}),p=>{
    assert.ok(last(p).declarations?.some((d:Packet)=>d.key===key&&d.value===value));
    return call('update_audit_task',{retain:'依据不变',review_ref:randomUUID(),goal:randomUUID()});
  },p=>{
    assert.equal(last(p).issues[0].cause,'incompatible_edit');
    assert.equal(last(p).issues[0].field_path,'goal');
    return '结束。';
  });
  await c.send('核对申报 '+key+' '+value);
  await c.wait();
  assert.equal(c.script.main.length,3);
});

test('manual approval is one real operation across SSE disconnect and a duplicate decision',live,async t=>{
  const lab=await startLab();t.after(lab.close);
  const c=await lab.open('manual');
  c.script.actions.push(()=>call('read_chat_attachment',{id:c.files.ticket,view:'info'}),
    ()=>call('read_chat_attachment',{id:c.files.ticket,view:'image'}),()=>'已处理。');
  const {id}=await c.send(randomUUID()+' 逐步核对。');
  const [card]=(await c.wait(true)).approvals;
  for(let i=0;i<2;i++){
    const stream=await fetch(lab.url+c.path+'/stream',{headers:{cookie:lab.cookie},signal:AbortSignal.timeout(4500)});
    assert.equal(stream.status,200);
    const reader=stream.body!.getReader();
    let data='';
    try{
      while(!data.includes('\n\n')){
        const chunk=await reader.read();
        if(chunk.done) break;
        data+=new TextDecoder().decode(chunk.value);
      }
      assert.ok(data.includes('snapshot')&&data.includes(card.id));
    }finally{await reader.cancel();}
  }
  await lab.api(c.path+'/approval',{id:card.id,allow:true});
  const [second]=(await c.wait(true)).approvals;
  assert.notEqual(second.id,card.id);
  await fetch(lab.url+c.path+'/approval',{method:'POST',headers:{cookie:lab.cookie,'content-type':'application/json'},
    body:JSON.stringify({id:card.id,allow:true})});
  assert.equal((await c.wait(true)).approvals[0].id,second.id);
  await lab.api(c.path+'/approval',{id:second.id,allow:false});
  await c.wait();
  assert.deepEqual((await lab.approvals(id)).map(a=>a.state),['allowed','skipped']);
  assert.equal((await c.records(id)).length,0);
});

test('new input envelope never silently applies partial values or accepts a control field as a fact',live,async t=>{
  const lab=await startLab();t.after(lab.close);
  const c=await lab.open(),word=randomUUID(),key='v'+randomUUID().slice(0,7);
  const fact={key,value:word,source:'message',quote:word};
  c.script.actions.push(()=>call('update_audit_task',{facts:[fact,{...fact,key:'authorization'}]}),
    p=>{assert.equal(last(p).ok,false);return call('update_audit_task',{references:true});},
    p=>{assert.ok(!last(p).declarations?.some((r:Packet)=>r.key===key));return call('update_audit_task',{facts:[fact,fact]});},
    p=>{assert.equal(last(p).issues[0].field_path,'facts.1.key');return call('update_audit_task',{facts:[fact]});},
    p=>{assert.ok(last(p).declarations.some((r:Packet)=>r.key===key&&r.value===word));return '结束。';});
  await c.send('登记内容核对 '+word);
  await c.wait();
  assert.equal(c.script.main.length,5);
});

test('preview amendment preserves a readable comparison, regenerates only a draft and never registers',live,async t=>{
  const lab=await startLab('sliding',{standardLimits:true});t.after(lab.close);
  const c=await lab.open(),key='span_'+randomUUID().slice(0,5)+'_mm',value=Number.parseInt(randomUUID().slice(0,3),16)+20;
  const draft=(n:number)=>(p:Packet)=>call('audit_uploaded_product',{
    ref:last(p).matches.find((r:Packet)=>r.title===lab.rules.seat.title).ref,intent:'preview',
    metadata:{[key]:n},sources:{[key]:{source:'message',quote:n+' mm'}},files:[{id:c.files.ticket,role:'package_photos'}]});
  c.script.actions.push(lookup,draft(value),()=>call('update_audit_task',{wait_for_user:true}));
  const {id}=await c.send('核对通行牌，只要草稿，先等我确认。'+key+' = '+value+' mm');
  await c.wait(true);
  const [first]=await c.records(id);
  assert.ok(first&&!first.run_id);
  let inspected:Packet|undefined;
  const prompt='改成 '+key+' = '+(value+9)+' mm，请修订草稿，仍不登记。';
  c.script.actions.push(()=>call('inspect_audit_draft',{}),p=>{
    inspected=last(p)[0];return lookup();
  },draft(value+9),()=>'已更新。');
  await lab.api(c.path+'/steer',{target:id,turn_id:randomUUID(),files:[],prompt});
  const turn=await c.wait(),rows=await c.records(id);
  assert.equal(inspected?.current,false);
  assert.equal(inspected?.metadata?.[key],value);
  assert.ok(inspected?.evidence?.length);
  assert.equal(turn.state,'completed',turn.error);
  assert.equal(rows.length,2);
  assert.equal(rows[1].saved.task.metadata[key],value+9);
  assert.ok(rows.every((r:Packet)=>!r.run_id));
  assert.equal((await lab.ledger(id)).audit_receipts.length,0);
});

test('confirming the same mode twice is not another operation or a new task edit',live,async t=>{
  const lab=await startLab();t.after(lab.close);
  const c=await lab.open('manual');
  let result:Packet|undefined;
  c.script.actions.push(()=>call('update_audit_task',{confirm_each:true}),p=>{
    result=last(p);return call('read_chat_attachment',{id:c.files.ticket,view:'image',intent:'preview'});
  },()=>'不再继续。');
  const {id}=await c.send('请逐项确认，再看材料。');
  const [card]=(await c.wait(true)).approvals;
  await lab.api(c.path+'/approval',{id:card.id,allow:false});
  const end=await c.wait();
  assert.equal(result?.state,'unchanged');
  assert.ok(!end.steps.some((s:Packet)=>s.kind==='task_update'));
  assert.equal((await lab.approvals(id)).length,1);
});

test('a presentation-only follow-up can retain a preview without registering it',live,async t=>{
  const lab=await startLab('sliding',{standardLimits:true});
  t.after(lab.close);
  const c=await lab.open();
  c.script.actions.push(lookup,p=>call('audit_uploaded_product',{ref:read(p).ref,
    intent:'preview',files:[{id:c.files.ticket,role:'package_photos'}]}),
    ()=>call('update_audit_task',{wait_for_user:true}));
  const {id}=await c.send('核对通行牌，只要草稿，先等我确认。');
  await c.wait(true);
  const [first]=await c.records(id);
  assert.ok(first&&!first.run_id);
  const prior=c.script.specialist.length;
  c.script.actions.push(()=>call('inspect_audit_draft',{}),p=>{
    const row=last(p)[0];
    assert.equal(row.draft_id,first.id);
    assert.ok(row.review_ref);
    return call('update_audit_task',{retain:'只变更展示形式。',review_ref:row.review_ref});
  },()=>'完成。');
  await lab.api(c.path+'/steer',{target:id,turn_id:randomUUID(),files:[],prompt:'答复请用短句。'});
  const turn=await c.wait(),rows=await c.records(id);
  assert.equal(turn.state,'completed',turn.error);
  assert.equal(rows.length,1);
  assert.equal(rows[0].id,first.id);
  assert.ok(first.result.prediction);
  assert.deepEqual(rows[0].result.prediction,first.result.prediction);
  assert.ok(turn.steps.some((s:Packet)=>s.kind==='draft_revalidated'));
  assert.equal(c.script.specialist.length,prior);
  assert.equal((await lab.ledger(id)).audit_receipts.length,0);
});

test('an approved exploratory image read leaves Pi one goal review, without granting the next operation',live,async t=>{
  const lab=await startLab();t.after(lab.close);
  const c=await lab.open('manual');
  const goal='把核对结果整理为一份草案';
  c.script.actions.push(()=>call('read_chat_attachment',{id:c.files.ticket,view:'image',intent:'consult'}),
    ()=>'我看完了。',()=>call('update_audit_task',{intent:'preview',intent_basis:{source:'message',quote:goal,reason:'核对请求中的交付物'}}),
    lookup,()=>'已停止。');
  const {id}=await c.send(goal+'，各项操作都由我确认。');
  const [first]=(await c.wait(true)).approvals;
  await lab.api(c.path+'/approval',{id:first.id,allow:true});
  const [second]=(await c.wait(true)).approvals;
  assert.equal(second?.tool,'find_audit_rules');
  assert.notEqual(second.id,first.id);
  await lab.api(c.path+'/approval',{id:second.id,allow:false});
  const turn=await c.wait();
  assert.equal(turn.steps.filter((s:Packet)=>s.kind==='completion_check'&&s.detail==='review_goal').length,1);
  assert.deepEqual((await lab.approvals(id)).map(a=>a.state),['allowed','skipped']);
  assert.equal((await c.records(id)).length,0);
});
