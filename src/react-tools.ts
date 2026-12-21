import {fieldRefs} from './agent/audit-dependencies.ts';
import {problem,ValidationError} from './agent/tool-problems.ts';
import {incrementalVerification,calculationSources,type Refresh} from './agent/incremental-verification.ts';
import type { MaterialCache } from './agent/material-cache.ts';
import type {AuditHandoff} from './agent/audit-handoff.ts';
import {checkNote,revisionDigest,type Findings,type ReviewNote} from './agent/draft-review.ts';
import {RangeRepairs} from './agent/range-repairs.ts';
import {SpecialistProgress} from './agent/specialist-progress.ts';
import {availableReferences,textSpan,withReferences,type TextSelector} from './agent/tool-references.ts';
import {resolveNumbers,numericOptions,parameterRefs,constantsFor,measuredInputs} from './agent/number-operands.ts';
import {approveWithdrawals,withdrawalSchema} from './agent/check-withdrawal.ts';
import {checkState,registerCheck,type RegisteredCheck} from './agent/check-identity.ts';
import {checkUse,comparisonOptions,resolveCitations,comparisonSchema,linkComparisons,type ComparisonRef} from './agent/comparison-links.ts';
import {VerdictRepair} from './agent/verdict-repair.ts';
import {coverageGaps,claimSchema,validateClaims,type EvidenceClaim} from './agent/evidence-scope.ts';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import type { ImageContent } from '@earendil-works/pi-ai';
import { AuditError, projectDir, type Config } from './config.ts';
import type { FrozenRulePlan, RulePolicy } from './artifacts.ts';
import { capabilityParameters, type FrozenCapability, type LoadedCapability } from './react-capabilities.ts';
import type { Capability } from './rule-plan.ts';
import { AuditEvidenceRegistry, type EvidenceRef, type ImageSource } from './audit-evidence-registry.ts';
import { parseModelJson, checkCompletedPrediction } from './audit-output.ts';
import type { confirmPageEvidence } from './audit-grounding.ts';
import {isBudgetLimit} from './agent/budget.ts';
import {protectObservation} from './agent/budget-policy.ts';
import {reviewPages} from './agent/page-review.ts';
import { sourceText } from './ocr-verification.ts';
import { recognizeImage } from './models.ts';
import { retryModel } from './model-retry.ts';
import { bboxOk, type Task, type Prediction, type Verdict, type Material } from './protocol.ts';
import { runAgent, type RunEvent } from './runtime.ts';
import { ToolRegistry, type ToolArgs, type ToolResult } from './react-tool-registry.ts';
import { dateOperator, insidePolygon, textOperator, unitOperator, unitOperations } from './react-operators.ts';

