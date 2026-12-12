import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Task } from '../src/protocol.ts';
import { dateParts, normalizeModel, restoreSources, verifyReadings } from '../src/verification.ts';
import { nativeBox } from '../src/annotation-box.ts';
import { b001OtherFieldsMatch, certificateCoversDeclaredModel, checkCarrierReadings, checkSupplementIdentity, extractLiteralFields } from '../src/ocr-verification.ts';
import { observePackaging, reviewB001, reviewLabel } from '../src/visual-review.ts';
import type { B001Sop } from '../src/b001-sop.ts';
import type { Verdict } from '../src/protocol.ts';
import { capabilities, accessDecision, userLimits } from '../src/chat-intent.ts';
import { AuthSessions } from '../src/auth-sessions.ts';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const task: Task = { audit_unit_id: 'fixture', sample_id: 'fixture', rule_id: 'R041', rule_version: '3.0',
  review_date: '2029-07-11', metadata: {}, materials: [{ material_id: 'page', relative_path: 'image.png', media_type: 'image/png', role: 'package_photos', page_index: 1 }] };
const reading = (field: string, value: string) => ({ field, state: 'readable', value, material_id: 'page', page_index: 1 });

test('weight normalization uses exact arithmetic at the inclusive percentage boundary', () => {
  const verification = { kind: 'weight_tolerance', percent: '1' } as const;
  const check = (front: string, back: string) => verifyReadings(verification,
    { readings: [reading('front_weight', front), reading('back_weight', back)] }, task, 'weight rule')?.label;
  assert.equal(check('742.5 g', '0.75 kg'), 'pass');
  assert.equal(check('742499 mg', '0.75 kg'), 'reject');
  assert.equal(check('0 g', '0 g'), 'reject');
  assert.equal(check('-1 g', '-1 g'), 'reject');
});

test('model-ID normalization and Gregorian dates respect special-rule boundaries', () => {
  assert.equal(normalizeModel(' ＥＤＵ－７５３ '), normalizeModel('edu 753'));
  assert.notEqual(normalizeModel('EDU-OI'), normalizeModel('EDU-01'));
  assert.equal(dateParts(2000, 2, 29), true);
  assert.equal(dateParts(1900, 2, 29), false);
  assert.equal(dateParts(2029, 2, 29), false);
  const check = (input: string) => verifyReadings({ kind: 'batch_date' }, { readings: [reading('batch_code', input)] }, task, 'batch date rule')?.label;
  assert.equal(check('20280229-001'), 'pass');
  assert.equal(check('20280229－001'), 'reject');
  assert.equal(check('20280229-0001'), 'reject');
});

test('withdrawal-before-issue exception has priority over elapsed date', () => {
  const fields = [reading('issued', '2029-01-01'), reading('valid_from', '2029-01-01'), reading('valid_until', '2029-12-31')];
  const check = (withdrawal_date: string) => verifyReadings({ kind: 'withdrawal' }, { readings: fields },
    { ...task, metadata: { withdrawal_date } }, 'withdrawal rule')?.label;
  assert.equal(check('2028-12-31'), 'ambiguous');
  assert.equal(check('2029-07-11'), 'reject');
  assert.equal(check('2029-07-12'), 'pass');
});

test('component matching does not equate unreadable, confirmed absent and mismatched pairs', () => {
  const evaluate = (pairs: object[], unreadable: string[]) => verifyReadings({ kind: 'component_pairs' },
    { tables: [{ material_id: 'page', page_index: 1, complete: true, pairs, unreadable }] },
    { ...task, metadata: { declared_components: [{ component_id: 'A', model: 'X-1' }, { component_id: 'B', model: 'X-2' }] } }, 'component rule')?.label;
  assert.equal(evaluate([{ component_id: 'A', model: 'X1' }, { component_id: 'B', model: 'X2' }], []), 'pass');
  assert.equal(evaluate([{ component_id: 'A', model: 'X1' }], ['B']), 'ambiguous');
  assert.equal(evaluate([{ component_id: 'A', model: 'X1' }], []), 'reject');
  assert.equal(evaluate([{ component_id: 'A', model: 'X2' }], ['B']), 'reject');
});

