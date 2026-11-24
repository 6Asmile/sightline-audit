import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Task } from '../src/protocol.ts';
import { dateParts, normalizeModel, restoreSources, verifyReadings } from '../src/verification.ts';
import { nativeBox } from '../src/annotation-box.ts';
import { checkCarrierReadings, extractLiteralFields } from '../src/ocr-verification.ts';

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
