import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { checkDraftResult, type AuditDraft } from '../src/agent/audit-draft.ts';
import {sha256} from '../src/protocol.ts';
import { ChatStore } from '../src/chat-store.ts';
import { AuditError } from '../src/config.ts';
import { PgRuns, type SavedAuditTask } from '../src/store.ts';
import {buildReview,checkNote,checkProgress,carryForward,reviewForModel,revisionDigest} from '../src/agent/draft-review.ts';
import {captureHandoff,forSpecialist} from '../src/agent/audit-handoff.ts';
import {TaskContext} from '../src/agent/task-context.ts';
import {capabilities,userLimits,accessDecision} from '../src/chat-intent.ts';
import {MaterialCache} from '../src/agent/material-cache.ts';

function fixture(rule = randomUUID(), catalog = false) {
  const id = randomUUID();
  const unit = {audit_unit_id: catalog ? randomUUID() : 'chat-' + id, rule_id: rule, rule_version: '1'};
  const source = {material_id: 'image', page_index: 1, fact: '已核对标签', bbox: [.1,.1,.4,.4]};
  const saved: SavedAuditTask = {
    artifact: randomUUID(), contextDigest: randomUUID(), visual: true,
    task: {...unit, sample_id: randomUUID(), review_date: '2026-01-01', metadata: {},
      materials: [{material_id: source.material_id, page_index: 1, role: 'package_photos',
        relative_path: catalog ? 'file.png' : 'chat:' + randomUUID(), media_type: 'image/png'}]},
  };
  const identity = {...unit, trace_id: id, artifact_version: saved.artifact};
  const result: AuditDraft['result'] = {
    prediction: {...identity, execution_status: 'completed', applicability: 'applicable', label: 'pass',
      latency_ms: 17, cost_units: .05, reason_code: 'consistent', reason: '信息一致',
      evidence: [{...source, rule_quote: '核对标签'}]},
    trace: {...identity, executor: 'pi-agent-2', execution_mode: 'react', artifact_sha256: 'b'.repeat(64),
      fallback_used: false, fallback_reason: undefined, react_error_code: undefined, react_turns_used: 4,
      model_id: 'offline', session_id: randomUUID(), events: [], audit_plan: [], checks: [], verified_checks: [],
      check_results: [], grounding: [{source_id: 'V1', supported: true}],
      evidence_index: [{...source, id: 'V1', kind: 'vision', role: 'package_photos', state: 'readable'}]},
  };
  return {id, saved, result};
}

