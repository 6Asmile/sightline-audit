import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {TaskContext} from '../src/agent/task-context.ts';
import {taskContract} from '../src/agent/task-contract.ts';
import {AuditDependencyGraph} from '../src/agent/audit-dependencies.ts';
import {stageReview,stageRevision} from '../src/agent/draft-branch.ts';
import {difference,impact} from '../src/agent/change-impact.ts';
import {userLimits} from '../src/chat-intent.ts';

const a=randomUUID(),b=randomUUID(),c=randomUUID(),first='z'+randomUUID(),second='z'+randomUUID();
const request=[a,b,c].join('\n');
function sample(primary:string) {
  const t=new TaskContext(randomUUID(),request,[]);
  t.update({declarations:{[first]:a,[second]:b}});
  const g=new AuditDependencyGraph(t.turn);
  g.add('request','request',t.messages);
  g.add('limits','constraint',{},['request']);
  g.add('rule','rule',randomUUID(),['request']);
  for(const f of t.declared) g.add(f.ref,'declaration',f.value,['request']);
  g.add('check','calculation',a,['rule',t.declared.find(f=>f.key===primary)!.ref]);
  g.add('draft','draft',{},['limits','check']);
  return {t,g,d:g.snapshot(),contract:()=>taskContract(t,'single',userLimits(request))};
}

test('declaration source identity and transitive impact follow actual edges, not operand names',()=>{
  for(const key of [first,second]) {
    const {t,d,contract}=sample(key);
    const ref=t.declared[0].ref;
    const i=impact(d,{declaration:[ref]});
    assert.equal(i.decisive,key===first);
    assert.equal(i.invalid.includes('draft'),key===first);
    assert.equal(i.reusable.includes('check'),key!==first);
    const previous=contract();
    t.addSource('turn:'+randomUUID(),a);
    const alias=t.sourceDirectory().at(-1)!.ref;
    t.update({declarations:{[first]:a},sources:{[first]:{source:alias,quote:a}}});
    const diff=difference(previous,contract());
    assert.ok(diff.declaration!.includes(ref));
    assert.equal(t.metadata[first],a);
    assert.equal(impact(d,diff).decisive,key===first);
    assert.equal(contract().provenance.find(p=>p.ref===ref)?.active,false);
  }
});
test('explicit objective, inferred scope, conflicting new information, permissions and version are independent',()=>{
  const {t,d,contract}=sample(first);
  const before=contract();
  t.update({goal:randomUUID(),requested_scope:randomUUID(),hypotheses:[{topic:c,refs:[t.declared[0].ref],status:'open'}]});
  const tentative=contract();
  assert.deepEqual(tentative.objective,[request]);
  assert.equal(tentative.digests.user,before.digests.user);
  assert.notEqual(tentative.digests.full,before.digests.full);
  assert.deepEqual(t.metadata,{[first]:a,[second]:b});
  assert.equal(impact(d,difference(before,tentative)).kind,'unknown');
  assert.equal(impact(d,{observation:['unbound']},['disputed']).requires_confirmation,true);
  assert.equal(impact(d,{output:['format']}).kind,'presentation');
  assert.equal(impact(d,{rule:['rule']}).kind,'applicability');
  t.addMessage('Retire '+first,[]);
  t.update({remove:[first]});
  assert.equal(impact(d,difference(before,contract())).kind,'authority');
  assert.equal(t.metadata[first],undefined);
  assert.equal(t.metadata[second],b);
});
test('sequential exploratory edits preserve other interpretations without publishing speculative state',()=>{
  const {t,d}=sample(first);
  t.drafts.set('single',{id:randomUUID(),revision:1});
  const reading=(k:string)=>({key:k,meaning:randomUUID(),rationale:randomUUID(),citations:[{source:'message',quote:c}]});
  const one=reading(first),two=reading(second),revised=reading(first);
  for(const row of [one,two,revised])
    stageReview(t,'single',{interpretations:[row]},userLimits(request),d,()=>{});
  assert.equal(t.readings.length,0);
  const tentative=stageRevision(t,'single',{});
  assert.deepEqual(tentative.state.readings.map(r=>r.meaning).sort(),[two.meaning,revised.meaning].sort());
  assert.ok(t.explorations.has('single'));
  tentative.apply();
  assert.equal(t.explorations.size,0);
  assert.equal(t.readings.length,2);
});

test('graph rejects foreign scopes, cycles and omitted links, even when ids are present',()=>{
  const {g,d}=sample(first);
  assert.throws(()=>g.add('blind','claim',{},['blind']));
  assert.throws(()=>g.add('draft','claim',{},[]));
  assert.throws(()=>g.add('unknown','claim',{},['other']));
  assert.throws(()=>AuditDependencyGraph.read(d,randomUUID()));
  const other=structuredClone(d);
  other.nodes.at(-1)!.parents=[];
  assert.throws(()=>AuditDependencyGraph.read(other,d.scope));
  assert.deepEqual(AuditDependencyGraph.read(d,d.scope).snapshot(),d);
});
test('separate issues keep intent, output, facts and withdrawals on checkpoint recovery',()=>{
  const {t}=sample(first);
  const id=randomUUID();
  t.issues.push({id,title:randomUUID()});
  t.update({intent:'audit'});
  const stable=t.fingerprint();
  const branch=t.stage({declarations:{[first]:c},intent:'consult',output:{format:'value'}},id);
  assert.equal(branch.state.metadata[first],c);
  branch.apply();
  assert.throws(branch.apply);
  const restored=new TaskContext(t.turn,request,[]);
  restored.restore(JSON.parse(JSON.stringify(t.checkpoint())));
  assert.equal(restored.fingerprint(),stable);
  assert.equal(restored.metadata[first],a);
  assert.equal(restored.intent,'audit');
  assert.deepEqual(restored.forIssue(id).metadata,{[first]:c});
  assert.equal(restored.forIssue(id).intent,'consult');
  assert.equal(restored.outputs.get(id)?.format,'value');
  restored.stage({remove:[first]},id).apply();
  assert.equal(restored.metadata[first],a);
  assert.deepEqual(restored.forIssue(id).metadata,{});
  assert.throws(()=>restored.stage({},randomUUID()));
});
