import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {randomInt,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import test from 'node:test';
import {RequestPool} from '../src/agent/request-meter.ts';
import {Script,startLab,call,returns,hasTool,parsed,texts,type Chat,type Packet,type Answer} from './decision-gateway.ts';

const active=process.env.AUDIT_AGENT_ACCEPTANCE==='1';
const last=(p:Packet)=>returns(p).at(-1)!;
const detail=(turn:Packet,name:string)=>turn.steps.filter((e:Packet)=>e.kind===name).map((e:Packet)=>parsed(e.detail));
const lookup=()=>call('find_audit_rules',{query:'',full:true});
const hit=(p:Packet,title:string)=>{
  const row=returns(p).flatMap(a=>a.matches??[]).findLast(a=>a.title===title);
  assert.ok(row?.ref);
  return row;
};
const commit=(p:Packet)=>{
  const draft=last(p);
  assert.ok(draft.draft_id&&draft.review);
  return call('commit_audit',{draft_id:draft.draft_id});
};
const task='请核验入场凭证中的座席分区并保存结论。';
const message='撤回本次授权。';
async function output(name:string,value:unknown){
  if(process.env.STAGE_TEST_OUTPUT) await writeFile(join(process.env.STAGE_TEST_OUTPUT,'edge-'+name+'.json'),JSON.stringify(value));
}

class Reader extends Script{
  override respond(p:Packet):Answer{
    if(p.stream!==true&&!hasTool(p,'submit_verdict')&&!hasTool(p,'find_audit_rules')){
      this.packets.push(p);
      assert.ok(JSON.stringify(p.input).includes('input_image'));
      return JSON.stringify({lines:[{text:'GATE A',bbox_2d:[50,245,449,560]},{text:'ZONE D',bbox_2d:[452,245,906,560]}]});
    }
    return super.respond(p);
  }
}
test('Pi governance | scope, denial, partial information and verified effects',{skip:!active,timeout:130000},async t=>{
  let block:(()=>Promise<void>)|undefined;
  const lab=await startLab('sliding',{standardLimits:true,script:rules=>new Reader(rules),
    beforeReply:driver=>driver.specialist.length&&driver.decisions.at(-1)==='audit_uploaded_product'?block?.():undefined});
  t.after(lab.close);
  const draft=(c:Chat,title=lab.rules.seat.title,details:Packet={})=>(p:Packet)=>
    call('audit_uploaded_product',{intent:'audit',ref:hit(p,title).ref,files:[{id:c.files.ticket,role:'package_photos'}],...details});
  const steer=(c:Chat,id:string,prompt:string)=>lab.api(c.path+'/steer',{target:id,turn_id:randomUUID(),files:[],prompt});
  const save=async(c:Chat,kind:string,count:number)=>{
    const result=await c.wait();
    const rows=await c.records(result.id),receipt=await lab.ledger(result.id);
    assert.equal(receipt.audit_receipts.length,count);
    assert.equal(rows.filter(row=>row.run_id).length,count);
    assert.equal(detail(result,'audit_result').length,count);
    assert.equal(detail(result,'request_meter').filter((e:Packet)=>e.phase==='sent').length,c.script.packets.length);
    await output(kind,{result,rows,receipt,decisions:c.script.decisions,requests:c.script.packets.length});
    return {result,rows};
  };
  await t.test('a supplier action without an actual case returns an object requirement, not a new case',async()=>{
    const c=await lab.open();
    c.script.actions.push(()=>call('register_supplier_receipt',{file:c.files.ticket}),p=>{
      assert.equal(last(p).issues[0].cause,'case_unavailable');
      return lookup();
    },draft(c),commit);
    await c.send(task);
    const {result}=await save(c,'object',1);
    assert.equal(detail(result,'supplier_case').length,0);
    assert.equal((await lab.api('/api/chat/supplier')).length,0);
  });
  for(const stage of ['specialist','approval']) await t.test('live withdrawal during '+stage,async()=>{
    const c=await lab.open(stage==='approval'?'llm':'full');
    let release!:()=>void,entered!:()=>void;
    const ready=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);
    if(stage==='specialist') block=async()=>{entered();await gate;};
    c.script.actions.push(lookup,draft(c));
    if(stage==='approval') c.script.actions.push(commit);
    c.script.actions.push(p=>{
      assert.ok(JSON.stringify(p.input).includes(message));return '停止办理。';
    });
    const {id}=await c.send(task);
    if(stage==='approval'){
      const request=(await c.wait(true)).approvals[0];
      assert.equal(request.tool,'audit_uploaded_product');
      await lab.api(c.path+'/approval',{id:request.id,allow:true});
      const commit=(await c.wait(true)).approvals[0];
      assert.equal(commit.tool,'commit_audit');
      await steer(c,id,message);
      const old=await fetch(lab.url+c.path+'/approval',{method:'POST',headers:{cookie:lab.cookie,'content-type':'application/json'},
        body:JSON.stringify({id:commit.id,allow:true})});
      assert.equal(old.ok,false);
    }else{
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{
        await Promise.race([ready,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('specialist never ran')),9000);})]);
        await steer(c,id,message);
      }finally{block=undefined;clearTimeout(timer);release();}
    }
    const {result,rows}=await save(c,stage,0);
    assert.equal(rows.length,Number(stage==='approval'));
    assert.equal(detail(result,'user_update').length,1);
    assert.equal(detail(result,'user_update')[0].limits.noChanges,true);
    assert.equal(detail(result,'specialist_started').length,1);
    assert.ok(c.script.main.some(p=>JSON.stringify(p.input).includes(message)));
  });
  await t.test('a changed amount in the original unit cannot be acknowledged as mere presentation',async()=>{
    const c=await lab.open(),n=randomInt(200,900),key='report'+randomUUID().slice(-6)+'_mm';
    let original='';
    c.script.actions.push(lookup,draft(c,lab.rules.seat.title,{metadata:{[key]:n},sources:{[key]:{source:'message',quote:n+' mm'}}}),p=>{
      original=last(p).draft_id;assert.ok(original);
      return call('update_audit_task',{wait_for_user:true});
    });
    const {id}=await c.send(task+' '+key+' = '+n+' mm');
    await c.wait(true);
    const update=key+' = '+(n+1)+' mm';
    c.script.actions.push(p=>{
      const state=p.input.flatMap((r:Packet)=>texts(r.content??r.output).map(parsed)).filter(Boolean)
        .findLast((r:Packet)=>!!r.task_state).task_state;
      assert.ok(JSON.stringify(p.input).includes(update));
      return call('update_audit_task',{review_ref:state.current_message,retain:'我认为无关。'});
    },()=> '需按更正后的数据复核。');
    await steer(c,id,update);
    const {result,rows}=await save(c,'changed',0);
    assert.equal(detail(result,'user_update').length,1);
    assert.equal(rows.length,1);
    assert.equal(rows[0].id,original);
    assert.equal(detail(result,'draft_revalidated').length,0);
  });

  await t.test('actual new observation and the original draft expose an uncovered goal before a rule change',async()=>{
    const c=await lab.open();
    let previous:string|undefined;
    c.script.actions.push(lookup,draft(c,lab.rules.passage.title),p=>{
      previous=last(p).draft_id;
      assert.ok(last(p).review.questions.length);
      return call('read_chat_attachment',{id:c.files.ticket,view:'ocr'});
    },p=>{
      const read=last(p);
      assert.ok(read.observation&&JSON.stringify(read.ocr).includes('ZONE'));
      return call('find_audit_rules',{query:'',fact_refs:[read.observation],compare:
        [lab.rules.seat,lab.rules.passage].map(r=>hit(p,r.title).ref),full:true});
    },p=>{
      const view=last(p);
      assert.equal(view.comparison.length,2);
      const observed=returns(p).find(r=>r.observation&&r.ocr);
      assert.ok(observed);
      return draft(c,lab.rules.seat.title,{basis:'新增的区域标记解释了原稿没有核实的席区，与原始要求一致。',
        clauses:[1],supporting:[observed.observation],alternatives:[{ref:hit(p,lab.rules.passage.title).ref,difference:'只覆盖入口'}]})(p);
    },commit);
    await c.send(task);
    const {result,rows}=await save(c,'discovery',1);
    assert.equal(rows.length,2);
    assert.equal(rows[0].id,previous);
    assert.equal(rows[1].saved.review.previous.id,previous);
    assert.equal(detail(result,'user_update').length,0);
    assert.equal(detail(result,'rule_change')[0].trigger,'same_request');
    assert.equal(detail(result,'rule_change')[0].compared,true);
    assert.equal(detail(result,'rule_change')[0].supporting.length,1);
    assert.equal(rows[1].saved.task.rule_id,lab.rules.seat.rule_id);
  });
  await t.test('explicit one-line answer with a corrected scope is the only output in the stream',async()=>{
    const c=await lab.open();
    const prompt='只给我入场凭证页下方座席区域的原文一行。';
    const exact='ZONE D';
    c.script.actions.push(()=>call('read_chat_attachment',{id:c.files.ticket,view:'ocr',intent:'consult',
      output:'verbatim',requirement:{quote:prompt,source:'message',selection:'excerpt',lines:1,page:1}}),p=>{
      assert.ok(JSON.stringify(last(p).ocr).includes(exact));
      return 'GATE A\nZONE D';
    },p=>{
      assert.ok(JSON.stringify(p.input).includes('摘录'));
      const row=returns(p).find(r=>r.ocr&&r.observation)!;
      return call('update_audit_task',{output:{format:'verbatim',parts:[{ref:row.observation,quote:exact}]}});
    },()=>exact);
    const {id}=await c.send(prompt);
    const feed=await fetch(lab.url+c.path+'/stream',{headers:{cookie:lab.cookie},signal:AbortSignal.timeout(10000)});
    const {result}=await save(c,'excerpt',0);
    assert.equal(result.id,id);assert.equal(result.answer,exact);
    const stream=await feed.text();
    for(const match of stream.matchAll(/event:\s*delta\r?\ndata:\s*(.*)/g)) {
      const frame=JSON.parse(match[1]);
      assert.ok(!(frame.delta??frame.answer??'').includes('GATE'));
    }
    assert.equal((await lab.api(c.path)).turns.at(-1).answer,exact);
    assert.equal(c.script.actions.length,0);
  });
});
test('Pi final decision | the last permitted model request can request a receipt without a summary round',
  {skip:!active,timeout:25000},async t=>{
  const pool=new RequestPool(7,7);
  const lab=await startLab('sliding',{pool,standardLimits:true});
  t.after(lab.close);
  const c=await lab.open();
  c.script.actions.push(lookup,p=>call('audit_uploaded_product',{intent:'audit',ref:hit(p,lab.rules.seat.title).ref,
    files:[{id:c.files.ticket,role:'package_photos'}]}),p=>{
      const d=last(p),budget=d.task_state.decision_budget;
      assert.equal(budget.last_decision,true);
      assert.equal(budget.future,0);
      assert.deepEqual(budget.eligible_to_request,[d.draft_id]);
      return commit(p);
    });
  const {id}=await c.send(task);
  const result=await c.wait(),rows=await c.records(id);
  assert.equal(rows.length,1);
  assert.equal(rows[0].id,rows[0].run_id);
  assert.equal(detail(result,'draft_committed')[0].actual_requests,0);
  assert.equal(pool.used(id),7);assert.equal(c.script.packets.length,7);
  await output('last',{result,rows,receipt:await lab.ledger(result.id),decisions:c.script.decisions,requests:c.script.packets.length});
});
