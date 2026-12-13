import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {TaskContext} from '../src/agent/task-context.ts';
import {reviewBoundary} from '../src/agent/task-progress.ts';
import {readResume,saveResume} from '../src/agent/audit-resume.ts';
import {RunBudget} from '../src/agent/budget.ts';
import {captureHandoff} from '../src/agent/audit-handoff.ts';
import {userLimits} from '../src/chat-intent.ts';
import {sha256} from '../src/protocol.ts';
import {bindDelivery,deliveries} from '../src/agent/output-contract.ts';
import {VerdictRepair} from '../src/agent/verdict-repair.ts';
import type {AuditEvidenceRegistry,ImageSource} from '../src/audit-evidence-registry.ts';

test('a local reading amendment preserves independent interpretations until an explicit withdrawal',()=>{
  const text=randomUUID();
  const task=new TaskContext(randomUUID(),text,[]);
  const row=(key:string)=>({key,meaning:randomUUID(),rationale:'alternative',citations:[{source:'message',quote:text}]});
  const a=row(randomUUID()),b=row(randomUUID());
  task.update({interpretations:[a,b]});
  const stable=task.readings[1].ref;
  task.update({interpretations:[row(a.key)]});
  assert.equal(task.readings.find(x=>x.key===b.key)?.ref,stable);
  assert.equal(task.readings.length,2);
  task.update({interpretations:[]});
  assert.equal(task.readings.length,0);
});

test('paginated copies require a contiguous original and preserve the separator already in the file',()=>{
  const id=randomUUID(),a=randomUUID()+'：x(9)!\r\n',b='② '+randomUUID();
  const task=new TaskContext(randomUUID(),randomUUID(),[{id,name:'f.txt',media_type:'text/plain',size:Buffer.byteLength(a+b)}]);
  task.addSource(id+':0',a,a.length);
  bindDelivery(task,'single',task.aliasOf(id+':0'),'verbatim');
  assert.throws(()=>deliveries(task,a),{code:'output_mismatch'});
  const next=id+':'+a.length;
  task.addSource(next,b);
  bindDelivery(task,'single',task.aliasOf(next));
  const [receipt]=deliveries(task,'summarized');
  assert.equal(receipt.text,a+b);
  assert.equal(receipt.source_matched,true);
  task.update({retire_files:[id]});
  assert.throws(()=>deliveries(task,'restored'),{code:'output_mismatch'});
});

test('a private resume preserves review counts but grants no new independent rechecks',()=>{
  const prompt=randomUUID(),turn=randomUUID(),draft=randomUUID();
  const scope={owner:randomUUID(),conversation:randomUUID(),turn,issue:'single'};
  const owner:Parameters<typeof saveResume>[0]={scope,prior:[],turn:{
    id:turn,prompt,answer:'',files:[],steps:[],mode:'full',model:'local',state:'error',error:null,started_at:new Date(),finished_at:null}};
  const fresh=()=>new TaskContext(turn,prompt,[]);
  const task=fresh();
  task.drafts.set('single',{id:draft,revision:1});
  const input={scope,context:task.fingerprint(),metadata:{},promptDigest:sha256(prompt),target:{unit:randomUUID()},
    handoff:captureHandoff(task,'single',{},userLimits(prompt))};
  const ledger=new Map<string,number>();
  const source={id:'V1',material_id:randomUUID(),page_index:1,fact:randomUUID(),bbox:[0,0,.5,.5],kind:'vision'} as ImageSource;
  const repair=new VerdictRepair({} as AuditEvidenceRegistry,undefined,undefined,ledger);
  const key=repair.checkable(source,[]);
  repair.reviewed(key,source.id,false,{},new Set([source.id]));
  const meter=new RunBudget({window:128000,output:16000,timeout:60000,maxTurns:10,maxToolCalls:12,maxTokens:64000});
  const checkpoint=saveResume(owner,task,new Map([[draft,input]]),new Map(),meter.snapshot(),()=>true,ledger);
  assert.ok(checkpoint);
  const limits={turns:12,calls:14,timeout:70000,tokens:70000};
  assert.throws(()=>readResume({...owner,scope:{...scope,owner:randomUUID()}},checkpoint,fresh(),limits));
  const restored=readResume(owner,checkpoint,fresh(),limits);
  const next=new VerdictRepair({} as AuditEvidenceRegistry,undefined,undefined,new Map(restored.rejections));
  assert.equal(next.checkable(source,[]),key);
  next.reviewed(key,source.id,false,{},new Set([source.id]));
  assert.throws(()=>next.checkable({...source,id:'V7'},[]),{code:'evidence_not_supported'});
});

test('a batch crossing the review boundary keeps a resumable decision window',()=>{
  const state={draft:true,stalled:true,checkpointable:true,intent:'audit' as const,completed:false,restricted:false,
    refused:false,changing:false,material:true,candidates:true,issue:true};
  for(const left of [4,3,2,1,0]){
    const meter={remaining_turns:12,remaining_calls:12,requests:{remaining:left},remaining_ms:15000,
      remaining_tokens:5000,reserved_continuation:800} as Parameters<typeof reviewBoundary>[1];
    assert.equal(reviewBoundary(state,meter),left>0&&left<=3?'pause':undefined);
  }
});

test('renaming an already rejected observation cannot buy additional identical reviews',()=>{
  const repair=new VerdictRepair({} as AuditEvidenceRegistry);
  const s={id:'V1',material_id:randomUUID(),page_index:1,fact:randomUUID(),
    bbox:[0.12,0.2,0.4,0.6],kind:'vision'} as ImageSource;
  for(const id of ['V1','V2']) {
    const key=repair.checkable({...s,id},[]);
    repair.reviewed(key,id,false,{},new Set([id]));
  }
  assert.throws(()=>repair.checkable({...s,id:'V3'},[]),{code:'evidence_not_supported'});
  assert.doesNotThrow(()=>repair.checkable({...s,id:'V4',page_index:2},[]));
});
