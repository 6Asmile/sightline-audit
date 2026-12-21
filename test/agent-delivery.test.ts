import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {toolShelf,toolGroups,capabilities} from '../src/chat-intent.ts';
import {TaskContext} from '../src/agent/task-context.ts';
import {excerpts,lineDifferences,rereadTarget} from '../src/agent/output-contract.ts';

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

import {createRuleIndex,rankRules,defaultRetrievers} from '../src/agent/rule-retriever.ts';

test('re-reading binds original page, preserves transcription and exposes differing Unicode spans',()=>{
  const file={id:randomUUID(),name:'source.png',size:231,media_type:'image/png'};
  const task=new TaskContext(randomUUID(),'抄录',[file]),ref=randomUUID();
  const text='🌐０７O';
  task.observe(ref,{file:file.id,view:'ocr',page:3,scope:'full',observation:ref},text,[[0,0,.5,.5]]);
  const result=rereadTarget(task,excerpts(ref,text).items[0].ref);
  assert.equal(result.page,3);
  assert.equal(result.file,file.id);
  assert.deepEqual(lineDifferences(text,'🌐０7O'),{at:3,first:'７',second:'7'});
  assert.deepEqual(lineDifferences(text,text+'!'),{at:5,first:'',second:'!'});
  assert.equal(lineDifferences(text,text),undefined);
});
test('explicit search survives repeated background, keeps contextual candidates and works in either order',()=>{
  for(const titles of [['甲乙丙','丁戊己'],['丁戊己','甲乙丙']]){
    const index=createRuleIndex(titles.map(title=>({title,text:title,fields:[],roles:[],focus:[]})));
    const search=(text:string)=>rankRules({text,context:'丁戊己 '.repeat(700)},index,defaultRetrievers()).map(i=>titles[i]);
    assert.deepEqual(search('甲乙丙'),['甲乙丙','丁戊己']);
    assert.deepEqual(search(''),['丁戊己']);
  }
});

import {Script,call,returns,startLab,hasTool,type Packet} from './decision-gateway.ts';

class ApprovalPeer extends Script {
  file="";
 override respond(p:Packet){
   this.main.push(returns(p));
   return [call('read_chat_attachment',{id:this.file,view:'image',intent:'audit'}),'正在等待批准。',call('find_audit_rules',{query:'核对'}),'请同意后继续。',call('find_audit_rules',{query:'登记'}),'已经停止。'][this.main.length-1]??'已停止。';
 }
}
test('two premature stops after actual approvals, then refuse',{skip:process.env.AUDIT_AGENT_ACCEPTANCE!=='1'},async t=>{
 const lab=await startLab('sliding',{script:r=>new ApprovalPeer(r)});
 t.after(lab.close);
 const c=await lab.open('manual',['ticket']);
 (c.script as ApprovalPeer).file=c.files.ticket;
 const start=await c.send('请逐步征求我同意，核对这张材料并完成审核。');
 const cards=new Set();
 for(const allow of [true,true,false]){
   const row=await c.wait(true);
   const id=row.approvals[0].id;
   assert.ok(!cards.has(id));
   cards.add(id);
   await lab.api(c.path+'/approval',{id,allow});
 }
 const turn=await c.wait();
 const events=turn.steps.filter((x:Packet)=>['completion_check','approval_wait','approval_decision'].includes(x.kind));
 assert.equal(turn.state,'completed');
 assert.equal(c.script.main.length,6);
 assert.equal(events.filter((x:Packet)=>x.kind==='completion_check').length,2);
 assert.equal((await c.records(start.id)).length,0);
});