test('review separates actual checks, cited interpretations and unused facts without granting cross-rule credit',()=>{
  const request='核查剧院的座位安排，楼层 3，剧名竹林。观众包括儿童。';
  const {id,result,saved}=fixture();
  const t=new TaskContext(randomUUID(),request,[],new Date(saved.task.review_date+'T00:00:00Z'));
  t.update({declarations:{level:3,title:'竹林'},goal:'核实座位安排',interpretations:[
    {key:'audience',meaning:'有未成年人在场',citations:[{source:'message',quote:'观众包括儿童'}],rationale:'用户明确提到儿童'}]});
  assert.equal(t.date,saved.task.review_date);
  saved.task.metadata=t.metadata;
  const h=forSpecialist(captureHandoff(t,'single',{},userLimits(request)),saved.task,false);
  const [used,other]=t.declared.map(f=>f.ref);
  assert.throws(()=>checkNote(h,{fact_refs:['foreign']}),{code:'fact_reference_invalid'});
  const note={examined:'楼层',questions:['座位排数','旧版 Q1'],fact_refs:[t.readings[0].ref]};
  checkNote(h,note);
  result.trace.findings={note,evidence:[{source_id:'V1',quote_id:'Q1'}]};
  result.trace.checks=[{id:'C1',name:'check_applicability',active:true,result:{ok:true},fields:['level'],source_ids:[]},
    {id:'C2',name:'check_text_and_id',active:false,result:{ok:true},fields:['title'],source_ids:[]}];
  const r=buildReview(h,saved.task,'位置',result);
  assert.deepEqual(r.facts,{received:[used,other],computed:[used],mentioned:[t.readings[0].ref],unused:[other],missing_fields:[],catalog_keys:[]});
  assert.equal(r.goal,'核实座位安排');
  assert.equal(r.examined,'楼层');
  const source={source_id:'V1',index:1,value:'3'};
  const numeric={id:'C3',name:'check_unit_math',active:true,operation:'value_in_range',quote_id:'Q1',
    fields:['level'],source_ids:['V1'],result:{ok:true,passed:true,operands:{values:[source],bounds:[{literal:'2'},{literal:'5'}]},
      rational_values:[{numerator:'3',denominator:'1'}]}};
  const withNumbers=structuredClone(result);
  withNumbers.trace.checks.push(numeric,{...numeric,active:false,id:'C4'});
  const updated=buildReview(h,saved.task,'楼层',withNumbers);
  assert.deepEqual(updated.calculations?.map(c=>c.id),['C3']);
  assert.deepEqual(updated.calculations?.[0].values,[source]);
  assert.deepEqual(updated.calculations?.[0].normalized_values,numeric.result.rational_values);
  withNumbers.trace.fallback_used=true;
  assert.equal(buildReview(h,saved.task,'楼层',withNumbers).calculations,undefined);
  assert.deepEqual(r.materials[0].cited,['V1']);
  const draft={result,saved:{...saved,review:r},id,issue:'single',revision:1,committed:false};
  assert.deepEqual(carryForward(draft,h),{questions:['座位排数'],uncovered:[other]});
  const second=fixture();
  second.saved.review=buildReview(h,second.saved.task,'座次',second.result,draft);
  assert.deepEqual(second.saved.review.clauses,[]);
  assert.equal(second.saved.review.previous?.id,id);
  assert.equal(JSON.stringify(reviewForModel(second.saved.review)).includes(saved.contextDigest!),false);
  const revised={...second,issue:'single',revision:2,committed:false};
  assert.throws(()=>checkProgress(revised,saved.contextDigest),{code:'draft_unchanged'});
  checkProgress(revised,randomUUID());
  assert.equal(revisionDigest({a:3,b:{d:false,e:1}}),revisionDigest({b:{e:1,d:false},a:3}));
});

test('a preview can prepare a draft only, with existing permission checks intact',()=>{
  const access=(name:string,text:string)=>accessDecision(capabilities.get(name),'employee','full',userLimits(text),'propose');
  for(const text of ['只做预览','仅草拟，不要提交','先试审']) {
    for(const name of ['run_product_audit','audit_uploaded_product']) assert.equal(access(name,text),'audit');
    for(const name of ['commit_audit','recheck_supplier_receipt','create_audit_batch','save_catalog_product'])
      assert.equal(access(name,text),'denied');
  }
  assert.equal(access('audit_uploaded_product','只预览，先问我'),'confirm');
  for(const text of ['只讨论，不要提交','不要审单，只预览','先试审，不要读图','先不调用工具，只预览'])
    assert.equal(access('audit_uploaded_product',text),'denied');
});

test('a rendered source page can be reused only for identical bytes, identity, type, page and live task',async()=>{
  const cache=new MaterialCache('same','one');
  let n=0;
  const load=async()=>({data:String(++n),type:'image' as const,mimeType:'image/png'});
  const args=['paper','original','application/pdf',1] as const;
  const page=await cache.render(...args,load);
  assert.equal(page.data,'1');
  page.data='changed';
  assert.equal((await cache.render(...args,load)).data,'1');
  for(const entry of [['other','original','application/pdf',1],['paper','changed','application/pdf',1],
    ['paper','original','image/png',1],['paper','original','application/pdf',2]] as [string,string,string,number][])
    assert.notEqual((await cache.render(...entry,load)).data,'1');
  assert.notEqual((await new MaterialCache('same','two').render(...args,load)).data,'1');
  assert.equal(n,6);
});

