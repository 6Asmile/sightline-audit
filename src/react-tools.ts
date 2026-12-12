import type { MaterialCache } from './agent/material-cache.ts';
import type {AuditHandoff} from './agent/audit-handoff.ts';
import {checkNote,type Findings,type ReviewNote} from './agent/draft-review.ts';
import {localClaimView,validateClaims,type EvidenceClaim} from './agent/evidence-scope.ts';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import type { ImageContent } from '@earendil-works/pi-ai';
import { AuditError, projectDir, type Config } from './config.ts';
import type { FrozenRulePlan, RulePolicy } from './artifacts.ts';
import { capabilityParameters, type FrozenCapability, type LoadedCapability } from './react-capabilities.ts';
import type { Capability } from './rule-plan.ts';
import { AuditEvidenceRegistry, type EvidenceRef, type ImageSource } from './audit-evidence-registry.ts';
import { parseModelJson, checkCompletedPrediction } from './audit-output.ts';
import { confirmPageEvidence } from './audit-grounding.ts';
import { sourceText } from './ocr-verification.ts';
import { recognizeImage } from './models.ts';
import { retryModel } from './model-retry.ts';
import { bboxOk, type Task, type Prediction, type Verdict, type Material } from './protocol.ts';
import { runAgent, type RunEvent } from './runtime.ts';
import { ToolRegistry, type ToolArgs, type ToolResult } from './react-tool-registry.ts';
import { dateOperator, insidePolygon, textOperator, unitOperator } from './react-operators.ts';

