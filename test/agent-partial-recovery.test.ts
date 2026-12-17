import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {RequestPool} from '../src/agent/request-meter.ts';
import {call,hasTool,returns,parsed,startLab,type Packet} from './decision-gateway.ts';

const enabled=process.env.AUDIT_AGENT_ACCEPTANCE==='1';
const events=(turn:Packet,kind:string)=>turn.steps.filter((s:Packet)=>s.kind===kind).map((s:Packet)=>parsed(s.detail));
const latest=(p:Packet)=>returns(p).at(-1)!;

test('Pi recovery | one received issue and one pending issue survive a fresh server and a repeated browser request',
  {skip:!enabled,timeout:60000},async t=>{
  const pool=new RequestPool(90,32);
  let lost=false;
  const lab=await startLab('sliding',{pool,fault:p=>lost&&hasTool(p,'find_audit_rules')?503:undefined});
  t.after(lab.close);
  const c=await lab.open();
  const lookup=()=>call('find_audit_rules',{query:'',full:true});
  const keys:string[]=[];
  const target=(p:Packet,title:string,issue?:string)=>{
    const row=returns(p).flatMap(r=>r.matches??[]).find(r=>r.title===title);
    assert.ok(row?.ref);
    keys.push(row.ref);
    return call('audit_uploaded_product',{ref:row.ref,issue,intent:'audit',files:[{id:c.files.ticket,role:'package_photos'}]});
  };
  let second='',first='',other='';
  c.script.actions.push(lookup,p=>target(p,lab.rules.passage.title),p=>{
    first=latest(p).draft_id;
    assert.ok(first);
    return call('update_audit_task',{add_issue:'核验席区'});
  },p=>{
    second=latest(p).issues[1].id;
    return target(p,lab.rules.seat.title,second);
  },p=>{
    other=latest(p).draft_id;
    assert.ok(other&&other!==first);
    lost=true;
    return call('commit_audit',{draft_id:first});
  });
  const prompt='请分别登记剧场通行凭据的入口和席区，各自核对一次。';
  const {id}=await c.send(prompt);
  const pending=(await c.wait(true)).approvals[0];
  await lab.api(c.path+'/approval',{id:pending.id,allow:true});
  const failed=await c.wait();
  lost=false;
  const current=await lab.ledger(id),before=await c.records(id);
  assert.equal(before.length,2);
  assert.deepEqual(before.filter(d=>d.run_id).map(d=>d.id),[first]);
  assert.equal(failed.state,'error');
  assert.equal(current.resumable,true);
  assert.equal(events(failed,'draft_checkpoint').length,1);
  assert.deepEqual(events(failed,'task_ended')[0].pending_issues,[second]);
  const used=pool.used(id),specialist=c.script.specialist.length;
  assert.ok(used>0&&used<32);
  const fresh=new RequestPool(90,32);
  await lab.restart(fresh);
  const feed=async()=>{
    const r=await fetch(lab.url+c.path+'/stream',{headers:{cookie:lab.cookie},signal:AbortSignal.timeout(8000)});
    assert.equal(r.status,200);
    const line=(await r.text()).split('\n').find(l=>l.startsWith('data:'))!;
    return JSON.parse(line.slice(5)).turn;
  };
  assert.deepEqual((await feed()).steps,failed.steps);
  c.script.actions.push(()=>call('inspect_audit_draft',{}),p=>{
    const rows=latest(p) as Packet[];
    assert.equal(rows.find(r=>r.draft_id===first)?.state,'committed');
    assert.equal(rows.find(r=>r.draft_id===other)?.state,'draft');
    return lookup();
  },p=>{
    const s=latest(p).task_state;
    assert.deepEqual(s.decision_budget.pending,[second]);
    assert.deepEqual(s.decision_budget.eligible_to_request,[other]);
    return call('commit_audit',{draft_id:other});
  });
  const retry={replace_turn_id:id,turn_id:randomUUID(),prompt};
  assert.equal((await lab.api(c.path+'/send',retry)).id,id);
  const final=await c.wait();
  assert.equal(final.id,id);assert.equal(final.state,'completed');
  assert.equal(events(final,'draft_resumed')[0].task_used,used);
  assert.equal(fresh.used(id),used+3);
  assert.equal(c.script.specialist.length,specialist);
  assert.deepEqual(events(final,'task_ended')[0].pending_issues,[]);
  assert.equal((await lab.api(c.path+'/send',retry)).id,id);
  const db=await lab.ledger(id),after=await c.records(id);
  assert.equal(db.resumable,false);
  assert.deepEqual(db.audit_receipts.map((r:Packet)=>r.run),[first,other]);
  assert.deepEqual(events(final,'audit_result').map((r:Packet)=>r.run_id),[first,other]);
  assert.deepEqual((await feed()).steps,final.steps);
  assert.deepEqual((await lab.api(c.path)).turns.at(-1).steps,final.steps);
  assert.equal(after.length,2);
  for(const d of after){
    assert.equal(d.id,d.run_id);
    assert.deepEqual(d.saved,d.chat_task);
    assert.deepEqual(d.result.prediction,d.prediction);
    assert.deepEqual(d.result,before.find(r=>r.id===d.id)?.result);
  }
  if(process.env.STAGE_TEST_OUTPUT) await writeFile(join(process.env.STAGE_TEST_OUTPUT,'partial-restart.json'),
    JSON.stringify({used,final_used:fresh.used(id),before,current,db,after,history:final.steps,keys,sse_checked:true}));
});