test('component mismatch with an unreadable row does not claim a missing component', () => {
  const task: Task = {audit_unit_id:'sample',sample_id:'sample',rule_id:'R015',rule_version:'1',review_date:'2026-11-30',
    materials:[{material_id:'proof',page_index:1,role:'certificate_pages',media_type:'image/png',relative_path:'proof.png'}],
    metadata:{declared_components:[{component_id:'A',model:'X-1'},{component_id:'B',model:'X-2'}]}};
  const verdict = verifyReadings({kind:'component_pairs'},{tables:[{
    material_id:'proof',page_index:1,complete:true,pairs:[{component_id:'A',model:'Y-1'}],unreadable:[''],
  }]},task,'组件编号及型号对应。');
  assert.equal(verdict?.label,'reject');
  assert.match(verdict!.reason,/Y-1.*X-1.*有一行组件编号看不清/);
  assert.doesNotMatch(verdict!.reason,/缺少组件/);
});

test('source adaptation handles a bare array and explicit provider box units without guessing', () => {
  const verification = { kind: 'weight_tolerance', percent: '1' } as const;
  const observation = restoreSources([
    { field: 'front_weight', state: 'readable', value: '标称重量：742.5 g', image_index: 1, bbox_2d: [100, 200, 250, 300] },
    { field: 'back_weight', state: 'readable', value: '0.75', unit: 'kg', image_index: 1 },
  ], verification, task);
  const result = verifyReadings(verification, observation, task, 'weight rule');
  assert.equal(result?.label, 'pass');
  assert.deepEqual(result?.evidence[0].bbox, [.1, .2, .25, .3]);
  assert.equal(nativeBox([.1, .2, .3, .4]), undefined);
  assert.equal(nativeBox([150, 450, 900, 120]), undefined);
});

test('candidate carrier check requires evidence before resolving an unspecified threshold', () => {
  const key = { kind: 'threshold_carrier' } as const;
  const check = (outer: 'missing' | 'unreadable' | 'readable', tag: 'missing' | 'unreadable' | 'readable') =>
    verifyReadings(key, { readings: [{ ...reading('outer_model', '型号字段'), state: outer }, { ...reading('tag_model', '型号字段'), state: tag }] }, task, 'carrier rule')?.label;
  assert.equal(check('readable', 'missing'), 'pass');
  assert.equal(check('missing', 'missing'), 'reject');
  assert.equal(check('missing', 'readable'), 'ambiguous');
  assert.equal(check('missing', 'unreadable'), 'ambiguous');
});

test('confirmed B001 violations and material conflicts take precedence over an occluded model', () => {
  const observed = observePackaging({ carrier: 'outer', model: 'occluded', model_bbox_2d: [100, 200, 350, 400] }, task.materials[0]);
  const sop = { carrier: { min_outer_mm: 80 }, source_quotes: [] } as unknown as B001Sop;
  const rejected: Verdict = { label: 'reject', applicability: 'applicable', reason_code: 'checked', reason: '原结论', evidence: [] };
  const uncertain = reviewB001(sop, 90, observed, rejected, false);
  assert.equal(uncertain.label, 'ambiguous');
  assert.equal(uncertain.applicability, 'applicable');
  assert.equal(uncertain.evidence[0].material_id, 'page');
  assert.deepEqual(uncertain.evidence[0].bbox, [0.1, 0.2, 0.35, 0.4]);
  assert.equal(reviewB001(sop, 90, observed, rejected, true), rejected);
  const conflict: Verdict = { ...rejected, label: 'ambiguous', reason_code: 'material_conflict' };
  assert.equal(reviewB001(sop, 90, observed, conflict, false), conflict);
});

