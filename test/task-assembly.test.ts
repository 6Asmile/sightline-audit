import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {TaskContext,attachmentRef} from '../src/agent/task-context.ts';
import {captureHandoff,forSpecialist} from '../src/agent/audit-handoff.ts';
import {userLimits} from '../src/chat-intent.ts';
import {ValidationError} from '../src/agent/tool-problems.ts';
import {ReadingRepair} from '../src/agent/reading-repair.ts';
import type {Task} from '../src/protocol.ts';

function inputs(){
  const files=[0,1,2].map(()=>({id:randomUUID(),name:randomUUID()+'.png',media_type:'image/png',size:55,pages:1}));
  const t=new TaskContext(randomUUID(),randomUUID(),files);
  const refs=files.map((f,i)=>{
    const observation=randomUUID();
    t.observe(observation,{observation,file:f.id,page:1,scope:'view-'+i,view:'image'});
    return observation;
  });
  const item=(ref:string)=>({key:'place',meaning:randomUUID(),rationale:'“所在处”一栏',observation_refs:[ref]});
  return {files,t,refs,item};
}
test('cross-source relationships retain their actual page anchors and never become a new declaration or a single observation',()=>{
  const {t,files,refs,item}=inputs();
  t.update({interpretations:[{...item(refs[0]),file:files[0].name},item(refs[1]),{...item(''),key:'link',observation_refs:refs.slice(0,2)}]});
  assert.equal(t.readings[0].file,files[0].id);
  assert.equal(t.readings[2].file,undefined);
  assert.equal(t.readings[2].page,undefined);
  assert.equal(t.readings[2].comparison?.length,2);
  assert.equal(t.declared.length,0);
  const handoff=captureHandoff(t,'single',{},userLimits(''));
  const selected=(n:number)=>forSpecialist(handoff,{review_date:t.date,materials:files.slice(0,n).map(f=>({material_id:f.id,page_index:1,role:'product_photos'}))} as Task,false);
  assert.equal(selected(1).interpretations.length,1);
  assert.equal(selected(2).interpretations.length,3);
  t.update({retire_files:[files[0].id]});
  assert.deepEqual(t.readings.map(r=>r.file),[files[1].id]);
});
test('foreign references, wrong filenames, guessed scopes and explicit page mixtures are not accepted',()=>{
  const {t,files,refs,item}=inputs();
  for(const row of [
    {...item(refs[0]),file:files[1].name},{...item(refs[0]),file:files[1].id},
    {...item(refs[0]),observation_refs:[refs[0],refs[1]],page:1},
    {...item(refs[0]),observation_refs:[refs[0],randomUUID()]},
  ]) assert.throws(()=>t.update({interpretations:[row]}),{code:'task_fact_invalid'});
  assert.throws(()=>t.forIssue(randomUUID()),(e:unknown)=>e instanceof ValidationError&&e.issues[0].field_path==='issue'&&
    e.issues[0].available_refs?.[0]==='single');
  assert.deepEqual(t.readings,[]);
});
test('invalid rows are reported together, and only Pi can apply the surviving rows after validation',()=>{
  const {t,files,refs,item}=inputs();
  const batch=[item(refs[0]),item(randomUUID()),{...item(refs[1]),file:attachmentRef(files[2].id)}];
  const repairs=new ReadingRepair();
  const apply=(args:Record<string,unknown>)=>repairs.stage(t,'single',args,patch=>t.stage(patch).apply());
  let ref='';
  assert.throws(()=>apply({interpretations:batch}),(e:unknown)=>{
    assert(e instanceof ValidationError);
    assert.equal(e.issues.length,2);
    assert.deepEqual(e.issues.map(v=>v.field_path),['interpretations.1.observation_refs.0','interpretations.2.file']);
    ref=e.issues[0].reuse_readings!;
    return !!ref;
  });
  assert.equal(t.readings.length,0);
  assert.throws(()=>apply({reuse_readings:randomUUID()}));
  apply({reuse_readings:ref,interpretations:[item(refs[1])]});
  assert.deepEqual(t.readings.map(r=>r.file),[files[0].id,files[1].id]);
  assert.throws(()=>apply({reuse_readings:ref}));
  assert.throws(()=>apply({interpretations:batch}),(e:unknown)=>{
    if(!(e instanceof ValidationError)) return false;
    ref=e.issues[0].reuse_readings!;
    return !!ref;
  });
  t.addMessage(randomUUID(),[]);
  assert.throws(()=>apply({reuse_readings:ref}));
});