class ReadingPeer extends Script {
  asImage=false;
  file="";
  readings=0;
  sawCrop=false;
  override respond(p:Packet){
    if(!p.stream){
      this.readings++;
      return JSON.stringify({lines:[{text:this.readings===1?'AB-07Q':'AB-070',bbox_2d:[105,250,854,676]}]});
    }
    assert.ok(hasTool(p,'read_chat_attachment'));
    if(this.main.length===3)this.sawCrop=p.input.some((m:Packet)=>m.type==='function_call_output'&&
      Array.isArray(m.output)&&m.output.some((part:Packet)=>part.type==='input_image'));
    const history=returns(p);
    this.main.push(history);
    if(this.main.length===1)return call('read_chat_attachment',{id:this.file,view:'ocr',intent:'consult'});
    const line=history.find(h=>h.items?.length)?.items[0].ref;
    assert.ok(line,JSON.stringify(history).slice(-400));
    if(this.main.length===2)return call('read_chat_attachment',{recheck_line:line,page:2});
    if(this.main.length===3)return call('read_chat_attachment',{recheck_line:line,...(this.asImage&&{view:'image'})});
    return '两次读取的末位不同。';
  }
}
for(const asImage of [false,true])test('original page, reject mismatch, only line reference for zoom and compare'+(asImage?' with image mode':''),{skip:process.env.AUDIT_AGENT_ACCEPTANCE!=='1'},async t=>{
 const lab=await startLab('sliding',{script:r=>new ReadingPeer(r)});
 t.after(lab.close);
 const c=await lab.open('full',['ticket']);
 (c.script as ReadingPeer).file=c.files.ticket;
 (c.script as ReadingPeer).asImage=asImage;
 const start=await c.send('看看这段原文，帮我比对两次读取的结果。');
 const turn=await c.wait();
 const history=c.script.main.at(-1) as Packet[];
 assert.equal(turn.state,'completed');
 assert.equal((c.script as ReadingPeer).readings,2);
 assert.equal((c.script as ReadingPeer).sawCrop,true);
 assert.equal(history[0].items[0].text,'AB-07Q');
 assert.equal(history[1].ok,false);
 const result=history.find(h=>h.comparison)!;
 assert.deepEqual(result.comparison.difference,{at:6,first:'Q',second:'0'});
 assert.equal(result.page,1);
 assert.notEqual(result.observation,history[0].observation);
 assert.equal((await c.records(start.id)).length,0);
});

test('resume preserves preview and requests a distinct permission for the next action',{skip:process.env.AUDIT_AGENT_ACCEPTANCE!=='1'},async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open('manual',['ticket']);
  c.script.actions.push(
    ()=>call('update_audit_task',{intent:'preview',goal:'核实材料',wait_for_user:true,confirm_each:true}),
    p=>{
      const resumed=returns(p).at(-1);
      assert.equal(resumed?.state,'resumed');
      assert.equal(resumed?.intent,'preview');
      return '我可以读取这张材料吗？';
    },
    ()=>call('read_chat_attachment',{id:c.files.ticket,view:'image'}),
    ()=>'已停止。');
  const start=await c.send('请核对材料，每个操作都要我确认，只要草稿。');
  const first=(await c.wait(true)).approvals[0];
  await lab.api(c.path+'/approval',{id:first.id,allow:true});
  const second=(await c.wait(true)).approvals[0];
  assert.notEqual(first.id,second.id);
  assert.equal(second.tool,'read_chat_attachment');
  assert.equal(c.script.main.at(-1)?.tool_choice,'required');
  assert.notEqual(c.script.main[0].tool_choice,'required');
  await lab.api(c.path+'/approval',{id:second.id,allow:false});
  await c.wait();
  assert.equal((await c.records(start.id)).length,0);
});

test('explicit suspension keeps trial and registration disabled even after a wait',async()=>{
  const {userLimits}=await import('../src/chat-intent.ts');
  const limits=userLimits('请先暂停，继续后逐次征求同意，只出草稿。');
  assert.equal(limits.noTrial,true);
  assert.equal(limits.noChanges,true);
});
test('only current requested OCR lines are offered for re-reading',async()=>{
  const {excerptOptions,recordRead}=await import('../src/agent/output-contract.ts');
  const file={id:randomUUID(),name:'page.png',size:80,media_type:'image/png'};
  const quote='只抄录指针颜色',task=new TaskContext(randomUUID(),quote,[file]);
  const ref=randomUUID(),text='坐标：甲\n指针颜色：白色';
  task.observe(ref,{file:file.id,page:1,view:'ocr',scope:'full',observation:ref},text,[[0,0,.2,.2],[.2,.2,.4,.4]]);
  recordRead(task,'single',ref,'consult','value','excerpt',{source:'message',quote,fields:['指针颜色'],items:1,selection:'excerpt'});
  assert.deepEqual(excerptOptions(task),[{line:excerpts(ref,text).items[1].ref,field:'指针颜色',page:1}]);
  task.addMessage('改为解释用途',[]);
  assert.deepEqual(excerptOptions(task),[]);
});

test('draft permission remains separate from recording, revocation, dialogue and read only requests',async()=>{
  const {accessDecision,userLimits}=await import('../src/chat-intent.ts');
  const decide=(input:string,name:string)=>accessDecision(capabilities.get(name),'employee','full',userLimits(input),'propose');
  const prompt='请准备审核草稿，暂不正式登记。';
  assert.equal(decide(prompt,'audit_uploaded_product'),'audit');
  for(const tool of ['commit_audit','open_supplier_case']) assert.equal(decide(prompt,tool),'denied');
  for(const clause of ['仅限查阅','禁止试审','撤回授权','请暂停','不要生成草稿'])
    assert.equal(decide(clause+'，暂不登记。','audit_uploaded_product'),'denied');
  assert.equal(accessDecision(capabilities.get('audit_uploaded_product'),'employee','dialogue',userLimits(prompt),'propose'),'denied');
});

