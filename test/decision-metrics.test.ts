import test from 'node:test';
import assert from 'node:assert/strict';
import {measure,summarize,type Outcome} from '../scripts/autonomy-report.ts';

const s=(kind:string,value:unknown,tool?:string,ok?:boolean)=>({kind,detail:JSON.stringify(value),tool,ok});
test('separate issues must not be counted as correcting or regressing one another',()=>{
  const sample:Outcome={state:'completed',review:{drafts:{a:true,b:false,c:true,d:true}},steps:[
    s('audit_draft',{issue:'left',draft_id:'a'}),
    s('audit_draft',{issue:'right',draft_id:'b'}),
    s('audit_draft',{issue:'left',draft_id:'c'}),
    s('audit_draft',{issue:'right',draft_id:'d'}),
    s('draft_committed',{issue:'right',draft:'d'}),
  ]};
  const result=measure(sample).diagnostics;
  assert.equal(result.manual.regressed,0);
  assert.equal(result.manual.corrected,1);
  assert.equal(result.manual.correct_unsubmitted,1);
});

test('supplementary evaluation uses independent references only and never changes legacy scores',()=>{
  const sample:Outcome={state:'completed',answer:'x',observed:2,steps:[
    s('request_meter',{phase:'sent',number:1,kind:'main',run:'a'}),
    s('request_meter',{phase:'usage',number:1,kind:'main',run:'a',usage:{input:24,cacheRead:8,output:12}}),
    s('verification_lookup',{layer:'support'}),s('verification_reused',{layer:'support'}),
    s('audit_draft',{draft_id:'d1'}),s('draft_feedback_delivered',{draft:'d1'}),
    s('request_meter',{phase:'sent',number:2,kind:'specialist',run:'b'}),
    s('tool_end',{code:'revision_conflict'},'commit_audit',false),
    s('repair_attempted',{signature:'a'}),s('repair_resolved',{signature:'a',reason:'withdrawn'}),
    s('output_validated',{format:'value'}),s('task_ended',{intent:'consult',state:'completed'}),
  ]};
  const {diagnostics:unreviewed,...prior}=measure(sample);
  assert.equal(unreviewed.manual.unnecessary_reaudit,null);
  assert.equal(unreviewed.signals.exact.total,0);
  assert.equal(unreviewed.totals.repair_verified,0);
  assert.equal(unreviewed.totals.withdrawn,1);
  assert.equal(unreviewed.totals.stale_submit_failure,1);
  sample.review={intent:'consult',format:'value',exact:'x',requirements:[true,false],equivalent:true,drafts:{d1:true}};
  const result=measure(sample);
  const {diagnostics:current,...after}=result;
  assert.deepEqual(after,prior);
  assert.equal(current.wire.through_first_draft.input,32);
  assert.equal(current.wire.after_first_draft.unknown,1);
  assert.equal(current.wire.main.requests,1);
  assert.equal(current.wire.specialist.requests,1);
  const report=summarize([result]).diagnostics;
  assert.equal(report.rates.intent.rate,1);
  assert.equal(report.rates.exact.rate,1);
  assert.equal(report.rates.requirements.rate,0.5);
  assert.equal(report.rates.reuse_support.rate,0.5);
  assert.equal(report.rates.reuse_visual.rate,null);
  assert.equal(report.reviewed.incorrect_reuse.count,null);
  assert.equal(summarize([]).diagnostics.rates.equivalence.rate,null);
});
