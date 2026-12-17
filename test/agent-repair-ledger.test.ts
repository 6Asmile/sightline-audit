import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {TaskContext,type Amendment} from '../src/agent/task-context.ts';
import {ReadingRepair} from '../src/agent/reading-repair.ts';
import {RepairTracker} from '../src/agent/repair-tracker.ts';
import {ValidationError, problem} from '../src/agent/tool-problems.ts';
import {progressState} from '../src/agent/task-progress.ts';
import {RuleBindings} from '../src/rule-directory.ts';

function table(){
  const first=randomUUID(),second=randomUUID(),prompt='档号 '+first+'，馆区 '+second;
  const task=new TaskContext(randomUUID(),prompt,[]);
  const repair=new ReadingRepair();
  const tryPatch=(args:Amendment&{reuse_readings?:string})=>repair.stage(task,'single',args,patch=>task.stage(patch).apply());
  const attempted={declarations:{code:first,district:randomUUID()}};
  const attempt=()=>{
    try { tryPatch(attempted); }
    catch(err){assert.ok(err instanceof ValidationError);assert.equal(err.issues[0].field_path,'district');return err.issues[0];}
    throw Error('invalid request accepted');
  };
  return {task,first,second,tryPatch,attempt};
}
test('repairs | valid siblings can be referenced after a rejected amendment and are revalidated together',()=>{
  const {tryPatch,attempt,task,first,second}=table();
  const issue=attempt();assert.ok(issue.reuse_readings);
  assert.deepEqual(issue.reusable_fields,['code']);
  assert.deepEqual(task.metadata,{});
  tryPatch({reuse_readings:issue.reuse_readings,declarations:{district:second}});
  assert.deepEqual(task.metadata,{code:first,district:second});
  assert.throws(()=>tryPatch({reuse_readings:issue.reuse_readings}));
});
test('repairs | stale reuse groups and overlapping edits cannot publish previous data',()=>{
  const {tryPatch,attempt,task,second}=table();
  const original=attempt().reuse_readings;
  assert.throws(()=>tryPatch({reuse_readings:original,declarations:{code:second}}));
  assert.deepEqual(task.metadata,{});
  task.addMessage(randomUUID(),[]);
  assert.throws(()=>tryPatch({reuse_readings:original}));
});
test('repairs | a successful goal edit cannot close a pending supplement or declaration error',()=>{
  const task=new TaskContext(randomUUID(),randomUUID(),[]);
  const history:Record<string,unknown>[]=[];
  const rules=new RuleBindings();
  const ledger=new RepairTracker(()=>progressState(task,rules,new Set()),(event,tool,value)=>history.push({event,tool,...value}));
  ledger.after('update_audit_task',{review_ref:'old'},{ok:false,error_code:'revision_conflict',
    issues:[problem('supplement_reference','review_ref')]},1);
  ledger.after('update_audit_task',{goal:'unrelated'},{ok:true},2);
  assert.equal(ledger.unresolved.length,1);
  ledger.after('update_audit_task',{review_ref:'new',retain:'basis'},{ok:true,response:{content:[{type:'text',text:'{"retained":true}'}]}},3);
  assert.equal(ledger.unresolved.length,0);
  assert.equal(history.filter(e=>e.event==='repair_resolved'&&e.reason==='validated').length,1);
  const closure=history.find(e=>e.event==='repair_resolved')!;
  assert.ok(closure.resolution_evidence);
});
test('repairs | stale revisions, withdrawn claims and underlying causes retain different outcomes',()=>{
  const task=new TaskContext(randomUUID(),randomUUID(),[]);
  const rules=new RuleBindings();
  const traces:Record<string,unknown>[]=[];
  const ledger=new RepairTracker(()=>progressState(task,rules,new Set()),(type,tool,value)=>traces.push({type,tool,...value}));
  const invalid=()=>({ok:false,error_code:'task_fact_invalid',issues:[problem('unit_missing','length')]});
  ledger.after('update_audit_task',{declarations:{length:'x'}},invalid(),1);
  ledger.after('audit_uploaded_product',{metadata:{length:'x'}},invalid(),2);
  assert.equal(ledger.unresolved.length,1);
  assert.equal(ledger.unresolved[0].attempts,2);
  assert.equal(ledger.unresolved[0].category,'measurement');
  ledger.after('update_audit_task',{remove:['length']},{ok:true},3);
  assert.equal(traces.find(t=>t.type==='repair_resolved')!.reason,'withdrawn');
  assert.equal(traces.some(t=>t.status==='validated'),false);
});