test('label observation resolves confirmed violations and leaves a concealed boundary ambiguous', () => {
  const check = (observation: object) => reviewLabel(observation, task.materials[0], '同一标签规则');
  assert.equal(check({ relation: 'same' })?.label, 'pass');
  assert.equal(check({ relation: 'separate' })?.label, 'reject');
  assert.equal(check({ relation: 'incomplete', missing_field: '材料编号' })?.label, 'reject');
  assert.equal(check({ relation: 'unknown' })?.label, 'ambiguous');
  assert.equal(check({ relation: 'incomplete' }), undefined);
});

test('supplements with confirmed different material identifiers cannot resolve a visible obstruction', () => {
  const original: Verdict = { label: 'ambiguous', applicability: 'applicable', reason_code: 'identity_unknown', reason: '关联不明', evidence: [] };
  const alternate = { ...task.materials[0], material_id: 'second' };
  const input = { ...task, materials: [...task.materials, alternate] };
  const seen = [
    { material_id: 'page', page_index: 1, text: '材料编号：QLAB-002175', bbox: [.1, .2, .4, .5] },
    { material_id: 'second', page_index: 1, text: '材料编号：QLAB-002176', bbox: [.1, .2, .4, .5] },
  ];
  const corrected = checkSupplementIdentity(original, 1, input, seen, '补图规则');
  assert.equal(corrected.label, 'reject');
  assert.deepEqual(corrected.evidence.map((item) => item.material_id), ['page', 'second']);
  assert.equal(checkSupplementIdentity(original, null, input, seen, '补图规则'), original);
  assert.equal(checkSupplementIdentity(original, 1, input, seen.slice(0, 1), '补图规则'), original);
  const matching = [seen[0], { ...seen[1], text: seen[0].text }, { ...seen[0], text: '型号：' }, { ...seen[1], text: '型号：EDU-99' }];
  const withTarget = { ...input, metadata: { target_field: '型号' } };
  assert.equal(checkSupplementIdentity(original, 1, withTarget, matching, '补图规则', true).label, 'pass');
  assert.equal(checkSupplementIdentity(original, 1, withTarget, matching.slice(0, 3), '补图规则', true), original);
  const unreadableIdentifier = matching.filter((line) => line !== matching[1]);
  assert.equal(checkSupplementIdentity({ ...original, label: 'reject' }, 1, withTarget, unreadableIdentifier, '补图规则', true, true).label, 'ambiguous');
  const cert = [{ ...seen[0], text: '覆盖型号：EDU-099、EDU-99' }];
  assert.equal(certificateCoversDeclaredModel(cert, 'edu 99'), true);
  assert.equal(certificateCoversDeclaredModel(cert, 'edu 9'), false);
});

test('readable independent B001 fields support occlusion only when identifiers, coverage, and review dates agree', () => {
  const line = (text: string) => ({ material_id: 'page', page_index: 1, text, bbox: [.15, .3, .3, .35] });
  const number = line('材料编号：QLAB-002175');
  const certificate = [number, line('覆盖型号：EDU-99'), line('有效起始日：2029-06-01'), line('有效截止日：2029-07-11')];
  const declared = { ...task, metadata: { declared_model: 'edu 99' } };
  const carrier = [.1, .2, .5, .7];
  assert.equal(b001OtherFieldsMatch([number], certificate, declared, carrier), true);
  assert.equal(b001OtherFieldsMatch([number], certificate, { ...declared, review_date: '2029-07-12' }, carrier), false);
  assert.equal(b001OtherFieldsMatch([number, line('材料编号：QLAB-002176')], certificate, declared, carrier), false);
  assert.equal(b001OtherFieldsMatch([number], certificate, declared, [.4, .2, .5, .7]), false);
});