test('Pi recovery | a lost database connection on either side of COMMIT reconciles with server receipts',
  {skip:!enabled,timeout:80000},async t=>{
  const {Client}=await import('pg');
  const lab=await startLab();
  t.after(lab.close);
  type SocketClient={query:(...args:unknown[])=>Promise<unknown>;end:()=>Promise<void>};
  const proto=Client.prototype as unknown as SocketClient;
  const query=proto.query;
  let disconnect:'before'|'after'|undefined,writer:SocketClient|undefined,cuts=0;
  // Inject transport loss only on the isolated client's own transaction.
  // The service still executes every real statement and constructs its own response.
  t.mock.method(proto,'query',function(this:SocketClient,...args:unknown[]){
    const sql=args[0];
    if(disconnect&&typeof sql==='string'&&sql.includes('audit_receipts=audit_receipts ||')) writer=this;
    if(this===writer&&sql==='COMMIT'&&disconnect){
      const after=disconnect==='after';
      disconnect=writer=undefined;
      return (async()=>{
        if(after) await query.apply(this,args);
        await this.end();
        cuts++;
        throw Object.assign(new Error('Connection terminated'),{code:'ECONNRESET'});
      })();
    }
    return query.apply(this,args);
  });
  for(const moment of ['before','after'] as const) await t.test('disconnect '+moment,async()=>{
    const c=await lab.open();
    let draft='',checks=0;
    c.script.actions.push(()=>call('find_audit_rules',{query:'',full:true}),p=>{
      const row=returns(p).flatMap(r=>r.matches??[]).find(r=>r.title===lab.rules.seat.title);
      assert.ok(row?.ref);
      return call('audit_uploaded_product',{ref:row.ref,intent:'audit',files:[{id:c.files.ticket,role:'package_photos'}]});
    },p=>{
      draft=latest(p).draft_id;
      assert.ok(draft&&latest(p).review);
      checks=c.script.specialist.length;
      disconnect=moment;
      return call('commit_audit',{draft_id:draft});
    },p=>{
      assert.ok(!latest(p)?.run_id);
      return call('commit_audit',{draft_id:draft});
    },()=> '已结束。');
    const {id}=await c.send('请核验座区并登记。');
    const final=await c.wait();
    const db=await lab.ledger(id),rows=await c.records(id);
    const record={moment,final,receipt:db,rows,requests:c.script.packets.length};
    if(process.env.STAGE_TEST_OUTPUT) await writeFile(join(process.env.STAGE_TEST_OUTPUT,'connection-'+moment+'.json'),JSON.stringify(record));
    assert.equal(disconnect,undefined);
    assert.equal(cuts,moment==='before'?1:2);
    assert.equal(db.state,'completed');
    assert.equal(final.state,'completed');
    assert.equal(rows.length,1);
    assert.equal(rows[0].id,draft);
    assert.equal(rows[0].run_id,draft);
    assert.deepEqual(rows[0].result.prediction,rows[0].prediction);
    assert.deepEqual(db.audit_receipts.map((r:Packet)=>r.run),[draft]);
    assert.deepEqual(events(final,'audit_result').map((r:Packet)=>r.run_id),[draft]);
    assert.deepEqual(events(final,'task_ended')[0].pending_issues,[]);
    assert.equal(c.script.specialist.length,checks);
    // Before COMMIT the model must explicitly retry. After COMMIT one
    // read of the durable receipt is sufficient; no further Pi turn is due.
    assert.equal(c.script.decisions.filter(k=>k==='commit_audit').length,moment==='before'?2:1);
    assert.equal(c.script.main.length,moment==='before'?4:3);
    assert.deepEqual(events(final,'draft_committed').map((e:Packet)=>e.draft),[draft]);
  });
});

