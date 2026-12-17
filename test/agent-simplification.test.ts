import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {TaskContext} from '../src/agent/task-context.ts';
import {deliveries,recordRead} from '../src/agent/output-contract.ts';
import {canDraft} from '../src/agent/review-decision.ts';

test('failed citation cannot invent an unpaired obligation',()=>{
  const t=new TaskContext(randomUUID(),randomUUID(),[]);
  assert.throws(()=>t.update({sources:{amount:{source:randomUUID(),quote:'a'}}}), (e:any)=>{
    assert.ok(e.issues.length);
    assert.ok(!e.issues.some((p:any)=>p.cause==='declaration_missing'));
    return true;
  });
  assert.equal(t.facts.length,0);
  assert.ok(canDraft(t,'single'));
});

test('independent page and field selections keep original punctuation, order and ownership',()=>{
  const files=Array.from({length:2},()=>({id:randomUUID(),name:randomUUID()+'.pdf',media_type:'application/pdf',size:40}));
  const titles=[randomUUID(),randomUUID()];
  const t=new TaskContext(randomUUID(),titles.join(' / '),files);
  const parts=titles.map((field,i)=>{
    const ref=randomUUID(),file=files[i].id,page=3-i,quote=i?'A-B':'7.40 kW';
    t.observe(ref,{observation:ref,file,page,view:'ocr'},field+'：'+quote,[[.1,.2,.4,.5]]);
    return {ref,quote,scope:{source:'message',quote:field,file,page,fields:[field],region:[0,0,1,1]}};
  });
  const set=(rows:typeof parts)=>t.update({intent:'consult',output:{format:'value',parts:rows}});
  assert.throws(()=>set([{...parts[0],scope:parts[1].scope},parts[1]]));
  for(const p of parts) recordRead(t,'single',p.ref,'consult','value','excerpt',p.scope);
  assert.throws(()=>deliveries(t,''));
  set(parts);
  assert.equal(deliveries(t,'')[0].text,'7.40 kW\nA-B');
  assert.throws(()=>set(parts.slice(1)));
  assert.throws(()=>set(parts.map(p=>({...p,quote:p.quote.slice(1)}))));
  assert.equal(canDraft(t,'single'),false);
});

test('declaration requires labelled OCR with coordinates and expires on replacement',()=>{
  const file={id:randomUUID(),name:randomUUID()+'.png',media_type:'image/png',size:111};
  const task=new TaskContext(randomUUID(),randomUUID(),[file]);
  const ref=randomUUID(),row={observation:ref,file:file.id,page:1,view:'ocr',scope:randomUUID()};
  const boxes=[[0,0,1,.2],[0,.3,1,.4]],value=randomUUID(),quote='批号：'+value;
  const text='商家申报单\n'+quote;
  assert.equal(task.declarationSource(ref,row,'商品标签\n'+quote,boxes),undefined);
  assert.equal(task.declarationSource(ref,row,text,[]),undefined);
  const source=task.declarationSource(ref,row,text,boxes)!;
  task.observe(ref,row,text,boxes);
  const bind=(q:string)=>task.update({declarations:{batch:value},sources:{batch:{source,quote:q}}});
  assert.throws(()=>bind(value));
  bind(quote);
  assert.equal(task.declared[0].value,value);
  const id=randomUUID();
  task.observe(id,{...row,observation:id},text,boxes);
  assert.equal(task.declared.length,0);
  assert.throws(()=>bind(quote));
});

test('intermediate retrieval is independent from the permission to act',()=>{
  for(const intent of [undefined,'audit','preview'] as const){
    const t=new TaskContext(randomUUID(),randomUUID(),[]);
    recordRead(t,'single','message',intent,'fields');
    assert.ok(canDraft(t,'single'));
    assert.equal(t.outputs.size,0);
    recordRead(t,'single','message','consult','fields');
    assert.equal(canDraft(t,'single'),false);
  }
});
