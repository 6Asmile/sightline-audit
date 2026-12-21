import {randomUUID} from 'node:crypto';
import {verifyChecks} from '../src/agent/check-identity.ts';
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
import { RequestPool } from '../src/agent/request-meter.ts';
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
import {RunBudget} from '../src/agent/budget.ts';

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
test('page review does not pair a different line, another page or the identical text',officialTest,async()=>{
  const {registry,state,deps,task}=fixture();
  const page=task.materials[0],text=randomUUID();
  task.materials.push({...page,page_index:2});
  const ocr=state.evidence.addOcr([
    {text,bbox:[.1,.1,.4,.2],material_id:page.material_id,page_index:1},
    {text:randomUUID(),bbox:[.1,.5,.4,.6],material_id:page.material_id,page_index:1},
    {text:randomUUID(),bbox:[.1,.1,.4,.2],material_id:page.material_id,page_index:2}
  ],page.role);
  const visual=state.evidence.addVision({facts:[{fact:text,state:'readable',bbox_2d:[102,103,398,201]}]},page)[0];
  const sizes:number[]=[];
  deps.confirm=async(_cfg,_img,rows)=>{sizes.push(rows.length);return rows.map(()=>true);};
  const response=await registry.dispatch('submit_verdict',{label:'pass',applicability:'applicable',
    reason_code:'observed',reason:'材料内容已核实。',evidence_refs:[visual,...ocr].map(s=>({source_id:s.id,quote_id:'Q1'}))});
  assert.equal(response.accepted,true,JSON.stringify(response));
  assert.deepEqual(sizes,[1]);
});
test('two readings of one area are verified together, with the original index preserved',officialTest,async()=>{
  for(const keep of ['ocr','vision']) {
    const {registry,state,deps,task}=fixture();
    const page=task.materials[0],good=randomUUID(),bad=randomUUID();
    const read=state.evidence.addOcr([{text:keep==='ocr'?good:bad,bbox:[.2,.1,.6,.3],
      material_id:page.material_id,page_index:1}],page.role)[0];
    const look=state.evidence.addVision({facts:[{fact:keep==='vision'?good:bad,state:'readable',
      bbox_2d:[205,105,595,298]}]},page)[0];
    const observed:string[][]=[];
    deps.confirm=async(_cfg,_image,rows)=>{
      observed.push(rows.map(r=>r.fact));
      return rows.map(r=>r.fact===good);
    };
    const refs=[read,look].map(source=>({source_id:source.id,quote_id:'Q1'}));
    const initial={applicability:'applicable',label:'pass',reason_code:'observed',reason:'核对图文。',evidence_refs:refs};
    const rejected=await registry.dispatch('submit_verdict',initial);
    assert.equal(rejected.error_code,'evidence_not_supported');
    assert.deepEqual(observed,[[read.fact,look.fact]]);
    assert.ok(!state.verdict);
    const corrected={...initial,reason:'原图支持复核后的记录。',evidence_refs:[refs[keep==='ocr'?0:1]]};
    assert.equal((await registry.dispatch('submit_verdict',corrected)).error_code,'claim_revision_required');
    assert.equal((await registry.dispatch('submit_verdict',{...corrected,review:{revision_reason:'按原页舍弃错误读数。'}})).accepted,true);
    assert.deepEqual(state.findings?.evidence,corrected.evidence_refs);
    assert.equal(state.evidence.index().length,2);
  }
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
  // Exercise the actual turn cap with fresh information. Repeating the same
  // projection is a separate early-stop case, covered immediately below.
  const metadata=Object.fromEntries(Array.from({length:50},(_,i)=>['observation_'+(i+1),i]));
  const { cfg, root, packets } = await localRuntimeModel(t, (packet,turn) =>
    packet.tools?.some(tool => tool.function.name === 'inspect_task_context')
      ? {name:'inspect_task_context',args:{metadata_field:'observation_'+turn}} : {name:'submit_verdict'});
  const artifactsPath = join(root, 'artifacts');
  await build(cfg, join(kit, '01_规则包/基础规则版本.jsonl'), join(kit, '04_最小对接样例/config.json'), artifactsPath);
  const task = { ...fixture().task, rule_id: 'B001', rule_version: '3.0', metadata: { market: 'Q', category: '办公椅', ...metadata }, materials: [] };
  const result = await auditUnit(cfg, task, false, root, loadArtifacts(artifactsPath), undefined, { fallback: true });
  assert.equal(packets.length, 50);
  assert.equal(result.trace.react_turns_used, 50);
  assert.equal(result.trace.fallback_used, true);
  assert.equal(result.trace.fallback_reason, 'agent_turn_limit');
  const started=result.trace.events.filter(e=>e.type==='model_start');
  const ended=result.trace.events.filter(e=>e.type==='model_end');
  assert.equal(ended.length,started.length);
  assert.ok(ended.every(e=>(e.turn??0)<=50));
  assert.ok(result.trace.events.some(event => event.type === 'failure' && event.code === 'agent_turn_limit'));
  assert.ok(result.trace.events.some(event => event.type === 'fallback_triggered' && event.code === 'agent_turn_limit'));
  assert.equal(result.prediction.execution_status, 'completed');
  assert.equal(result.prediction.applicability, 'not_applicable');
});
test('an unchanged projection on every Pi turn is stopped early without a fallback',officialTest,async t=>{
  const {cfg,root,packets}=await localRuntimeModel(t,()=>({name:'inspect_task_context'}));
  const out=join(root,'frozen');
  const files=join(kit,'01_规则包/基础规则版本.jsonl');
  await build(cfg,files,join(kit,'04_最小对接样例/config.json'),out);
  const {rule_id,version}=JSON.parse(readFileSync(files,'utf8').split('\n')[0]);
  const task={...fixture().task,rule_id,rule_version:version,materials:[]};
  const {trace}=await auditUnit(cfg,task,false,root,loadArtifacts(out),undefined,{fallback:true});
  assert.equal(packets.length,6);
  assert.equal(trace.fallback_used,false);
  assert.ok(trace.events.some(e=>e.code==='agent_no_progress'&&e.type==='failure'));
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

test('measured values stay separate from targets across unary, aggregate and binary operations',officialTest,async()=>{
  const {registry,state,task}=fixture({general:'0 100% 75 30 1 L 1000 mL'});
  const m=task.materials[0];
  const source_ids=['24.25%','75.75%'].map((text,i)=>state.evidence.addOcr([{text,bbox:[.1+i/3,.1,.2+i/3,.2],material_id:m.material_id,page_index:1}],m.role)[0].id);
  const run=(args:Record<string,unknown>)=>registry.dispatch('check_unit_math',{operation:'percent_sum_100',quote_id:'Q1',source_ids,...args});
  const good=await run({expected:100});
  assert.equal(good.passed,true);
  assert.equal((good.rational_values as unknown[]).length,2);
  assert.equal((await run({expected:'100%',source_ids:source_ids.slice().reverse()})).passed,true);
  assert.equal((await run({expected:75})).error_code,'operator_arguments');
  assert.equal((await run({operation:'value_in_range',minimum:0,maximum:100,expected:30})).error_code,'operator_arguments');
  assert.equal((await run({operation:'value_in_range',minimum:0,maximum:100,selectors:[]})).ok,false);
  task.metadata.volume='1 L';
  const item=state.evidence.addOcr([{text:'1000 mL',bbox:[.4,.5,.6,.7],material_id:m.material_id,page_index:1}],m.role)[0].id;
  const pair={operation:'capacity_equal',source_ids:[item],metadata_field:'volume'};
  assert.equal((await run(pair)).passed,true);
  assert.equal((await run({...pair,expected:'1 L'})).error_code,'operator_arguments');
  assert.equal((await run({...pair,source_ids:[item,item]})).error_code,'operator_arguments');
});

test('Pi receives all invalid reference families and the selected scope repair in the same turn',officialTest,async t=>{
  const {deps}=fixture();
  const base={applicability:'applicable',label:'pass',reason:'核实了资料位置。',reason_code:'verified'};
  const claim={kind:'attribution',extent:'page',subject:'资料位置',source_ids:['V1']};
  const valid={...base,evidence_refs:[{source_id:'V1',quote_id:'Q1'}],claims:[claim]};
  const malformed={...base,claims:[{...claim,role:'other',bbox:[0,0,1,1]}],
    review:{fact_refs:['unknown']},evidence_refs:[{source_id:'C1',quote_id:'V1'}]};
  const {cfg,packets}=await localRuntimeModel(t,(_,turn)=>turn===1?
    {name:'inspect_image_region',args:{material_id:'page',page_index:1,question:'观察标记'}}:
    {name:'submit_verdict',args:turn===2?malformed:valid});
  const events:RunEvent[]=[];
  const result=await runReactAuditAgent({...deps,cfg,onEvent:e=>events.push(e)});
  assert.equal(packets.length,3);
  const reply=JSON.stringify(packets[2].messages);
  for(const term of ['review.fact_refs.0','evidence_refs.0.source_id','evidence_refs.0.quote_id','Remove bbox, role'])
    assert.ok(reply.includes(term),term);
  assert.equal(result.state.verdict?.label,'pass');
  assert.deepEqual(events.filter(e=>e.type==='verdict_repair').map(e=>e.ok),[false,true]);
});
test('a refused optional read consumes no wire request and cannot turn into an OCR outage at submission',officialTest,async()=>{
  const {registry,state,deps,task}=fixture();
  const doc=task.materials[0],page={material_id:doc.material_id,page_index:doc.page_index};
  const [o]=state.evidence.addOcr([{text:'box '+Date.now(),bbox:[.1,.1,.5,.3],...page}],doc.role);
  let attempted=0;
  deps.ocr=async()=>{attempted++;throw new Error('must not send');};
  deps.vision=async()=>{attempted++;throw new Error('must not send');};
  const pool=new RequestPool(1,1);
  const s=new RunBudget({kind:'audit_react',window:128000,output:16384,timeout:20000,maxTurns:20,pool});
  await s.run(async()=>{
    const image=await registry.dispatch('inspect_image_region',{...page,question:'check the seal'});
    const text=await registry.dispatch('ocr_material',page);
    for(const r of [image,text]) assert.equal(r.error_code,'agent_request_budget');
    assert.equal(state.ocrFailures.size,0);
    assert.equal(attempted,0);
    assert.equal(pool.total,0);
    assert.equal(s.meter.available,1);
    const verdict=await registry.dispatch('submit_verdict',{label:'pass',applicability:'applicable',
      reason:'原文可见。',reason_code:'checked',evidence_refs:[{source_id:o.id,quote_id:'Q1'}]});
    assert.equal(verdict.ok,true,JSON.stringify(verdict));
    assert.equal(pool.total,0);
  });
});

test('derived comparisons are grounded by active calculations, not asserted as visible on the original page',officialTest,async()=>{
  const {registry,state,task,deps}=fixture();
  const doc=task.materials[0],value='K-'+String(Date.now());
  task.metadata.entry=value;
  const [o]=state.evidence.addOcr([{text:'凭据 '+value,bbox:[.1,.1,.6,.3],material_id:doc.material_id,page_index:1}],doc.role);
  const [v]=state.evidence.addVision({facts:[{fact:'签条 '+value,state:'readable',bbox_2d:[60,96,612,326]}]},doc);
  const input={operation:'exact_equals',source_ids:[o.id],quote_id:'Q1',metadata_field:'entry',
    selectors:[{source_id:o.id,pattern:'(\\S+)$',group:1}]};
  const a=await registry.dispatch('check_text_and_id',input);
  const b=await registry.dispatch('check_text_and_id',{...input,replaces_check_id:a.check_id});
  assert.equal(b.passed,true);
  const source_ids=[o.id,v.id],subject='图面记号';
  const observed={kind:'observed',extent:'region',subject,source_ids,bbox:[.1,.1,.6,.3]};
  const bad={kind:'consistent',extent:'page',subject:'与登记值相同',source_ids};
  const base={label:'pass',applicability:'applicable',reason_code:'checked',reason:'两项相符。',
    evidence_refs:source_ids.map(source_id=>({source_id,quote_id:'Q1'}))};
  const visits:unknown[]=[];
  deps.confirm=async(_cfg,_image,_rows,_signal,_event,_accept,scopes,diagnostics)=>{
    visits.push(scopes);
    if(visits.length===1){
      diagnostics?.([{code:'unsupported_claim',confirmed:'图面记号可见',uncertain:'无法从图片验证外部登记值'}]);
      return [false];
    }
    assert.ok(!JSON.stringify(scopes).includes(bad.subject));
    return [true];
  };
  const first=await registry.dispatch('submit_verdict',{...base,claims:[observed,bad]});
  assert.equal(first.error_code,'evidence_not_supported');
  const choices=(first.repair as {obligations:{id:string;comparison_options:{check_id:string}[]}[]}).obligations[0];
  assert.deepEqual(choices.comparison_options.map(c=>c.check_id),[b.check_id]);
  const link={check_id:b.check_id,passed:true,replaces_claim:choices.id};
  const fix={...base,reason:'图上记号与登记字段分别取值，精确比对通过。',claims:[observed],
    review:{revision_reason:'只复核图面记号，登记值由独立比较核对。'},comparison_refs:[link]};
  for(const patch of [{comparison_refs:[]},{comparison_refs:[{...link,check_id:a.check_id}]},
    {comparison_refs:[{...link,passed:false}]},{comparison_refs:[{...link,replaces_claim:'a'.repeat(24)}]},
    {claims:[]},{review:{}},{reason:base.reason},{evidence_refs:[base.evidence_refs[0]]},
    {evidence_refs:[base.evidence_refs[0],{source_id:v.id,quote_id:'Q2'}]}]){
    const refused=await registry.dispatch('submit_verdict',{...fix,...patch});
    assert.equal(refused.ok,false,JSON.stringify(refused));
    assert.equal(state.verdict,undefined);
  }
  assert.equal(visits.length,1);
  const ok=await registry.dispatch('submit_verdict',fix);
  assert.equal(ok.accepted,true,JSON.stringify(ok));
  assert.equal(visits.length,2);
  assert.deepEqual(state.grounding.map(g=>g.supported),[false,true]);
  assert.equal(state.findings?.claims?.length,1);
  assert.equal(state.findings?.comparisons?.[0].check_id,b.check_id);
  assert.deepEqual(state.findings?.comparisons?.[0].fields,['entry']);
});
test('a check for a different field on the same page does not resolve a disputed relationship',officialTest,async()=>{
  const {registry,state,task,deps}=fixture();
  const doc=task.materials[0],value=String(Date.now());
  task.metadata.entry=value;
  const [o]=state.evidence.addOcr([{text:value,bbox:[.1,.1,.5,.2],material_id:doc.material_id,page_index:1}],doc.role);
  const [v]=state.evidence.addVision({facts:[{fact:'签条 '+value,state:'readable',bbox_2d:[100,707,602,880]}]},doc);
  const quote_id='Q1',source_ids=[o.id,v.id];
  const check=await registry.dispatch('check_text_and_id',{operation:'exact_equals',source_ids:[o.id],quote_id,metadata_field:'entry'});
  assert.equal(check.passed,true);
  deps.confirm=async()=>[false];
  const first=await registry.dispatch('submit_verdict',{label:'pass',applicability:'applicable',
    reason:'两处标记相同。',reason_code:'checked',evidence_refs:source_ids.map(source_id=>({source_id,quote_id})),
    claims:[{kind:'consistent',extent:'page',subject:'两处标记',source_ids}]});
  assert.equal(first.error_code,'evidence_not_supported');
  const obligations=(first.repair as {obligations:{comparison_options?:unknown}[]}).obligations;
  assert.equal(obligations.length,1);
  assert.equal(obligations[0].comparison_options,undefined);
  assert.equal(state.verdict,undefined);
});

test('an unsupported assertion cannot be dropped or downgraded without a real revision',officialTest,async()=>{
  const {registry,state,deps}=fixture();
  const [v]=state.evidence.addVision({facts:[{fact:'背面标记',state:'readable',bbox_2d:[250,200,430,500]}]},deps.task.materials[0]);
  const base={label:'pass',applicability:'applicable',reason_code:'found',reason:'确认归属。',
    evidence_refs:[{source_id:v.id,quote_id:'Q1'}]};
  const claim={kind:'attribution',extent:'page',subject:'背面标记',source_ids:[v.id]};
  let calls=0;
  deps.confirm=async()=>{calls++;return [false];};
  for(let i=0;i<4;i++){
    const x=await registry.dispatch('submit_verdict',{...base,reason:'确认归属。'+i,claims:[claim]});
    assert.equal(x.error_code,'evidence_not_supported');
  }
  assert.equal(calls,2);
  assert.equal((await registry.dispatch('submit_verdict',base)).error_code,'claim_revision_required');
  assert.equal((await registry.dispatch('submit_verdict',{...base,claims:[{...claim,kind:'observed'}]})).error_code,'claim_revision_required');
  assert.equal(state.verdict,undefined);
  const revised={...base,label:'ambiguous',reason:'遮挡导致标记归属不明。',reason_code:'blocked',
    review:{revision_reason:'只能确认标记存在，不能确认归属。'},claims:[{...claim,kind:'uncertain'}]};
  deps.confirm=async()=>{calls++;return [true];};
  assert.equal((await registry.dispatch('submit_verdict',revised)).accepted,true);
  assert.equal(calls,3);
  assert.equal(state.findings?.note.revision_reason,revised.review.revision_reason);
});
test('duplicate pairs collapse while distinct clause links retain their identity with one image verification',officialTest,async()=>{
  const {registry,state,deps}=fixture({general:'另一条相关说明。'});
  const [v]=state.evidence.addVision({facts:[{fact:'蓝色',state:'readable',bbox_2d:[150,100,340,500]}]},deps.task.materials[0]);
  let count=0;
  deps.confirm=async(_c,_i,rows)=>{count+=rows.length;return rows.map(()=>true);};
  const result=await registry.dispatch('submit_verdict',{applicability:'applicable',label:'pass',reason_code:'verified',reason:'已核实。',
    evidence_refs:['Q1','Q2','Q1'].map(quote_id=>({source_id:v.id,quote_id}))});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(count,1);
  assert.equal(state.verdict?.evidence.length,2);
  assert.deepEqual(state.findings?.evidence.map(x=>x.quote_id),['Q1','Q2']);
});

test('unsupported cited source cannot silently disappear and only new observations count as additional evidence',officialTest,async()=>{
  const events:RunEvent[]=[];
  const {deps}=fixture();
  deps.onEvent=e=>events.push(e);
  const {registry,state}=createReactTools(deps);
  const add=(value:string)=>state.evidence.addVision({facts:[{fact:value,state:'readable',bbox_2d:[40,60,900,850]}]},deps.task.materials[0])[0];
  const a=add('左侧印记'),b=add('右侧说明');
  const data=(ids:string[])=>({label:'pass',applicability:'applicable',reason_code:'found',reason:'两侧内容相符。',
    evidence_refs:ids.map(source_id=>({source_id,quote_id:'Q1'}))});
  let calls=0;
  deps.confirm=async(_cfg,_img,rows)=>rows.map((_,i)=>{calls++;return calls>2||i>0;});
  assert.equal((await registry.dispatch('submit_verdict',data([a.id,b.id]))).error_code,'evidence_not_supported');
  assert.equal((await registry.dispatch('submit_verdict',data([b.id]))).error_code,'claim_revision_required');
  assert.equal(calls,2);
  const c=add('左侧印记的完整文字');
  assert.equal((await registry.dispatch('submit_verdict',{...data([b.id,c.id]),reason:'重新核实左侧标记后，与右侧说明相符。',
    review:{revision_reason:'原引文只显示半个标记，改用更完整的观察。'}})).accepted,true);
  const changes=events.filter(e=>e.type==='verdict_repair').map(e=>e.output as {change:string;fresh:string[]});
  assert.deepEqual(changes.map(c=>c.change),['first','citations','new_evidence']);
  assert.deepEqual(changes[2].fresh,[c.id]);
});

function arithmetic() {
  const {registry,state,task}=fixture({general:'限定值 25 mm 和 90 mm，百分比 3%。'});
  const add=(text:string)=>state.evidence.addOcr([{text,bbox:[.1,.1,.6,.2],material_id:'page',page_index:1}],task.materials[0].role)[0].id;
  const check=(args:Record<string,unknown>)=>registry.dispatch('check_unit_math',{operation:'value_in_range',quote_id:'Q1',...args});
  return {add,check,task,state,registry};
}

test('an interval can cite two positions on a page and compare a declaration in a different unit',officialTest,async()=>{
  const {add,check,task,state}=arithmetic();
  task.metadata.width_mm=75;
  const source_id=add('宽度 ６．５～７．５ 厘米');
  const bounds={minimum:{source_id,index:1},maximum:{source_id,index:2}};
  const result=await check({...bounds,source_ids:[source_id],metadata_field:'width_mm'});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.passed,true);
  assert.deepEqual(state.checks[0].fields,['width_mm']);
  assert.deepEqual(result.rational_values,[{numerator:'75',denominator:'1'}]);
  assert.deepEqual(result.rational_bounds,[{numerator:'650',denominator:'10'},{numerator:'750',denominator:'10'}]);
  const actual=add('读数 7.5001 cm');
  assert.equal((await check({...bounds,source_ids:[source_id,actual]})).passed,false);
  const shared=add('实测 71 mm，区间 7–8 cm');
  assert.equal((await check({source_ids:[shared],selectors:[{source_id:shared,index:1}],
    minimum:{source_id:shared,index:2},maximum:{source_id:shared,index:3}})).passed,true);
  assert.equal((await check({source_ids:[actual],minimum:'25 mm',maximum:'90 mm'})).passed,true);
});

test('math never truncates digits, borrows unlisted sources, or treats unrelated dimensions as equal',officialTest,async()=>{
  const {add,check,task}=arithmetic();
  const row=add('读数 630 mm'), other=add('63 mL');
  const pair={operation:'capacity_equal',source_ids:[row,other]};
  const selected=(pattern:string)=>check({...pair,selectors:[{source_id:row,pattern},{source_id:other}]});
  assert.equal((await selected('(\\d+)0')).error_code,'partial_quantity');
  assert.equal((await selected('(\\d+)')).error_code,'unit_mismatch');
  const range=add('3–8 kg');
  const bounds={minimum:{source_id:range,index:1},maximum:{source_id:range,index:2}};
  assert.equal((await check({...bounds,source_ids:[row]})).error_code,'source_required');
  assert.equal((await check({...bounds,source_ids:[row,range]})).error_code,'unit_mismatch');
  task.metadata.mass_g=7000;
  const args={...bounds,source_ids:[range],metadata_field:'mass_g'};
  assert.equal((await check({...args,minimum:{source_id:range,index:3}})).error_code,'selector_no_match');
  assert.equal((await check({...args,minimum:{source_id:range}})).error_code,'selector_ambiguous');
  assert.equal((await check({...args,minimum:bounds.maximum,maximum:bounds.minimum})).error_code,'range_reversed');
  assert.equal((await check({source_ids:[row],minimum:5,maximum:90})).error_code,'rule_parameter_unbound');
  assert.equal((await check({...args,metadata_field:'unknown'})).error_code,'metadata_missing');
  assert.equal((await check(args)).passed,true);
});

test('range checks preserve leading zeroes, large integers and outstanding arithmetic failures',officialTest,async()=>{
  const {add,check,task,registry,state}=arithmetic();
  task.metadata.serial='009007199254740993';
  const lo=add('009007199254740991'),hi=add('009007199254740992');
  const args={source_ids:[lo,hi],metadata_field:'serial',minimum:{source_id:lo},maximum:{source_id:hi}};
  const invalid=await check({...args,maximum:'812341'});
  assert.equal(invalid.error_code,'rule_parameter_unbound');
  const submit=()=>registry.dispatch('submit_verdict',{applicability:'applicable',label:'reject',reason:'超出范围',
    reason_code:'out_of_range',evidence_refs:[lo,hi].map(source_id=>({source_id,quote_id:'Q1'}))});
  assert.equal((await submit()).error_code,'calculation_pending');
  const done=await check(args);
  assert.equal(done.passed,false);
  assert.match(JSON.stringify(done),/009007199254740993/);
  const wrong=await check({operation:'capacity_equal',source_ids:[lo,hi],replaces_check_id:done.check_id});
  assert.equal(wrong.error_code,'check_replacement_invalid');
  assert.equal(state.checks[0].active,true);
  assert.equal((await submit()).accepted,true);
});

test('written units, signed values and unambiguous magnitudes survive numeric extraction',officialTest,async()=>{
  const {add,check,task}=arithmetic();
  const row=async(text:string,key:string,value:string)=>{
    const source_id=add(text);
    task.metadata[key]=value;
    return check({source_ids:[source_id],metadata_field:key,minimum:{source_id,index:1},maximum:{source_id,index:2}});
  };
  for(const text of ['0.6 m-80 cm','600毫米 -80厘米','0.6m – 80cm','60 cm — 80','60 ～ 80 cm']) {
    const result=await row(text,'length_mm','700');
    assert.equal(result.passed,true,JSON.stringify({text,result}));
  }
  assert.equal((await row('−6.25 至 −2.5','index','-4')).passed,true);
  assert.equal((await row('16 mm–18 mm','length_mm','17 毫米')).passed,true);
  assert.equal((await row('2 kg–6 kg','sample','3')).error_code,'unit_missing');
  assert.equal((await row('2 mm–6 mm','mass_g','3')).error_code,'unit_mismatch');
  const malformed=['.75 cm','7.6.2 cm','1,250 mm','3e2 mm','9 inches'];
  for(const raw of malformed) {
    const source_id=add(raw);
    const r=await check({source_ids:[source_id],minimum:'25 mm',maximum:'90 mm',selectors:[{source_id,index:1}]});
    assert.equal(r.ok,false,raw);
  }
});

test('corrected range inputs resolve only the relevant pending item and old cached checks cannot be reactivated',officialTest,async()=>{
  const {add,check,task,registry}=arithmetic();
  const one=add('5–7 kg'),two=add('6–11 kg');
  const run=(source_id:string,metadata_field:string,extra={})=>check({source_ids:[source_id],metadata_field,
    minimum:{source_id,index:1},maximum:{source_id,index:2},...extra});
  task.metadata.sample_g=6800;
  task.metadata.other_kg=7;
  const a=await run(one,'missing_field');
  const b=await run(two,'other_kg',{maximum:'665535'});
  assert.equal(a.error_code,'metadata_missing');
  assert.equal(b.error_code,'rule_parameter_unbound');
  assert.ok(a.pending_id&&b.pending_id&&a.pending_id!==b.pending_id);
  assert.equal((await run(one,'sample_g',{repairs_range:b.pending_id})).error_code,'range_repair_invalid');
  const fixed=await run(one,'sample_g');
  assert.equal(fixed.passed,true);
  const verdict=(ids:string[])=>registry.dispatch('submit_verdict',{applicability:'applicable',label:'pass',
    reason:'读数在区间内。',reason_code:'in_interval',evidence_refs:ids.map(source_id=>({source_id,quote_id:'Q1'}))});
  assert.equal((await verdict([one,two])).error_code,'calculation_pending');
  const second=await run(two,'other_kg',{repairs_range:b.pending_id});
  assert.equal(second.passed,true);
  const updated=await run(one,'sample_g',{replaces_check_id:fixed.check_id});
  assert.equal(updated.passed,true);
  assert.equal((await run(one,'sample_g')).error_code,'check_superseded');
  assert.equal((await verdict([two])).error_code,'calculation_source_missing');
  assert.equal((await verdict([one,two])).accepted,true);
});

test('a failed comparison cannot be replaced by a different pair, nor can a bad reference block a corrected range forever',officialTest,async()=>{
  const {add,check,task,state}=arithmetic();
  const [a,b,c,d]=['8 L','6 L','7 L','7000 mL'].map(add);
  const compare=(source_ids:string[],replaces_check_id?:unknown)=>check({operation:'capacity_equal',source_ids,
    ...(replaces_check_id?{replaces_check_id}:{})});
  const failed=await compare([a,b]);
  assert.equal(failed.passed,false);
  assert.equal((await compare([c,d],failed.check_id)).error_code,'check_replacement_invalid');
  assert.equal(state.checks[0].active,true);
  const corrected=add('8000 mL');
  assert.equal((await compare([a,corrected],failed.check_id)).passed,true);
  assert.equal(state.checks[0].active,false);
  const bad='O999999';
  const limits=(source_id:string)=>({source_ids:[source_id],minimum:{source_id,index:1},maximum:{source_id,index:2}});
  const stale=await check(limits(bad));
  assert.ok(stale.pending_id);
  const ok=add('8–15 g');
  task.metadata.load_g=12;
  const repaired=await check({...limits(ok),repairs_range:stale.pending_id,metadata_field:'load_g'});
  assert.equal(repaired.passed,true,JSON.stringify(repaired));
});

test('numeric parameters use their operation dimension, retain unit ambiguity and reject partial rule constants',officialTest,async()=>{
  const {state,registry,task}=fixture({general:'共 8 项。标值 8 cm，容量 8 mL，偏差 8%。另有 16 升、16 毫升。参考读数 4,620 mL 和 7e3 mL。'});
  const read=(text:string)=>state.evidence.addOcr([{text,bbox:[.2,.2,.5,.3],material_id:'page',page_index:1}],task.materials[0].role)[0].id;
  const run=(fields:Record<string,unknown>)=>registry.dispatch('check_unit_math',{quote_id:'Q1',...fields});
  const weights={operation:'relative_tolerance',source_ids:[read('500 g'),read('0.460 kg')]};
  const matched=await run({...weights,threshold:8});
  assert.equal(matched.passed,true,JSON.stringify(matched));
  assert.deepEqual((matched.operands as {threshold:unknown}).threshold,{literal:'8',value:'8 %'});
  const volume={operation:'capacity_equal',source_ids:[read('0.008 L')]};
  assert.equal((await run({...volume,expected:8})).passed,true);
  assert.equal((await run({...volume,expected:'8 cm'})).error_code,'unit_mismatch');
  assert.equal((await run({...volume,expected:16})).error_code,'unit_missing');
  assert.equal((await run({...volume,expected:'16 mL'})).passed,false);
  for(const expected of ['620 mL','3 mL'])
    assert.equal((await run({...volume,expected})).error_code,'rule_parameter_unbound');
});

function extraAttempt(confirm?:ReactToolDependencies['confirm']) {
  const {deps,task}=fixture({general:'记录下限 2 L。核对上限 7 L。其他测量采用 0 为原点。'});
  const events:RunEvent[]=[];
  const tools=createReactTools({...deps,confirm:confirm??deps.confirm,onEvent:e=>events.push(e)});
  const {state,registry}=tools;
  const add=(text:string)=>state.evidence.addOcr([{text,bbox:[.1,.1,.6,.2],material_id:'page',page_index:1}],task.materials[0].role)[0].id;
  const ids=['记录 3.75 L','3750 mL'].map(add);
  const clauses=Object.keys(state.evidence.context().quotes);
  const compare=(data:Record<string,unknown>={})=>registry.dispatch('check_unit_math',{operation:'capacity_equal',quote_id:clauses[0],source_ids:ids,...data});
  const attempt=(data:Record<string,unknown>={})=>compare({operation:'value_in_range',quote_id:clauses[1],minimum:'2 L',...data});
  const evidence_refs=ids.flatMap(source_id=>clauses.slice(0,2).map(quote_id=>({source_id,quote_id})));
  const submit=(range_withdrawals:unknown[]=[],extra={})=>registry.dispatch('submit_verdict',{applicability:'applicable',
    label:'pass',reason_code:'verified',reason:'两处记录一致。',evidence_refs,range_withdrawals,...extra});
  const link=(a:Record<string,unknown>,b:Record<string,unknown>)=>({pending_id:a.pending_id,check_id:b.check_id,reason:'已有等量计算核实了同一组原始读数。'});
  return {...tools,task,events,add,ids,clauses,compare,attempt,evidence_refs,submit,link};
}

test('an incomplete exploration can cite an active comparison across clauses only by explicit, atomic withdrawal',officialTest,async()=>{
  const {compare,attempt,pendingRanges,evidence_refs,submit,link,state,events,ids}=extraAttempt();
  const done=await compare();
  const a=await attempt();
  const b=await attempt({source_ids:ids.slice(1),minimum:undefined,maximum:'7 L'});
  assert.equal(a.error_code,'range_incomplete');
  assert.equal(b.error_code,'range_incomplete');
  assert.equal((a.alternatives as {check_id:string}[])[0].check_id,done.check_id);
  assert.equal((await submit()).error_code,'calculation_pending');
  const links=[link(a,done),link(b,done)];
  for(const invalid of [[links[0],links[0]],[links[0],{...links[1],reason:'  '}],[links[0],{...links[1],check_id:'C9999'}]]) {
    assert.equal((await submit(invalid)).error_code,'range_withdrawal_invalid');
    assert.equal(pendingRanges.size,2);
  }
  assert.equal((await submit(links,{evidence_refs:evidence_refs.slice(1)})).error_code,'range_withdrawal_invalid');
  assert.equal((await submit(links,{evidence_refs:[...evidence_refs,{source_id:'O991',quote_id:'Q1'}]})).ok,false);
  assert.equal(pendingRanges.size,2);
  assert.equal(state.verdict,undefined);
  assert.equal((await submit(links)).accepted,true);
  assert.equal(pendingRanges.size,0);
  assert.equal(state.checks.length,1);
  assert.deepEqual(state.findings?.range_withdrawals,links);
  assert.equal(events.filter(e=>e.code==='range_withdrawn').length,1);
});

test('an unrelated operand, failed full interval, non-passing comparison or superseded proof cannot lift a pending calculation',officialTest,async()=>{
  const {add,compare,attempt,submit,ids,link,state,clauses,pendingRanges}=extraAttempt();
  const row=add('读数 3.75 L 与 3.75 L');
  const read=(index:number)=>({source_ids:[row,ids[1]],selectors:[{source_id:row,index},{source_id:ids[1]}]});
  const done=await compare(read(1));
  const a=await attempt(read(2));
  assert.equal(a.alternatives,undefined);
  assert.equal((await submit([link(a,done)])).error_code,'range_withdrawal_invalid');
  assert.equal((await attempt({...read(1),maximum:'7 L',repairs_range:a.pending_id})).error_code,'range_repair_invalid');
  assert.equal((await attempt({...read(1),maximum:'7 L'})).passed,true);
  assert.ok(pendingRanges.has(String(a.pending_id)));
  const b=await attempt({maximum:'900001 L'});
  assert.equal(b.error_code,'rule_parameter_unbound');
  const c=await attempt();
  assert.equal(c.pending_id,b.pending_id);
  assert.equal(c.alternatives,undefined);
  const valid=await compare();
  assert.equal((await submit([link(c,valid)])).error_code,'range_withdrawal_invalid');
  const partial=await attempt({source_ids:ids.slice(0,1)});
  const replacement=await compare({replaces_check_id:valid.check_id,source_ids:[ids[0],add('4 L')]});
  assert.equal(replacement.passed,false);
  assert.equal(state.checks.find(r=>r.id===valid.check_id)?.active,false);
  for(const check of [replacement,valid]) assert.equal((await submit([link(partial,check)],{label:'reject'})).error_code,'range_withdrawal_invalid');
  assert.equal((await submit()).error_code,'check_conflict');
  assert.equal((await attempt({repairs_range:a.pending_id,source_ids:[ids[1]],quote_id:clauses[1]})).error_code,'range_repair_invalid');
});

test('an alternative must cover every original position and satisfy the supplied side with compatible units',officialTest,async()=>{
  const {add,compare,attempt,submit,ids,link,pendingRanges,registry,clauses}=extraAttempt();
  const good=await compare();
  const p=await attempt({minimum:0});
  assert.ok(p.alternatives);
  const other=add('5 L');
  const moved=await attempt({repairs_range:p.pending_id,source_ids:[ids[0],other]});
  assert.equal(moved.error_code,'range_repair_invalid');
  assert.deepEqual(pendingRanges.get(String(p.pending_id))?.sources,ids);
  assert.equal((await registry.dispatch('check_text_and_id',{operation:'value_in_range',quote_id:clauses[0]})).ok,false);
  assert.equal(pendingRanges.size,1);
  assert.equal((await submit([link(p,good)])).accepted,true);
  for(const limits of [{minimum:'7 L'},{minimum:undefined,maximum:'2 L'},{minimum:'2 g'},{minimum:'100001 L'},{}]) {
    const t=extraAttempt();
    const done=await t.compare();
    const failed=await t.attempt({minimum:undefined,...limits});
    assert.equal(failed.alternatives,undefined);
    assert.equal((await t.submit([t.link(failed,done)])).error_code,'range_withdrawal_invalid');
  }
});

async function loopExercise(t:TestContext,recover:boolean) {
  const {deps}=fixture({general:'核对读数 15 mm 到 47 mm。'});
  const events:RunEvent[]=[];
  const {cfg,packets}=await localRuntimeModel(t,(_packet,n)=>{
    if(n===1) return {name:'ocr_material',args:{material_id:'page',page_index:1}};
    if(n===3||n===5||n>=7) return {name:'submit_verdict',args:{
      applicability:'applicable',label:'pass',reason_code:'within_bounds',reason:'记录中的读数符合要求。',
      evidence_refs:[{source_id:'O1',quote_id:'Q1'}]}};
    const other=n>2?{repairs_range:'P1'}:{};
    return {name:'check_unit_math',args:{quote_id:'Q1',source_ids:['O1'],operation:'value_in_range',
      minimum:'15 mm',...other,...(recover&&n===6?{maximum:'47 mm'}:n===4?{maximum:'9002 mm'}:{})}};
  });
  const run=()=>runReactAuditAgent({...deps,cfg,onEvent:e=>events.push(e),ocr:async()=>{
    const lines=[{text:'读数 31 mm',bbox:[.1,.1,.8,.3]}];
    return {content:[{lines}],lines,model:'mock-ocr',usage:{input:2,output:3}};
  }});
  return {packets,events,run};
}

test('Pi stops a stalled specialist across changing arguments and blocked submissions without enabling fallback',officialTest,async t=>{
  const {packets,events,run}=await loopExercise(t,false);
  await assert.rejects(run(),(e:unknown)=>e instanceof AuditError&&e.code==='agent_no_progress');
  assert.equal(fallbackAllowed('agent_no_progress'),false);
  assert.equal(packets.length,6);
  assert.ok(packets.some(p=>JSON.stringify(p.messages).includes('stalled_turns')));
  assert.ok(events.some(e=>e.type==='loop_guard_triggered'&&e.code==='repair_stalled'&&e.turn===3));
  assert.ok(events.some(e=>e.type==='loop_guard_triggered'&&e.code==='agent_no_progress'&&e.turn===6));
  assert.equal(events.filter(e=>e.type==='model_start').length,events.filter(e=>e.type==='model_end').length);
  assert.equal(events.filter(e=>e.type==='fallback_triggered'||e.type==='budget_exhausted').length,0);
});

test('a repaired calculation on the last correction turn reopens normal evidence-based submission',officialTest,async t=>{
  const {packets,events,run}=await loopExercise(t,true);
  const {state,verdict}=await run();
  assert.equal(packets.length,7);
  assert.equal(state.checks.length,1);
  assert.equal(state.checks[0].result.passed,true);
  assert.equal(verdict.label,'pass');
  assert.ok(events.some(e=>e.code==='repair_stalled'));
  assert.ok(!events.some(e=>e.code==='agent_no_progress'));
});

test('a rejected page review leaves the original obligation intact until verification succeeds',officialTest,async()=>{
  let rounds=0;
  const {task,state,compare,attempt,submit,link,ids,clauses,pendingRanges,events}=extraAttempt(async()=>[++rounds>1]);
  const [row]=state.evidence.addVision({facts:[{fact:'3.75 L',state:'readable',bbox_2d:[77,66,280,311]}]},task.materials[0]);
  const source_ids=[row.id,ids[1]];
  const evidence_refs=source_ids.flatMap(source_id=>clauses.slice(0,2).map(quote_id=>({source_id,quote_id})));
  const good=await compare({source_ids});
  const partial=await attempt({source_ids});
  const request=()=>submit([link(partial,good)],{evidence_refs});
  assert.equal((await request()).error_code,'evidence_not_supported');
  assert.ok(pendingRanges.has(String(partial.pending_id)));
  assert.equal(events.some(e=>e.code==='range_withdrawn'),false);
  assert.equal(state.findings,undefined);
  assert.equal((await request()).accepted,true);
  assert.equal(pendingRanges.size,0);
  assert.equal(events.filter(e=>e.code==='range_withdrawn').length,1);
  assert.deepEqual(state.grounding,[false,true].map(supported=>({source_id:row.id,supported})));
});

test('a second, incompatible real bound cannot be erased by repeating an earlier qualifying attempt',officialTest,async()=>{
  for(const explicit of [false,true]){
    const {compare,attempt,submit,link,pendingRanges}=extraAttempt();
    const good=await compare();
    const first=await attempt();
    assert.ok(first.alternatives);
    const next=await attempt({minimum:'7 L',...(explicit&&{repairs_range:first.pending_id})});
    assert.equal(next.error_code,'range_incomplete');
    assert.equal(next.alternatives,undefined);
    assert.equal((await attempt()).alternatives,undefined);
    assert.equal((await submit([link(first,good)])).error_code,'range_withdrawal_invalid');
    assert.equal(pendingRanges.size,1);
    assert.equal((await attempt({maximum:'7 L',repairs_range:first.pending_id})).passed,true);
    assert.equal(pendingRanges.size,0);
  }
});

test('specialist measures a parallel batch once and counts a parent-cached page only on first delivery',officialTest,async()=>{
  const {progress,attempt,registry,state,task}=extraAttempt();
  const budget=new RunBudget({window:128000,output:1024,timeout:60000}).snapshot();
  const results=await Promise.all(Array.from({length:6},()=>attempt()));
  assert.ok(results.every(v=>v.error_code==='range_incomplete'));
  assert.equal(new Set(results.map(r=>r.pending_id)).size,1);
  assert.equal(progress.afterTurn(budget),undefined);
  const repeat=()=>registry.dispatch('inspect_task_context',{});
  const warn=async(n:number)=>{
    await repeat();
    assert.equal(progress.afterTurn(budget)?.detail.stalled_turns,n);
  };
  await warn(2);
  await warn(3);
  await warn(4);
  const facts=state.evidence.addVision({facts:[{fact:'刻度照片',state:'readable',bbox_2d:[30,70,600,660]}]},task.materials[0]);
  const cached=()=>progress.observe('inspect_image_region',{},{ok:true,reused:true,facts});
  cached();
  assert.equal(progress.afterTurn(budget),undefined);
  cached();
  assert.equal(progress.afterTurn(budget),undefined);
  await warn(2);
  await warn(3);
  await warn(4);
  cached();
  assert.equal(progress.afterTurn(budget)?.pause,true);
});

test('scarce requests preserve the parent decision opportunity, provider faults are not counted as failed repairs',officialTest,async()=>{
  const {progress,attempt}=extraAttempt();
  const budget=new RunBudget({window:128000,output:1024,timeout:60000}).snapshot();
  const low={...budget,requests:{...budget.requests,remaining:2}};
  for(const error_code of ['ocr_timeout','model_failed','cancelled','http_429','tool_timeout']){
    progress.observe('inspect_image_region',{},{ok:false,error_code});
    assert.equal(progress.afterTurn(low),undefined);
  }
  for(let i=1;i<=3;i++) {
    await attempt();
    const guard=progress.afterTurn(low);
    assert.equal(guard?.detail.stalled_turns,i);
    assert.equal(guard?.pause,i===3);
  }
});

test('a repair may remove bounds accidentally listed as readings, never another position on the same line',officialTest,async()=>{
  const {attempt,add,pendingRanges}=extraAttempt();
  const source_id=add('低值 500 g，读数 650 g 和 650 g，高值 1 kg');
  const pick=(index:number)=>({source_id,index});
  const low=pick(1),high=pick(4);
  for(const order of [[low,pick(2),high],[pick(2),high,low],[high,low,pick(2)]]){
    const common={source_ids:[source_id],minimum:low,maximum:high};
    const failed=await attempt({...common,selectors:order});
    assert.equal(failed.error_code,'operator_arguments');
    assert.ok(failed.pending_id);
    const retry=(index:number)=>attempt({...common,selectors:[pick(index)],repairs_range:failed.pending_id});
    assert.equal((await retry(3)).error_code,'range_repair_invalid');
    assert.equal(pendingRanges.size,1);
    const result=await retry(2);
    assert.equal(result.passed,true,JSON.stringify(result));
    assert.equal(pendingRanges.size,0);
  }
});

test('check subject | an active comparison cannot be replaced by a different document, region or ordered operand',officialTest,async()=>{
  const {state,task,registry}=fixture();
  const page=task.materials[0];
  task.materials.push({...page,material_id:'external'});
  const row=(text:string,y:number,material_id=page.material_id)=>state.evidence.addOcr([{
    text,bbox:[.2,y,.7,y+.05],page_index:1,material_id}],page.role)[0].id;
  const a=row('4.1 g',.25),b=row('6 g',.5),c=row('6 g',.75),d=row('6 g',.5,'external');
  const integer=(id:string,old?:unknown)=>registry.dispatch('check_text_and_id',{operation:'positive_integer_unit',
    quote_id:'Q1',source_ids:[id],...(old?{replaces_check_id:old}:{})});
  const fail=await integer(a);
  assert.equal(fail.passed,false);
  for(const id of [b,c,d]) assert.equal((await integer(id,fail.check_id)).error_code,'check_replacement_invalid');
  const pair=(source_ids:string[],old?:unknown)=>registry.dispatch('check_unit_math',{operation:'net_le_gross',
    quote_id:'Q1',source_ids,...(old?{replaces_check_id:old}:{})});
  const q=await pair([b,a]);
  assert.equal(q.passed,false);
  for(const replacement of [[b,c],[b,d],[a,b]])assert.equal((await pair(replacement,q.check_id)).error_code,'check_replacement_invalid');
  assert.equal(state.checks.filter(c=>c.active).length,2);
  const fixed=row('7 g',.25);
  const results=await Promise.all([integer(fixed,fail.check_id),integer(row('8 g',.25),fail.check_id)]);
  assert.equal(results.filter(r=>r.ok).length,1);
  assert.equal(state.checks.length,3);
  assert.equal(state.checks[0].active,false);
  assert.equal(state.checks[1].active,true);
});

test('check subject | selectors cannot migrate to another equal token in the same row',officialTest,async()=>{
  const {add,registry,task}=arithmetic();
  const source_id=add('左区 AD 右区 AD');
  task.metadata.key='AJ';
  const check=(pattern:string,old?:unknown)=>registry.dispatch('check_text_and_id',{operation:'exact_equals',quote_id:'Q1',source_ids:[source_id],
    selectors:[{source_id,pattern}],metadata_field:'key',...(old?{replaces_check_id:old}:{})});
  const q=await check('左区 (AD)');
  assert.equal(q.passed,false);
  assert.equal((await check('右区 (AD)',q.check_id)).error_code,'check_replacement_invalid');
  assert.equal((await check('左区 (\\w+)',q.check_id)).ok,true);
});

test('quantity constraints | decimals, signs, strict and inclusive bounds have different semantics',officialTest,async()=>{
  const {add,check}=arithmetic();
  const read=(value:string,operation:string,extra={})=>check({operation,source_ids:[add(value)],...extra});
  assert.equal((await read('0.064 m','positive')).passed,true);
  assert.equal((await read('0.064 m','positive_integer')).passed,false);
  assert.equal((await read('0 mm','nonnegative')).passed,true);
  assert.equal((await read('0 mm','positive')).passed,false);
  assert.equal((await read('-0.01 cm','negative')).passed,true);
  assert.equal((await read('2.5 cm','at_least',{minimum:'25 mm'})).passed,true);
  assert.equal((await read('2.5 cm','greater_than',{minimum:'25 mm'})).passed,false);
  assert.equal((await read('2.5 cm','value_in_range',{minimum:'25 mm',maximum:'90 mm',include_minimum:false})).passed,false);
  assert.equal((await read('9 cm','value_in_range',{minimum:'25 mm',maximum:'90 mm',include_maximum:false})).passed,false);
  assert.equal((await read('9 cm','less_than',{maximum:'90 mm'})).passed,false);
  assert.equal((await read('9 cm','at_most',{maximum:'90 mm'})).passed,true);
  assert.equal((await read('9 cm','less_than',{maximum:'20 cm'})).error_code,'rule_parameter_unbound');
  assert.equal(textOperator('positive_integer_unit',['3.17g'],undefined,{}).passed,false);
  assert.equal(textOperator('positive_integer_unit',['81'],undefined,{}).passed,false);
});

test('invalid parameter and source attempts must not multiply pending checks',officialTest,async()=>{
  const {attempt,add,pendingRanges}=extraAttempt();
  const id=add('17 mL');
  const first=await attempt({source_ids:[id],minimum:0});
  assert.ok(first.pending_id);
  const invalid=await attempt({source_ids:[id],minimum:0,maximum:{source_id:id,index:1}});
  assert.equal(invalid.error_code,'source_required');
  assert.equal(pendingRanges.size,1);
  assert.ok(pendingRanges.has(String(first.pending_id)));
});

test('revision proof | a narrower reading can fix the same field but cannot change the field name or operand dimension',officialTest,async()=>{
  const {task,state,registry}=fixture();
  const row=(text:string,bbox:number[])=>state.evidence.addOcr([{text,bbox,material_id:'page',page_index:1}],task.materials[0].role)[0].id;
  const box=[.12,.05,.8,.13];
  const src=row('环径：6.31 mm',box);
  const first=await registry.dispatch('check_unit_math',{operation:'integer',source_ids:[src],quote_id:'Q1'});
  const revise=(id:string)=>registry.dispatch('check_unit_math',{operation:'integer',source_ids:[id],quote_id:'Q1',replaces_check_id:first.check_id});
  for(const [name,unit] of [['内径','mm'],['环径','kg']])
    assert.equal((await revise(row(name+'：7 '+unit,box))).error_code,'check_replacement_invalid');
  const newer=row('环径：7 mm',[.13,.06,.78,.124]);
  assert.equal((await revise(newer)).passed,true);
  const entry=state.checks[1];
  assert.equal(entry.active,true);
  const clone=structuredClone(state.checks);
  verifyChecks(task,clone,state.evidence.index(),true);
  clone[0].active=true;
  assert.throws(()=>verifyChecks(task,clone,state.evidence.index(),true));
  const bad=structuredClone(state.checks);
  bad[1].result.passed=false;
  assert.throws(()=>verifyChecks(task,bad,state.evidence.index(),false));
});

test('misapplied predicate | a frozen requirement, same positions, active alternative and valid submission are all necessary',officialTest,async()=>{
  const build=(condition:string)=>{
    const {deps,task}=fixture();
    const {registry,state}=createReactTools({...deps,policy:{...deps.policy,rule:{...deps.policy.rule,rule_text:condition}}});
    const row=(y:number)=>state.evidence.addOcr([{text:'2.375 cm',bbox:[.2,y,.6,y+.03],material_id:'page',page_index:1}],task.materials[0].role)[0].id;
    const a=row(.35),b=row(.66);
    const op=(operation:string,id=a)=>registry.dispatch('check_unit_math',{source_ids:[id],operation,quote_id:'Q1'});
    const submit=(id:unknown,more={})=>registry.dispatch('submit_verdict',{label:'pass',applicability:'applicable',
      reason:'读数满足规定。',reason_code:'measured',evidence_refs:[{source_id:a,quote_id:'Q1'}],
      check_withdrawals:[{check_id:'C1',alternative_id:id,quote_id:'Q1',reason:'初次附加了多余的格式判断。',effect:'replace_requirement'}],...more});
    return {a,b,state,op,submit};
  };
  for(const clause of ['读数须为正整数。','读数须为正数。另须为整数。','读数不得为正数。','以说明书为准。']){
    const {op,submit,state}=build(clause);
    await op('positive_integer');
    const alt=await op('positive');
    assert.equal((await submit(alt.check_id)).error_code,'check_withdrawal_invalid');
    assert.equal(state.checks[0].active,true);
  }
  const {op,submit,state,b}=build('读数须为正数。');
  assert.equal((await op('positive_integer')).passed,false);
  assert.equal((await submit((await op('positive',b)).check_id)).error_code,'check_withdrawal_invalid');
  const alt=await op('positive');
  assert.equal((await submit(alt.check_id,{evidence_refs:[]})).ok,false);
  assert.equal(state.checks[0].active,true);
  assert.equal((await submit(alt.check_id,{claims:[{subject:'未引用',kind:'observed',source_ids:[b],extent:'page'}]})).ok,false);
  assert.equal(state.checks[0].active,true);
  assert.equal((await submit(alt.check_id)).accepted,true);
  assert.equal(state.checks[0].active,false);
  assert.equal(state.checks[0].result.passed,false);
  assert.equal(state.checks[2].active,true);
});

test('numeric lexing | identifier fragments and unknown units are not numeric readings',officialTest,async()=>{
  const {check,add}=arithmetic();
  for(const value of ['D-536','2037-08-19','2037/08/19','2037年8月19日','41磅','K83D','24.6.1 g','9.','1.4e3']){
    const source_id=add(value);
    const result=await check({operation:'positive',source_ids:[source_id],selectors:[{source_id,index:1}]});
    assert.equal(result.ok,false,value);
  }
  for(const value of ['9!', '9?','9-unit','9a4','9XYZ']) assert.equal(textOperator('positive_integer_unit',[value],undefined,{}).passed,false,value);
});

test('specialist progress | similar successes on different objects do not erase a failed operand',officialTest,async()=>{
  const {registry,state,progress,task}=extraAttempt();
  const budget=new RunBudget({window:128000,output:1024,timeout:60000}).snapshot();
  const add=(text:string,y:number)=>state.evidence.addOcr([{text,material_id:'page',page_index:1,bbox:[.1,y,.6,y+.01]}],task.materials[0].role)[0].id;
  const a=add('跨度 16 mm 或 21 mm',.13);
  const attempt=(source_id:string,index?:number)=>registry.dispatch('check_unit_math',{operation:'positive',quote_id:'Q1',source_ids:[source_id],
    ...(index&&{selectors:[{source_id,index}]})});
  for(let i=1;i<=5;i++){
    await attempt(a);
    const warning=progress.afterTurn(budget);
    if(i>=2)assert.equal(warning?.detail.stalled_turns,i);
    if(i===5)assert.equal(warning?.pause,true);
    if(i!==5) {
      assert.equal((await attempt(add((30+i)+' mm',.2+i*.1))).passed,true);
      progress.afterTurn(budget);
    }
  }
  await attempt(a,1);
  assert.equal(progress.afterTurn(budget),undefined);
});

test('an explicit one-sided correction proves the exact bound on the original readings only',officialTest,async()=>{
  const {state,task,registry,pendingRanges}=fixture({general:'孔径不得小于 4.75 mm。内径为 4.75 mm 到 38 mm。'});
  const find=(text:string)=>Object.entries(state.evidence.context().quotes).find(([,q])=>q.includes(text))![0];
  const [a,b]=state.evidence.addOcr(['4.75 mm','4.75 mm'].map((text,i)=>({text,material_id:'page',page_index:1,
    bbox:[.1,.1+i*.2,.9,.2+i*.2] as [number,number,number,number]})),task.materials[0].role).map(d=>d.id);
  const run=(source:string,operation:string,repair?:unknown,quote_id=find('不得小于'))=>registry.dispatch('check_unit_math',{
    operation,source_ids:[source],minimum:'4.75 mm',quote_id,...(repair?{repairs_range:repair}:{})});
  const first=await run(a,'value_in_range');
  assert.equal(first.error_code,'range_incomplete');
  const double=await run(b,'value_in_range',undefined,find('到 38'));
  assert.equal(double.error_code,'range_incomplete');
  assert.equal((await run(b,'at_least',first.pending_id)).error_code,'range_repair_invalid');
  assert.equal((await run(a,'greater_than',first.pending_id)).error_code,'range_repair_invalid');
  assert.equal((await run(b,'at_least',double.pending_id,find('到 38'))).error_code,'range_repair_invalid');
  assert.equal(state.checks.length,0);
  assert.equal((await run(a,'at_least',first.pending_id)).passed,true);
  assert.equal(state.checks.length,1);
  assert.deepEqual([...pendingRanges.keys()],[double.pending_id]);
});

test('replacement provenance | another frozen task or changed source cannot reuse an old comparison',officialTest,async()=>{
  const {registry,state,task}=fixture();
  const row=(text:string)=>state.evidence.addOcr([{text,bbox:[.12,.33,.44,.37],material_id:'page',page_index:1}],task.materials[0].role)[0].id;
  const a=row('成分甲: 0.1 g  成分乙: 11.5 g');
  const check=(id:string,parent?:unknown)=>registry.dispatch('check_unit_math',{operation:'integer',quote_id:'Q1',
    source_ids:[id],selectors:[{source_id:id,index:2}],...(parent!==undefined&&{replaces_check_id:parent})});
  const old=await check(a);
  assert.equal(old.passed,false);
  const wrong=row('成分甲: 0.1 g  成分丙: 12 g');
  assert.equal((await check(wrong,old.check_id)).error_code,'check_replacement_invalid');
  const right=row('成分甲: 0.1 g  成分乙: 12 g');
  const origin=task.audit_unit_id;
  task.audit_unit_id=origin+'-other';
  assert.equal((await check(right,old.check_id)).error_code,'check_replacement_invalid');
  assert.equal(state.checks.length,1);
  assert.ok(state.checks[0].active);
  task.audit_unit_id=origin;
  assert.equal((await check(row('成分甲: 0.1 g  成分乙: 20 g'),old.check_id)).passed,true);
});

test('specialist progress | alternating successful reads of the same data pause, new evidence reopens the investigation',officialTest,async()=>{
  const {registry,progress,state,task}=fixture();
  const budget=new RunBudget({window:128000,output:2048,timeout:60000}).snapshot();
  const inspect=()=>registry.dispatch('inspect_task_context',{});
  const number=(y:number)=>state.evidence.addOcr([{text:'15.4 g',bbox:[.2,y,.9,y+.04],material_id:'page',page_index:1}],
    task.materials[0].role)[0].id;
  const positive=(source:string)=>registry.dispatch('check_unit_math',{source_ids:[source],quote_id:'Q1',operation:'positive'});
  await inspect();progress.afterTurn(budget);
  await positive(number(.35));progress.afterTurn(budget);
  for(let i=1;i<=5;i++){
    const result=await (i%2?inspect():positive(number(.35)));
    assert.equal(result.ok,true);
    const warning=progress.afterTurn(budget);
    if(i>=2)assert.equal(warning?.detail.stalled_turns,i);
    if(i===5)assert.equal(warning?.pause,true);
  }
  assert.equal((await positive(number(.75))).passed,true);
  assert.equal(progress.afterTurn(budget),undefined);
});

test('an invalid comparison identifies the failing link and never creates a declaration from two image sources',officialTest,async()=>{
  const {registry,state,task}=fixture();
  const page=task.materials[0];
  const text=String(Date.now());
  const rows=state.evidence.addOcr([.1,.5].map(y=>({text,bbox:[.1,y,.6,y+.1],material_id:page.material_id,page_index:1})),page.role);
  const quote_id='Q1',source_ids=rows.map(s=>s.id);
  const cross=await registry.dispatch('check_text_and_id',{operation:'exact_equals',source_ids,quote_id});
  assert.equal(cross.passed,true);
  const bad=await registry.dispatch('submit_verdict',{label:'pass',applicability:'applicable',reason_code:'checked',reason:'已核对原件。',
    evidence_refs:source_ids.map(source_id=>({source_id,quote_id})),comparison_refs:[{check_id:cross.check_id,passed:true}]});
  assert.equal(bad.error_code,'comparison_invalid');
  const hints=(bad.repair as {fixes:{path:string;repair:string}[]}).fixes;
  assert.ok(hints.some(h=>h.path==='comparison_refs'&&h.repair.includes('comparison_refs[0]')&&h.repair.includes('declaration')));
  assert.equal(state.verdict,undefined);
});

test('verdict | local failures never manufacture a rejected page claim, grouped citations keep exact identity',officialTest,async()=>{
  const {registry,state,deps}=fixture({general:'另有完整条款。'});
  const add=(x:number)=>state.evidence.addVision({facts:[{fact:randomUUID(),state:'readable',bbox_2d:[x,60,x+120,160]}]},deps.task.materials[0])[0].id;
  const ids=[add(70),add(450)];
  const refs=[{source_ids:ids,quote_id:'Q1'},{source_id:ids[0],quote_id:'Q2'}];
  const base={applicability:'applicable',label:'pass',reason:'已核对原图。',reason_code:'verified',evidence_refs:refs};
  const submit=(fields:Record<string,unknown>)=>registry.dispatch('submit_verdict',{...base,...fields});
  let verified=0;
  deps.confirm=async(_cfg,_img,rows)=>{verified++;return rows.map(()=>true);};
  assert.equal((await submit({evidence_refs:[{...refs[0],source_id:ids[0]}]})).error_code,'invalid_tool_arguments');
  assert.equal((await submit({evidence_refs:[{source_ids:[...ids,'V99999'],quote_id:'Q1'}]})).error_code,'evidence_invalid');
  assert.equal((await submit({evidence_refs:Array(51).fill(refs[0])})).error_code,'evidence_invalid');
  const unsupported={kind:'consistent',subject:'关系',source_ids:[ids[0]],extent:'page'};
  const bad=await submit({claims:[unsupported]});
  assert.equal(bad.error_code,'evidence_scope_mismatch');
  assert.deepEqual((bad.repair as {obligations:unknown[]}).obligations,[]);
  assert.equal(verified,0);
  const before=structuredClone(base);
  const good=await submit({claims:ids.map(id=>({kind:'observed',subject:'文字',source_ids:[id]}))});
  assert.equal(good.ok,true,JSON.stringify(good));
  assert.deepEqual(base,before);
  assert.equal(verified,1);
  assert.deepEqual(state.findings?.evidence,[...ids.map(source_id=>({source_id,quote_id:'Q1'})),refs[1]]);
});

test('calendar | preserve labelled operand spans and reject ambiguous or unrelated corrections',officialTest,async()=>{
 const {registry,state,deps}=fixture();
 const material=deps.task.materials[0];
 const add=(text:string)=>state.evidence.addOcr([{text,bbox:[.1,.1,.9,.2],material_id:material.material_id,page_index:1}],material.role)[0].id;
 const use=(id:string,options:Record<string,unknown>={})=>registry.dispatch('check_date_calendar',
   {operation:'valid_gregorian',quote_id:'Q1',source_ids:[id],...options});
 const day='2032-02-29',label='发放日：  ';
 const good=add(label+day);
 assert.equal((await use(good)).passed,true);
 assert.deepEqual(state.checks[0].binding?.slots[0].span,[label.length,label.length+day.length]);
 const two=add(label+day+' / 2034-05-09');
 assert.equal((await use(two)).error_code,'selector_ambiguous');
 assert.equal((await use(add(day+' / 2035-12-09'))).error_code,'selector_ambiguous');
 assert.equal(state.checks.length,1);
 assert.equal((await use(two,{selectors:[{source_id:two,quote:day}]})).passed,true);
 const bad=await use(add('签收日：2031-02-29'));
 assert.equal(bad.passed,false);
 assert.equal((await use(good,{replaces_check_id:bad.check_id})).error_code,'check_replacement_invalid');
 assert.equal(state.checks.find(c=>c.id===bad.check_id)?.active,true);
});
