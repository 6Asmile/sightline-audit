import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {assignment,call,hasTool,returns,Script,startLab,texts,type Answer,type Packet} from './decision-gateway.ts';
import {RequestPool} from '../src/agent/request-meter.ts';
import {identity} from '../src/agent/task-contract.ts';
import {verifyMeasures} from '../src/agent/draft-review.ts';
import {verifyChecks} from '../src/agent/check-identity.ts';

const enabled=process.env.AUDIT_AGENT_ACCEPTANCE==='1';
const seed=process.env.STAGE_TEST_SEED??randomUUID();
const letters=(n:number)=>identity([seed,n]).slice(0,5).toUpperCase();
const events=(turn:Packet,kind:string):Packet[]=>turn.steps.filter((s:Packet)=>s.kind===kind).map((s:Packet)=>JSON.parse(s.detail));
const number=Number.parseInt(letters(1),16)%500+101;
const layout=Number.parseInt(letters(3),16)%2?['B','A']:['A','B'];
const primary=layout.map(tag=>tag+' '+number+' mm').join('   ');
const rules=['A','B','C'].map((field,i)=>({rule_id:'S-'+letters(20+i),version:'1.0',
  title:'量具的 '+field+' 刻线',rule_text:'量具的 '+field+' 刻线长度须与申报尺寸 gauge_mm 相等。'}));
const order=Number.parseInt(letters(0),16)%2;
const cases={passage:rules[order],seat:rules[1-order],extra:rules[2]};
const mark=(text:string)=>/([A-Z]) 刻线/.exec(text)?.[1];
const extract=(row:Packet)=>row.text??row.title;

// A local transport peer. The owner, refs, surfaced facts, current draft and
// result of each calculation come from the last responses, never from the oracle.
class Peer extends Script {
  file='';
  wire:{request:Packet;response:Answer}[]=[];
  override respond(p:Packet):Answer {
    this.packets.push(p);
    let response:Answer;
    if(hasTool(p,'find_audit_rules')){
      this.main.push(p);
      response=this.select(p);
    }else if(hasTool(p,'submit_verdict')){
      this.specialist.push(p);
      response=this.examine(p);
    }else{
      const image=JSON.stringify(p.input);
      assert.ok(image.includes('input_image'));
      response=JSON.stringify(image.includes('observed_region')||image.includes('visibility')?
        {supported:[true]}:{facts:[{fact:primary,state:'readable',bbox_2d:[38,210,974,610]}]});
    }
    this.wire.push({request:p,response});
    return response;
  }
  select(p:Packet):Answer{
    const incoming=p.input.filter((m:Packet)=>m.role==='user').flatMap((m:Packet)=>texts(m.content)).join(' ');
    const fields=[...incoming.matchAll(/([A-Z]) 刻线/gu)].map(m=>m[1]);
    const from=fields[0],requested=fields.at(-1);
    assert.ok(from&&requested);
    const seen=returns(p),last=seen.at(-1);
    if(!last){
      const quote=/\d+\.\d+ cm/.exec(incoming)![0];
      return call('update_audit_task',{intent:'audit',declarations:{reference:Number(quote.split(' ')[0])},
        sources:{reference:{source:'message',quote}}});
    }
    const draft=seen.findLast(r=>r.state==='draft');
    const rows:Packet[]=seen.findLast(r=>r.matches)?.matches??[];
    const byMark=(key:string)=>rows.find(r=>mark(extract(r))===key)!;
    if(last.error_code){
      assert.equal(last.error_code,'rule_comparison_invalid',JSON.stringify(last).slice(0,300));
      assert.ok(draft);
    }
    if(!rows.length) return call('find_audit_rules',{query:'量具',full:true});
    const current=rows.find(r=>r.rule===draft?.rule);
    if(!draft){
      const initial=byMark(from);
      const fact=seen.find(r=>r.declarations)?.declarations[0];
      assert.ok(initial.ref&&initial.text&&fact.ref);
      const link=initial.binding_fields.find((f:Packet)=>f.unit==='mm');
      assert.ok(link);
      return call('audit_uploaded_product',{ref:initial.ref,basis:initial.title,files:[{id:this.file,role:'package_photos'}],
        field_bindings:[{fact_ref:fact.ref,field:link.field}]});
    }
    assert.ok(current&&draft.review&&draft.evidence_index.length);
    if(!seen.some(r=>r.comparison?.length)){
      const others=rows.filter(row=>row.key!==current.key&&mark(row.title));
      const other=others.find(r=>mark(r.title)===requested)??others.at(-1);
      return call('find_audit_rules',{query:'',compare:[current.key,other!.key],full:true});
    }
    const next=byMark(requested);
    assert.ok(next?.ref);
    if(mark(current.text)!==requested){
      // Inject a redundant alternative once. Only the actual rejection
      // justifies omitting the duplicate on this attempt.
      const dropDuplicate=last.error_code==='rule_comparison_invalid';
      return call('audit_uploaded_product',{ref:next.ref,basis:next.title,alternatives:[{
        ref:dropDuplicate?current.ref:next.ref,difference:current.title+'未涉及'+next.title}]});
    }
    return call('commit_audit',{draft_id:draft.draft_id,basis:current.title,finish_task:true});
  }
  examine(p:Packet):Answer{
    const seen=returns(p),a=assignment(p);
    assert.ok(a);
    const {task,quotes}=a;
    const part=mark(a.rule_text);
    assert.ok(part);
    const [quote_id]=Object.keys(quotes).filter(q=>mark(quotes[q])===part);
    assert.ok(quote_id);
    if(!seen.length) {
      const {material_id,page_index}=task.materials[0];
      return call('inspect_image_region',{material_id,page_index,question:'列出量具的各处刻度。'});
    }
    assert.ok(!seen.at(-1)?.error_code,JSON.stringify(seen.at(-1)).slice(0,450));
    const row=seen.find(r=>r.facts)?.facts[0];
    const key=Object.keys(task.metadata).find(k=>a.rule_text.includes(k));
    assert.ok(row?.id&&key);
    if(!seen.some(r=>r.check_id)) {
      const column=[...String(row.fact).matchAll(/[A-Z] /gu)].findIndex(m=>m[0].trim()===part)+1;
      assert.ok(column>0);
      return call('check_unit_math',{operation:'equal',metadata_field:key,source_ids:[row.id],quote_id,
        selectors:[{source_id:row.id,index:column}]});
    }
    const check=seen.findLast(r=>r.check_id)!;
    return call('submit_verdict',{applicability:'applicable',label:check.passed?'pass':'reject',
      reason:part+' 刻线与申报值'+(check.passed?'相符':'不符'),reason_code:check.passed?'consistent':'mismatch',
      evidence_refs:[{source_id:row.id,quote_id}],comparison_refs:[{check_id:check.check_id,passed:check.passed}],
      review:{examined:part+' 刻线',fact_refs:a.assignment.declarations.map((f:Packet)=>f.ref)},
      claims:[{kind:'observed',extent:'page',subject:part+' 刻线',source_ids:[row.id]}]});
  }
}

