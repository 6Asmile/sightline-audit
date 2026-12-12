import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ToolRegistry, canonicalJson } from '../src/react-tool-registry.ts';
import { createReactTools, type ReactToolDependencies } from '../src/react-tools.ts';
import { runReactAuditAgent } from '../src/react-agent.ts';
import { textOperator, dateOperator, unitOperator, insidePolygon } from '../src/react-operators.ts';
import { DefaultSlidingCompactor, NoopCompactor, assertPinnedState, type ContextCompactor, type PinnedState } from '../src/context/compactor.ts';
import { InMemoryProvider, NoopMemoryProvider, isolatedMemory, type MemoryScope } from '../src/memory/provider.ts';
import { config, AuditError } from '../src/config.ts';
import { build, frozenClauses, loadArtifacts, type Rule } from '../src/artifacts.ts';
import { auditUnit } from '../src/audit.ts';
import { runAgent, type RunEvent } from '../src/runtime.ts';
import { fallbackAllowed } from '../src/react-failure.ts';
import { budgetReminder, REACT_AUDITOR_SYSTEM } from '../src/prompts/react-auditor.ts';
import { jsonl, official, type Task } from '../src/protocol.ts';
import { iterate } from '../src/operations.ts';

const kit = process.env.AUDIT_PACKAGE_DIR ?? resolve('../official-kit');
const officialAvailable = (() => { try { return readFileSync(join(kit, '01_规则包/进阶规则60条.jsonl'), 'utf8'); } catch { return ''; } })();
const rules: Rule[] = officialAvailable.trim() ? officialAvailable.trim().split(/\r?\n/u).map(line => JSON.parse(line) as Rule) : [];
const officialTest = { skip: !rules.length };
const pixel = { type: 'image' as const, mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP9sAAAAASUVORK5CYII=' };
function fixture(policyOverrides: Partial<ReactToolDependencies['policy']> = {}) {
  const rule = rules[6];
  const task: Task = { audit_unit_id: 'mechanism-unit', sample_id: 'mechanism-sample', rule_id: rule.rule_id, rule_version: rule.version,
    review_date: '2024-02-29', metadata: { declared_model: 'AB-12' }, materials: [{ material_id: 'page', page_index: 1, role: 'package_photos', media_type: 'image/png', relative_path: 'page.png' }] };
  const cfg = config({ AUDIT_PACKAGE_DIR: kit });
  const deps: ReactToolDependencies = { cfg, task, policy: { rule, ruleSourceSha: '', general: '', supplement: '', models: { vision: '', ocr: '', ocrTask: '' }, executor: 'pi-agent-2', ...policyOverrides },
    visualRequired: true, base: () => ({ audit_unit_id: task.audit_unit_id, rule_id: task.rule_id, rule_version: task.rule_version, trace_id: 'mechanism', artifact_version: 'test-artifact', latency_ms: 1, cost_units: 0 }),
    image: async () => pixel,
    ocr: async () => {
      const lines = [{ text: '型号 AB-12', bbox: [.1, .1, .8, .3] }];
      return { content: [{ lines }], lines, model: 'mock-ocr', usage: { input: 1, output: 1 } };
    },
    vision: async () => ({ sessionId: 'mock', modelId: 'mock', turns: 1, text: JSON.stringify({ facts: [{ fact: '型号 AB-12', state: 'readable', bbox_2d: [100, 100, 800, 300], carrier: 'outer' }] }) }),
    confirm: async () => [true] };
  return { ...createReactTools(deps), deps, task };
}
type RuntimePacket = { model: string; tools?: { function: { name: string } }[]; messages: { content: unknown }[] };
async function localRuntimeModel(t: TestContext, action: (packet: RuntimePacket, turn: number) => { name: string; args?: object } | { text: string }) {
  const root = await mkdtemp(join(tmpdir(), 'o2-react-regression-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packets: RuntimePacket[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
    const packet = JSON.parse(Buffer.concat(chunks).toString()) as RuntimePacket; packets.push(packet);
    const call = action(packet, packets.length);
    const delta = 'text' in call ? { content: call.text } : {
      tool_calls: [{ index: 0, id: 'regression_' + packets.length, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }],
    };
    const reply = { id: String(packets.length), object: 'chat.completion.chunk', created: 1, model: packet.model, choices: [{ index: 0,
      delta: { role: 'assistant', ...delta }, finish_reason: 'text' in call ? 'stop' : 'tool_calls' }] };
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(reply) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const cfg = config({ AUDIT_PACKAGE_DIR: kit, OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`, OPENAI_API_KEY: 'mock', AUDIT_VISION_MODEL: 'mock', AUDIT_DATA_DIR: root });
  return { cfg, root, packets };
}
test('registry uses canonical arguments, rejects extra properties and coalesces concurrent requests', async () => {
  const events: RunEvent[] = [], registry = new ToolRegistry(event => events.push(event));
  let calls = 0;
  registry.register({ name: 'sum', description: 'test', parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false }, timeoutMs: 100, idempotent: true,
    execute: async args => { calls++; return { ok: true, value: args.n }; } });
  assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
  assert.equal((await registry.dispatch('unknown', {})).error_code, 'unknown_tool');
  assert.equal((await registry.dispatch('sum', { n: 1, extra: 2 })).error_code, 'invalid_tool_arguments');
  const results = await Promise.all([registry.dispatch('sum', { n: 1 }), registry.dispatch('sum', { n: 1 })]);
  assert.equal(calls, 1); assert.ok(results[1].duplicate_warning);
  await registry.dispatch('sum', { n: 1 });
  assert.ok(events.some(event => event.type === 'loop_guard_triggered'));
  assert.equal(registry.calls.filter(call => call.cached).length, 2);
});
test('tool deadlines abort underlying operations and four errors trigger correction', async () => {
  let aborted = false;
  const events: RunEvent[] = [], registry = new ToolRegistry(event => events.push(event));
  registry.register({ name: 'slow', description: '', parameters: { type: 'object', properties: {}, additionalProperties: false }, timeoutMs: 10, idempotent: false,
    execute: async (_args, { signal }) => new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve({ ok: false }); }, { once: true })) });
  assert.equal((await registry.dispatch('slow', {})).error_code, 'tool_timeout'); assert.ok(aborted);
  for (let i = 0; i < 4; i++) await registry.dispatch('missing', {});
  assert.ok(events.some(event => event.code === 'consecutive_tool_errors'));
});
test('all eleven tools are registered and reject forged/malformed operands', officialTest, async () => {
  const { registry } = fixture();
  assert.equal(registry.listSchemas().length, 11);
  for (const tool of registry.listSchemas()) assert.equal(tool.parameters.additionalProperties, false);
  for (const name of ['ocr_material', 'inspect_image_region', 'analyze_image_geometry', 'check_applicability', 'check_text_and_id', 'check_date_calendar', 'check_unit_math', 'check_carrier_and_conflict', 'write_audit_plan', 'submit_verdict'])
    assert.equal((await registry.dispatch(name, { injected: true })).error_code, 'invalid_tool_arguments', name);
  assert.equal((await registry.dispatch('check_text_and_id', { operation: 'exact_equals', source_ids: ['O999'], quote_id: 'Q1' })).error_code, 'evidence_invalid');
  assert.equal((await registry.dispatch('inspect_task_context', {})).ok, true);
});
test('OCR and visual facts get local IDs; computed inputs come exclusively from those sources', officialTest, async () => {
  const { registry, state } = fixture();
  const page = { material_id: 'page', page_index: 1 };
  assert.equal((await registry.dispatch('ocr_material', page)).ok, true);
  assert.equal((await registry.dispatch('inspect_image_region', { ...page, question: 'Read model.' })).ok, true);
  assert.deepEqual(state.evidence.index().map(row => row.id), ['O1', 'V1']);
  const check = await registry.dispatch('check_text_and_id', { operation: 'model_norm_equals', source_ids: ['O1'], quote_id: 'Q1', metadata_field: 'declared_model', selectors: [{ source_id: 'O1', pattern: '型号 (.+)', group: 1 }] });
  assert.equal(check.passed, true);
  assert.equal((await registry.dispatch('check_text_and_id', { operation: 'model_norm_equals', source_ids: ['O1'], quote_id: 'Q1', expected: 'FAKE' })).error_code, 'rule_parameter_unbound');
  assert.equal((await registry.dispatch('write_audit_plan', { items: [{ id: 'model', description: 'Check model.', status: 'done' }] })).ok, true);
  assert.equal(state.plan[0].status, 'done');
  assert.equal((await registry.dispatch('analyze_image_geometry', { mode: 'spatial_relation', relation: 'height_ratio', source_ids: ['O1', 'V1'] })).value, 1);
});
test('submit validates applicability, Q IDs, image grounding and repairs in the same state', officialTest, async () => {
  const { registry, state, deps } = fixture();
  await registry.dispatch('check_applicability', { quote_id: 'Q1', conditions: [] });
  await registry.dispatch('inspect_image_region', { material_id: 'page', page_index: 1, question: 'Read model.' });
  const args = { applicability: 'applicable', label: 'pass', reason_code: 'model_match', reason: '型号一致。', evidence_refs: [{ source_id: 'V1', quote_id: 'Q999' }] };
  assert.equal((await registry.dispatch('submit_verdict', args)).error_code, 'evidence_invalid');
  args.evidence_refs[0].quote_id = 'Q1';
  deps.confirm = async () => [false];
  assert.equal((await registry.dispatch('submit_verdict', args)).error_code, 'evidence_not_supported');
  assert.equal(state.verdict, undefined);
  deps.confirm = async () => [true];
  assert.equal((await registry.dispatch('submit_verdict', args)).accepted, true);
  assert.equal((state.verdict as import('../src/protocol.ts').Verdict | undefined)?.label, 'pass');
});

test('same-page visual evidence repairs OCR format errors and still passes through original-image verification', officialTest, async () => {
  for (const code of ['ocr_response_invalid', 'ocr_no_coordinates', 'ocr_http_401', 'ocr_transport_error', 'ocr_timeout']) {
    const { deps, registry, state } = fixture();
    const page = { material_id: 'page', page_index: 1 };
    deps.ocr = async () => { throw new AuditError(code, 'fixture'); };
    assert.equal((await registry.dispatch('ocr_material', page)).error_code, code);
    const verdict = { applicability: 'applicable', label: 'pass', reason_code: 'model_match', reason: '型号一致。',
      evidence_refs: [{ source_id: 'V1', quote_id: 'Q1' }] };
    assert.equal((await registry.dispatch('submit_verdict', verdict)).error_code, 'ocr_execution_failed');
    deps.task.materials.push({ ...deps.task.materials[0], material_id: 'other' });
    assert.equal((await registry.dispatch('inspect_image_region', { ...page, material_id: 'other', question: 'Read model.' })).ok, true);
    assert.equal((await registry.dispatch('submit_verdict', verdict)).error_code, 'ocr_execution_failed');
    assert.equal((await registry.dispatch('inspect_image_region', { ...page, question: 'Read model.' })).ok, true);
    verdict.evidence_refs[0].source_id = 'V2';
    if (code === 'ocr_response_invalid' || code === 'ocr_no_coordinates') {
      deps.confirm = async () => [false];
      assert.equal((await registry.dispatch('submit_verdict', verdict)).error_code, 'evidence_not_supported');
      deps.confirm = async () => [true];
      assert.equal((await registry.dispatch('submit_verdict', verdict)).accepted, true);
      assert.deepEqual(state.grounding, [{ source_id: 'V2', supported: false }, { source_id: 'V2', supported: true }]);
    } else {
      assert.equal((await registry.dispatch('submit_verdict', verdict)).error_code, 'ocr_execution_failed');
    }
  }
});
test('literal parameters may come from another frozen sentence, general policy or supplement', officialTest, async () => {
  const general = readFileSync(join(kit, '01_规则包/规则总则.md'), 'utf8');
  const supplement = readFileSync(join(kit, '01_规则包/规则口径补充说明.md'), 'utf8');
  const { registry, state, deps, task } = fixture({ general, supplement });
  const header = (text: string) => text.split(/\r?\n/u).find(line => line.trim())!.trim();
  const literals = ['ｒｅｊｅｃｔ', header(general), header(supplement)];
  for (const literal of literals) {
    assert.ok(!state.evidence.context().quotes.Q1.normalize('NFKC').includes(literal.normalize('NFKC')));
    const source = state.evidence.addOcr([{ text: literal, bbox: [.1, .1, .8, .3], material_id: task.materials[0].material_id, page_index: 1 }], task.materials[0].role)[0];
    const result = await registry.dispatch('check_text_and_id', { operation: 'exact_equals', source_ids: [source.id], quote_id: 'Q1', expected: literal });
    assert.equal(result.passed, true, JSON.stringify(result));
  }
  const forged = 'not-in-frozen-documents-87f3';
  assert.ok(![deps.policy.rule.rule_text, general, supplement].some(text => text.includes(forged)));
  assert.equal((await registry.dispatch('check_text_and_id', { operation: 'exact_equals', source_ids: ['O1'], quote_id: 'Q1', expected: forged })).error_code, 'rule_parameter_unbound');
  assert.equal((await registry.dispatch('check_text_and_id', { operation: 'exact_equals', source_ids: ['O1'], quote_id: 'Q9999', expected: literals[0] })).error_code, 'quote_not_found');
  assert.equal((await registry.dispatch('check_text_and_id', { operation: 'exact_equals', source_ids: ['O1'], quote_id: 'toString', expected: literals[0] })).error_code, 'quote_not_found');
});
test('unconditional applicable verdicts may submit directly; other states require an active matching check', officialTest, async () => {
  const argsFor = (applicability: 'applicable' | 'not_applicable' | 'unknown') => ({ applicability,
    label: applicability === 'unknown' ? 'ambiguous' : 'pass',
    reason_code: applicability === 'not_applicable' ? 'rule_not_applicable' : applicability === 'unknown' ? 'applicability_unknown' : 'model_match',
    reason: '适用性核验。', evidence_refs: applicability === 'applicable' ? [{ source_id: 'O1', quote_id: 'Q1' }] : [] });
  for (const status of ['applicable', 'not_applicable', 'unknown'] as const) {
    const { registry, state, task } = fixture();
    state.evidence.addOcr([{ text: 'AB-12', bbox: [.1, .1, .8, .3], material_id: task.materials[0].material_id, page_index: 1 }], task.materials[0].role);
    const initial = await registry.dispatch('submit_verdict', argsFor(status));
    if (status === 'applicable') assert.equal(initial.accepted, true);
    else assert.equal(initial.error_code, 'applicability_unchecked');
    const conditions = status === 'applicable' ? [] : [{ field: status === 'unknown' ? 'missing_scope' : 'declared_model', op: 'equals', value: 'declared_model' }];
    const check = await registry.dispatch('check_applicability', { quote_id: 'Q1', conditions });
    assert.equal(check.applicability, status);
    for (const other of ['applicable', 'not_applicable', 'unknown'] as const) if (other !== status)
      assert.equal((await registry.dispatch('submit_verdict', argsFor(other))).error_code, 'applicability_unchecked');
    assert.equal((await registry.dispatch('submit_verdict', argsFor(status))).accepted, true);
    if (status !== 'applicable') {
      state.checks.find(item => item.id === check.check_id)!.active = false;
      assert.equal((await registry.dispatch('submit_verdict', argsFor(status))).error_code, 'applicability_unchecked');
    }
  }
});
test('protocol permits a whole-page citation without bbox and still rejects malformed boxes or missing evidence', officialTest, async () => {
  const { registry, state, deps, task } = fixture();
  let confirmations = 0;
  deps.confirm = async (_cfg, _image, claims) => {
    confirmations++;
    if (confirmations === 1) assert.equal(claims[0].bbox, undefined);
    return [true];
  };
  const source = state.evidence.addVision({ facts: [{ fact: '该源页为商品包装正面。', state: 'readable' }] }, task.materials[0])[0];
  const args = { applicability: 'applicable', label: 'pass', reason_code: 'page_checked', reason: '原页核对完成。', evidence_refs: [{ source_id: source.id, quote_id: 'Q1' }] };
  assert.equal((await registry.dispatch('submit_verdict', { ...args, evidence_refs: [{ source_id: source.id, quote_id: 'Q9999' }] })).error_code, 'evidence_invalid');
  assert.equal((await registry.dispatch('submit_verdict', args)).accepted, true);
  assert.equal(state.verdict?.evidence[0].bbox, undefined);
  assert.equal(state.verdict?.evidence[0].rule_quote, state.evidence.context().quotes.Q1);
  state.evidence.image(source.id).bbox = [.8, .1, .2, .3];
  assert.equal((await registry.dispatch('submit_verdict', args)).error_code, 'invalid_bbox');
  assert.equal((await registry.dispatch('submit_verdict', { ...args, evidence_refs: [] })).error_code, 'required_visual_evidence_missing');
});
test('OCR transport failures remain execution failures and do not become ambiguity', officialTest, async () => {
  const { registry, deps, state } = fixture();
  deps.ocr = async () => { throw new AuditError('ocr_http_401', 'denied'); };
  await registry.dispatch('check_applicability', { quote_id: 'Q1', conditions: [] });
  assert.equal((await registry.dispatch('ocr_material', { material_id: 'page', page_index: 1 })).error_code, 'ocr_http_401');
  const result = await registry.dispatch('submit_verdict', { label: 'ambiguous', applicability: 'applicable', reason: 'unknown', reason_code: 'unknown', evidence_refs: [] });
  assert.equal(result.error_code, 'ocr_execution_failed'); assert.equal(state.verdict, undefined);
});
test('corrected source checks supersede stale failures without deleting their trace', officialTest, async () => {
  const { registry, state, task } = fixture();
  const add = (text: string) => state.evidence.addOcr([{ text, material_id: task.materials[0].material_id, page_index: 1, bbox: [.1, .1, .8, .3] }], task.materials[0].role)[0].id;
  await registry.dispatch('check_applicability', { quote_id: 'Q1', conditions: [] });
  const wrong = add('ZZ-99'), corrected = add('AB-12');
  const bad = await registry.dispatch('check_text_and_id', { operation: 'model_norm_equals', quote_id: 'Q1', source_ids: [wrong], metadata_field: 'declared_model' });
  assert.equal(bad.passed, false);
  const args = { label: 'pass', applicability: 'applicable', reason_code: 'model_match', reason: '型号一致。', evidence_refs: [{ source_id: corrected, quote_id: 'Q1' }] };
  assert.equal((await registry.dispatch('submit_verdict', args)).error_code, 'check_conflict');
  const repaired = await registry.dispatch('check_text_and_id', { operation: 'model_norm_equals', quote_id: 'Q1', source_ids: [corrected], metadata_field: 'declared_model', replaces_check_id: bad.check_id });
  assert.equal(repaired.passed, true);
  assert.equal(state.checks.find(check => check.id === bad.check_id)?.active, false);
  assert.equal(state.checks.filter(check => check.name === 'check_text_and_id').length, 2);
  assert.equal((await registry.dispatch('submit_verdict', args)).accepted, true);
});
test('atomic text, calendar, rational and polygon operators cover boundary values', () => {
  assert.equal(textOperator('model_norm_equals', ['AO-1'], 'A0-1', {}).passed, false);
  assert.equal(textOperator('model_norm_equals', ['Ａ B-12'], 'ab12', {}).passed, true);
  assert.equal(dateOperator('valid_gregorian', ['2025-02-29'], '', {}).passed, false);
  assert.equal(dateOperator('in_closed_interval', ['2024-02-28', '2024-02-29'], '2024-02-29', {}).passed, true);
  assert.equal(unitOperator('percent_sum_100', ['33.3333%', '33.3333%', '33.3334%'], {}).passed, true);
  assert.equal(unitOperator('capacity_equal', ['1.2 L', '1200 mL'], {}).passed, true);
  assert.equal(unitOperator('capacity_equal', ['1 kg', '1000 mL'], {}).passed, false);
  assert.equal(unitOperator('relative_tolerance', ['989.999 g', '1000 g'], { threshold: 1 }).passed, false);
  assert.equal(insidePolygon([.5, .5], [[0, 0], [1, 0], [0, 1]]), 'boundary');
});
test('registered date, arithmetic, carrier and all geometry modes execute real implementations', officialTest, async () => {
  const { registry, state, deps } = fixture();
  const material = deps.task.materials[0];
  const add = (text: string, bbox: number[]) => state.evidence.addOcr([{ text, bbox, material_id: material.material_id, page_index: 1 }], material.role)[0].id;
  const date = add('2024-02-29', [.1, .1, .2, .2]);
  assert.equal((await registry.dispatch('check_date_calendar', { operation: 'valid_gregorian', source_ids: [date], quote_id: 'Q1' })).passed, true);
  const percentages = ['33.3333%', '33.3333%', '33.3334%'].map((text, i) => add(text, [.1 + i / 5, .3, .2 + i / 5, .4]));
  assert.equal((await registry.dispatch('check_unit_math', { operation: 'percent_sum_100', source_ids: percentages, quote_id: 'Q1' })).passed, true);
  assert.equal((await registry.dispatch('check_carrier_and_conflict', { operation: 'cross_page_consistency', source_ids: percentages.slice(0, 2), quote_id: 'Q1' })).passed, true);
  assert.equal((await registry.dispatch('check_carrier_and_conflict', { operation: 'cross_page_consistency', source_ids: percentages.slice(1), quote_id: 'Q1' })).passed, false);
  const result = await registry.dispatch('analyze_image_geometry', { mode: 'polygon_containment', source_ids: percentages,
    vertex_source_ids: [date, percentages[0], percentages[2]], point_source_ids: [percentages[1]], quote_id: 'Q1' });
  assert.equal(result.ok, true);
  // Exercise the actual Python entrypoints on an unmodified official image, not guessed LLM geometry.
  const officialTask = JSON.parse(officialAvailable ? readFileSync(join(kit, '03_公开开发集/inputs/audit_inputs.jsonl'), 'utf8').split('\n')[0] : '{}') as Task;
  deps.image = async () => ({ type: 'image', mimeType: 'image/png', data: readFileSync(join(kit, '03_公开开发集/inputs', officialTask.materials[0].relative_path)).toString('base64') });
  for (const mode of ['label_frames', 'frame_boundary', 'matrix_cell']) {
    const measured = await registry.dispatch('analyze_image_geometry', { mode, source_ids: percentages.slice(0, 2) });
    assert.equal(measured.ok, true, JSON.stringify(measured));
  }
  assert.equal((await registry.dispatch('inspect_image_region', { material_id: material.material_id, page_index: 1, question: 'Read crop.', crop_bbox: [.1, .1, .9, .9] })).ok, true);
});
test('compaction preserves pinned clauses, evidence and plan while retaining last two rounds', async () => {
  const pinned: PinnedState = { system: 'system', documents: ['rule'], quotes: { Q1: 'rule' }, evidence: [{ id: 'O1' }], plan: [{ status: 'done' }] };
  const messages = [{ role: 'user' as const, content: [pixel], timestamp: 1 }, ...[1, 2, 3].map(n => ({ role: 'assistant' as const, content: [{ type: 'text' as const, text: String(n) }], api: 'openai-completions' as const, provider: 'test', model: 'test', timestamp: n, stopReason: 'stop' as const, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }))];
  const compactor = new DefaultSlidingCompactor(0, 1);
  assert.ok(compactor.shouldCompact({ messages, pinned, turn: 3 }));
  const result = await compactor.compact({ messages, pinned, turn: 3 });
  assertPinnedState(pinned, result.pinned); assert.ok(result.compacted);
  assert.equal((result.messages[0] as typeof messages[0]).content[0].type, 'text');
  assert.deepEqual(result.messages.slice(-2), messages.slice(-2));
  assert.equal(new NoopCompactor().shouldCompact(), false);
  for (const changed of [{ system: 'changed' }, { documents: [] }, { quotes: {} }, { evidence: [] }, { plan: [] }, { checks: [] }])
    assert.throws(() => assertPinnedState(pinned, { ...pinned, ...changed }), /pinned/u);
});
test('default compaction leaves ordinary histories intact and spaces large-history folds eight turns apart', async () => {
  const pinned: PinnedState = { system: 'system', documents: ['rule'], quotes: { Q1: 'rule' }, evidence: [], plan: [] };
  const messages = (length: number) => [{ role: 'user' as const, content: 'A'.repeat(length), timestamp: 1 }];
  const compactor = new DefaultSlidingCompactor();
  assert.equal(compactor.shouldCompact({ messages: messages(210_000), pinned, turn: 20 }), false);
  const large = { messages: messages(220_001), pinned };
  assert.equal(compactor.shouldCompact({ ...large, turn: 7 }), false);
  assert.equal(compactor.shouldCompact({ ...large, turn: 8 }), true);
  assertPinnedState(pinned, (await compactor.compact({ ...large, turn: 35 })).pinned);
  assert.equal(compactor.shouldCompact({ ...large, turn: 42 }), false);
  assert.equal(compactor.shouldCompact({ ...large, turn: 43 }), true);
});

test('ReAct shares frozen system prefixes across tasks and keeps numbered quotes in the first task prompt', officialTest, async () => {
  const { deps, state } = fixture({ general: '保留原始材料。', supplement: '以指定版本为准。' });
  const stop = new Error('prompt captured');
  const prefixes: { system: string; key: string }[] = [];
  for (const id of ['first', 'second', 'different-rule']) {
    const rule = id === 'different-rule' ? rules[7] : deps.policy.rule;
    const task = { ...deps.task, audit_unit_id: id, rule_id: rule.rule_id, rule_version: rule.version };
    const { general, supplement } = deps.policy;
    await assert.rejects(runReactAuditAgent({ ...deps, task, policy: { ...deps.policy, rule }, runner: async (_cfg, options) => {
      const initial = JSON.parse(options.prompt);
      const context = await options.toolRegistry!.dispatch('inspect_task_context', {});
      assert.equal(options.reasoningMode, 'default');
      assert.deepEqual(Object.keys(initial), ['rule_text', 'task', 'quotes', 'focus_quotes']);
      assert.equal(initial.rule_text, rule.rule_text);
      assert.deepEqual(initial.task, task);
      assert.ok(Object.keys(initial.quotes).length > 0);
      if (rule === deps.policy.rule) assert.deepEqual(initial.quotes, state.evidence.context().quotes);
      assert.deepEqual(initial.quotes, context.quotes);
      assert.equal(options.system, [REACT_AUDITOR_SYSTEM, '【总则】\n' + general, '【补充说明】\n' + supplement].join('\n\n'));
      assert.equal(options.pinned!().system, options.system);
      assert.deepEqual(options.pinned!().documents, [general, supplement, rule.rule_text]);
      assert.match(options.promptCacheKey ?? '', /^audit-prefix-[0-9a-f]{16}$/u);
      prefixes.push({ system: options.system, key: options.promptCacheKey! });
      throw stop;
    } }), stop);
  }
  assert.deepEqual(prefixes[1], prefixes[0]);
  assert.deepEqual(prefixes[2], prefixes[0]);
});
test('memory isolation covers version, tenant, session and forced no-op benchmarks', async () => {
  const provider = new InMemoryProvider();
  const scope: MemoryScope = { mode: 'test', rule_id: 'official', rule_version: '3.0', tenant: 'a', session_id: '1' };
  await provider.record({ scope, audit_unit_id: '1', summary: 'result', outcome: 'pass', tools_used: [], timestamp: '' });
  assert.equal((await provider.recall({ scope, query: '' })).length, 1);
  for (const changed of [{ rule_version: '3.1' }, { tenant: 'b' }, { session_id: '2' }]) assert.equal((await provider.recall({ scope: { ...scope, ...changed }, query: '' })).length, 0);
  assert.ok(isolatedMemory({ ...scope, mode: 'benchmark' }, provider) instanceof NoopMemoryProvider);
  assert.ok(isolatedMemory({ ...scope, mode: 'blind' }, provider) instanceof NoopMemoryProvider);
  await provider.close(); assert.equal((await provider.recall({ scope, query: '' })).length, 0);
});
test('only final engine failures allow fallback; evidence errors, OCR failures and cancellation do not', () => {
  for (const code of ['agent_turn_limit', 'session_timeout', 'model_failed', 'model_access_denied']) assert.equal(fallbackAllowed(code), true);
  for (const code of ['cancelled', 'evidence_invalid', 'ocr_http_401', 'invalid_schema', 'agent_submission_missing', 'tool_timeout', 'agent_failed']) assert.equal(fallbackAllowed(code), false);
  assert.match(budgetReminder(35)!, /35/u); assert.match(budgetReminder(45)!, /5/u); assert.match(budgetReminder(49)!, /submit_verdict/u);
});
test('final failure really enters isolated fallback; an invalid submission never does', officialTest, async t => {
  const root = await mkdtemp(join(tmpdir(), 'o2-react-final-failure-')); t.after(() => rm(root, { recursive: true, force: true }));
  const cfg = config({ AUDIT_PACKAGE_DIR: kit }), artifactsPath = join(root, 'artifacts');
  await build(cfg, join(kit, '01_规则包/基础规则版本.jsonl'), join(kit, '04_最小对接样例/config.json'), artifactsPath);
  const task = { ...fixture().task, rule_id: 'B001', rule_version: '3.0', metadata: { market: 'Q', category: '办公椅' }, materials: [] };
  const artifacts = loadArtifacts(artifactsPath);
  const failed = await auditUnit(cfg, task, false, root, artifacts, undefined, { fallback: true, react: { runner: async () => { throw new AuditError('model_failed', 'simulated provider failure'); } } });
  assert.equal(failed.trace.fallback_used, true); assert.equal(failed.trace.fallback_reason, 'model_failed');
  assert.equal(failed.prediction.execution_status, 'completed'); assert.equal(failed.prediction.applicability, 'not_applicable');
  assert.ok(failed.trace.events.some(event => event.type === 'fallback_triggered'));
  const rejected = await auditUnit(cfg, task, false, root, artifacts, undefined, { fallback: true, react: { runner: async () => { throw new AuditError('evidence_invalid', 'invalid source'); } } });
  assert.equal(rejected.trace.fallback_used, false); assert.equal(rejected.prediction.error_code, 'evidence_invalid');
});
test('isolated fallback reads a private chat attachment and reuses its OCR cache', officialTest, async t => {
  const rule = rules.find(row => row.rule_id === 'R001')!;
  const material = { ...fixture().task.materials[0], relative_path: 'chat:private-page' };
  const task = { ...fixture().task, rule_id: rule.rule_id, rule_version: rule.version, metadata: { scenario: { has_outer_package: true } }, materials: [material] };
  const image = { ...pixel, data: 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAAAAABWESUoAAAAJElEQVR4nGP4SgAw0EmBCA6AUIBd86iCUQVDWQGhZI8P0EEBAOsCg1KRiCfnAAAAAElFTkSuQmCC' };
  const lines = [{ text: '私有附件的缓存文字', bbox: [.1, .1, .8, .3] }];
  const ocr = new Map([[0, Promise.resolve({ content: [{ lines }], lines, model: 'mock-ocr', usage: { input: 1, output: 1 } })]]);
  const verdict = { label: 'pass', applicability: 'applicable', reason_code: 'package_boundaries_visible', reason: '包装主面四个边界均可见。',
    evidence: [{ material_id: material.material_id, page_index: material.page_index, bbox: [.1, .1, .8, .8],
      fact: '包装主面的四边均可见。', rule_quote: rule.rule_text.split('。')[0] + '。' }] };
  const { cfg, root, packets } = await localRuntimeModel(t, (_packet, turn) => turn === 1
    ? { name: 'ocr_material', args: { image_index: 1 } } : { text: JSON.stringify(verdict) });
  cfg.model.nativeUrl = cfg.model.compatibleUrl;
  const rulePath = join(root, 'rules.jsonl'), artifactsPath = join(root, 'artifacts');
  await writeFile(rulePath, JSON.stringify(rule) + '\n');
  await build(cfg, rulePath, join(kit, '04_最小对接样例/config.json'), artifactsPath);

  const readMaterials: Task['materials'] = [];
  const result = await auditUnit(cfg, task, true, root, loadArtifacts(artifactsPath), undefined, {
    fallback: true,
    react: { runner: async () => { throw new AuditError('model_failed', 'simulated provider failure'); } },
    image: async requested => { readMaterials.push(requested); return image; },
    ocr,
  });

  assert.equal(result.trace.fallback_used, true);
  assert.equal(result.trace.fallback_reason, 'model_failed');
  assert.equal(result.prediction.error_code, undefined);
  assert.equal(result.prediction.execution_status, 'completed');
  assert.equal(result.prediction.label, 'pass');
  assert.deepEqual(readMaterials, [material]);
  assert.equal(packets.length, 2);
  assert.ok(JSON.stringify(packets[0]).includes(`data:image/png;base64,${image.data}`));
  assert.ok(JSON.stringify(packets[1]).includes(lines[0].text));
});
test('actual fifty-turn exhaustion reaches the final fallback with agent_turn_limit', officialTest, async t => {
  const { cfg, root, packets } = await localRuntimeModel(t, packet => ({ name: packet.tools?.some(tool => tool.function.name === 'inspect_task_context') ? 'inspect_task_context' : 'submit_verdict' }));
  const artifactsPath = join(root, 'artifacts');
  await build(cfg, join(kit, '01_规则包/基础规则版本.jsonl'), join(kit, '04_最小对接样例/config.json'), artifactsPath);
  const task = { ...fixture().task, rule_id: 'B001', rule_version: '3.0', metadata: { market: 'Q', category: '办公椅' }, materials: [] };
  const result = await auditUnit(cfg, task, false, root, loadArtifacts(artifactsPath), undefined, { fallback: true });
  assert.equal(packets.length, 50);
  assert.equal(result.trace.react_turns_used, 50);
  assert.equal(result.trace.fallback_used, true);
  assert.equal(result.trace.fallback_reason, 'agent_turn_limit');
  assert.ok(result.trace.events.some(event => event.type === 'failure' && event.code === 'agent_turn_limit'));
  assert.ok(result.trace.events.some(event => event.type === 'fallback_triggered' && event.code === 'agent_turn_limit'));
  assert.equal(result.prediction.execution_status, 'completed');
  assert.equal(result.prediction.applicability, 'not_applicable');
});
test('runtime injects only dynamic pinned indexes and adds quotes starting with the first compaction', async t => {
  const { cfg, packets } = await localRuntimeModel(t, () => ({ name: 'submit_verdict' }));
  const pinned: PinnedState = { system: 'FULL_SYSTEM_SENTINEL', documents: ['FULL_RULE_SENTINEL', 'FULL_GENERAL_SENTINEL', 'FULL_SUPPLEMENT_SENTINEL'],
    quotes: { Q1: 'frozen quote' }, evidence: [{ id: 'O1' }], plan: [{ id: 'p1', status: 'pending' }], checks: [{ id: 'C1', active: true }] };
  let attempts = 0, compacted = 0;
  const compactor: ContextCompactor = { name: 'once', shouldCompact: ctx => ctx.turn === 3, compact: async ctx => {
    compacted++; assert.deepEqual(ctx.pinned, pinned);
    return { messages: ctx.messages, pinned: ctx.pinned, compacted: true };
  } };
  const registry = new ToolRegistry();
  registry.register({ name: 'submit_verdict', description: '', parameters: { type: 'object', properties: {}, additionalProperties: false }, timeoutMs: 100, idempotent: false,
    execute: async () => ({ ok: ++attempts === 4 }) });
  const result = await runAgent(cfg, { role: 'vision', system: pinned.system, prompt: pinned.documents.join('\n'), maxTurns: 50,
    toolRegistry: registry, terminalTool: { name: 'submit_verdict', accepted: () => attempts === 4 }, contextCompactor: compactor,
    pinned: () => attempts === 0 ? { ...pinned, evidence: [], plan: [], checks: [] } : pinned });
  assert.equal(result.turns, 4); assert.equal(compacted, 1);
  for (const [index, packet] of packets.entries()) {
    const text = JSON.stringify(packet.messages);
    const matches = [...text.matchAll(/<pinned_state>\\n(.*?)\\n<\/pinned_state>/gu)];
    for (const original of [pinned.system, ...pinned.documents]) assert.equal(text.split(original).length - 1, 1);
    assert.equal(matches.length, index === 0 ? 0 : 1, 'Only nonempty transient pinned state is injected.');
    if (index === 0) continue;
    const injected = JSON.parse(JSON.parse('"' + matches[0][1] + '"')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(injected).sort(), index === 1 ? ['checks', 'evidence', 'plan'] : ['checks', 'evidence', 'plan', 'quotes']);
    assert.equal(injected.system, undefined); assert.equal(injected.documents, undefined);
    assert.deepEqual(injected.evidence, pinned.evidence); assert.deepEqual(injected.plan, pinned.plan); assert.deepEqual(injected.checks, pinned.checks);
    if (index > 1) assert.deepEqual(injected.quotes, pinned.quotes);
  }
});
test('successful runtime invokes record once and terminates immediately after accepted submission', async t => {
  const root = await mkdtemp(join(tmpdir(), 'o2-react-memory-record-')); t.after(() => rm(root, { recursive: true, force: true }));
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    const reply = { id: 'record', object: 'chat.completion.chunk', created: 1, model: 'mock', choices: [{ index: 0, delta: { role: 'assistant',
      tool_calls: [{ index: 0, id: 'submit', type: 'function', function: { name: 'submit_verdict', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(reply) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const cfg = config({ OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`, OPENAI_API_KEY: 'mock', AUDIT_VISION_MODEL: 'mock', AUDIT_DATA_DIR: root });
  const provider = new InMemoryProvider(), registry = new ToolRegistry(); let accepted = false, records = 0;
  provider.record = async () => { records++; };
  registry.register({ name: 'submit_verdict', description: '', parameters: { type: 'object', properties: {}, additionalProperties: false }, timeoutMs: 100, idempotent: false,
    execute: async () => { accepted = true; return { ok: true }; } });
  const events: RunEvent[] = [];
  const result = await runAgent(cfg, { role: 'vision', system: 'runtime mechanism', prompt: 'submit', maxTurns: 50, toolRegistry: registry,
    terminalTool: { name: 'submit_verdict', accepted: () => accepted }, memoryProvider: provider,
    memoryScope: { mode: 'test', rule_id: 'runtime', rule_version: '1', tenant: 'test' },
    memoryEpisode: () => ({ audit_unit_id: 'test', summary: 'test episode', outcome: 'pass', tools_used: ['submit_verdict'] }), onEvent: event => events.push(event) });
  assert.equal(result.turns, 1); assert.equal(records, 1); assert.ok(events.some(event => event.type === 'memory_recorded'));
});
test('pure ReAct build freezes rule plans, isolates bad rows and reuses unaffected rules transitively', officialTest, async t => {
  const root = await mkdtemp(join(tmpdir(), 'o2-react-build-')); t.after(() => rm(root, { recursive: true, force: true }));
  const cfg = config({ AUDIT_PACKAGE_DIR: kit });
  const settings = join(root, 'config.json');
  const options = JSON.parse(await readFile(join(kit, '04_最小对接样例/config.json'), 'utf8'));
  await writeFile(settings, JSON.stringify(options));
  const source = join(root, 'rules.jsonl');
  const b001 = await readFile(join(kit, '01_规则包/基础规则版本.jsonl'), 'utf8');
  const bad = '{"rule_id":"R999","version":"3.0","version":"3.1"}';
  await writeFile(source, b001.trimEnd() + '\n' + bad + '\n' + officialAvailable.trim() + '\n');
  const target = join(root, 'artifacts');
  const result = await build(cfg, source, settings, target);
  assert.equal(result.count, 62);
  const errors = JSON.parse(await readFile(join(target, 'build_errors.json'), 'utf8'));
  assert.deepEqual(errors.errors, [{ line: 3, rule_id: 'R999', code: 'invalid_json' }]);
  const ledger = (await readFile(join(target, 'build_ledger.csv'), 'utf8')).trim().split('\n').slice(1);
  assert.equal(ledger.length, 60);
  assert.deepEqual(ledger.map(row => row.split(',')[0]), rules.map(rule => rule.rule_id));
  assert.ok(ledger.every(row => { const fields = row.split(','); return fields[6].includes('text_exact') && Number(fields[7]) > 0; }));
  const snapshot = loadArtifacts(target);
  for (const entry of snapshot.entries) {
    const { policy, plan, dependencies } = snapshot.resolve(entry.rule_id, entry.rule_version);
    assert.equal(policy.executor, 'pi-agent-2'); assert.equal(policy.audit_contract, undefined); assert.ok(policy.plan && plan);
    assert.ok(dependencies.length > 0);
    assert.deepEqual(policy.rule_clauses, frozenClauses([policy.rule.rule_text, policy.general, policy.supplement]));
  }
  const changed = join(root, 'changed');
  await writeFile(settings, JSON.stringify({ ...options, capability_versions: { applicability: '1.0.1' } }));
  const update = await build(cfg, source, settings, changed, { previous: target });
  assert.equal(update.rebuilt.length, 62);
  const next = loadArtifacts(changed);
  const carrier = (value: ReturnType<typeof loadArtifacts>) => value.resolve('B001', '3.0').dependencies.find(item => item.capability === 'carrier_threshold')!;
  assert.equal(carrier(snapshot).version, carrier(next).version);
  assert.notEqual(carrier(snapshot).sha256, carrier(next).sha256);
  await writeFile(settings, JSON.stringify({ ...options, capability_versions: { unit_math: '1.0.1' } }));
  const unitRoot = join(root, 'units');
  const units = await build(cfg, source, settings, unitRoot, { previous: target });
  const expected = snapshot.entries.filter(entry => snapshot.resolve(entry.rule_id, entry.rule_version).dependencies.some(d => d.capability === 'unit_math'));
  assert.deepEqual(units.rebuilt, expected.map(entry => entry.rule_id + '@' + entry.rule_version));
  assert.equal(units.reused_rules.length, 62 - expected.length);
  const unaffected = loadArtifacts(unitRoot).resolve('B001', '3.0');
  assert.equal(unaffected.entry.sha256, snapshot.resolve('B001', '3.0').entry.sha256);
  await writeFile(join(unitRoot, unaffected.policy.plan!.path), '{}');
  assert.throws(() => loadArtifacts(unitRoot).resolve('B001', '3.0'), { code: 'artifact_hash_mismatch' });
  await writeFile(join(changed, 'engine/applicability.json'), '{}');
  assert.throws(() => next.resolve('B001', '3.1'), { code: 'artifact_hash_mismatch' });
});

test('frozen SOP drives the same carrier tool at the two official thresholds', officialTest, async t => {
  const root = await mkdtemp(join(tmpdir(), 'o2-react-carrier-')); t.after(() => rm(root, { recursive: true, force: true }));
  const { deps, task } = fixture();
  const artifactPath = join(root, 'artifacts');
  await build(deps.cfg, join(kit, '01_规则包/基础规则版本.jsonl'), join(kit, '04_最小对接样例/config.json'), artifactPath);
  const artifacts = loadArtifacts(artifactPath);
  for (const [version, limit, passes] of [['3.0', 100, true], ['3.1', 80, false]] as const) {
    const { policy, plan, dependencies } = artifacts.resolve('B001', version);
    const { registry, state } = createReactTools({ ...deps, policy, frozenPlan: plan, dependencies, task: { ...task, rule_id: 'B001', rule_version: version,
      metadata: { market: 'Q', category: '桌面灯', power_mode: '可充电', package_longest_edge_mm: 90 } }, vision: async () => ({ modelId: 'fixture', sessionId: 'fixture', turns: 1,
      text: '{"facts":[{"fact":"固定在包装上的附签","state":"readable","bbox_2d":[100,100,400,400],"carrier":"attached_tag"}]}' }) });
    const context = await registry.dispatch('inspect_task_context', {});
    assert.equal((context.sop as { structured_checks: { carrier: { min_outer_mm: number } } }).structured_checks.carrier.min_outer_mm, limit);
    const quote_id = Object.keys(state.evidence.context().quotes)[0];
    const applicability = await registry.dispatch('check_applicability', { quote_id, conditions: [] });
    assert.equal(applicability.applicability, 'applicable');
    assert.equal((applicability.frozen_conditions as unknown[]).length, 3);
    await registry.dispatch('inspect_image_region', { material_id: 'page', page_index: 1, question: 'Identify the carrier.' });
    const args = { operation: 'carrier_size_threshold', carrier_source_id: 'V1', source_ids: ['V1'], quote_id };
    const verdict = { label: 'ambiguous', applicability: 'applicable', reason_code: 'attachment_uncertain', reason: '连接性质不明', evidence_refs: [{ source_id: 'V1', quote_id }] };
    if (!passes) assert.equal((await registry.dispatch('submit_verdict', verdict)).error_code, 'carrier_check_required');
    const result = await registry.dispatch('check_carrier_and_conflict', args);
    assert.equal(result.threshold, limit);
    assert.equal(result.size, 90);
    assert.equal(result.passed, passes);
    assert.equal((await registry.dispatch('check_carrier_and_conflict', { ...args, threshold: limit + 5 })).error_code, 'rule_parameter_unbound');
    if (!passes) {
      assert.equal((await registry.dispatch('submit_verdict', verdict)).error_code, 'carrier_verdict_conflict');
      assert.equal((await registry.dispatch('submit_verdict', { ...verdict, label: 'reject', reason_code: 'carrier_threshold', reason: '独立附签不在外包装表面' })).accepted, true);
    }
  }
});

test('iterate rejects an invented limit and preserves the exact frozen clause and parent digest', officialTest, async t => {
  const root = await mkdtemp(join(tmpdir(), 'o2-react-feedback-')); t.after(() => rm(root, { recursive: true, force: true }));
  const cfg = config({ AUDIT_PACKAGE_DIR: kit });
  const baseline = join(root, 'base'), candidate = join(root, 'candidate'), feedback = join(root, 'feedback.json');
  const source = join(root, 'rules.jsonl');
  await writeFile(source, jsonl(rules.filter(rule => rule.rule_id === 'R060')));
  const { digest } = await build(cfg, source, join(kit, '04_最小对接样例/config.json'), baseline);
  const input = join(kit, '03_公开开发集/inputs/audit_inputs.jsonl');
  const rows = official<Task[]>(cfg, 'rows', [input]);
  const task = rows.find(task => task.rule_id === 'R060')!;
  await writeFile(feedback, JSON.stringify({ schema_version: '1.3.1', feedback_id: 'synthetic-feedback', base_artifact_sha256: digest,
    items: [{ packet_id: 'one', audit_unit_id: task.audit_unit_id, teacher_source: 'fixture', teacher_proposal: '把较小的练习盒定义为最长边小于100mm，写入规则。' }] }));
  assert.equal((await iterate(cfg, baseline, feedback, input, candidate)).action, 'no_change');
  const report = JSON.parse(await readFile(join(candidate, 'iteration_report.json'), 'utf8'));
  assert.equal(report.decisions[0].decision, 'reject');
  assert.match(report.decisions[0].reason, /未定义“较小”的尺寸范围或判别方法/u);
  assert.equal(official(cfg, 'hash', [baseline]), digest);
});

test('runtime actually invokes compactor and scoped memory; fifty-turn guard restricts tools at 49', async t => {
  const root = await mkdtemp(join(tmpdir(), 'o2-react-loop-')); t.after(() => rm(root, { recursive: true, force: true }));
  const packets: { tools?: { function: { name: string } }[]; messages: { content: unknown }[] }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    const packet = JSON.parse(Buffer.concat(chunks).toString()) as typeof packets[number]; packets.push(packet);
    const name = packet.tools?.some(tool => tool.function.name === 'inspect_task_context') ? 'inspect_task_context' : 'submit_verdict';
    const reply = { id: String(packets.length), object: 'chat.completion.chunk', created: 1, model: 'mock', choices: [{ index: 0, delta: { role: 'assistant',
      tool_calls: [{ index: 0, id: 'loop_' + packets.length, type: 'function', function: { name, arguments: '{}' } }] }, finish_reason: 'tool_calls' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(reply) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const cfg = config({ OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`, OPENAI_API_KEY: 'mock', AUDIT_VISION_MODEL: 'mock', AUDIT_DATA_DIR: root });
  let compacted = 0, recalled = 0, recorded = 0;
  const compactor: ContextCompactor = { name: 'spy', shouldCompact: () => true, compact: async ctx => { compacted++; return { messages: ctx.messages, pinned: ctx.pinned, compacted: true }; } };
  const memory = new InMemoryProvider();
  memory.recall = async () => { recalled++; return []; }; memory.record = async () => { recorded++; };
  const registry = new ToolRegistry();
  for (const name of ['inspect_task_context', 'submit_verdict']) registry.register({ name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: false }, timeoutMs: 100, idempotent: name !== 'submit_verdict', execute: async () => ({ ok: name !== 'submit_verdict' }) });
  const events: RunEvent[] = [];
  await assert.rejects(runAgent(cfg, { role: 'vision', system: REACT_AUDITOR_SYSTEM, prompt: 'Exercise runtime loop only.', maxTurns: 50, sessionTimeoutMs: 30000, perRequestTimeoutMs: 1000,
    toolRegistry: registry, terminalTool: { required:true, finalTurns:2, name: 'submit_verdict', accepted: () => false }, contextCompactor: compactor,
    memoryScope: { mode: 'test', rule_id: 'runtime', rule_version: '1', tenant: 'test' }, memoryProvider: memory,
    pinned: () => ({ system: 'pinned-system', documents: ['pinned-rule'], quotes: { Q1: 'pinned-rule' }, evidence: [{ id: 'O1' }], plan: [{ id: 'p1' }] }), onEvent: event => events.push(event) }),
  (error: unknown) => error instanceof AuditError && error.code === 'agent_turn_limit' && error.message === '工具调用达到 50 轮上限');
  assert.equal(packets.length, 50); assert.equal(compacted, 50); assert.equal(recalled, 1); assert.equal(recorded, 0);
  assert.equal(packets[47].tools?.length, 2); assert.deepEqual(packets[48].tools?.map(tool => tool.function.name), ['submit_verdict']);
  assert.ok(packets.every(packet => JSON.stringify(packet.messages).includes('pinned-rule')));
  assert.equal(events.filter(event => event.type === 'context_compacted').length, 50);
});
test('main ReAct modules contain no rule compiler shortcuts or rule ID branches', async () => {
  for (const filename of ['src/audit.ts', 'src/artifacts.ts', 'src/react-agent.ts', 'src/react-tools.ts', 'src/react-operators.ts', 'src/react-tool-registry.ts', 'src/prompts/react-auditor.ts']) {
    const source = await readFile(filename, 'utf8');
    assert.doesNotMatch(source, /examine_rule_sources|compileSourceBackedContract|audit-source-program|compileVerification|\bR0[0-6]\d\b|\bB001\b|:\s*any\b|\bas\s+any\b/u, filename);
    if (filename !== 'src/artifacts.ts') assert.doesNotMatch(source, /compileB001|compileRulePlan/u, filename);
    else assert.doesNotMatch(source, /evaluateApplicability|evaluateObservation|verifyReadings|runAuditFallback/u, filename);
  }
});

test('Pi session with a registry can finish a conversation with or without a lookup', async t => {
  for (const lookup of [false, true]) {
    const { cfg, packets } = await localRuntimeModel(t, (_, turn) =>
      lookup && turn === 1 ? {name:'directory'} : {text:'已答复'});
    const registry = new ToolRegistry();
    registry.register({ name:'directory', description:'目录', parameters:{ type:'object', properties:{}, additionalProperties:false },
      timeoutMs:1000, idempotent:true, execute:async () => ({ok:true}) });
    const result = await runAgent(cfg, {role:'rule',system:'会话',prompt:'请介绍一下',maxTurns:3,toolRegistry:registry});
    assert.equal(result.text,'已答复');
    assert.equal(packets.length,lookup ? 2 : 1);
    assert.equal(registry.calls.length,Number(lookup));
  }
});
