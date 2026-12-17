import test from 'node:test';
import assert from 'node:assert/strict';
import {ToolRegistry} from '../src/react-tool-registry.ts';
import {AuditError} from '../src/config.ts';
import {TaskContext} from '../src/agent/task-context.ts';
import {randomUUID} from 'node:crypto';

test('exactly one dispatch when feedback throws after execution',async()=>{
  const events:string[]=[];
  const registry=new ToolRegistry(e=>events.push(e.type));
  registry.register({name:'measure',description:'',parameters:{type:'object',properties:{},additionalProperties:false},
    timeoutMs:5000,idempotent:false,execute:async()=>({ok:true}),
    feedback(){throw new AuditError('output_mismatch','核对选区');}});
  const result=await registry.dispatch('measure',{});
  assert.equal(result.error_code,'output_mismatch');
  assert.equal(events.filter(e=>e==='registry_dispatch').length,1);
  assert.equal(registry.calls.length,1);
});
test('file name is a selector only when unique within live uploads',()=>{
  const f=()=>({id:randomUUID(),name:'ledger.pdf',size:30,media_type:'application/pdf'});
  const one=f(),t=new TaskContext(randomUUID(),'请查看', [one]);
  assert.equal(t.file(one.name).id,one.id);
  t.include(f());
  assert.throws(()=>t.file(one.name));
});

import {excerpts,requestOutput,exactAnswer} from '../src/agent/output-contract.ts';
import {draftFact} from '../src/agent/draft-branch.ts';

test('independent delivered rows keep order, units and scope across replacement',()=>{
  const docs=Array.from({length:3},(_,i)=>({id:randomUUID(),name:i+'.txt',size:99,media_type:'text/plain'}));
  const t=new TaskContext(randomUUID(),'按指定顺序摘录',docs);
  const ids=docs.map(({id},i)=>{
    const ref=id+':0',text='地点：甲\n载荷：'+i+'.20 kg\n载荷：'+i+'.20 kg';
    t.addSource(ref,text);
    return excerpts(ref,text).items;
  });
  const items=[ids[2][2].ref,ids[0][1].ref,ids[1][1].ref];
  const choose=(items:string[])=>requestOutput(t,{items,format:'value',separator:' / '},'single');
  const contract=choose(items);
  assert.equal(exactAnswer(t,contract,'').text,'2.20 kg / 0.20 kg / 1.20 kg');
  assert.equal(exactAnswer(t,choose([items[0],ids[0][0].ref,items[2]]),'').text,'2.20 kg / 甲 / 1.20 kg');
  assert.throws(()=>choose([items[0],items[0]]));
  assert.throws(()=>choose([draftFact(randomUUID(),'V1')]));
  t.update({retire_files:[docs[0].id]});
  assert.throws(()=>choose(items));
  assert.throws(()=>exactAnswer(t,contract,''));
});

test('replaced OCR and wrong draft references cannot follow a new source',()=>{
  const file={id:randomUUID(),name:'page.pdf',size:99,media_type:'application/pdf'};
  const t=new TaskContext(randomUUID(),'核对', [file]);
  const row={file:file.id,view:'ocr',page:2,scope:'paper'};
  const boxes=[[0,0,1,0.2],[0,0.3,1,0.5]];
  const text='申报表\n数量\t17';
  assert.ok(t.declarationSource('old',row,text,boxes));
  assert.equal(t.declarationSource('old',row,'产品实拍\n数量\t17',boxes),undefined);
  t.observe('old',row,text,boxes);
  const items=[excerpts('old',text).items[1].ref];
  const output=requestOutput(t,{format:'value',items},'single');
  assert.equal(exactAnswer(t,output,'').text,'17');
  t.observe('new',row,text,boxes);
  assert.throws(()=>exactAnswer(t,output,''));
  assert.notEqual(draftFact(randomUUID(),'O1'),draftFact(randomUUID(),'O1'));
});

test('failure before execution, cyclic output and cancellation each close once',async()=>{
  const r=new ToolRegistry();
  const cycle:Record<string,unknown>={ok:true};cycle.self=cycle;
  r.register({name:'cycle',description:'',parameters:{type:'object',properties:{},additionalProperties:false},idempotent:true,timeoutMs:500,execute:async()=>cycle as {ok:boolean}});
  assert.equal((await r.dispatch('cycle',{})).ok,false);
  r.onAttempt=()=>{throw new Error('private detail');};
  assert.equal((await r.dispatch('cycle',{})).error_code,'tool_delivery_failed');
  assert.equal((await r.dispatch('cycle',{},AbortSignal.abort())).error_code,'cancelled');
  assert.equal(r.calls.length,3);
  assert.doesNotMatch(JSON.stringify(r.calls),/private detail/);
});