test('Pi governance | approval of one issue never approves another or turns partial delivery into full completion',
  {skip:!enabled,timeout:50000},async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open('llm');
  const use=(p:Packet,title:string,issue?:string)=>{
    const row=returns(p).flatMap(r=>r.matches??[]).find(r=>r.title===title);
    assert.ok(row?.ref);
    return call('audit_uploaded_product',{ref:row.ref,intent:'audit',issue,files:[{id:c.files.ticket,role:'package_photos'}]});
  };
  const ids:string[]=[];
  let second='';
  c.script.actions.push(()=>call('find_audit_rules',{query:'',full:true}),
    p=>use(p,lab.rules.passage.title),p=>{
      const id=latest(p).draft_id;assert.ok(id);ids.push(id);
      return call('update_audit_task',{add_issue:'核验另一项'});
    },p=>{
      second=latest(p).issues[1].id;
      return use(p,lab.rules.seat.title,second);
    },p=>{
      const id=latest(p).draft_id;assert.ok(id);ids.push(id);
      return call('commit_audit',{draft_id:ids[0]});
    },p=>{
      assert.equal(latest(p).run_id,ids[0]);
      return call('commit_audit',{draft_id:ids[1]});
    },()=> '已全部登记。');
  const {id}=await c.send('请分别对入场闸口和座位区做审核，登记前逐项确认。');
  const consents=['audit_uploaded_product','update_audit_task','audit_uploaded_product','commit_audit','commit_audit'];
  for(const [i,name] of consents.entries()){
    const pending=(await c.wait(true)).approvals[0];
    assert.equal(pending.tool,name);
    await lab.api(c.path+'/approval',{id:pending.id,allow:i<consents.length-1});
  }
  const final=await c.wait(),db=await lab.ledger(id),rows=await c.records(id);
  if(process.env.STAGE_TEST_OUTPUT) await writeFile(join(process.env.STAGE_TEST_OUTPUT,'consent-partial.json'),
    JSON.stringify({final,db,rows,ids,second,requests:c.script.packets.length}));
  assert.notEqual(ids[0],ids[1]);
  assert.deepEqual(db.audit_receipts.map((r:Packet)=>r.run),[ids[0]]);
  assert.deepEqual(rows.filter(r=>r.run_id).map(r=>r.id),[ids[0]]);
  const end=events(final,'task_ended').at(-1)!;
  assert.deepEqual(end.pending_issues,[second]);
  assert.equal(end.partial,true);
  assert.equal(end.delivery_state,'partial');
  assert.doesNotMatch(final.answer,/已全部登记/);
  assert.match(final.answer,/1 项未登记/);
});