test('dates keep the selected source span across display forms and reject ambiguous or invalid days',async()=>{
  const {calendarDay}=await import('../src/agent/task-context.ts');
  const when='2032 年 2 月 29 日',quote='审核日期为 '+when;
  const t=new TaskContext(randomUUID(),'签发日期：2032-01-10。'+quote,[]);
  assert.equal(t.snapshot().review_date,'2032-02-29');
  assert.equal(t.declared.find(d=>d.key==='review_date')?.quote,quote);
  assert.equal(calendarDay('２０３２ ／ ２ ／ ２９'),'2032-02-29');
  assert.throws(()=>calendarDay('2031 年 2 月 29 日'));
  const wrong=new TaskContext(randomUUID(),'生产日期：'+when,[]);
  assert.throws(()=>wrong.update({review_date:'2032-02-29',sources:{review_date:{source:'message',quote:when}}}));
  const two=new TaskContext(randomUUID(),quote+'，审核日期为 2032-03-01',[]);
  assert.equal(two.snapshot().review_date,null);
});

test('unit aliases preserve exact measurement and reject mismatched dimensions',async()=>{
  const {readDeclaration}=await import('../src/agent/quantity.ts');
  const text='12.5 centimeters';
  const v=readDeclaration('length_mm',125,text,0,text.length);
  assert.equal(v.value,125);
  assert.equal(v.quantity?.original_unit,'centimeters');
  assert.equal(v.quantity?.unit,'mm');
  assert.throws(()=>readDeclaration('weight_g',125,text,0,text.length));
});

test('repeated OCR values preserve distinct page references without cross-file reuse',async()=>{
  const {readingHints}=await import('../src/agent/output-contract.ts');
  const files=Array.from({length:2},()=>({id:randomUUID(),name:'doc.png',size:70,media_type:'image/png'}));
  const t=new TaskContext(randomUUID(),'逐份核对',files),refs:string[]=[];
  for(const file of files){
    const ref=randomUUID(),line='编号：'+t.messageRef;
    t.observe(ref,{file:file.id,view:'ocr',page:1,scope:ref,observation:ref},line,[[0,0,1,1]]);
    refs.push(excerpts(ref,line).items[0].ref);
  }
  assert.deepEqual(readingHints(t),{fields:['编号'],repeated:[refs]});
  t.update({retire_files:[files[0].id]});
  assert.deepEqual(readingHints(t).repeated,[]);
});

test('a missing preview is revisited independently of registration permission',()=>{
 const state:CompletionState={material:true,draft:false,refused:false,restricted:true,
   changing:false,completed:false,candidates:true,issue:false,missingPreview:true,intent:'preview'};
 assert.equal(reviewOpportunity(state),'prepare_draft');
 for(const change of [{waiting:true},{refused:true},{clarification:'请确认来源'},{changing:true},{completed:true},{missingPreview:false}])
   assert.equal(reviewOpportunity({...state,...change}),undefined);
});
test('manual consultation | hide empty draft and ask for a real read before reporting a decision',
 {skip:process.env.AUDIT_AGENT_ACCEPTANCE!=='1'},async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open('manual',['ticket']);
  c.script.actions.push(p=>{
    assert.equal(hasTool(p,'inspect_audit_draft'),false);
    return call('update_audit_task',{intent:'consult',confirm_each:true,goal:'查看上传材料'});
  },()=>'请允许查看。',p=>{
    assert.equal(hasTool(p,'inspect_audit_draft'),false);
    assert.equal(p.tool_choice,'required');
    return call('read_chat_attachment',{id:c.files.ticket,view:'image'});
  },()=>'已停止。');
  const start=await c.send('请查看附页，每次操作请先确认。');
  const card=(await c.wait(true)).approvals[0];
  assert.equal(card.tool,'read_chat_attachment');
  await lab.api(c.path+'/approval',{id:card.id,allow:false});
  const turn=await c.wait();
  assert.equal(turn.steps.filter((s:Packet)=>s.kind==='approval_wait').length,1);
  assert.equal(turn.steps.some((s:Packet)=>s.kind==='material_view'),false);
  assert.equal((await c.records(start.id)).length,0);
});

test('direct empty draft inspection cannot create an approval or draft',
 {skip:process.env.AUDIT_AGENT_ACCEPTANCE!=='1'},async t=>{
  const lab=await startLab();
  t.after(lab.close);
  const c=await lab.open('manual',['ticket']);
  c.script.actions.push(()=>call('inspect_audit_draft',{}),()=>'没有可查记录。');
  const start=await c.send('查看有无审核草稿。');
  const turn=await c.wait();
  assert.equal(turn.steps.filter((s:Packet)=>s.kind==='approval_wait').length,0);
  assert.equal((await c.records(start.id)).length,0);
});