export interface AuditPlanItem { id: string; description: string; status: 'pending' | 'done' | 'blocked'; note?: string }
export interface ReactToolState {
  evidence: AuditEvidenceRegistry;
  plan: AuditPlanItem[];
  verdict?: Verdict;
  ocrFailures: Map<number, string>;
  grounding: { source_id: string; supported: boolean }[];
  checks:RegisteredCheck[];
  findings?:Findings;
}
export interface ReactToolDependencies {
  cfg: Config; task: Task; policy: RulePolicy; visualRequired: boolean;
  frozenPlan?: FrozenRulePlan; dependencies?: readonly LoadedCapability[];
  base: () => Omit<Prediction, keyof Verdict | 'execution_status'>;
  image: (material: Material) => Promise<ImageContent>;
  onEvent?: (event: RunEvent) => void;
  materialCache?: MaterialCache;
  artifactHash?:string;refresh?:Refresh;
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
const textSelection={row:{type:'integer',minimum:1},column:{type:'integer',minimum:1},quote:{type:'string',minLength:1,maxLength:1500},start:{type:'integer',minimum:0},end:{type:'integer',minimum:1}};
const selectors = { type: 'array', maxItems: 200, items: obj({ source_id: str, pattern: { type: 'string', maxLength: 160 }, group: { type: 'integer', minimum: 0, maximum: 20 } }, ['source_id']) };
const index={type:'integer',minimum:1,description:'1-based number in the row.'};
const measurement=obj({source_id:str,index},['source_id']);
const boundary={anyOf:[{type:['number','string']},measurement]};
const measurements={...selectors,description:'Ordered readings. For multiple numbers use index alone. Omit source_ids with selectors.',
  items:{...selectors.items,properties:{...selectors.items.properties,index}}};
function readings<T extends {fact:string;state?:string}>(row:T){
  const numbers=row.state==='readable'?numericOptions(row.fact):[];
  return numbers.length>1?{...row,numbers}:row;
}
function calendarSpan(text:string,batch:boolean):[number,number]|undefined {
  const field=/^([^:：=\r\n|\t]{1,64})[:：=][ \t]*([^\r\n]+)$/u.exec(text);
  const value=field?.[2].trim();
  if(!field||!value) {
    if((text.match(/\d{4}(?:-\d{2}-\d{2}|\d{4})/gu)?.length??0)>1)
      throw new AuditError('selector_ambiguous','Select one complete date per operand. No check was recorded.');
    return;
  }
  const literal=batch?/^\d{8}(?:-\d+)?$/:/^\d{4}-\d{2}-\d{2}$/;
  if(!literal.test(value)||/\d{4}[-/.年]?\d{2}/.test(field[1])){
    if(/\d{4}[-/.年]?\d{2}/.test(text))
      throw new AuditError('selector_ambiguous','Select the complete date or batch value from this field using selectors. No calendar check was recorded.');
    return;
  }
  const start=text.lastIndexOf(value);
  return [start,start+value.length];
}
const calculation = {
  source_ids: strings, selectors:{...selectors,description:'Use source_id + unique quote, [start,end), 1-based row/column or capture group. Omit source_ids.',
    items:{...selectors.items,properties:{...selectors.items.properties,...textSelection}}}, metadata_field: str, quote_id: str,
  replaces_check_id: { type: 'string', description: 'Same operation, clause, parameters and locations only.' },
  expected: {description:'Frozen rule literals only. For declared values use metadata_field.'}, threshold: { type: ['string', 'number'] }, minimum: { type: ['string', 'number'] }, maximum: { type: ['string', 'number'] },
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
  registry.issueOf=()=>deps.handoff?.issue.id;
  const state: ReactToolState = { evidence: new AuditEvidenceRegistry(task, [policy.rule.rule_text, policy.general, policy.supplement]),
    plan: [], ocrFailures: new Map(), grounding: [], checks: [] };
  const repair=new VerdictRepair(state.evidence,deps.handoff,deps.onEvent,deps.materialCache?.rejected,state.checks);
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
  const isLiteral = (value:unknown) => {
    const token=String(value).normalize('NFKC');
    return !!token&&(typeof value==='number'?constantsFor(state.evidence.context().quotes,[value]).length>0:frozenText.includes(token));
  };
  const requireLiteral = (args: ToolArgs, value: unknown) => {
    if (value === undefined) return;
    quote(args);
    if (!isLiteral(value)) throw new AuditError('rule_parameter_unbound', 'Parameter must occur verbatim in the frozen rule documents: ' + String(value).normalize('NFKC'));
  };
  const selections=new WeakMap<ToolArgs,{source_id:string;span?:[number,number]}[]>();
  const sourceValues = (args: ToolArgs, calendar=false) => {
    const explicit=args.selectors as TextSelector[]|undefined;
    if(args.source_ids===undefined&&explicit) args.source_ids=[...new Set(explicit.map(s=>s.source_id))];
    const ids = (args.source_ids ?? []) as string[];
    const requests = (args.selectors ?? ids.map(source_id => ({ source_id }))) as TextSelector[];
    if (!ids.length || requests.some(row => !ids.includes(row.source_id))) throw new AuditError('source_required', 'Every operand must refer to an explicit source_ids entry.');
    const selectedRows:{source_id:string;span?:[number,number]}[]=[];
    selections.set(args,selectedRows);
    if(!requests.length||ids.some(id=>!requests.some(row=>row.source_id===id)))
      throw new AuditError('source_required','Select at least one value from every listed source.');
    return requests.map(row => {
      const source = state.evidence.image(row.source_id);
      if (source.state !== 'readable') throw new AuditError('source_unreadable', row.source_id + ' is not readable. Inspect another region.');
      const source_id=row.source_id;
      const literal=textSpan(source.fact,row);
      if(literal||!row.pattern) {
        const [start,end]=literal??[0,source.fact.length];
        const text=source.fact.slice(start,end);
        const value=calendar&&calendarSpan(text,args.operation==='batch_code_date');
        const span:[number,number]=value?[start+value[0],start+value[1]]:[start,end];
        selectedRows.push(span[0]===0&&span[1]===source.fact.length?{source_id}:{source_id,span});
        return source.fact.slice(...span);
      }
      // Bounded regex over a bounded source string, never user-supplied observation text.
      if (/[+*}]\s*[+*{]|\([^)]*[+*][^)]*\)[+*{]/u.test(row.pattern)) throw new AuditError('invalid_selector', 'Nested repetitions are not allowed.');
      let match:RegExpExecArray|null;
      try {match=new RegExp(row.pattern,'du').exec(source.fact.slice(0,1500));}
      catch {throw new AuditError('invalid_selector','Use a valid expression with a capturing group.');}
      const selected = match?.[row.group ?? 1];
      if (selected === undefined || !selected.length) throw new AuditError('selector_no_match', 'Selector did not extract a value from ' + row.source_id);
      const span=match!.indices![row.group??1];
      selectedRows.push(span[0]===0&&span[1]===source.fact.length?{source_id}:{source_id,span});
      return selected;
    });
  };
  const usedFields=new WeakMap<ToolArgs,Set<string>>();
  const reuse=incrementalVerification(deps,state,usedFields);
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
      quote(args);
      const values=Array.isArray(args.expected)?args.expected:[args.expected];
      const invalid=values.flatMap((v,i)=>isLiteral(v)?[]:[Array.isArray(args.expected)?'expected.'+i:'expected']);
      if(invalid.length){
        // Offer only names from this task. The model must bind its own target;
        // a value copied into a literal never becomes a declaration.
        const fields=[...new Set([...(deps.handoff?.declarations??[]).map(d=>d.key),...Object.keys(task.metadata)])]
          .filter(key=>field(task.metadata,key)!=null);
        throw new ValidationError('expected requires a frozen literal. For a declared target use metadata_field instead.',
          invalid.slice(0,8).map(path=>problem('unbound_literal',path,undefined,fields)),'rule_parameter_unbound');
      }
    }
    return args.expected;
  };
  const rangeRepairs=new RangeRepairs(state,key=>field(task.metadata,key)!=null);
  const pendingRanges=rangeRepairs.pending;
  const progress=new SpecialistProgress(state,rangeRepairs,deps.onEvent,{
    task:task.audit_unit_id,issue:deps.handoff?.issue.id,task_revision:deps.handoff?.revision,
  });
  const revisionEvent=(phase:string,tool:string,data:object)=>deps.onEvent?.({type:'check_revision',tool,subagent:'audit_react',
    time:new Date().toISOString(),code:phase,output:data});
  const checkFeedback=(name:string,args:ToolArgs,result:ToolResult):ToolResult=>{
    if(args.replaces_check_id&&!result.ok) revisionEvent('rejected',name,{previous:args.replaces_check_id,cause:result.error_code});
    if(result.reused&&state.checks.some(c=>c.id===result.check_id&&!c.active))
      return {ok:false,error_code:'check_superseded',message:'This check was replaced. Use its active revision or verify the corrected sources.'};
    if(name!=='check_unit_math') return result;
    const prior=[...pendingRanges.keys()];
    const next=rangeRepairs.feedback(args,result);
    const resolved=prior.filter(id=>!pendingRanges.has(id));
    return next.ok&&resolved.length?{...next,resolved_ranges:resolved}:next;
  };
  function register(name: string, description: string, properties: Record<string, unknown>, required: string[],
    execute: (args: ToolArgs, signal: AbortSignal) => Promise<ToolResult>, timeoutMs = 2000, idempotent = true) {
    registry.register({ name, description, parameters: obj(properties, required), timeoutMs, idempotent,
      feedback:(args,result,origin)=>withReferences(state,args,progress.observe(name,args,name==='submit_verdict'?
        repair.feedback(selected&&args.reuse_claims===selected.ref&&!args.claims?{...args,claims:selected.claims}:args,
          selected&&!result.ok&&result.error_code==='comparison_invalid'?{...result,reuse_claims:selected.ref}:result):
        name.startsWith('check_')||name==='analyze_image_geometry'?checkFeedback(name,args,result):result,origin)),
      execute: async (args, ctx) => {
        const previous = typeof args.replaces_check_id === 'string' ? state.checks.find(check => check.id === args.replaces_check_id) : undefined;
        if (args.replaces_check_id !== undefined && (!previous?.active || previous.name !== name || previous.quote_id !== args.quote_id ||
          previous.operation!==args.operation || previous.target!==args.metadata_field))
          throw new AuditError('check_replacement_invalid', 'Choose an active check of the same operation, declared field and clause.');
        if(previous) revisionEvent('rechecking',name,{previous:previous.id,subject:previous.binding?.subject});
        const fields=new Set<string>();
        usedFields.set(args,fields);
        const result = await execute(args, ctx.signal);
        if(!result.ok) return result;
        if (name.startsWith('check_') || name === 'analyze_image_geometry') {
          const id = 'C' + (state.checks.length + 1);
          if(ctx.signal.aborted) throw new AuditError('cancelled','审核已中止。');
          const check=registerCheck({task,image:ref=>state.evidence.image(ref),issue:deps.handoff?.issue.id,
            origins:deps.handoff?[...new Set([...fields].flatMap(key=>fieldRefs(key,deps.handoff!.declarations)))].sort():undefined,
            artifact:deps.artifactHash,quote:state.evidence.context().quotes[String(args.quote_id)]},
            {id,active:true,name,source_ids:calculationSources(args),quote_id:args.quote_id as string|undefined,
              ...(typeof args.operation==='string'&&{operation:args.operation}),
              ...(typeof args.metadata_field==='string'&&{target:args.metadata_field}),
              ...(fields.size&&{fields:[...fields].sort()}),result:structuredClone(result)},args,selections.get(args),previous);
          if(previous) previous.active=false;
          state.checks.push(check);
          revisionEvent(previous?'superseded':'registered',name,{id,previous:previous?.id,...check.binding,...checkState(check)});
          return {...result,check_id:id,use:checkUse(check)};
        }
        return result;
      } });
  }
  register('inspect_task_context', 'Read declarations, original assignment, source spans and frozen clauses. assignment=true retrieves the full handoff.', { metadata_field: str, assignment:{type:'boolean'},references:{type:'boolean',description:'Show available selectors, registered checks and their allowed uses.'} }, [], async args => ({ ok: true,
    ...(args.references===true&&{available:availableReferences(state,args)}),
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
      const cached=key && deps.materialCache?.ocr(key,reuse.refreshRegion(material,'ocr'));
      const result = cached || await retryModel(() => protectObservation('ocr',() =>
        (deps.ocr ?? recognizeImage)({ ...cfg, modelTimeout: 30000 }, image, signal)), { signal });
      if (result.fallback) deps.onEvent?.({ type: 'ocr_fallback', time: new Date().toISOString(), tool: 'ocr_material',
        code: result.fallback.code, summary: result.fallback.message, model_id: result.model });
      const lines = sourceText(image, result.content, task, index);
      if (!lines.length) throw new AuditError('ocr_no_coordinates', 'OCR did not return text with usable coordinates.');
      if(key&&!cached&&!signal?.aborted) deps.materialCache?.put(key,result);
      state.ocrFailures.delete(index);
      const registered=state.evidence.addOcr(lines,material.role);
      reuse.bind(registered,key||undefined,!!cached);
      return { ok: true, ...(cached&&{reused:true}), lines: registered.map(readings), model: result.model, usage: result.usage,
        ...(result.fallback && { fallback: result.fallback }) };
    } catch (error) {
      if(!(error instanceof AuditError&&isBudgetLimit(error.code)))
        state.ocrFailures.set(index, error instanceof AuditError ? error.code : 'ocr_failed');
      throw error;
    }
  }, 30000);
  let views = 0;
  register('inspect_image_region', 'Observe one page or crop. Ask for literal visible facts, positions, attachment/void/table state; never a verdict. Returns V* IDs.',
    { ...page, question: str, crop_bbox: box }, ['material_id', 'page_index', 'question'], async (args, signal) => {
      if (++views > 16) throw new AuditError('observation_budget', 'Sixteen distinct image observations used. Submit from registered facts.');
      const { material, index } = getPage(args);
      let image = await deps.image(material);
      const original=deps.materialCache?.key(cfg,image,material.page_index,'original',material.material_id);
      const crop = args.crop_bbox as number[] | undefined;
      if (crop) {
        if (!bboxOk(crop)) throw new AuditError('invalid_bbox', 'crop_bbox must be left < right, top < bottom.');
        const data = await python('react-crop.py', JSON.stringify({ image: image.data, bbox: crop }), [], signal);
        if (typeof data !== 'string') throw new AuditError('crop_failed', 'Image crop failed.');
        image = { type: 'image', mimeType: 'image/png', data };
      }
      const key=deps.materialCache?.key(cfg,image,material.page_index,'visual',[material.material_id,original,crop,args.question]);
      const cached=key&&deps.materialCache?.get<string>(key,'visual',reuse.refreshRegion(material,'vision',crop));
      const response = cached ? {text:cached} : await protectObservation('visual',() => (deps.vision ?? runAgent)(cfg, { role: 'vision', reasoningMode: 'off', subagent: 'inspect_image_region',
        images: [image], maxTurns: 1, signal, onEvent: deps.onEvent,
        system: '只描述当前图像的可见事实，禁止给出审核结论或臆测被遮挡文字。返回 JSON: {facts:[{fact:string,state:"readable"|"occluded"|"absent"|"unreadable",bbox_2d:[左,上,右,下],carrier?:"outer"|"attached_tag",void_mark?:boolean,table_complete?:boolean}]}。bbox_2d 是本次所见图的 0..1000 整数坐标。字符串和编号逐字记录，字段名和值放在同一条 fact 内。几何点、轮廓、多边形顶点请记录归一化坐标，不做数值推算。',
        prompt: String(args.question),
      }));
      const raw = parseModelJson(response.text) as { facts?: { bbox_2d?: number[] }[] };
      if (crop && Array.isArray(raw.facts)) for (const fact of raw.facts) if (Array.isArray(fact.bbox_2d) && fact.bbox_2d.length === 4)
        fact.bbox_2d = fact.bbox_2d.map((coordinate, i) => Math.round(1000 * (crop[i % 2] + coordinate / 1000 * (crop[i % 2 + 2] - crop[i % 2]))));
      const facts = state.evidence.addVision(raw, material,undefined,crop);
      if (!facts.length || facts.some(fact => !fact.bbox)) throw new AuditError('observation_invalid', 'Visible facts require valid page coordinates.');
      if(key&&!cached&&!signal?.aborted) deps.materialCache?.put(key,response.text);
      reuse.bind(facts,key||undefined,!!cached);
      visualWitnesses.set(index, facts[0]);
      return { ok: true, facts:facts.map(readings), ...(cached&&{reused:true}) };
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
      const key=deps.materialCache?.key(cfg,image,material.page_index,'geometry',[material.material_id,mode,boxes,geometry]);
      const cached=key?deps.materialCache?.get<unknown>(key,'geometry'):undefined;
      const result = cached??(mode === 'label_frames' ? await python('label-frames.py', JSON.stringify({ image: image.data, boxes }), [], signal) :
        mode === 'matrix_cell' ? await python('matrix-cell.py', JSON.stringify({ image: image.data, x: (boxes[0][0] + boxes[0][2]) / 2, y: (boxes[0][1] + boxes[0][3]) / 2 }), [], signal) :
          await python('material-geometry.py', Buffer.from(image.data, 'base64'), [JSON.stringify(boxes[0])], signal));
      if(key&&cached===undefined&&!signal.aborted) deps.materialCache?.put(key,result);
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
  register('check_text_and_id', 'Check text, IDs, models or sets. Use source_ids for full readings or selectors for fields.',
    { ...calculation, operation: enumString(['exact_equals', 'contains', 'model_norm_equals', 'model_set_contains', 'model_prefix', 'identifier_prefix_digits', 'positive_integer_unit', 'https_url', 'mapping_pairs_match', 'unique_values', 'covered_set', 'ordered_sequence']),
      case_sensitive: { type: 'boolean' }, nfkc: { type: 'boolean' }, digits: { type: 'integer', minimum: 1, maximum: 128 }, key_field: str, value_field: str }, ['operation', 'quote_id'], async args => {
      quote(args); if (args.digits !== undefined) requireLiteral(args, args.digits);
      const values=sourceValues(args),target=expected(args);
      return reuse.checked(args,['text',values,target],()=>textOperator(String(args.operation),values,target,args,
        { text: parameters('text_exact'), model: parameters('model_norm'), identifier: parameters('identifier_format') }));
    });
  register('check_date_calendar', 'Compute Gregorian dates, date order, inclusive validity and elapsed days. Clock is exclusively task.review_date.',
    { ...calculation, operation: enumString(['valid_gregorian', 'batch_code_date', 'date_order', 'in_closed_interval', 'elapsed_days', 'cutoff_date_compare']), use_review_date: { type: 'boolean' }, cutoff: {...str,description:'Literal rule constant only. For a declared date use metadata_field and compare with the task clock.'}, inclusive: { type: 'boolean' } }, ['operation', 'quote_id'], async args => {
      quote(args); requireLiteral(args, args.threshold); requireLiteral(args, args.cutoff);
      const clock=args.metadata_field==='review_date'||!args.metadata_field&&args.use_review_date===true;
      const values=args.source_ids||args.selectors?sourceValues(args,true):clock?[task.review_date]:
        typeof args.metadata_field==='string'?[String(expected(args))]:[];
      if(!args.source_ids&&clock) usedFields.get(args)?.add('review_date');
      if (!values.length) throw new AuditError('source_required', 'Select source_ids, metadata_field or use_review_date.');
      const reference=task[parameters('date_calendar').date_source];
      return reuse.checked(args,['date',values,reference],()=>dateOperator(String(args.operation),values,reference,args,parameters('date_calendar')));
    });
  register('check_unit_math', 'Use source_ids for whole readings or selectors for positions. One target: metadata_field or expected. For ranges use minimum/maximum (constant or indexed source); omit measured selectors for a declared range target. Tolerance uses threshold.',
    { ...calculation, minimum:boundary,maximum:boundary,selectors:measurements,parameter_refs:parameterRefs,
      include_minimum:{type:'boolean'},include_maximum:{type:'boolean'},
      repairs_range:{type:'string',pattern:'^P[1-9][0-9]*$',description:'A pending range ID to retry with corrected sources or an explicit single-bound condition. Use the same clause and target.'},
      operation: enumString(unitOperations) }, ['operation', 'quote_id'], async args => {
      quote(args);
      if(args.source_ids===undefined){
        const refs=[...(args.selectors as {source_id:string}[]??[]),args.minimum,args.maximum]
          .flatMap(v=>v&&typeof v==='object'&&'source_id' in v?[String(v.source_id)]:[]);
        if(!refs.length) throw new AuditError('source_required','Cite a reading or choose a numeric position.');
        args.source_ids=[...new Set(refs)];
      }
      rangeRepairs.validate(args);
      const numbers=resolveNumbers(args,id=>state.evidence.image(id),key=>readField(args,key),frozenText,deps.handoff?.declarations,state.evidence.context().quotes);
      if(numbers.partial) return {ok:false,error_code:'range_incomplete',partial:numbers.partial,
        message:'Only one bound was supplied. This attempt has not produced a check.'};
      const [minimum,maximum]=numbers.bounds;
      const values=numbers.values.map(n=>n.value);
      const bounds={minimum:minimum?.value,maximum:maximum?.value,threshold:numbers.threshold?.value,
        include_minimum:args.include_minimum,include_maximum:args.include_maximum};
      const result=reuse.checked(args,['unit',values,bounds,numbers.target?.value],()=>
        unitOperator(String(args.operation),values,bounds,parameters('unit_math'),numbers.target?.value));
      if(result.reason==='invalid_quantity'||result.passed===null)
        throw new AuditError('operator_arguments','Select enough complete measurements with compatible units.');
      return {...result,...measuredInputs(numbers,args.parameter_refs)};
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
  // A validated selection belongs only to this specialist and its exact sources.
  // Reuse the model's input, never the verification result.
  let selected:{ref:string;claims:EvidenceClaim[]}|undefined;
  const imageRef={...str,pattern:'^[OV][1-9][0-9]*$',description:'本单图文观察。'};
  const citation={...str,pattern:'^Q[1-9][0-9]*$'};
  register('submit_verdict', '提交有原图和原文支持的结论。计算结果无需重述为视觉主张。',
    { label: enumString(['pass', 'reject', 'ambiguous']), applicability: enumString(['applicable', 'not_applicable', 'unknown']), reason_code: str, reason: str,
      check_withdrawals:withdrawalSchema,
      range_withdrawals:{type:'array',maxItems:32,description:'仅撤回有已验证替代项的冗余尝试，引用两处条文和原始依据。',
        items:obj({pending_id:{...str,pattern:'^P[1-9][0-9]*$'},check_id:{...str,pattern:'^C[1-9][0-9]*$'},reason:brief},['pending_id','check_id','reason'])},
      review:obj({examined:brief,revision_reason:{...brief,description:'说明修改了哪些依据或结论。'},
        fact_refs:{type:'array',items:str,maxItems:64,uniqueItems:true,description:'只填已核对的声明或解释编号，覆盖本次选用的解释。'},questions:notes,conflicts:notes}),
      comparison_refs:comparisonSchema,
      reuse_claims:{type:'string',description:'复用退回的声明时保持证据不变，省略 claims。'},
      claims:{type:'array',maxItems:32,description:'仅补充视觉主张。单项 observed 沿用原框，其他明确范围。consistent 需多个来源。',
        items:claimSchema({kind:enumString(['observed','absent','exclusive','consistent','attribution','uncertain']),
          subject:brief,source_ids:{...strings,items:imageRef,uniqueItems:true}},{role:str,bbox:box,
          pages:{type:'array',items:obj(page,['material_id','page_index']),minItems:1,maxItems:100,uniqueItems:true}})},
      evidence_refs:{type:'array',maxItems:100,description:'填本单检查编号或观察编号@条文编号。',items:{anyOf:[
        {type:'string',pattern:'^(C[1-9][0-9]*|[OV][1-9][0-9]*(@Q[1-9][0-9]*)?)$'},
        ...[obj({check_id:{type:'string',pattern:'^C[1-9][0-9]*$'}},['check_id']),
          obj({source_id:imageRef,quote_id:citation},['source_id','quote_id']),
          obj({source_ids:{...strings,items:imageRef,maxItems:100,uniqueItems:true},quote_id:citation},['source_ids','quote_id'])]
          .map(schema=>({...schema,deprecated:true}))
      ]}} }, ['label', 'applicability', 'reason_code', 'reason', 'evidence_refs'], async (args, signal) => {
      const generation=state.checks.length;
      const failures = [...state.ocrFailures];
      const blocked = failures.filter(([index, code]) =>
        !((code === 'ocr_response_invalid' || code === 'ocr_no_coordinates') && visualWitnesses.has(index)));
      if (blocked.length) throw new AuditError('ocr_execution_failed', 'Resolve actual OCR errors before submitting: ' + JSON.stringify(blocked));
      const {refs,comparisonsRequested,cited}=resolveCitations(state,args.evidence_refs as Parameters<typeof resolveCitations>[1],args.comparison_refs as ComparisonRef[]|undefined);
      if(comparisonsRequested.length) args.comparison_refs=comparisonsRequested;
      args.evidence_refs=refs;
      reuse.verifyRequested();
      if (args.applicability === 'not_applicable' && (args.label !== 'pass' || args.reason_code !== 'rule_not_applicable') ||
        args.applicability === 'unknown' && (args.label !== 'ambiguous' || args.reason_code !== 'applicability_unknown'))
        throw new AuditError('applicability_mismatch', 'not_applicable requires pass/rule_not_applicable; unknown requires ambiguous/applicability_unknown.');
      const applicability = [...state.checks].reverse().find(check => check.active && check.name === 'check_applicability');
      if (!applicability && (args.applicability !== 'applicable' || Boolean(plan?.applicability.length)) || applicability && applicability.result.applicability !== args.applicability)
        throw new AuditError('applicability_unchecked', 'Run check_applicability for not_applicable/unknown and use the active result when present.');
      const note=(args.review??{}) as ReviewNote;
      checkNote(deps.handoff,note);
      const retire=approveWithdrawals(args,state.checks,refs,state.evidence.context().quotes,policy.rule.rule_text,id=>state.evidence.image(id));
      if(retire.some(r=>cited.has(r.check_id)||comparisonsRequested.some(c=>c.check_id===r.check_id)))
        throw new AuditError('comparison_invalid','不能引用本次撤销的检查。');
      const failed=state.checks.filter(c=>c.active&&c.result.passed===false&&!retire.some(w=>w.check_id===c.id));
      if(args.label==='pass'&&args.applicability==='applicable'&&failed.length)
        return {ok:false,error_code:'check_conflict',message:'Review the failed conditions. Revise the same object or cite an applicable verified alternative.',
          failed_checks:failed.slice(-8).map(c=>({id:c.id,operation:c.operation,quote_id:c.quote_id,field:c.target,positions:c.binding?.slots,
            correction:{tool:c.name,replaces_check_id:c.id,source_ids:c.source_ids}}))};
      const finalizeRanges=rangeRepairs.prepare(args,refs);
      if(args.applicability==='applicable'&&args.label!=='ambiguous') {
        const omitted=state.checks.filter(c=>c.active&&c.operation==='value_in_range')
          .flatMap(c=>c.source_ids.filter(id=>!refs.some(ref=>ref.source_id===id)));
        if(omitted.length) throw new AuditError('calculation_source_missing','Cite the measurement and limit sources: '+[...new Set(omitted)].join(', '));
      }
      const resolved = refs.map(ref => state.evidence.resolve(ref));
      const observations=resolved.map(r=>r.source);
      const claimKey=(claims:EvidenceClaim[])=>revisionDigest([task.audit_unit_id,refs,observations,claims]).slice(0,24);
      if(args.reuse_claims!==undefined){
        if(!selected||args.claims!==undefined||selected.ref!==args.reuse_claims||claimKey(selected.claims)!==selected.ref)
          throw new AuditError('claim_revision_required','The observation set changed. Provide current claims.');
        args={...args,claims:structuredClone(selected.claims)};
      }
      const claims=((args.claims??[]) as EvidenceClaim[]).map(c=>{
        if(c.extent!==undefined) return c;
        const row=observations.find(s=>s.id===c.source_ids[0]);
        if(c.kind!=='observed'||c.source_ids.length!==1||!row?.bbox)
          throw new AuditError('evidence_scope_mismatch','Choose one cited observation with a registered box or specify its exact extent.');
        return {...c,extent:'region' as const,bbox:[...row.bbox]};
      });
      let verified:ReturnType<typeof validateClaims>;
      try {verified=validateClaims(task,observations,claims,deps.handoff);}
      catch(error){
        if(!(error instanceof AuditError)||error.code!=='evidence_scope_mismatch') throw error;
        const coverage=coverageGaps(task,observations,claims,deps.handoff);
        const options=comparisonOptions(state.checks,refs);
        const issues=coverage.map(g=>problem('evidence_scope_mismatch','claims.'+g.claim,undefined,
          options.filter(c=>c.source_ids.some(id=>g.observed.some(o=>o.ref===id))).map(c=>c.check_id)));
        return {ok:false,error_code:error.code,message:error.message,coverage,issues};
      }
      selected=claims.length?{ref:claimKey(claims),claims:structuredClone(claims)}:undefined;
      const comparisons=linkComparisons(state.checks,refs,comparisonsRequested);
      repair.verifyRevision(args,verified,resolved.map(r=>r.source),note,comparisons);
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
      const reviewSources=repair.pageSources(observations,verified);
      for (const row of resolved) {
        if (!row.evidence.rule_quote) throw new AuditError('evidence_invalid', 'Every cited source needs a Q* quote.');
        if (reviewSources.has(row.source.id)) {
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
      const citedIds=new Set(resolved.map(row=>row.source.id));
      const issue=await reviewPages(deps,state,repair,reuse,pages,verified,citedIds,args,signal);
      if(issue) return issue;
      const verdict: Verdict = { label: args.label as Verdict['label'], applicability: args.applicability as Verdict['applicability'],
        reason_code: String(args.reason_code), reason: String(args.reason), evidence: resolved.map(row => row.evidence) };
      checkCompletedPrediction(cfg, task, { ...verdict, ...deps.base(), execution_status: 'completed' }, deps.visualRequired);
      if(signal.aborted) throw new AuditError('cancelled','审核已中止。');
      if(generation!==state.checks.length) throw new AuditError('revision_conflict','Checks changed during verification. Review the active checks.');
      const withdrawn=finalizeRanges();
      for(const withdrawal of retire) state.checks.find(c=>c.id===withdrawal.check_id)!.active=false;
      state.findings={note,...(retire.length&&{check_withdrawals:retire}),evidence:refs,claims:verified,...(comparisons.length&&{comparisons}),...(withdrawn.length&&{range_withdrawals:withdrawn})};
      if(withdrawn.length) deps.onEvent?.({type:'verdict_repair',subagent:'audit_react',tool:'submit_verdict',
        time:new Date().toISOString(),code:'range_withdrawn',ok:true,output:{withdrawals:withdrawn}});
      state.verdict = verdict;
      for(const withdrawal of retire) revisionEvent('misapplied','submit_verdict',withdrawal);
      return { ok: true, accepted: true, verdict };
    }, 90000, false);
  return { registry, state, repair, pendingRanges, rangeRepairs, progress };
}
