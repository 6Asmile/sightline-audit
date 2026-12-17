import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {toolShelf,toolGroups,capabilities} from '../src/chat-intent.ts';
import {TaskContext} from '../src/agent/task-context.ts';
import {excerpts} from '../src/agent/output-contract.ts';

test('discovery is additive, role scoped and local to the current conversation',()=>{
  const a=toolShelf(),b=toolShelf();
  for(const [group,names] of toolGroups){
    assert.ok(names.every(n=>capabilities.get(n)?.roles.includes('employee')&&!a.visible(n)));
    assert.deepEqual(a.reveal(group),names);
    assert.ok(names.every(n=>a.visible(n)&&!b.visible(n)));
  }
  assert.deepEqual(b.reveal('invalid'),[]);
});
test('OCR lines support interpretations without granting declaration authority',()=>{
  const file={id:randomUUID(),name:'form.png',size:10,media_type:'image/png'};
  const task=new TaskContext(randomUUID(),'查看材料',[file]);
  const text='位置：东\n位置：东',id=randomUUID();
  task.observe(id,{scope:'a',file:file.id,view:'ocr',page:1,observation:id},text,[[0,0,1,.3],[0,.5,1,1]]);
  const row=excerpts(id,text).items[1];
  const reading=(source:string,quote=row.text)=>({interpretations:[{key:'location',meaning:row.text,rationale:'原件',citations:[{source,quote}]}]});
  assert.throws(()=>task.update(reading(id)));
  assert.throws(()=>task.update(reading(row.ref,'其他')));
  task.update(reading(row.ref));
  assert.deepEqual(task.readings[0].observation_refs,[id]);
  assert.equal(task.readings[0].file,file.id);
  assert.equal(task.readings[0].observed_text?.[0].offset,text.lastIndexOf(row.text));
  assert.deepEqual(task.metadata,{});
  assert.throws(()=>task.update({declarations:{location:'东'},sources:{location:{source:row.ref,quote:row.text}}}));
  task.observe('new',{scope:'a',file:file.id,view:'ocr',page:1},text);
  assert.throws(()=>task.update(reading(row.ref)));
});

import {lineRegion,originalBox} from '../src/agent/output-contract.ts';
import {RunBudget} from '../src/agent/budget.ts';
import {reviewOpportunity,type CompletionState} from '../src/agent/task-progress.ts';

test('the decision window borrows only available local capacity, never more requests',()=>{
  const b=new RunBudget({window:64000,output:4000,timeout:60000,maxToolCalls:8,maxTurns:6});
  const before=b.snapshot().requests;
  b.turns=4;b.calls=5;b.allowContinuation(9);
  assert.equal(b.turnLimit,7);
  b.calls=8;b.allowContinuation(9);
  assert.equal(b.turnLimit,7);
  assert.deepEqual(b.snapshot().requests,before);
});
test('an unanswered approval requirement is distinct from a question or a live card',()=>{
  const base:CompletionState={material:true,approvalMissing:true,draft:false,refused:false,restricted:false,
    changing:false,completed:false,candidates:false,issue:false};
  assert.equal(reviewOpportunity(base),'authorization');
  for(const extra of [{waiting:true},{refused:true},{clarification:'which item?'},{changing:true},{completed:true}])
    assert.equal(reviewOpportunity({...base,...extra}),undefined);
});
test('cropped re-reading is tied to one page, original offsets and active text',()=>{
  const file={id:randomUUID(),name:'paper.png',size:100,media_type:'image/png'};
  const t=new TaskContext(randomUUID(),'核实原文',[file]);
  const ref=randomUUID(),text='Ａ-007\nＡ-007';
  const info={file:file.id,view:'ocr',page:2,scope:'full',observation:ref};
  t.observe(ref,info,text,[[0,0,.1,.1],[.25,.5,.75,.75]]);
  const id=excerpts(ref,text).items[1].ref;
  const {crop,original}=lineRegion(t,id,file.id,2,[1600,1600]);
  assert.equal(original,'Ａ-007');
  assert.deepEqual(originalBox(crop,[0,0,1,1]),[.1875,.4375,.8125,.8125]);
  assert.throws(()=>lineRegion(t,id,file.id,1,[100,100]));
  assert.throws(()=>lineRegion(t,id,randomUUID(),2,[100,100]));
  t.observe(randomUUID(),info,'changed',[[0,0,1,1]]);
  assert.throws(()=>lineRegion(t,id,file.id,2,[100,100]));
});
test('capability catalog follows current permission and group discovery never grants it',()=>{
  const name='read_audit_records',s=toolShelf(n=>n===name);
  assert.deepEqual(s.catalog().map(g=>g.group),['records']);
  assert.deepEqual(s.reveal('supplier'),[]);
  assert.deepEqual(s.reveal('records'),[name]);
  assert.equal(s.visible('cancel_audit_run'),false);
  assert.equal([...toolGroups.values()].flat().length,19);
});
