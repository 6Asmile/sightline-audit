import {randomUUID} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {TaskContext} from '../src/agent/task-context.ts';
import {bindDelivery,deliveries} from '../src/agent/output-contract.ts';

function dataset(){
  const file=randomUUID(),ref=randomUUID(),field='栏位'+randomUUID().slice(0,4);
  const quote='仅摘录第二页标出的“'+field+'”值，保留单位。';
  const task=new TaskContext(randomUUID(),quote,[{id:file,size:30,name:'exhibit.pdf',media_type:'application/pdf'}]);
  const rows=['编号：R82',field+'：18.00 g','补充：18.00 g'];
  const text=rows.join('\n');
  const boxes=[[.1,.1,.3,.2],[.1,.3,.5,.4],[.1,.6,.5,.7]];
  task.observe(ref,{observation:ref,file,page:2,view:'ocr'},text,boxes);
  const requirement={source:'message',quote,file,page:2,lines:1,selection:'excerpt' as const,
    region:[.05,.25,.6,.49],fields:[field],max_chars:8};
  const select=(value:string,index:number,scope=requirement)=>task.update({intent:'consult',output:{
    format:'value',requirement:scope,parts:[{ref,quote:value,start:index}]}});
  return {task,ref,file,field,requirement,text,rows,select};
}

test('output scope | block unrelated columns, the wrong duplicate, edited units and extra characters',()=>{
  const {task,select,text,requirement,rows}=dataset();
  const value='18.00 g';
  assert.throws(()=>select(value,text.lastIndexOf(value)),{code:'output_mismatch'});
  assert.throws(()=>select(value,text.indexOf(value),{...requirement,region:[0,.5,1,.9]}),{code:'output_mismatch'});
  assert.throws(()=>select(value,text.indexOf(value),{...requirement,fields:['编号']}),{code:'output_mismatch'});
  assert.throws(()=>select('18 g',text.indexOf(value)),{code:'output_mismatch'});
  assert.throws(()=>select(rows[1],text.indexOf(rows[1])),{code:'output_mismatch'});
  assert.equal(task.outputs.size,0);
  select(value,text.indexOf(value));
  const [out]=deliveries(task,'');
  assert.equal(out.text,value);
  assert.equal(out.scope_checked,true);
  assert.equal(out.spans[0].start,text.indexOf(value));
  assert.equal(out.spans[0].end,text.indexOf(value)+value.length);
});

test('output scope | reading another page cannot corrupt a pending anchored delivery',()=>{
  const {task,ref,file,requirement,text,select}=dataset();
  task.update({intent:'consult',output:{format:'value',requirement}});
  const other=randomUUID();
  task.observe(other,{file,page:1,observation:other,view:'ocr'},text);
  assert.doesNotThrow(()=>bindDelivery(task,'single',other));
  assert.equal(task.outputs.get('single')!.parts,undefined);
  bindDelivery(task,'single',ref);
  assert.throws(()=>deliveries(task,'18.00 g'),{code:'output_mismatch'});
  select('18.00 g',text.indexOf('18.00 g'));
  assert.equal(deliveries(task,'')[0].text,'18.00 g');
});

test('output scope | adjacent fragments cannot overlap twice or select text in the wrong field order',()=>{
  const {task,requirement,ref,file,text,field}=dataset();
  const quote='先原样给我“补充”，再给“'+field+'”。';
  task.addMessage(quote,[]);
  const exact={source:'message',quote,order:'requested' as const,selection:'excerpt' as const,fields:['补充',field],file,page:2};
  const a={ref,quote:'18.00 g',start:text.indexOf('18.00 g')},b={...a,start:text.lastIndexOf('18.00 g')};
  for(const parts of [[a,b],[a,a],[b]]) assert.throws(()=>task.update({output:{format:'value',requirement:exact,parts}}),{code:'output_mismatch'});
  task.update({output:{format:'value',requirement:exact,parts:[b,a]}});
  assert.equal(deliveries(task,'')[0].text,'18.00 g\n18.00 g');
  assert.throws(()=>task.update({output:{format:'value',requirement,parts:[a]}}));
});