test('literal OCR preserves case and cannot substitute compatibility or batch text', () => {
  const line = (text: string) => ({ text, bbox: [0.1, 0.2, 0.3, 0.4], material_id: 'page', page_index: 1 });
  const primary = { kind: 'primary_model' } as const;
  const withModel = { ...task, metadata: { declared_model: 'EDU-753' } };
  const obscured = extractLiteralFields(primary, withModel, [line('主型号：'), line('兼容型号：EDU-753')])!;
  assert.equal(verifyReadings(primary, obscured, withModel, 'model rule')?.label, 'ambiguous');
  const language = { kind: 'language_phrase' } as const;
  const english = { ...task, metadata: { language_mode: '英文' } };
  const lowercase = extractLiteralFields(language, english, [line('keep dry')])!;
  assert.equal(verifyReadings(language, lowercase, english, 'language rule')?.label, 'reject');
  const readings = { readings: [reading('outer_model', 'P53'), { ...reading('tag_model', ''), state: 'missing' }] };
  const verified = checkCarrierReadings(readings, [line('批次：P53')]);
  assert.equal(verifyReadings({ kind: 'threshold_carrier' }, verified, task, 'carrier rule')?.label, 'ambiguous');
});

test('operator access keeps review confirmation mandatory and enforces explicit vetoes', () => {
  function access(request:string,tool:string,accept?:boolean,phase:'propose'|'execute'='propose') {
    return accessDecision(capabilities.get(tool),'operator','full',userLimits(request),phase,undefined,accept);
  }
  assert.equal(access('执行操作','unregistered'), 'denied');
  assert.equal(access('帮我看看待核验的补拍单', 'list_all_supplier_cases'), 'read');
  assert.equal(access('帮我查一下最近 24 小时驳回的审单记录', 'search_audit_runs'), 'read');
  assert.equal(access('请督办这个补证单，提醒员工尽快催供应商回传', 'operator_remind_supplier_case'), 'confirm');
  assert.equal(access('请帮我对这条记录提交人工终审通过', 'operator_submit_manual_review'), 'confirm');
  assert.equal(access('请基于这条记录发起规则纠偏', 'operator_propose_rule_correction'), 'confirm');
  assert.equal(access('请采纳这条反馈转草稿', 'operator_handle_rule_feedback'), 'confirm');
  assert.equal(access('请复核通过这份回件并结单', 'operator_review_supplier_case', true), 'confirm');
  assert.equal(access('请复核通过这份回件并结单', 'operator_review_supplier_case', false), 'confirm');
  assert.equal(access('帮我看看这条审单记录，不要替我终审', 'operator_submit_manual_review'), 'denied');
  assert.equal(access('只查看补拍单，别督办也别结单', 'operator_remind_supplier_case'), 'denied');
  assert.equal(access('要不要对这条记录发起规则纠偏？', 'operator_propose_rule_correction',undefined,'execute'), 'denied');
});

test('AuthSessions persists hashed sessions across restarts and clears on logout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'o2-auth-sessions-'));
  try {
    const file = join(dir, 'sessions.json');
    let clock = 1_700_000_000_000;
    const first = new AuthSessions('o2_test', () => clock, file);
    const cookies = first.start({ username: 'alice', role: 'operator', revision: 'rev1' });
    await first.flush();
    const cookieHeader = cookies.map((c) => c.split(';')[0]).join('; ');
    const rawToken = cookies[0].split(';')[0].split('=')[1];
    assert.equal(readFileSync(file, 'utf8').includes(rawToken), false);

    const restored = new AuthSessions('o2_test', () => clock, file);
    const found = await restored.user(cookieHeader, 'operator', async ({ username, role, revision }) => ({ username, role, revision }));
    assert.deepEqual(found, { username: 'alice', role: 'operator', revision: 'rev1' });

    restored.logout(cookieHeader, 'operator');
    await restored.flush();
    const afterLogout = new AuthSessions('o2_test', () => clock, file);
    const gone = await afterLogout.user(cookieHeader, 'operator', async (id) => id);
    assert.equal(gone, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
