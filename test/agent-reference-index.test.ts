import assert from 'node:assert/strict';
import test from 'node:test';
import {randomInt,randomUUID} from 'node:crypto';
import {TaskContext} from '../src/agent/task-context.ts';
import {taskContract} from '../src/agent/task-contract.ts';
import {referenceIndex} from '../src/agent/reference-index.ts';
import {declarationConflicts,competingMeasures} from '../src/agent/declaration-conflicts.ts';
import {RuleBindings} from '../src/rule-directory.ts';
import {userLimits} from '../src/chat-intent.ts';
import {ToolDelivery} from '../src/agent/tool-delivery.ts';
import {sha256} from '../src/protocol.ts';

function subject(){
  const field='shell_'+randomUUID().slice(-4)+'_mm',raw=randomInt(10,80),value=raw*10;
  const sentence=field+' = '+raw+' cm',file=randomUUID();
  const task=new TaskContext(randomUUID(),sentence,[{id:file,name:'original.png',size:77,media_type:'image/png'}]);
  task.update({intent:'audit',declarations:{[field]:value},sources:{[field]:{quote:raw+' cm',source:'message'}}});
  return {task,field,value,file,raw};
}
test('references | an equivalent measurement in other units is not an amendment, a contrary one needs review',()=>{
  const {task,field,value}=subject();
  task.addMessage(field+' = '+value+' mm',[]);
  assert.deepEqual(declarationConflicts(task),[]);
  assert.deepEqual(competingMeasures(task,1),[]);
  task.addMessage('另有 '+value+' g',[]);
  assert.deepEqual(competingMeasures(task,1),[]);
  const quote=(value-1)+' mm';
  task.addMessage(field+' = '+quote,[]);
  assert.equal(declarationConflicts(task)[0].field,field);
  assert.equal(competingMeasures(task,1)[0].fields[0],field);
  task.update({declarations:{[field]:value-1},sources:{[field]:{quote,source:'message'}}});
  assert.deepEqual(declarationConflicts(task),[]);
  assert.equal(task.metadata[field],value-1);
});
test('references | projections isolate issues, identify retired versions and distinguish observations from text',()=>{
  const {task,field,value,file}=subject(),original=task.declared[0].ref;
  const bindings=new RuleBindings(),limits=userLimits('');
  const ref=randomUUID();
  task.observe(ref,{file,page:1,view:'image',observation:ref});
  const quote=(value+9)+' mm';
  task.addMessage(field+' = '+quote,[]);
  task.update({declarations:{[field]:value+9},sources:{[field]:{source:'message',quote}}});
  task.issues.push({id:'new',title:'另件'});
  const index=(issue:string)=>referenceIndex(task.forIssue(issue),taskContract(task,issue,limits),bindings);
  const rows=index('single').rows;
  const old=rows.find(r=>r.ref===original)!;
  assert.equal(old.active,false);
  assert.deepEqual(old.allowed_uses,[]);
  assert.equal(old.superseded_by,task.declared[0].ref);
  assert.equal(rows.find(r=>r.ref===old.superseded_by)!.unit,'mm');
  assert.ok(!index('new').rows.some(r=>r.ref===original||r.ref===old.superseded_by));
  assert.ok(!rows.find(r=>r.ref===ref)!.allowed_uses!.includes('parts'));
  assert.deepEqual(index('single').rows,rows);
});
test('wire | no matching on similar text, repeated names, embedded tool results or an ambiguous call id',()=>{
  const tracer=new ToolDelivery();
  const id=randomUUID(),ref=sha256(id),key=randomUUID();
  const r={type:'function_call_output',call_id:id,output:'status'};
  tracer.proposed(ref,key);
  assert.deepEqual(tracer.received(JSON.stringify({input:[{role:'user',content:JSON.stringify(r)}]})),[]);
  assert.deepEqual(tracer.received(JSON.stringify({input:[{...r,call_id:id+'x'}]})),[]);
  const body=JSON.stringify({input:[r]});
  assert.equal(tracer.received(body)[0].invocation_ref,key);
  assert.deepEqual(tracer.received(body),[]);
  tracer.proposed(ref,randomUUID());
  tracer.proposed(ref,randomUUID());
  assert.deepEqual(tracer.received(body),[]);
});

test('wire identity | a folded page reader follows the current parent session turn',async()=>{
  const {ToolRegistry}=await import('../src/react-tool-registry.ts');
  const {ContextPages}=await import('../src/agent/budget.ts');
  const pages=new ContextPages();
  const received:number[]=[];
  const registry=new ToolRegistry(event=>{if(event.type==='registry_dispatch') received.push(event.turn!);});
  const read=registry.pageReader(pages);
  for(const turn of [2,8]){
    registry.turn=turn;
    const text=randomUUID();
    pages.fold({type:'text',text});
    const value=await read.execute(randomUUID(),{ref:sha256('text:'+text).slice(0,24)},undefined,undefined,
      {} as Parameters<typeof read.execute>[4]);
    assert.ok(JSON.stringify(value.content).includes(text));
  }
  assert.deepEqual(received,[2,8]);
});