test('drafts require a completed result, matching task, valid protocol and verified source evidence', () => {
  const {saved, result} = fixture();
  const check = () => checkDraftResult(saved, result);
  check();
  result.trace.grounding[0].supported = false;
  assert.throws(check, {code: 'evidence_invalid'});
  result.trace.grounding[0].supported = true;
  result.prediction.evidence[0].page_index = 2;
  assert.throws(check, {code: 'wrong_evidence_page'});
  result.prediction.evidence[0].page_index = 1.5;
  assert.throws(check, {code: 'invalid_schema'});
  result.prediction.artifact_version = randomUUID();
  assert.throws(check, {code: 'audit_snapshot_mismatch'});
  result.prediction.execution_status = 'error';
  assert.throws(check, {code: 'audit_incomplete'});
});

test('an isolated final failure must carry its own matching execution trace',()=>{
  const {result,saved}=fixture();
  const trace=result.trace;
  const check=()=>checkDraftResult(saved,result);
  Object.assign(trace,{fallback_used:true,execution_mode:'fallback',fallback_reason:'agent_turn_limit',react_error_code:'agent_turn_limit'});
  assert.throws(check,{code:'audit_snapshot_mismatch'});
  const frozen={trace_id:randomUUID(),audit_unit_id:trace.audit_unit_id,rule_id:trace.rule_id,
    rule_version:trace.rule_version,artifact_version:trace.artifact_version,artifact_sha256:trace.artifact_sha256};
  Object.assign(trace,{fallback_trace:frozen});
  check();
  frozen.rule_id=randomUUID();
  assert.throws(check,{code:'audit_snapshot_mismatch'});
  frozen.rule_id=trace.rule_id;
  Object.assign(trace,{fallback_reason:'cancelled',react_error_code:'cancelled'});
  assert.throws(check,{code:'audit_snapshot_mismatch'});
});

const withPostgres = process.env.AUDIT_RESILIENCE_ACCEPTANCE === '1' || process.env.AUDIT_CHAT_ACCEPTANCE === '1';

test('the latest batch, list and queue agree across a clock rollback, ties and restarts', {skip:!withPostgres}, async()=>{
  const schema='batch_order_'+randomUUID().replaceAll('-','');
  const admin=new Pool(),settings={options:'-c search_path='+schema},db=new Pool(settings);
  const worker=new PgRuns(undefined,settings),restarted=new PgRuns(undefined,settings);
  const space=randomUUID(),owner=randomUUID(),legacy=randomUUID();
  const item=()=>({task:fixture().saved.task,visual:true,artifact:randomUUID(),run_id:randomUUID()});
  await admin.query('CREATE SCHEMA '+schema);
  try{
    // The upgrade must not rewrite existing timestamps or assign historical
    // records a made-up creation order.
    await db.query('CREATE TABLE audit_batches (id uuid PRIMARY KEY,workspace text NOT NULL,actor text NOT NULL,created_at timestamptz NOT NULL DEFAULT now())');
    const {rows:[old]}=await db.query("INSERT INTO audit_batches VALUES($1,$2,$3,now()+interval '1 day') RETURNING created_at",[legacy,space,owner]);
    assert.equal((await worker.batch(space,owner))?.id,legacy);
    const [a,b]=[randomUUID(),randomUUID()].sort();
    await worker.createBatch(space,owner,a,[item()]);
    await worker.createBatch(space,owner,b,[item()]);
    await worker.createBatch(space,owner,a,[item()]);
    await worker.createBatch(space,randomUUID(),randomUUID(),[item()]);
    await worker.createBatch(randomUUID(),owner,randomUUID(),[item()]);
    await db.query('UPDATE audit_batches SET created_at=now() WHERE id=ANY($1::uuid[])',[[a,b]]);
    assert.equal((await worker.batch(space,owner))?.id,b);
    assert.deepEqual((await worker.batches(space,owner)).map(r=>r.id),[b,a]);
    await db.query("UPDATE audit_batches SET created_at=now()-interval '2 days' WHERE id=$1",[b]);
    assert.equal((await restarted.batch(space,owner))?.id,b);
    assert.deepEqual((await restarted.batches(space,owner)).map(r=>r.id),[b,a]);
    assert.equal((await restarted.batch(space,owner,legacy))?.created_at.getTime(),old.created_at.getTime());
    assert.equal((await restarted.nextBatchItem(space))?.batch_id,a);
    assert.equal((await restarted.nextBatchItem(space))?.batch_id,b);
  }finally{
    await Promise.all([worker.close(),restarted.close(),db.end()]);
    await admin.query('DROP SCHEMA '+schema+' CASCADE');
    await admin.end();
  }
});