test('repairs | a rejected typed field is owned by its actual draft matter, closed by a matching operation only',async()=>{
  const {ToolRegistry}=await import('../src/react-tool-registry.ts');
  const {sha256}=await import('../src/protocol.ts');
  const draft=randomUUID(),foreign=randomUUID(),task=randomUUID();
  const events:Record<string,unknown>[]=[];
  const ledger=new RepairTracker(()=>({task,revision:8,scope:'',tokens:[],facts:{},sources:[],rules:[],materials:[],
    matters:{other:{facts:{},units:{},draftRevision:4}}}),(type,_,data)=>events.push({type,...data}));
  const registry=new ToolRegistry(undefined,ledger);
  registry.issueOf=args=>args.draft_id===draft?'other':'single';
  registry.register({name:'commit_audit',parameters:{type:'object',additionalProperties:false,required:['draft_id','revision'],
    properties:{draft_id:{type:'string'},revision:{type:'integer'}}},description:'Validate the supplied revision',
    timeoutMs:100,idempotent:false,execute:async()=>({ok:true})});
  const id=randomUUID();
  const invalid=registry.rejectedByPi('commit_audit',{draft_id:draft,revision:[]},id);
  const [problem]=invalid!.issues as Record<string,unknown>[];
  assert.equal(problem.issue,'other');
  assert.equal(problem.received,'array');
  assert.equal(problem.expected,'integer');
  assert.equal(problem.call_ref,sha256(id));
  assert.equal(problem.draft_revision,4);
  assert.ok(problem.problem_id);
  await registry.dispatch('commit_audit',{draft_id:foreign,revision:4});
  assert.equal(ledger.unresolved.length,1);
  await registry.dispatch('commit_audit',{draft_id:draft,revision:4});
  assert.equal(ledger.unresolved.length,0);
  const resolved=events.find(e=>e.type==='repair_resolved');
  assert.equal(resolved?.problem_id,problem.problem_id);
  assert.ok(resolved?.resolution_evidence);
});
test('repairs | opening an unrelated record cannot repair an earlier failure on another record',()=>{
  const task=new TaskContext(randomUUID(),randomUUID(),[]);
  const ledger=new RepairTracker(()=>progressState(task,new RuleBindings(),new Set()),()=>{});
  const first=randomUUID(),second=randomUUID();
  ledger.after('get_supplier_case',{case_id:first},{ok:false,error_code:'case_unavailable'},1);
  ledger.after('get_supplier_case',{case_id:second},{ok:true},2);
  assert.equal(ledger.unresolved.length,1);
  ledger.after('get_supplier_case',{case_id:first},{ok:true},3);
  assert.equal(ledger.unresolved.length,0);
});

test('repairs | a scope echo leaves the draft available and a repeated hypothesis does not grow the pending stack',async()=>{
  const {stageReview,branchReady}=await import('../src/agent/draft-branch.ts');
  const {AuditDependencyGraph}=await import('../src/agent/audit-dependencies.ts');
  const {userLimits}=await import('../src/chat-intent.ts');
  const prompt=randomUUID(),task=new TaskContext(randomUUID(),prompt,[]);
  task.update({intent:'audit',goal:prompt});
  const g=new AuditDependencyGraph(task.turn);
  g.add('request','request',task.messages);
  g.add('draft','draft',{},['request']);
  task.drafts.set('single',{id:randomUUID(),revision:1});
  const revise=(goal:string)=>stageReview(task,'single',{goal,plan:[randomUUID()]},userLimits(prompt),g.snapshot(),()=>{});
  revise('  '+prompt+'  ');
  assert.equal(task.objective.goal,prompt);
  assert.equal(branchReady(task,'single'),true);
  const next=randomUUID();
  for(let i=0;i<6;i++) revise(next);
  assert.equal(task.explorations.get('single')?.patch.goal,next);
  assert.equal(task.explorations.get('single')?.earlier?.length,0);
  assert.equal(task.objective.goal,prompt);
});
