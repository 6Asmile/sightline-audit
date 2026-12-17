import test from 'node:test';
import assert from 'node:assert/strict';
import {randomInt} from 'node:crypto';
import type {ImageSource} from '../src/audit-evidence-registry.ts';
import {resolveNumbers} from '../src/agent/number-operands.ts';

const measurement=(value:number,quotes:Record<string,string>,param:object={})=>
  resolveNumbers({operation:'at_least',source_ids:['O1'],quote_id:'Q1',minimum:value,...param},
    ()=>({fact:String(value+1)+' mm',state:'readable',id:'O1'} as ImageSource),
    ()=>undefined,Object.values(quotes).join('\n'),[],quotes);

test('frozen constants | an identifier or date fragment cannot satisfy a numeric argument',()=>{
  const n=randomInt(1001,1999);
  for(const value of ['SY-'+n,'ZX'+n,n+'-02-18','A0/'+n,'A'+n+'Z']){
    assert.throws(()=>measurement(n,{Q1:'项目 '+value+'。'}),{code:'rule_parameter_unbound'});
  }
});

test('frozen constants | when two unrelated clauses use the same magnitude and unit the model chooses which one',()=>{
  const n=randomInt(6,900);
  const quotes={Q1:'核实图章的尺寸。',Q2:'外圈 '+n+' mm。',Q3:'内线 '+n+' mm。'};
  assert.throws(()=>measurement(n,quotes),{code:'rule_parameter_unbound'});
  for(const quote_id of ['Q2','Q3']){
    const row=measurement(n,quotes,{parameter_refs:{minimum:{quote_id,index:1}}}).bounds[0];
    assert.equal(row.origin?.quote_id,quote_id);
    assert.equal(row.origin?.start,3);
    assert.equal(row.origin?.end,3+String(n).length);
    assert.equal(row.value,n+' mm');
  }
  assert.throws(()=>measurement(n,quotes,{parameter_refs:{minimum:{quote_id:'Q1',index:1}}}));
});

test('frozen constants | automatic binding is exact, scoped and reconstructable for unique cross-clause operands',()=>{
  const value=randomInt(11,99);
  const row=measurement(value,{Q1:'观察票根。',Q2:'总长下限 '+value+' 毫米。'}).bounds[0];
  assert.equal(row.origin?.quote_id,'Q2');
  assert.equal(row.origin?.index,1);
  assert.equal(row.origin?.start,5);
  assert.equal(row.literal,String(value));
  assert.ok(row.value.includes('毫米'));
});

test('frozen constants | rebuild every operand source from the exact clause, position, unit and value',async()=>{
  const {measuredInputs,checkedParameterClauses}=await import('../src/agent/number-operands.ts');
  const value=randomInt(10,1000),clauses={Q1:'请量封条宽度。',Q2:'边线下限 '+value+' mm。'};
  const result=measuredInputs(measurement(value,clauses),undefined);
  assert.deepEqual(checkedParameterClauses(result,clauses),['Q2']);
  for(const mutation of [{start:1},{end:2},{index:5},{quote_id:'Q1'}]) {
    const other=structuredClone(result);
    Object.assign(other.parameter_sources![0].origin,mutation);
    assert.throws(()=>checkedParameterClauses(other,clauses));
  }
  const wrongScale={...clauses,Q2:clauses.Q2.replace(' mm',' cm')};
  assert.throws(()=>checkedParameterClauses(result,wrongScale));
  const changed=structuredClone(result);
  changed.parameter_sources![0].value=(value+1)+' mm';
  assert.throws(()=>checkedParameterClauses(changed,clauses));
});