test('reactive Pi gateway | actual candidate comparison, field binding and a decision after each draft',{skip:!enabled,timeout:90000},async t=>{
  const pool=new RequestPool(96,32);
  const lab=await startLab('sliding',{cases,pool,standardLimits:true,script:r=>new Peer(r),
    images:{primary,secondary:'NEW DIAL'},general:'以量具标记的刻度为准。'});
  t.after(lab.close);
  const records:Packet[]=[];
  const file='primary-'+letters(5);
  for(const [a,b] of [['A','B'],['B','B'],['B','A'],['A','A']]){
    await t.test(a+' to '+b,async()=>{
      const c=await lab.open('full',[file]);
      const service=c.script as Peer;
      service.file=c.files[file];
      const prompt=(order?'请看看这套量具的 ':'这份量具有 ')+a+' 刻线。申报长度 '+(number/10).toFixed(1)+' cm，请核实 '+b+' 刻线的长度并登记。';
      const begin=await c.send(prompt);
      try {
        const turn=await c.wait();
        const rows=await c.records(begin.id);
        assert.equal(turn.state,'completed',JSON.stringify(turn.steps.slice(-5)));
        assert.equal(rows.length,a===b?1:2,JSON.stringify(turn.steps.slice(-3)));
        const submitted=rows.at(-1)!;
        assert.equal(rows[0].saved.task.rule_id,rules.find(r=>mark(r.title)===a)!.rule_id);
        assert.equal(submitted.prediction?.rule_id,rules.find(r=>mark(r.title)===b)!.rule_id);
        assert.equal(submitted.prediction.label,'pass');
        assert.equal(submitted.run_id,submitted.id);
        assert.deepEqual(submitted.chat_task,submitted.saved);
        assert.equal(events(turn,'draft_committed').length,1);
        assert.equal(events(turn,'rule_change').length,a===b?0:1);
        assert.equal(events(turn,'request_meter').filter(e=>e.phase==='sent').length,service.wire.length);
        assert.equal(pool.used(begin.id),service.wire.length);
        assert.equal(service.main.filter(p=>returns(p).at(-1)?.comparison?.length).length,1);
        for(const row of rows){
          const {task,review}=row.saved;
          assert.deepEqual(task.metadata,{gauge_mm:number});
          verifyMeasures(task,review);
          assert.equal(review.measurements[0].original_unit,'cm');
          verifyChecks(task,row.result.trace.checks,row.result.trace.evidence_index,true);
          assert.equal(row.result.trace.checks.length,1);
          const {result,binding}=row.result.trace.checks[0];
          const slot=layout.indexOf(mark(rules.find(r=>r.rule_id===task.rule_id)!.rule_text)!)+1;
          assert.equal(binding.slots[0].index,slot);
          assert.equal(result.operands.values[0].index,slot);
          assert.equal(result.operands.target.value,number+' mm');
          assert.equal(result.passed,true);
        }
        if(a!==b){
          assert.equal(rows[0].run_id,null);
          assert.equal(submitted.saved.review.previous.id,rows[0].id);
          assert.ok(service.main.some(p=>returns(p).at(-1)?.error_code==='rule_comparison_invalid'));
          assert.ok(!events(turn,'verification_reused').some(r=>r.layer==='calculation'));
        }
        records.push({a,b,prompt,turn,rows,requests:service.wire.length});
      }finally{
        if(process.env.STAGE_TEST_OUTPUT)await writeFile(join(process.env.STAGE_TEST_OUTPUT,'explore-'+a+b+'.json'),
          JSON.stringify({requests:service.wire,results:await c.records(begin.id),steps:(await lab.api(c.path)).turns.at(-1)?.steps}));
      }
    });
  }
  for(const hot of records.filter(r=>r.a!==r.b)){
    const twin=records.find(r=>r.a===r.b&&r.b===hot.b)!;
    const stable=(r:Packet)=>{
      const {prediction,saved,result}=r.rows.at(-1);
      return {rule:prediction.rule_id,version:prediction.rule_version,fields:saved.task.metadata,
        outcome:prediction.label,quotes:prediction.evidence.map((e:Packet)=>[e.rule_quote,e.bbox,e.page_index]),
        comparisons:result.trace.checks.map((x:Packet)=>[x.operation,x.result,x.binding.slots])};
    };
    assert.deepEqual(stable(hot),stable(twin));
  }
});
