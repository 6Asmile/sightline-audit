import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {TaskContext} from '../src/agent/task-context.ts';
import {bindDelivery,deliveries,readyExcerpt} from '../src/agent/output-contract.ts';

function source(){
  const id=randomUUID(),ref=randomUUID(),fragment='「'+randomUUID()+'」\n  ü：'+randomUUID();
  const page=['heading',fragment,'extra',randomUUID()].join('\n');
  const t=new TaskContext(randomUUID(),randomUUID(),[{id,name:'archive.png',media_type:'image/png',size:10}]);
  t.observe(ref,{file:id,page:1,view:'ocr',observation:ref},page);
  t.update({intent:'consult'});
  bindDelivery(t,'single',ref,'verbatim');
  return {id,ref,fragment,page,t};
}
test('a reader can deliver only the exact selected OCR passage without including adjacent rows',()=>{
  const {fragment,t,ref}=source();
  assert.equal(deliveries(t,fragment)[0].text,fragment);
  assert.equal(readyExcerpt(t,'single'),false);
  assert.throws(()=>deliveries(t,fragment+' altered'),{code:'output_mismatch'});
  t.update({output:{format:'verbatim',parts:[{ref,quote:fragment}]}});
  assert.equal(readyExcerpt(t,'single'),true);
  assert.equal(deliveries(t,'ignored')[0].text,fragment);
});
test('whole, selection, repeated matches and stale observations remain separate',()=>{
  const {page,fragment,t,ref,id}=source();
  t.update({output:{format:'verbatim',selection:'whole',parts:[{ref}]}});
  assert.equal(deliveries(t,fragment)[0].text,page);
  t.observe(ref,{file:id,page:1,view:'ocr'},page+'\n'+fragment);
  t.update({output:{format:'verbatim',selection:'excerpt',parts:[{ref}]}});
  assert.throws(()=>deliveries(t,fragment),{code:'output_mismatch'});
  assert.throws(()=>deliveries(t,page+'\n'+fragment),{code:'output_mismatch'});
  assert.throws(()=>t.update({output:{format:'verbatim',parts:[{ref,quote:fragment}]}}),{code:'output_mismatch'});
  t.update({output:{format:'verbatim',parts:[{ref,start:page.length+1,end:page.length+1+fragment.length}]}});
  assert.equal(deliveries(t,'')[0].text,fragment);
  t.update({retire_files:[id]});
  assert.throws(()=>deliveries(t,fragment),{code:'output_mismatch'});
});
test('a narrow passage lists only source references actually present in the answer',()=>{
  const {t,ref,id,fragment}=source();
  const second=randomUUID(),next=randomUUID();
  t.observe(second,{file:id,page:2,view:'ocr',observation:second},next);
  bindDelivery(t,'single',second,'verbatim','excerpt');
  assert.deepEqual(deliveries(t,fragment)[0].sources,[ref]);
  assert.deepEqual(deliveries(t,next)[0].sources,[second]);
});
test('rereading the same source cannot silently widen explicit selected spans',()=>{
  const {t,ref,fragment,page}=source();
  t.update({output:{format:'verbatim',selection:'excerpt',parts:[{ref,quote:fragment}]}});
  bindDelivery(t,'single',ref,'verbatim');
  assert.equal(deliveries(t,'')[0].text,fragment);
  assert.throws(()=>t.update({output:{format:'verbatim',selection:'excerpt',parts:[{ref,start:0,end:page.length}]}}),{code:'output_mismatch'});
  assert.throws(()=>t.update({output:{format:'verbatim',selection:'whole',parts:[{ref,quote:fragment}]}}),{code:'output_mismatch'});
  assert.throws(()=>t.update({output:{format:'summary',selection:'excerpt'}}),{code:'output_mismatch'});
});

test('a selector can preserve the original line endings of a document without trimming its content',()=>{
  const id=randomUUID(),part=' '+randomUUID()+'\r\n\t'+randomUUID(),body='\r\n'+part+'\r\n';
  const task=new TaskContext(randomUUID(),randomUUID(),[{id,name:'input.txt',media_type:'text/plain',size:body.length}]);
  task.addSource(id+':0',body);
  bindDelivery(task,'single',id+':0','verbatim','excerpt');
  assert.equal(deliveries(task,part.replace('\r\n','\n'))[0].text,part);
  assert.throws(()=>deliveries(task,'not in source'),{code:'output_mismatch'});
});
