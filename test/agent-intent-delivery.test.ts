import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {TaskContext} from '../src/agent/task-context.ts';
import {bindDelivery,deliveries,needsExcerptSelection,readyExcerpt} from '../src/agent/output-contract.ts';
import {canDraft,restrictEffect} from '../src/agent/review-decision.ts';
import {capabilities,accessDecision,userLimits} from '../src/chat-intent.ts';

const message='请核验这批样品的交接单并记入台账。';
const basis={source:'message',quote:message,reason:'原话要求核验并留存结论'};
function fixture(prompt=message){
  const id=randomUUID(),ref=randomUUID(),lines=[randomUUID(),'  '+randomUUID(),randomUUID(),randomUUID()];
  const task=new TaskContext(randomUUID(),prompt,[{id,name:'transfer.png',media_type:'image/png',size:20}]);
  task.observe(ref,{file:id,page:4,observation:ref,view:'ocr'},lines.join('\r\n'));
  return {task,id,ref,lines};
}
test('intent | a mistaken read can be corrected with the current user source without changing access',()=>{
  const {task}=fixture();
  task.update({intent:'consult',output:{format:'summary'}});
  assert.equal(canDraft(task,'single'),false);
  assert.throws(()=>task.update({intent:'audit'}),{code:'permission_denied'});
  for(const invalid of [{...basis,source:'material'},{...basis,quote:randomUUID()},{...basis,reason:' '}]){
    assert.throws(()=>task.update({intent:'audit',intent_basis:invalid}));
    assert.equal(task.intent,'consult');
  }
  task.update({intent:'audit',intent_basis:basis});
  assert.ok(canDraft(task,'single'));
  assert.equal(task.snapshot().intent_origin?.message,task.messageRef);
  assert.equal(accessDecision(capabilities.get('commit_audit'),'employee','manual',userLimits('请先确认'),'propose'),'confirm');
  assert.equal(accessDecision(capabilities.get('commit_audit'),'employee','dialogue',userLimits(message),'propose'),'denied');
});
test('intent | citing the current request without changing the intent cannot grant a new action',()=>{
  const {task}=fixture();
  const missing=(e:any)=>e.code==='permission_denied'&&e.issues?.[0].field_path==='intent';
  assert.throws(()=>task.update({intent_basis:basis}),missing);
  task.update({intent:'preview'});
  assert.throws(()=>task.update({intent_basis:{...basis,source:randomUUID()}}),{code:'permission_denied'});
  assert.throws(()=>task.update({intent_basis:{...basis,quote:randomUUID()}}),{code:'permission_denied'});
  task.update({intent_basis:basis,clarification:'有新的材料吗？'});
  assert.equal(task.intent,'preview');
  assert.equal(task.clarification,'有新的材料吗？');
  assert.ok(restrictEffect(task,'write'));
  assert.throws(()=>task.update({intent:'audit'}),{code:'permission_denied'});
});
test('intent | an explicit prohibition, preview or exact output cannot be upgraded by an interpretation',()=>{
  for(const prompt of ['仅查看。','先预览，不要提交。','撤销授权。']){
    const {task}=fixture(prompt);
    task.update({intent:'consult'});
    assert.throws(()=>task.update({intent:'audit',intent_basis:{...basis,quote:prompt}}),{code:'permission_denied'});
    assert.ok(restrictEffect(task,'write'));
  }
  const {task,ref}=fixture();
  task.update({intent:'consult'});
  bindDelivery(task,'single',ref,'verbatim','excerpt');
  assert.throws(()=>task.update({intent:'audit',intent_basis:basis}),{code:'permission_denied'});
  task.issues.push({id:'other',title:'清点'});
  task.stage({intent:'preview'},'other').apply();
  task.stage({intent:'audit',intent_basis:basis},'other').apply();
  assert.ok(canDraft(task,'other'));
  assert.ok(restrictEffect(task,'write','single'));
  assert.equal(task.intent,'consult');
});
test('delivery | a whole read cannot override an explicit scope, including after another read',()=>{
  const quote='只需要交接单中的一行，按原文。';
  const {task,ref,id,lines}=fixture(quote);
  const requirement={source:'message',quote,selection:'excerpt' as const,lines:1,page:4,file:id};
  task.update({intent:'consult',output:{format:'verbatim',requirement}});
  bindDelivery(task,'single',ref,'verbatim','whole');
  assert.equal(readyExcerpt(task,'single'),false);
  assert.ok(needsExcerptSelection(task,lines.join('\n')));
  assert.throws(()=>deliveries(task,lines.join('\n')),{code:'output_mismatch'});
  assert.throws(()=>deliveries(task,lines.slice(0,2).join('\n')),{code:'output_mismatch'});
  const [selected]=deliveries(task,lines[1]);
  assert.equal(selected.text,lines[1]);
  assert.equal(selected.scope_checked,true);
  assert.throws(()=>task.update({output:{format:'verbatim',selection:'whole',parts:[{ref}]}}));
  const wrong=randomUUID();
  task.observe(wrong,{observation:wrong,file:id,page:3,view:'ocr'},lines.join('\n'));
  assert.throws(()=>task.update({output:{format:'verbatim',parts:[{ref:wrong,quote:lines[0]}]}}));
  assert.equal(deliveries(task,lines[1])[0].text,lines[1]);
});
test('delivery | require an original instruction and refuse omitted or reordered source spans',()=>{
  const quote='请按文中的顺序选取三处。';
  const {task,lines,ref}=fixture(quote);
  const requirement={source:'message',quote,order:'source' as const,items:3};
  const parts=lines.slice(1).map(quote=>({ref,quote}));
  assert.throws(()=>task.update({output:{format:'fields',parts,requirement:{...requirement,quote:randomUUID()}}}));
  assert.throws(()=>task.update({output:{format:'fields',parts:parts.slice(1),requirement}}));
  assert.throws(()=>task.update({output:{format:'fields',parts:parts.slice().reverse(),requirement}}));
  task.update({output:{format:'fields',parts,requirement}});
  assert.equal(deliveries(task,'')[0].text,lines.slice(1).join('\n'));
});
test('delivery | when no source range matched, an excerpt never widens to the whole document',()=>{
  const {task,id}=fixture();
  const ref=id+':0';
  task.addSource(ref,randomUUID());
  bindDelivery(task,'single',ref,'verbatim','excerpt');
  assert.throws(()=>deliveries(task,'其他内容'),{code:'output_mismatch'});
});