test('draft revision races, rollback, commit recovery and explicit re-audit are isolated in PostgreSQL',
  {skip: !withPostgres}, async () => {
  const admin = new Pool();
  const schema = 'o2_draft_' + randomUUID().replaceAll('-', '');
  const settings = {options: '-c search_path=' + schema};
  const db = new Pool(settings);
  const first = new PgRuns(undefined, settings), second = new PgRuns(undefined, settings);
  const chat = new ChatStore(settings);
  async function begin(owner = randomUUID()) {
    const {id: conversation} = await chat.create(owner, '离线事务检查', 'full', 'offline');
    const turn = randomUUID();
    await chat.start(owner, conversation, turn, {kind: 'append', prompt: '请核对商品', files: [], mode: 'full', model: 'offline'}, 60_000);
    return {owner, conversation, turn};
  }
  const validate = async () => {};
  await admin.query('CREATE SCHEMA ' + schema);
  try {
    const scope = await begin();
    const initial = fixture();
    const draft = await first.saveAuditDraft(scope, initial.saved, initial.result);
    assert.equal(draft.revision, 1);
    assert.deepEqual(await second.saveAuditDraft(scope, initial.saved, initial.result), draft);
    assert.equal(await first.get(initial.id, scope.owner), null);
    assert.equal((await first.history()).items.length, 0);
    for (const key of ['owner', 'conversation', 'turn', 'issue']) {
      const foreign = {...scope, [key]: randomUUID()};
      assert.equal(await first.auditDraft(foreign), undefined);
      await assert.rejects(first.commitAuditDraft(foreign, initial.id, validate), {code: 'revision_conflict'});
    }
    const forged = fixture();
    await assert.rejects(first.saveAuditDraft({...scope, owner: randomUUID()}, forged.saved, forged.result), {code: 'chat_missing'});
    const competing = [fixture(), fixture()];
    const revisions = await Promise.allSettled(competing.map(({saved, result}, i) =>
      [first, second][i].saveAuditDraft(scope, saved, result, initial.id)));
    assert.equal(revisions.filter(row => row.status === 'fulfilled').length, 1);
    const current = (await first.auditDraft(scope))!;
    assert.equal(current.revision, 2);
    assert.notEqual(current.saved.task.rule_id, initial.saved.task.rule_id);
    await assert.rejects(first.commitAuditDraft(scope, initial.id, validate), {code: 'revision_conflict'});
    await assert.rejects(first.commitAuditDraft(scope, current.id, async () => {
      throw new AuditError('revision_conflict', '材料已变更');
    }), {code: 'revision_conflict'});
    const cancelled = new AbortController();
    await assert.rejects(first.commitAuditDraft(scope, current.id, async () => cancelled.abort(), cancelled.signal),
      {code: 'cancelled'});
    // Force failure after INSERT, before COMMIT. Both the ledger and draft flag must roll back.
    await db.query('ALTER TABLE o2_audit_drafts ADD CONSTRAINT interrupt_commit CHECK (committed_at IS NULL)');
    await assert.rejects(first.commitAuditDraft(scope, current.id, validate), {code: '23514'});
    assert.equal((await first.auditDraft(scope))?.committed, false);
    assert.equal((await first.history()).items.length, 0);
    await db.query('ALTER TABLE o2_audit_drafts DROP CONSTRAINT interrupt_commit');
    let checks = 0;
    const commits = await Promise.all(Array.from({length: 12}, (_, i) =>
      [first, second][i % 2].commitAuditDraft(scope, current.id, async () => { checks++; })));
    assert.equal(checks, 1);
    assert.deepEqual([...new Set(commits)], [current.id]);
    assert.equal((await first.history()).items.length, 1);
    assert.deepEqual((await first.get(current.id, scope.owner)).prediction, current.result.prediction);
    assert.deepEqual((await first.get(current.id, scope.owner)).trace, current.result.trace);
    const restarted = new PgRuns(undefined, settings);
    try {
      assert.equal(await restarted.commitAuditDraft(scope, current.id, async () => assert.fail('unexpected replay')), current.id);
      await assert.rejects(restarted.saveAuditDraft(scope, initial.saved, initial.result, current.id), {code: 'revision_conflict'});
    } finally { await restarted.close(); }
    const another = fixture(undefined, true);
    another.saved.material_revision = null;
    const independent = {...scope, issue: 'second'};
    await second.saveAuditDraft(independent, another.saved, another.result);
    await first.commitAuditDraft(independent, another.id, validate);
    assert.equal((await first.auditDrafts(scope.owner, scope.conversation, scope.turn)).length, 2);
    assert.deepEqual(await first.auditDrafts(randomUUID(), scope.conversation, scope.turn), []);
    const {rows: [snapshot]} = await db.query('SELECT audit_receipts FROM o2_chat_turns WHERE id=$1', [scope.turn]);
    await chat.checkpoint(scope.turn, [snapshot.audit_receipts[0].step]);
    await db.query('UPDATE o2_chat_turns SET deadline=now() WHERE id=$1', [scope.turn]);
    const recovered = (await chat.detail(scope.owner, scope.conversation)).turns[0];
    assert.equal(recovered.state, 'completed');
    assert.equal(recovered.error, null);
    assert.equal(recovered.steps.length, 2);
    assert.deepEqual(recovered.steps.map(step => JSON.parse(step.detail!).run_id), [current.id, another.id]);
    assert.match(recovered.answer, /通过\n信息一致/);
    assert.equal(await first.commitAuditDraft(scope, current.id, validate), current.id);
    await assert.rejects(first.saveAuditDraft({...scope, issue: 'late'}, forged.saved, forged.result), {code: 'revision_conflict'});
    const retry = fixture();
    retry.saved.retry_of = current.id;
    const stranger = await begin();
    await first.saveAuditDraft(stranger, retry.saved, retry.result);
    await assert.rejects(first.commitAuditDraft(stranger, retry.id, validate), {code: 'run_missing'});
    const followUp = await begin(scope.owner);
    const revised = fixture();
    revised.saved.retry_of = current.id;
    await first.saveAuditDraft(followUp, revised.saved, revised.result);
    await first.commitAuditDraft(followUp, revised.id, validate);
    assert.equal((await first.get(revised.id, scope.owner)).chat_task.retry_of, current.id);
    const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)'], {windowsHide: true});
    assert.equal(exited.status, 0);
    await db.query('UPDATE o2_chat_turns SET worker_pid=$2 WHERE id=$1', [followUp.turn, exited.pid]);
    await chat.recoverLocal();
    const afterRestart = (await chat.detail(followUp.owner, followUp.conversation)).turns[0];
    assert.equal(afterRestart.state, 'completed');
    assert.equal(JSON.parse(afterRestart.steps[0].detail!).run_id, revised.id);
    const stale = fixture(undefined, true);
    stale.saved.material_revision = null;
    const updated = await begin(scope.owner);
    await first.saveAuditDraft(updated, stale.saved, stale.result);
    await db.query('INSERT INTO o2_product_material_heads(owner,product_unit,revision) VALUES ($1,$2,$3)',
      [scope.owner, stale.saved.task.audit_unit_id, randomUUID()]);
    await assert.rejects(first.commitAuditDraft(updated, stale.id, validate), {code: 'revision_conflict'});
    assert.equal(await first.get(stale.id, scope.owner), null);
    await chat.cancelInterrupted(updated.turn);
    const cancelledTurn = (await chat.detail(updated.owner, updated.conversation)).turns[0];
    assert.equal(cancelledTurn.state, 'cancelled');
    assert.equal(cancelledTurn.steps.length, 0);
    const changed = await begin(scope.owner);
    const pending = fixture();
    await first.saveAuditDraft(changed, pending.saved, pending.result);
    const active = (await chat.detail(changed.owner, changed.conversation)).turns[0];
    await chat.supplement(changed.owner, changed.conversation, active, '请改用昨天的审核日期。', []);
    const delayed=fixture();
    delayed.saved.requestHash=sha256(active.prompt);
    await assert.rejects(second.saveAuditDraft(changed,delayed.saved,delayed.result,pending.id),{code:'revision_conflict'});
    assert.equal((await first.auditDraft(changed))?.id,pending.id);
    await assert.rejects(first.commitAuditDraft(changed, pending.id, validate), {code: 'revision_conflict'});
    assert.equal((await first.auditDraft(changed))?.committed, false);
    assert.equal(await first.get(pending.id, scope.owner), null);
    assert.equal((await first.history()).items.length, 3);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM o2_audit_drafts')).rows[0].count, 7);

    // Finish can run after COMMIT but before the card has arrived, or after a later model failure.
    for (const state of ['completed', 'error', 'cancelled'] as const) {
      const delivered = await begin(scope.owner);
      const chosen = fixture();
      await first.saveAuditDraft(delivered, chosen.saved, chosen.result);
      await first.commitAuditDraft(delivered, chosen.id, validate);
      const {rows: [row]} = await db.query('SELECT audit_receipts FROM o2_chat_turns WHERE id=$1', [delivered.turn]);
      const visible = row.audit_receipts[0].step;
      const another = fixture();
      if (state === 'completed') {
        const extra = {...delivered, issue: 'another'};
        await first.saveAuditDraft(extra, another.saved, another.result);
        await first.commitAuditDraft(extra, another.id, validate);
      }
      const finished = await chat.finish(delivered.turn, state, '未提交。', [visible], state === 'completed' ? null : '中途断开');
      assert.equal(finished?.state, 'completed');
      assert.equal(finished.error, null);
      assert.match(finished.answer, /通过\n信息一致/);
      assert.doesNotMatch(finished.answer, /未提交/);
      assert.deepEqual(finished.steps.map(step => JSON.parse(step.detail!).run_id),
        state === 'completed' ? [chosen.id, another.id] : [chosen.id]);
      assert.equal(await chat.finish(delivered.turn, 'error', '', [], '迟到的错误'), undefined);
    }
    // The tool response was lost after the transaction committed, before the in-memory
    // session received the result. The consumer and the database see the same receipt.
    const lost = await begin(scope.owner);
    const committed = fixture();
    await first.saveAuditDraft(lost, committed.saved, committed.result);
    await first.commitAuditDraft(lost, committed.id, validate);
    const settledReceipt = await chat.finish(lost.turn, 'error', '', [], '连接中断', undefined,
      {intent:'audit',refused:[],elapsed_ms:201,clarification:false,failure_code:'model_failed'});
    assert.equal(settledReceipt?.state,'completed');
    assert.equal(settledReceipt.error,null);
    assert.deepEqual(settledReceipt.steps.map(s=>s.kind),['audit_result','task_ended']);
    assert.equal(settledReceipt.steps.at(-1)?.ok,true);
    assert.deepEqual(JSON.parse(settledReceipt.steps.at(-1)!.detail!),{intent:'audit',refused:[],elapsed_ms:201,
      clarification:false,failure_code:'model_failed',state:settledReceipt.state,attempted_state:'error',receipts:[committed.id]});
    const normal = await begin(scope.owner);
    const accepted = fixture();
    await first.saveAuditDraft(normal, accepted.saved, accepted.result);
    await first.commitAuditDraft(normal, accepted.id, validate);
    const {rows: [stored]} = await db.query('SELECT audit_receipts FROM o2_chat_turns WHERE id=$1', [normal.turn]);
    const natural = '本次审核通过，材料与申报信息一致。';
    const finished = await chat.finish(normal.turn, 'completed', natural, [stored.audit_receipts[0].step], null);
    assert.equal(finished?.answer, natural);
    assert.equal(finished.steps.length, 1);
  } finally {
    await Promise.all([first.close(), second.close(), chat.close(), db.end()]);
    try { await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); } finally { await admin.end(); }
  }
});
