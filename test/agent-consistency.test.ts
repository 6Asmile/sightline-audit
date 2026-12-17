import {test} from 'node:test';
import {createHash,randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {RequestPool} from '../src/agent/request-meter.ts';
import {unitOperator} from '../src/react-operators.ts';
import assert from 'node:assert/strict';
import {TaskContext} from '../src/agent/task-context.ts';
import {captureHandoff,forSpecialist} from '../src/agent/audit-handoff.ts';
import {resolveNumbers} from '../src/agent/number-operands.ts';
import {bindDeclarations,fieldHints} from '../src/agent/field-binding.ts';
import {measures,verifyMeasures,type DraftReview} from '../src/agent/draft-review.ts';
import type {Task} from '../src/protocol.ts';

test('a measured declaration retains its source unit even without a unit suffix',()=>{
  const t=new TaskContext('t','申报内径 1.68 分米以外的两段，出厂标值为 3.625 厘米。',[]);
  t.update({declarations:{gauge:3.625},sources:{gauge:{source:'message',quote:'标值为 3.625 厘米'}}});
  const f=t.declared[0];
  assert.equal(f.unit,'cm');
  assert.equal(f.original_unit,'厘米');
  const h=captureHandoff(t,'single',{},{} as Parameters<typeof captureHandoff>[3]);
  const task:Task={metadata:t.metadata,review_date:t.date,rule_id:'U',rule_version:'1',materials:[],sample_id:'s',audit_unit_id:'a'};
  const handoff=forSpecialist(h,task,false);
  const result=resolveNumbers({operation:'value_in_range',metadata_field:'gauge',source_ids:[],minimum:'32 mm',maximum:'38 mm'},
    ()=>{throw Error('unexpected');},k=>t.metadata[k],'32 mm 38 mm',handoff.declarations);
  assert.equal(result.values[0].value,'3.625 cm');
  assert.equal(t.metadata.gauge,3.625);
  assert.throws(()=>forSpecialist({...h,declarations:[{...h.declarations[0],unit:'kg'}]},task,false));
});

test('a generic quantity may be cited with spacing and full-width digits, conflicting units stay unresolved',()=>{
  const t=new TaskContext('t','测量值 ８．１６ ｍ，校准值 8.16 cm',[]);
  const set=(raw:string|number,quote:string)=>t.update({declarations:{reading:raw},sources:{reading:{source:'message',quote}}});
  assert.throws(()=>set(8.16,'测量值 ８．１６ ｍ，校准值 8.16 cm'));
  assert.equal(t.declared.length,0);
  set('8.16m','测量值 ８．１６ ｍ');
  assert.equal(t.metadata.reading,8.16);
  assert.equal(t.declared[0].unit,'m');
  const old=t.declared[0].ref;
  set(8.16,'校准值 8.16 cm');
  assert.equal(t.declared[0].unit,'cm');
  assert.equal(t.declared[0].replaces,old);
  assert.equal(t.facts.find(f=>f.ref===old)?.active,false);
});

test('explicit bindings | one active fact, verified field, immutable provenance and exact conversion through JSON',()=>{
  const t=new TaskContext('fresh','装箱记录，开口内沿 0.0236 米，外沿 9 厘米。',[]);
  t.update({declarations:{calibration:0.0236}});
  const f=t.declared[0];
  assert.equal(f.spans[0].quote,'0.0236 米');
  const rule={fields:[],clauses:['本次比对使用 gauge_mm。']};
  assert.deepEqual(fieldHints([],rule.clauses.join('')),[{field:'gauge_mm',type:'number',unit:'mm'}]);
  const link={fact_ref:f.ref,field:'gauge_mm'};
  const patch=bindDeclarations(t,{},[link],rule);
  const staged=t.stage(patch);
  assert.deepEqual(t.metadata,{calibration:.0236});
  assert.deepEqual(staged.state.metadata,{gauge_mm:23.6});
  staged.apply();
  assert.equal(t.declared.length,1);
  assert.equal(t.declared[0].replaces,f.ref);
  assert.equal(t.declared[0].unit,'mm');
  assert.equal(t.declared[0].original_unit,'米');
  assert.deepEqual(t.declared[0].spans,f.spans);
  assert.equal(t.facts[0].active,false);
  assert.throws(()=>bindDeclarations(t,{},[link],rule));
  const task:Task={metadata:t.metadata,review_date:t.date,rule_id:'U',rule_version:'2',materials:[],sample_id:'s',audit_unit_id:'a'};
  const handoff=forSpecialist(captureHandoff(t,'single',{},{} as Parameters<typeof captureHandoff>[3]),task,false);
  const review=JSON.parse(JSON.stringify({measurements:measures(handoff),facts:{received:[t.declared[0].ref]}})) as DraftReview;
  verifyMeasures(task,review);
  assert.throws(()=>verifyMeasures({...task,metadata:{gauge_mm:.0236}},review));
  review.measurements![0].quantity.unit='m';
  assert.throws(()=>verifyMeasures(task,review));
});

test('field binding | stale, incompatible, cross-issue and conflicting edits leave the original untouched',()=>{
  const t=new TaskContext('new','货样 12.2 kg，库位 A3',[]);
  t.update({declarations:{temporary:12.2,slot:'A3'}});
  const old=t.fingerprint(),fact_ref=t.declared[0].ref;
  const rule={fields:['nominal_g','other_cm','slot'],clauses:[]};
  for(const field of ['missing','other_cm','slot','__proto__']) assert.throws(()=>bindDeclarations(t,{},[{fact_ref,field}],rule));
  const entry={field:'nominal_g',fact_ref};
  assert.throws(()=>bindDeclarations(t,{},[entry]));
  assert.throws(()=>bindDeclarations(t,{declarations:{nominal_g:1}},[entry],rule));
  assert.throws(()=>bindDeclarations(t,{},[entry,entry],rule));
  t.issues.push({id:'second',title:'核对另一个附件'});
  assert.throws(()=>bindDeclarations(t.forIssue('second'),{},[entry],rule));
  const bad=bindDeclarations(t,{},[entry],rule);
  assert.throws(()=>t.stage({...bad,declarations:{nominal_g:456}}));
  assert.equal(t.fingerprint(),old);
});

test('generated invariants | dimensional equivalence, exact arithmetic, reversible edits and budget ceilings',async()=>{
  const seed=process.env.STAGE_TEST_SEED??randomUUID();
  const series=[];
  for(let i=0;i<36;i++){
    const r=createHash('sha256').update(seed+'/'+i).digest();
    const product=r.subarray(0,4).toString('hex');
    const units=[['g','kg'],['mm','m'],['mL','L']][i%3];
    const n=10+r.readUInt16BE(5),precision=1+r[7]%4;
    const small=(n/10**precision).toFixed(precision),large=(n/10**(precision+3)).toFixed(precision+3);
    const a=small+' '+units[0],b=large+' '+units[1];
    for(const values of [[a,b],[b,a]]){
      assert.equal(unitOperator('equal',values,{}).passed,true);
      assert.equal(unitOperator('not_equal',values,{}).passed,false);
      assert.equal(unitOperator('absolute_tolerance',values,{threshold:0}).passed,true);
      assert.equal(unitOperator('sum_equals',values,{},undefined,(2*n/10**precision).toFixed(precision)+units[0]).passed,true);
      assert.equal(unitOperator('ratio_percent',values,{},undefined,'100%').passed,true);
    }
    const key='target_'+units[0].toLowerCase();
    const different=(n+1)/10**precision;
    const messages=[b,different+' '+units[0]];
    if(r[8]%2) messages.reverse();
    const outcomes=[];
    for(const name of [product,product.split('').reverse().join('')]){
      const task=new TaskContext(randomUUID(),'样品 '+name+' 记载为 '+messages[0],[]);
      for(const [j,message] of messages.entries()){
        if(j)task.addMessage('更正读数为 '+message,[]);
        task.update({declarations:{[key]:message},sources:{[key]:{source:'message',quote:message}}});
        assert.equal(task.declared.length,1);
        assert.equal(task.metadata[key],message===b?Number(small):different);
        if(j) {
          assert.equal(task.declared[0].replaces,task.facts[0].ref);
          assert.equal(task.facts[0].active,false);
        }
      }
      outcomes.push(task.metadata[key]);
    }
    assert.equal(outcomes[0],outcomes[1]);
    const limit=4+r[9]%24,cap=2+r[10]%9;
    const p=new RequestPool(limit,cap),ids=Array.from({length:limit},(_,j)=>'part-'+j);
    for(let j=0;j<limit;j++){
      const id=ids.find(k=>p.left(k)>0)!;
      assert.equal(p.reserve(id),j+1);
      assert.ok(p.used(id)<=cap);
    }
    assert.throws(()=>p.reserve('unseen'),{code:'agent_request_budget'});
    assert.equal(p.total,limit);
    series.push({product,a,b,last:outcomes[0],limit,cap});
  }
  if(process.env.STAGE_TEST_OUTPUT)await writeFile(join(process.env.STAGE_TEST_OUTPUT,'generated.json'),JSON.stringify({seed,series}));
});