test('intent | explicitly read-only requests and a quoted action cannot grant a write or a trial',()=>{
  for(const text of ['只读。','仅限查阅材料。','只看原文。','只需摘录文件，不要进行写入。']){
    const limits=userLimits(text);
    for(const name of ['audit_uploaded_product','open_supplier_case','commit_audit']){
      assert.equal(accessDecision(capabilities.get(name),'employee','full',limits,'propose'),'denied',name+' '+text);
    }
    assert.equal(accessDecision(capabilities.get('read_chat_attachment'),'employee','full',limits,'propose'),'attachment');
  }
  assert.equal(userLimits('工单要求核验。引文：“只读。”').noTrial,false);
  assert.equal(userLimits('只读取第二页，审核并确认登记。').page,2);
});
test('intent | separate business objects, supported channels, and confirmation describe each registered tool',()=>{
  for(const [,cap] of capabilities) {
    assert.ok(cap.reference_types.length);
    assert.deepEqual([...cap.modes].sort(),['full','llm','manual']);
    assert.equal(cap.modes.some(x=>x==='dialogue'),false);
  }
  const create=capabilities.get('open_supplier_case')!;
  assert.equal(create.target,'product');
  assert.ok(create.reference_types.includes('material'));
  assert.equal(create.changes_existing,false);
  assert.equal(capabilities.get('register_supplier_receipt')?.changes_existing,true);
});