export interface AuditPlanItem { id: string; description: string; status: 'pending' | 'done' | 'blocked'; note?: string }
export interface ReactToolState {
  evidence: AuditEvidenceRegistry;
  plan: AuditPlanItem[];
  verdict?: Verdict;
  ocrFailures: Map<number, string>;
  grounding: { source_id: string; supported: boolean }[];
  checks: { id: string; active: boolean; name: string; source_ids: string[]; quote_id?: string; fields?:string[]; result: ToolResult }[];
  findings?:Findings;
}
export interface ReactToolDependencies {
  cfg: Config; task: Task; policy: RulePolicy; visualRequired: boolean;
  frozenPlan?: FrozenRulePlan; dependencies?: readonly LoadedCapability[];
  base: () => Omit<Prediction, keyof Verdict | 'execution_status'>;
  image: (material: Material) => Promise<ImageContent>;
  onEvent?: (event: RunEvent) => void;
  materialCache?: MaterialCache;
  handoff?:AuditHandoff;
  ocr?: typeof recognizeImage;
  vision?: typeof runAgent;
  confirm?: typeof confirmPageEvidence;
}
const str = { type: 'string', minLength: 1 };
const brief={...str,maxLength:280};
const notes={type:'array',items:brief,maxItems:8};
const strings = { type: 'array', items: str, minItems: 1, maxItems: 200 };
const box = { type: 'array', items: { type: 'number', minimum: 0, maximum: 1 }, minItems: 4, maxItems: 4 };
const page = { material_id: str, page_index: { type: 'integer', minimum: 1 } };
const enumString = (values: string[]) => ({ type: 'string', enum: values });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const selectors = { type: 'array', maxItems: 200, items: obj({ source_id: str, pattern: { type: 'string', maxLength: 160 }, group: { type: 'integer', minimum: 0, maximum: 20 } }, ['source_id']) };
const calculation = {
  source_ids: strings, selectors, metadata_field: str, quote_id: str,
  replaces_check_id: { type: 'string', description: 'Re-run a previous C* check with corrected sources or parameters. Same tool and Q* clause required; old result stays in trace and is marked superseded.' },
  expected: {}, threshold: { type: ['string', 'number'] }, minimum: { type: ['string', 'number'] }, maximum: { type: ['string', 'number'] },
};
function field(root: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => value && typeof value === 'object' && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined, root);
}
async function python(script: string, input: string | Buffer, args: string[], signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.env.AUDIT_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), ['-I', '-B', '-X', 'utf8', join(projectDir, 'scripts', script), ...args],
      { timeout: 5000, windowsHide: true, signal, maxBuffer: 20 * 1024 * 1024 }, (error, stdout) => {
        if (error) reject(new AuditError('geometry_failed', error.message));
        else { try { resolve(JSON.parse(stdout)); } catch { reject(new AuditError('geometry_response_invalid', 'Image script did not return JSON.')); } }
      });
    child.stdin?.on('error', () => {}); child.stdin?.end(input);
  });
}
export function createReactTools(deps: ReactToolDependencies, registry = new ToolRegistry(deps.onEvent)) {
  const { task, policy, cfg } = deps;
  const plan = deps.frozenPlan;
  const bindings = new Map(deps.dependencies?.map(asset => [asset.capability, asset]));
  function parameters<K extends Capability>(id: K) {
    return ((bindings.get(id) as FrozenCapability<K> | undefined)?.parameters ?? capabilityParameters[id]) as (typeof capabilityParameters)[K];
  }
  const frozenText = [policy.rule.rule_text, policy.general, policy.supplement].join('\n').normalize('NFKC');
  const state: ReactToolState = { evidence: new AuditEvidenceRegistry(task, [policy.rule.rule_text, policy.general, policy.supplement]),
    plan: [], ocrFailures: new Map(), grounding: [], checks: [] };
  const visualWitnesses = new Map<number, ImageSource>();
  const getPage = (args: ToolArgs) => {
    const index = task.materials.findIndex(material => material.material_id === args.material_id && material.page_index === args.page_index);
    if (index < 0) throw new AuditError('material_missing', 'Select a page from inspect_task_context.');
    return { material: task.materials[index], index };
  };
  const quote = (args: ToolArgs) => {
    const quotes = state.evidence.context().quotes;
    const id = String(args.quote_id);
    if (!Object.hasOwn(quotes, id)) throw new AuditError('quote_not_found', 'Select a frozen Q* clause.');
    return quotes[id];
  };
  const requireLiteral = (args: ToolArgs, value: unknown) => {
    if (value === undefined) return;
    quote(args);
    const token = String(value).normalize('NFKC');
    if (!token || !frozenText.includes(token)) throw new AuditError('rule_parameter_unbound', 'Parameter must occur verbatim in the frozen rule documents: ' + token);
  };
  const sourceValues = (args: ToolArgs) => {
    const ids = (args.source_ids ?? []) as string[];
    const requests = (args.selectors ?? ids.map(source_id => ({ source_id }))) as { source_id: string; pattern?: string; group?: number }[];
    if (!ids.length || requests.some(row => !ids.includes(row.source_id))) throw new AuditError('source_required', 'Every operand must refer to an explicit source_ids entry.');
    return requests.map(row => {
      const source = state.evidence.image(row.source_id);
      if (source.state !== 'readable') throw new AuditError('source_unreadable', row.source_id + ' is not readable. Inspect another region.');
      if (!row.pattern) return source.fact;
      // Bounded regex over a bounded source string, never user-supplied observation text.
      if (/[+*}]\s*[+*{]|\([^)]*[+*][^)]*\)[+*{]/u.test(row.pattern)) throw new AuditError('invalid_selector', 'Nested repetitions are not allowed.');
      const match = new RegExp(row.pattern, 'u').exec(source.fact.slice(0, 1500));
      const selected = match?.[row.group ?? 1];
      if (selected === undefined || !selected.length) throw new AuditError('selector_no_match', 'Selector did not extract a value from ' + row.source_id);
      return selected;
    });
  };
  const usedFields=new WeakMap<ToolArgs,Set<string>>();
  const readField=(args:ToolArgs,path:string,root:unknown=task.metadata)=>{
    const value=field(root,path);
    if (value!==undefined&&value!==null&&value!=='') usedFields.get(args)?.add(path);
    return value;
  };
  const expected = (args: ToolArgs) => {
    if (typeof args.metadata_field === 'string') {
      const value = readField(args,args.metadata_field);
      if (value === undefined) throw new AuditError('metadata_missing', args.metadata_field);
      return value;
    }
    if (args.expected !== undefined) {
      if (Array.isArray(args.expected)) args.expected.forEach(value => requireLiteral(args, value));
      else requireLiteral(args, args.expected);
    }
    return args.expected;
  };
  function register(name: string, description: string, properties: Record<string, unknown>, required: string[],
    execute: (args: ToolArgs, signal: AbortSignal) => Promise<ToolResult>, timeoutMs = 2000, idempotent = true) {
    registry.register({ name, description, parameters: obj(properties, required), timeoutMs, idempotent,
      execute: async (args, ctx) => {
        const previous = typeof args.replaces_check_id === 'string' ? state.checks.find(check => check.id === args.replaces_check_id) : undefined;
        if (args.replaces_check_id !== undefined && (!previous || previous.name !== name || previous.quote_id !== args.quote_id))
          throw new AuditError('check_replacement_invalid', 'Select a previous check from the same tool and Q* clause.');
        const fields=new Set<string>();
        usedFields.set(args,fields);
        const result = await execute(args, ctx.signal);
        if (name.startsWith('check_') || name === 'analyze_image_geometry') {
          const id = 'C' + (state.checks.length + 1);
          if (previous && result.ok) previous.active = false;
          state.checks.push({ id, active: true, name, source_ids: args.source_ids as string[] ?? [], quote_id: args.quote_id as string | undefined,
            ...(fields.size&&{fields:[...fields]}),result });
          return { ...result, check_id: id };
        }
        return result;
      } });
  }
  register('inspect_task_context', 'Read declarations, original assignment, source spans and frozen clauses. assignment=true retrieves the full handoff.', { metadata_field: str, assignment:{type:'boolean'} }, [], async args => ({ ok: true,
    ...(args.assignment===true&&deps.handoff&&{assignment:deps.handoff}),
    metadata: args.metadata_field ? field(task.metadata, String(args.metadata_field)) : task.metadata, review_date: task.review_date,
    ...(args.metadata_field ? { metadata_field: args.metadata_field } : {
      materials: task.materials, rule: { rule_id: task.rule_id, rule_version: task.rule_version, title: policy.rule.title }, quotes: state.evidence.context().quotes,
      ...(plan && { sop: { applicability: plan.applicability, metadata_fields: plan.metadata_fields, evidence_requirements: plan.evidence_requirements,
        normalization: plan.normalization, priorities: plan.priorities, clarifications: plan.clarifications,
        ...(plan.structured_checks && { structured_checks: plan.structured_checks }) },
        capabilities: [...bindings.values()].map(({ capability, version, sha256, parameters }) => ({ capability, version, sha256, parameters })) }) }) }));
  register('ocr_material', 'Read one original page. Return registered O* text lines with normalized page coordinates.', page, ['material_id', 'page_index'], async (args, signal) => {
    const { material, index } = getPage(args);
    try {
      const image = await deps.image(material);
      const key=deps.materialCache?.key(cfg,image,material.page_index,'ocr',material.material_id);
      const cached=key && deps.materialCache?.ocr(key);
      const result = cached || await retryModel(() => (deps.ocr ?? recognizeImage)({ ...cfg, modelTimeout: 30000 }, image, signal), { signal });
      if (result.fallback) deps.onEvent?.({ type: 'ocr_fallback', time: new Date().toISOString(), tool: 'ocr_material',
        code: result.fallback.code, summary: result.fallback.message, model_id: result.model });
      const lines = sourceText(image, result.content, task, index);
      if (!lines.length) throw new AuditError('ocr_no_coordinates', 'OCR did not return text with usable coordinates.');
      if(key&&!cached&&!signal?.aborted) deps.materialCache?.put(key,result);
      state.ocrFailures.delete(index);
      return { ok: true, ...(cached&&{reused:true}), lines: state.evidence.addOcr(lines, material.role), model: result.model, usage: result.usage,
        ...(result.fallback && { fallback: result.fallback }) };
    } catch (error) { state.ocrFailures.set(index, error instanceof AuditError ? error.code : 'ocr_failed'); throw error; }
  }, 30000);
  let views = 0;
  register('inspect_image_region', 'Observe one page or crop. Ask for literal visible facts, positions, attachment/void/table state; never a verdict. Returns V* IDs.',
    { ...page, question: str, crop_bbox: box }, ['material_id', 'page_index', 'question'], async (args, signal) => {
      if (++views > 16) throw new AuditError('observation_budget', 'Sixteen distinct image observations used. Submit from registered facts.');
      const { material, index } = getPage(args);
      let image = await deps.image(material);
      const crop = args.crop_bbox as number[] | undefined;
      if (crop) {
        if (!bboxOk(crop)) throw new AuditError('invalid_bbox', 'crop_bbox must be left < right, top < bottom.');
        const data = await python('react-crop.py', JSON.stringify({ image: image.data, bbox: crop }), [], signal);
        if (typeof data !== 'string') throw new AuditError('crop_failed', 'Image crop failed.');
        image = { type: 'image', mimeType: 'image/png', data };
      }
      const key=deps.materialCache?.key(cfg,image,material.page_index,'visual',[material.material_id,crop,args.question]);
      const cached=key&&deps.materialCache?.get<string>(key);
      const response = cached ? {text:cached} : await (deps.vision ?? runAgent)(cfg, { role: 'vision', reasoningMode: 'off', subagent: 'inspect_image_region',
        images: [image], maxTurns: 1, signal, onEvent: deps.onEvent,
        system: '只描述当前图像的可见事实，禁止给出审核结论或臆测被遮挡文字。返回 JSON: {facts:[{fact:string,state:"readable"|"occluded"|"absent"|"unreadable",bbox_2d:[左,上,右,下],carrier?:"outer"|"attached_tag",void_mark?:boolean,table_complete?:boolean}]}。bbox_2d 是本次所见图的 0..1000 整数坐标。字符串和编号逐字记录，字段名和值放在同一条 fact 内。几何点、轮廓、多边形顶点请记录归一化坐标，不做数值推算。',
        prompt: String(args.question),
      });
      const raw = parseModelJson(response.text) as { facts?: { bbox_2d?: number[] }[] };
      if (crop && Array.isArray(raw.facts)) for (const fact of raw.facts) if (Array.isArray(fact.bbox_2d) && fact.bbox_2d.length === 4)
        fact.bbox_2d = fact.bbox_2d.map((coordinate, i) => Math.round(1000 * (crop[i % 2] + coordinate / 1000 * (crop[i % 2 + 2] - crop[i % 2]))));
      const facts = state.evidence.addVision(raw, material,undefined,crop);
      if (!facts.length || facts.some(fact => !fact.bbox)) throw new AuditError('observation_invalid', 'Visible facts require valid page coordinates.');
      if(key&&!cached&&!signal?.aborted) deps.materialCache?.put(key,response.text);
      visualWitnesses.set(index, facts[0]);
      return { ok: true, facts, ...(cached&&{reused:true}) };
    }, 60000);
  register('analyze_image_geometry', 'Compute actual frame, cell, polygon or bbox relations. Coordinates are derived from referenced source boxes. Python modes use original pixels.',
    { ...page, source_ids: strings, mode: enumString(['label_frames', 'frame_boundary', 'matrix_cell', 'polygon_containment', 'spatial_relation']),
      relation: enumString(['left_of', 'upper_half', 'height_ratio', 'crosses_cut_line']), point_source_ids: strings, vertex_source_ids: strings,
      axis: enumString(['x', 'y']), line_source_id: str, quote_id: str }, ['source_ids', 'mode'], async (args, signal) => {
      const sources = (args.source_ids as string[]).map(id => state.evidence.image(id));
      const related=[...args.vertex_source_ids as string[]??[],...args.point_source_ids as string[]??[]].map(id=>state.evidence.image(id));
      if([...sources,...related].some(row=>row.material_id!==sources[0].material_id||row.page_index!==sources[0].page_index))
        throw new AuditError('geometry_page_mismatch','Compare geometry on a single original page.');
      if((args.material_id!==undefined&&args.material_id!==sources[0].material_id)||(args.page_index!==undefined&&args.page_index!==sources[0].page_index))
        throw new AuditError('geometry_page_mismatch','The requested page differs from the cited positions.');
      const geometry = parameters('visual_matrix');
      if (sources.some(source => !source.bbox || source.bbox.some(n => n < geometry.min || n > geometry.max)))
        throw new AuditError('bbox_missing', 'Geometry requires registered normalized source coordinates.');
      const boxes = sources.map(source => source.bbox!);
      if (args.mode === 'polygon_containment') {
        const centers = (ids: string[]) => ids.map(id => { const b = state.evidence.image(id).bbox; if (!b) throw new AuditError('bbox_missing', id); return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]; });
        const vertices = centers(args.vertex_source_ids as string[] ?? []), points = centers(args.point_source_ids as string[] ?? []);
        if (vertices.length < 3 || !points.length) throw new AuditError('geometry_arguments', 'Provide at least three ordered vertex source IDs and point source IDs.');
        const locations = points.map(point => insidePolygon(point, vertices, geometry.boundary_epsilon));
        return { ok: true, locations, inside_count: locations.filter(location => location === 'inside').length, boundary_count: locations.filter(location => location === 'boundary').length };
      }
      if (args.mode === 'spatial_relation') {
        if (boxes.length < 2) throw new AuditError('geometry_arguments', 'Two source boxes are required.');
        const [a, b] = boxes;
        const value = args.relation === 'left_of' ? a[2] <= b[0] : args.relation === 'upper_half' ? (a[1] + a[3]) / 2 <= (b[1] + b[3]) / 2 :
          args.relation === 'height_ratio' ? (a[3] - a[1]) / (b[3] - b[1]) : args.relation === 'crosses_cut_line' ?
            args.axis === 'x' ? a[0] < (b[0] + b[2]) / 2 && a[2] > (b[0] + b[2]) / 2 : a[1] < (b[1] + b[3]) / 2 && a[3] > (b[1] + b[3]) / 2 : undefined;
        if (value === undefined) throw new AuditError('geometry_arguments', 'Select relation.');
        return { ok: true, relation: args.relation, value, source_ids: args.source_ids };
      }
      const source = sources[0];
      const material = task.materials.find(row => row.material_id === source.material_id && row.page_index === source.page_index)!;
      const image = await deps.image(material);
      const mode = String(args.mode);
      const result = mode === 'label_frames' ? await python('label-frames.py', JSON.stringify({ image: image.data, boxes }), [], signal) :
        mode === 'matrix_cell' ? await python('matrix-cell.py', JSON.stringify({ image: image.data, x: (boxes[0][0] + boxes[0][2]) / 2, y: (boxes[0][1] + boxes[0][3]) / 2 }), [], signal) :
          await python('material-geometry.py', Buffer.from(image.data, 'base64'), [JSON.stringify(boxes[0])], signal);
      return { ok: true, mode, result, source_ids: args.source_ids };
    }, 5000);
  register('check_applicability', 'Evaluate metadata conditions: a false condition means not applicable; otherwise missing means unknown; all true means applicable.',
    { quote_id: str, conditions: { type: 'array', items: obj({ field: str, op: enumString(['equals', 'integer_above']), value: {} }, ['field', 'op', 'value']) } }, ['quote_id', 'conditions'], async args => {
      quote(args);
      const supplied = args.conditions as { field: string; op: string; value: unknown }[];
      const conditions = plan?.applicability.length ? plan.applicability.map(({ field, operator, expected }) =>
        ({ field, op: operator === 'integerAbove' ? 'integer_above' : operator, value: expected })) : supplied;
      const mismatch: string[] = [], missing: string[] = [];
      for (const condition of conditions) {
        if (conditions === supplied && typeof condition.value !== 'boolean' && condition.op !== 'integer_above') requireLiteral(args, condition.value);
        const actual = readField(args,condition.field);
        if (actual === undefined || actual === null || actual === '') missing.push(condition.field);
        else if (condition.op === 'equals' ? actual !== condition.value : !Number.isSafeInteger(actual) || Number(actual) <= Number(condition.value)) mismatch.push(condition.field);
      }
      return { ok: true, applicability: mismatch.length ? 'not_applicable' : missing.length ? parameters('applicability').missing : 'applicable', mismatch, missing,
        ...(conditions !== supplied && { frozen_conditions: conditions }) };
    });
  register('check_text_and_id', 'Compare sourced text/IDs, normalized models, formats, mapped components, uniqueness or coverage. Use selectors to extract literal substrings from source facts.',
    { ...calculation, operation: enumString(['exact_equals', 'contains', 'model_norm_equals', 'model_set_contains', 'model_prefix', 'identifier_prefix_digits', 'positive_integer_unit', 'https_url', 'mapping_pairs_match', 'unique_values', 'covered_set', 'ordered_sequence']),
      case_sensitive: { type: 'boolean' }, nfkc: { type: 'boolean' }, digits: { type: 'integer', minimum: 1, maximum: 128 }, key_field: str, value_field: str }, ['operation', 'source_ids', 'quote_id'], async args => {
      quote(args); if (args.digits !== undefined) requireLiteral(args, args.digits);
      return textOperator(String(args.operation), sourceValues(args), expected(args), args,
        { text: parameters('text_exact'), model: parameters('model_norm'), identifier: parameters('identifier_format') });
    });
  register('check_date_calendar', 'Compute Gregorian dates, date order, inclusive validity and elapsed days. Clock is exclusively task.review_date.',
    { ...calculation, operation: enumString(['valid_gregorian', 'batch_code_date', 'date_order', 'in_closed_interval', 'elapsed_days', 'cutoff_date_compare']), use_review_date: { type: 'boolean' }, cutoff: str, inclusive: { type: 'boolean' } }, ['operation', 'quote_id'], async args => {
      quote(args); requireLiteral(args, args.threshold); requireLiteral(args, args.cutoff);
      const values = args.source_ids ? sourceValues(args) : typeof args.metadata_field === 'string' ? [String(expected(args))] : args.use_review_date ? [task.review_date] : [];
      if(!args.source_ids&&typeof args.metadata_field!=='string'&&args.use_review_date) usedFields.get(args)?.add('review_date');
      if (!values.length) throw new AuditError('source_required', 'Select source_ids, metadata_field or use_review_date.');
      return dateOperator(String(args.operation), values, task[parameters('date_calendar').date_source], args, parameters('date_calendar'));
    });
  register('check_unit_math', 'Exact BigInt rational arithmetic on sourced numbers: weight tolerance, capacity units, net/gross, ranges, percentage sum.',
    { ...calculation, operation: enumString(['relative_tolerance', 'capacity_equal', 'net_le_gross', 'value_in_range', 'percent_sum_100']) }, ['operation', 'source_ids', 'quote_id'], async args => {
      quote(args); for (const value of [args.threshold, args.minimum, args.maximum]) requireLiteral(args, value);
      const values = sourceValues(args), target = expected(args);
      if (target !== undefined) values.push(String(target));
      return unitOperator(String(args.operation), values, args, parameters('unit_math'));
    });
  register('check_carrier_and_conflict', 'Compute carrier size threshold and conflicts across registered sources; discard explicitly void sources before comparing.',
    { ...calculation, operation: enumString(['carrier_size_threshold', 'cross_page_consistency', 'void_and_conflict_resolution']), carrier_source_id: str,
      records: { type: 'array', items: obj({ group: str, number_source_id: str, model_source_id: str, from_source_id: str, until_source_id: str, void_source_id: str }, ['group', 'number_source_id']) } }, ['operation', 'source_ids', 'quote_id'], async args => {
      quote(args);
      const sources = (args.source_ids as string[]).map(id => state.evidence.image(id));
      if (args.operation === 'carrier_size_threshold') {
        const carrierPolicy = parameters('carrier_threshold');
        const limit = plan?.structured_checks?.carrier;
        if (limit && args.threshold !== undefined && Number(args.threshold) !== limit.min_outer_mm)
          throw new AuditError('rule_parameter_unbound', 'Apply the frozen carrier threshold: ' + limit.min_outer_mm);
        if (!limit) requireLiteral(args, args.threshold);
        const carrier = state.evidence.image(String(args.carrier_source_id));
        if (!carrier.carrier) throw new AuditError('carrier_unknown', 'Inspect carrier type first.');
        const size = limit ? readField(args,limit.size_field,task[carrierPolicy.measurement_source]) : expected(args);
        const thresholdValue = limit?.min_outer_mm ?? args.threshold;
        if (thresholdValue === undefined || limit && (size === undefined || size === null || size === ''))
          return { ok: true, passed: null, reason: thresholdValue === undefined ? 'threshold_undefined' : 'size_unknown', policy_outcome: carrierPolicy.undefined_threshold };
        const raw = size === undefined ? sourceValues(args)[0] : String(size);
        const measured = Number(raw), threshold = Number(thresholdValue);
        if (!Number.isFinite(measured) || measured <= 0 || !Number.isFinite(threshold)) throw new AuditError('invalid_quantity', 'Select a readable numeric size.');
        return { ok: true, passed: carrier.carrier === carrierPolicy.outer_carrier || carrierPolicy.permitted_below && measured < threshold,
          size: measured, threshold, carrier: carrier.carrier, carrier_source_id: carrier.id };
      }
      const values = sourceValues(args);
      if (Array.isArray(args.records)) {
        const selected = new Map((args.source_ids as string[]).map((id, i) => [id, values[i]]));
        const records = (args.records as Record<string, string>[]).map(row => {
          const value = (key: string) => {
            const id = row[key];
            if (!id) return undefined;
            if (!selected.has(id)) throw new AuditError('source_required', 'Record field must reference source_ids: ' + id);
            return selected.get(id);
          };
          const voidSource = row.void_source_id ? state.evidence.image(row.void_source_id) : undefined;
          return { group: row.group, number: value('number_source_id'), model: value('model_source_id'), from: value('from_source_id'), until: value('until_source_id'), void: voidSource?.void_mark === true };
        });
        const active = records.filter(row => !row.void);
        const groups = new Map<string, typeof records>();
        for (const row of active) groups.set(row.group, [...groups.get(row.group) ?? [], row]);
        const conflicts = [...groups].flatMap(([group, rows]) => {
          const numbers = new Set(rows.map(row => row.number));
          const perNumber = new Map<string, Set<string>>();
          for (const row of rows) { const key = String(row.number); const signatures = perNumber.get(key) ?? new Set<string>(); signatures.add(JSON.stringify([row.model, row.from, row.until])); perNumber.set(key, signatures); }
          return numbers.size > 1 || [...perNumber.values()].some(signatures => signatures.size > 1) ? [group] : [];
        });
        return { ok: true, passed: active.length ? conflicts.length === 0 : null, conflicts, records };
      }
      const active = values.filter((_, i) => args.operation !== 'void_and_conflict_resolution' || sources[i]?.void_mark !== true);
      const distinct = [...new Set(active.map(text => text.normalize('NFKC').trim()))];
      return { ok: true, passed: active.length ? distinct.length === 1 : null, distinct, discarded: sources.filter(source => source.void_mark).map(source => source.id) };
    });
  register('write_audit_plan', 'Maintain an optional checklist. Upsert items by stable ID; completed and blocked items stay in pinned context.',
    { items: { type: 'array', minItems: 1, maxItems: 80, items: obj({ id: str, description: str, status: enumString(['pending', 'done', 'blocked']), note: { type: 'string', maxLength: 1000 } }, ['id', 'description', 'status']) } }, ['items'], async args => {
      const items = new Map(state.plan.map(item => [item.id, item]));
      for (const item of args.items as AuditPlanItem[]) items.set(item.id, structuredClone(item));
      state.plan = [...items.values()]; return { ok: true, plan: state.plan };
    }, 2000, false);
  register('submit_verdict', 'Only terminal tool. Submit a verdict backed by registered O*/V* and exact Q* IDs. Invalid evidence returns actionable errors for same-session repair.',
    { label: enumString(['pass', 'reject', 'ambiguous']), applicability: enumString(['applicable', 'not_applicable', 'unknown']), reason_code: str, reason: str,
      review:obj({examined:brief,fact_refs:{type:'array',items:str,maxItems:64,uniqueItems:true},questions:notes,conflicts:notes}),
      claims:{type:'array',maxItems:32,description:'For absence, exclusivity, consistency or ownership, specify the subject, scope and supporting cited sources. Page coordinates are normalized.',
        items:obj({kind:enumString(['observed','absent','exclusive','consistent','attribution','uncertain']),
          extent:enumString(['region','page','pages','material','role','all']),subject:brief,
          source_ids:{...strings,uniqueItems:true},role:str,bbox:box,
          pages:{type:'array',items:obj(page,['material_id','page_index']),minItems:1,maxItems:100,uniqueItems:true}},
          ['kind','extent','subject','source_ids'])},
      evidence_refs: { type: 'array', maxItems: 100, items: obj({ source_id: str, quote_id: str }, ['source_id', 'quote_id']) } }, ['label', 'applicability', 'reason_code', 'reason', 'evidence_refs'], async (args, signal) => {
      const failures = [...state.ocrFailures];
      const blocked = failures.filter(([index, code]) =>
        !((code === 'ocr_response_invalid' || code === 'ocr_no_coordinates') && visualWitnesses.has(index)));
      if (blocked.length) throw new AuditError('ocr_execution_failed', 'Resolve actual OCR errors before submitting: ' + JSON.stringify(blocked));
      if (args.applicability === 'not_applicable' && (args.label !== 'pass' || args.reason_code !== 'rule_not_applicable') ||
        args.applicability === 'unknown' && (args.label !== 'ambiguous' || args.reason_code !== 'applicability_unknown'))
        throw new AuditError('applicability_mismatch', 'not_applicable requires pass/rule_not_applicable; unknown requires ambiguous/applicability_unknown.');
      const applicability = [...state.checks].reverse().find(check => check.active && check.name === 'check_applicability');
      if (!applicability && (args.applicability !== 'applicable' || Boolean(plan?.applicability.length)) || applicability && applicability.result.applicability !== args.applicability)
        throw new AuditError('applicability_unchecked', 'Run check_applicability for not_applicable/unknown and use the active result when present.');
      const refs = args.evidence_refs as EvidenceRef[];
      const note=(args.review??{}) as ReviewNote;
      checkNote(deps.handoff,note);
      if (args.label === 'pass' && args.applicability === 'applicable' && state.checks.some(check => check.active && check.result.passed === false))
        throw new AuditError('check_conflict', 'Active failed checks: ' + state.checks.filter(check => check.active && check.result.passed === false).map(check => check.id).join(',') + '. Re-run with corrected sources and replaces_check_id, or submit the supported failure.');
      const resolved = refs.map(ref => state.evidence.resolve(ref));
      const verified=validateClaims(task,resolved.map(r=>r.source),(args.claims??[]) as EvidenceClaim[],deps.handoff);
      const limit = plan?.structured_checks?.carrier;
      if (limit && args.applicability === 'applicable' && args.label !== 'reject' && Number(field(task.metadata, limit.size_field)) >= limit.min_outer_mm) {
        const samePage = (a: ImageSource, b: ImageSource) => a.material_id === b.material_id && a.page_index === b.page_index;
        const citedTags = resolved.map(row => row.source).filter(source => source.carrier === 'attached_tag' && source.void_mark !== true &&
          source.state === 'readable' && ['package_photos', 'tag_photos'].includes(source.role));
        const checks = state.checks.filter(check => check.active && check.name === 'check_carrier_and_conflict' && check.result.ok);
        const carrierChecks = checks.filter(check => typeof check.result.carrier_source_id === 'string');
        const unchecked = citedTags.find(tag => !carrierChecks.some(check => check.result.carrier === 'attached_tag' &&
          samePage(tag, state.evidence.image(String(check.result.carrier_source_id)))));
        if (unchecked) throw new AuditError('carrier_check_required', `Run check_carrier_and_conflict / carrier_size_threshold with carrier_source_id ${unchecked.id} before submitting.`);
        const violation = carrierChecks.find(check => check.result.carrier === 'attached_tag' && check.result.passed === false &&
          citedTags.some(tag => samePage(tag, state.evidence.image(String(check.result.carrier_source_id)))));
        const permittedOuter = carrierChecks.some(check => check.result.carrier === 'outer' && check.result.passed === true &&
          resolved.some(row => row.source.id === check.result.carrier_source_id));
        const priorityConflict = checks.some(check => Array.isArray(check.result.conflicts) && check.result.conflicts.length > 0);
        if (violation && !permittedOuter && !priorityConflict)
          throw new AuditError('carrier_verdict_conflict', `${violation.id} confirms the cited attached tag fails the frozen carrier threshold. Resolve disputed evidence or the rule's priority conflict before submitting this label.`);
      }
      const pages = new Map<string, typeof resolved>();
      for (const row of resolved) {
        if (!row.evidence.rule_quote) throw new AuditError('evidence_invalid', 'Every cited source needs a Q* quote.');
        if (row.source.kind === 'vision') {
          const key = row.source.material_id + ':' + row.source.page_index;
          pages.set(key, [...pages.get(key) ?? [], row]);
        }
      }
      // A format failure can use a successful same-page visual observation.
      // Recheck that observation even when it is not cited in the final verdict.
      for (const [index] of failures) {
        const witness = visualWitnesses.get(index)!;
        const key = witness.material_id + ':' + witness.page_index;
        if (!pages.has(key)) pages.set(key, [state.evidence.resolve({ source_id: witness.id })]);
      }
      for (const claims of pages.values()) {
        const source = claims[0].source;
        const material = task.materials.find(row => row.material_id === source.material_id && row.page_index === source.page_index)!;
        const supported = await (deps.confirm ?? confirmPageEvidence)(cfg,await deps.image(material),claims.map(row=>row.evidence),
          signal,deps.onEvent,true,claims.map(row=>localClaimView(row.source,verified)));
        if(supported.length!==claims.length) throw new AuditError('evidence_invalid','Missing page verification results.');
        supported.forEach((value, i) => state.grounding.push({ source_id: claims[i].source.id, supported: value }));
        if (supported.some(value => !value)) throw new AuditError('evidence_not_supported', 'Original image does not support sources: ' + claims.filter((_, i) => !supported[i]).map(row => row.source.id).join(','));
      }
      const verdict: Verdict = { label: args.label as Verdict['label'], applicability: args.applicability as Verdict['applicability'],
        reason_code: String(args.reason_code), reason: String(args.reason), evidence: resolved.map(row => row.evidence) };
      checkCompletedPrediction(cfg, task, { ...verdict, ...deps.base(), execution_status: 'completed' }, deps.visualRequired);
      state.findings={note,evidence:refs,claims:verified};
      state.verdict = verdict;
      return { ok: true, accepted: true, verdict };
    }, 90000, false);
  return { registry, state };
}
