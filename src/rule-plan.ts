import { fieldNames } from './chat-materials.ts';
import { sha256, type Task, type Verdict } from './protocol.ts';
import { compileObservation, type ObservationPlan } from './observations.ts';
import { compileVerification, type ExactProgram, type Verification } from './verification.ts';
import { compileB001 } from './b001-sop.ts';

const baselineEngine = {
  applicability: {version: '1.0.0', requires: []},
  text_exact: {version: '1.0.0', requires: []},
  model_norm: {version: '1.0.0', requires: ['text_exact']},
  date_calendar: {version: '1.0.0', requires: ['text_exact']},
  identifier_format: {version: '1.0.0', requires: ['date_calendar']},
  unit_math: {version: '1.0.0', requires: []},
  visual_matrix: {version: '1.0.0', requires: ['model_norm']},
  carrier_threshold: {version: '1.0.0', requires: ['visual_matrix', 'applicability']},
} as const;
export const engine = {...baselineEngine,
  identifier_format: {version:'1.0.0',requires:['text_exact']},
  visual_matrix: {version:'1.0.0',requires:[]},
} as const;
export type Capability = keyof typeof engine;
export type DependencyMode = 'legacy'|'v16'|'bound';

const exactCapabilities = {
  qlab:['identifier_format'],count:['identifier_format'],url:['identifier_format'],
  dates:['date_calendar'],bilingual:['text_exact'],six_chars:['text_exact'],warning:['text_exact'],
  capacity:['unit_math'],weights:['unit_math'],height:['unit_math'],fill:['unit_math'],
  elapsed:['date_calendar'],validity:['date_calendar'],version:['text_exact'],
  batch_range:['identifier_format'],power:['text_exact'],model_prefix:['date_calendar','text_exact'],
} as const satisfies Record<ExactProgram,readonly Capability[]>;
const verificationCapabilities = {
  primary_model:['model_norm'],batch_date:['identifier_format','date_calendar'],
  weight_tolerance:['unit_math'],withdrawal:['date_calendar'],component_pairs:['visual_matrix','model_norm'],
  language_phrase:['text_exact'],threshold_carrier:['carrier_threshold'],
} as const satisfies Record<Exclude<Verification['kind'],'exact'>,readonly Capability[]>;
const observationCapabilities = {
  equals:['visual_matrix'],models:['model_norm'],modelSet:['model_norm'],pages:['visual_matrix'],unique:['identifier_format'],
  leftOf:['visual_matrix'],heightRatio:['visual_matrix'],upperHalf:['visual_matrix'],alternatives:['carrier_threshold','identifier_format'],
  conflict:['text_exact'],numberCarrier:['carrier_threshold'],textPair:['visual_matrix'],samePair:['model_norm'],
  threeNumbers:['identifier_format'],cutLine:['visual_matrix'],ordered:['text_exact'],containsAll:['visual_matrix'],
  covered:['visual_matrix'],conditionalShape:['visual_matrix'],
} as const satisfies Record<ObservationPlan['test']['operator'],readonly Capability[]>;

function boundCapabilities(text:string, observation:ObservationPlan|undefined, strategy:RulePlan['strategy'], parameterized:boolean, b001Punctuation:boolean) {
  const capabilities=new Set<Capability>(['applicability','text_exact']);
  const check=compileVerification(text,true,true,parameterized);
  const add=(ids:readonly Capability[])=>ids.forEach(id=>capabilities.add(id));
  if (check) add(check.kind==='exact' ? exactCapabilities[check.program] : verificationCapabilities[check.kind]);
  if (observation) {
    const {operator,operands}=observation.test;
    add(observationCapabilities[operator]);
    if (operands.includes('firstPageNumber')) add(['identifier_format']);
    if (operands.includes('documentNumbers')) add(['identifier_format']);
  }
  if (strategy==='supplement_identity') add(['visual_matrix','identifier_format']);
  if (strategy==='label_boundaries') add(['visual_matrix']);
  if (strategy==='threshold_carrier') add(['carrier_threshold']);
  if (compileB001('3.0',text,!b001Punctuation)) add(['carrier_threshold','model_norm','date_calendar','identifier_format']);
  return [...capabilities];
}
export type RuleClarification =
  | { quote:string;action:'verify'|'clarify' }
  | { quote:string;action:'extract';fields:string[] };
type Primitive = string | boolean | number;
type Condition = {field: string; operator: 'equals' | 'integerAbove'; expected: Primitive; quote: string};
export type RulePlan = {
  version: 1; source_quotes: string[]; metadata_fields: string[]; applicability: Condition[];
  evidence_requirements: string[]; normalization: string[];
  priorities: string[]; clarifications: RuleClarification[]; observation?: ObservationPlan;
  strategy?: 'supplement_identity'|'label_boundaries'|'threshold_carrier';
};
const applicable: { phrase: string; conditions: Omit<Condition, 'quote'>[] }[] = [
  {phrase: '所有有外包装的商品', conditions: [{field:'scenario.has_outer_package',operator:'equals',expected:true}]},
  {phrase: '使用附签承载审核字段时', conditions: [{field:'scenario.uses_tag',operator:'equals',expected:true}]},
  {phrase: '申报独立销售的多件商品', conditions: [{field:'scenario.independent_sale',operator:'equals',expected:true}]},
  {phrase: '仅当 category 为“桌面灯”且 power_mode 为“可充电”时', conditions: [
    {field:'category',operator:'equals',expected:'桌面灯'},{field:'power_mode',operator:'equals',expected:'可充电'},
  ]},
  {phrase: 'declared_quantity 大于 1 时包装须有“内含物”清单', conditions: [
    {field:'declared_quantity',operator:'integerAbove',expected:1},
  ]},
];
const contextual: [RegExp, string[]][] = [
  [/正面|背面|开启面/, ['material_context.face_id']],
  [/实拍|设计稿|渲染/, ['material_context.source_type']],
  [/标准正视图/, ['material_context.is_standard_front_view']],
  [/双语版/, ['language_mode']],
  [/旧型号|old_model/, ['old_model']],
  [/圆标.*包装/, ['scenario.declared_mark_type']],
  [/声明“蓝版”/, ['scenario.declared_color_version', 'image_color_mode']],
  [/收纳状态拆卸/, ['scenario.can_disassemble_in_storage']],
  [/证明文件总页数/, ['expected_page_count']],
  [/开封切线/, ['opening_cut_lines']],
  [/撤回日/, ['withdrawal_date']],
  [/生产日期|生产后/, ['production_date']],
  [/练习盒/, ['scenario.is_practice_box', 'scenario.declared_color_version']],
];

export function validRequiredMetadata(value: unknown): value is string[] | undefined {
  return value === undefined || (Array.isArray(value) && value.every(field => typeof field === 'string' && field.trim().length > 0));
}

export function compileRulePlan(text: string, required: string[] = [], programs = false, dependencyMode: DependencyMode = programs?'bound':'legacy', parameterized = false, b001Punctuation = true): { plan: RulePlan; capabilities: Capability[] } {
  const clauses = text.match(/[^。；\n]+[。；]?/gu)?.map(clause => clause.trim()).filter(Boolean) ?? [text];
  const additional = programs ? [
    {phrase:'标为双语版的包装', conditions:[{field:'language_mode',operator:'equals' as const,expected:'双语'}]},
    {phrase:'申报使用“圆标”的包装', conditions:[{field:'scenario.declared_mark_type',operator:'equals' as const,expected:'圆标'}]},
    {phrase:'申报可在收纳状态拆卸的商品', conditions:[{field:'scenario.can_disassemble_in_storage',operator:'equals' as const,expected:true}]},
    {phrase:'所有练习盒都在正面展示空心圆', conditions:[{field:'scenario.is_practice_box',operator:'equals' as const,expected:true}]},
    {phrase:'其他练习盒须把型号放在外包装', conditions:[{field:'scenario.is_practice_box',operator:'equals' as const,expected:true}]},
  ] : [];
  const applicability = [...applicable,...additional].flatMap(({phrase,conditions}) => text.includes(phrase)
    ? conditions.map(condition => ({...condition, quote:phrase})) : []);
  if (parameterized) {
    const statement=/仅当\s*([a-z][a-z_.]*\s*为[“「"][^”」"]+[”」"](?:\s*且\s*[a-z][a-z_.]*\s*为[“「"][^”」"]+[”」"])+)\s*时/iu.exec(text);
    if (statement && !applicability.some(item=>item.quote===statement[0])) {
      for (const [,field,expected] of statement[1].matchAll(/([a-z][a-z_.]*)\s*为[“「"]([^”」"]+)[”」"]/giu)) {
        applicability.push({field,expected,operator:'equals',quote:statement[0]});
      }
    }
  }
  let capabilities: Capability[] = ['applicability', 'text_exact'];
  const specialized: [Capability, RegExp][] = [
    ['model_norm', /型号|model/], ['date_calendar', /日期|有效期|撤回日|自然日|截止日/],
    ['identifier_format', /格式|位数字|连字符|正整数|主机名/], ['unit_math', /阈值|倍|百分比|前缀|区间|单位|mm/],
    ['visual_matrix', /图|位置|标签|边界|正面|证明文件|载体/],
    ['carrier_threshold', /未定义“较小”/],
  ];
  if (dependencyMode!=='bound') for (const [id, pattern] of specialized) if (pattern.test(text)) capabilities.push(id);
  const observation = programs ? compileObservation(text,parameterized) : undefined;
  if (dependencyMode==='v16') {
    const check = compileVerification(text, true, true);
    const add = (...ids: Capability[]) => { for (const id of ids) if (!capabilities.includes(id)) capabilities.push(id); };
    const remove = (id: Capability) => { const index = capabilities.indexOf(id); if (index !== -1) capabilities.splice(index, 1); };
    if (check?.kind === 'weight_tolerance' || check?.kind === 'exact' && ['capacity','weights','height','fill'].includes(check.program))
      add('unit_math');
    if (check?.kind === 'exact' && check.program === 'dates') remove('visual_matrix');
    if (check?.kind === 'exact' && check.program === 'model_prefix') remove('unit_math');
    if (['numberCarrier','alternatives'].includes(observation?.test.operator ?? '') ||
        /包装最长边不小于 \d+ 毫米时/.test(text)) add('carrier_threshold');
    if (['circle','outline','color'].some(field => observation?.test.operands.includes(field))) add('visual_matrix');
    if (['firstPageNumber','packageNumber','outerNumber','tagNumber','expectedNumber'].some(field => observation?.test.operands.includes(field)))
      add('identifier_format');
  }
  const strategy = !programs ? undefined : text.includes('同一字段无遮挡的补充视图') ? 'supplement_identity' as const
    : text.includes('同一张具有可辨认边界的标签') ? 'label_boundaries' as const
    : text.includes('本规则及任务附件未定义“较小”') ? 'threshold_carrier' as const : undefined;
  if (dependencyMode==='bound') capabilities=boundCapabilities(text,observation,strategy,parameterized,b001Punctuation);
  return {
    capabilities,
    plan: {
      version: 1, source_quotes: clauses, ...(observation && {observation}), ...(strategy && {strategy}),
      metadata_fields: [...new Set([...required,
        ...Array.from(text.matchAll(/\b(?:declared|expected|required|package|old|power|language)_[a-z_]+\b/g), match => match[0]),
        ...applicability.map(condition => condition.field),
        ...(observation?.fields.flatMap(field=>field.metadata ? [field.metadata] : []) ?? []),
        ...contextual.flatMap(([pattern, fields]) => pattern.test(text) ? fields : [])])].sort(),
      applicability,
      evidence_requirements: clauses.filter(clause => /包装|本体|附签|证明|照片|原图|标签|说明/.test(clause)),
      normalization: capabilities.filter(capability => capability !== 'applicability'),
      priorities: clauses.filter(clause => /优先|不论|任一|同级|不得拼接|仍/.test(clause)),
      clarifications: clauses.filter(clause => /未定义|同级要求/.test(clause)).map(quote => ({quote, action:'clarify'})),
    },
  };
}

export function extractionFields(plan:RulePlan|undefined,quote:string,fields:unknown) {
  const program=plan?.observation;
  if (!program || !quote || !Array.isArray(fields) || (!quote.includes(program.source_quote) && !program.source_quote.includes(quote))) return;
  const names=new Set(program.fields.filter(field=>!field.metadata).map(field=>field.name));
  return fields.length>0 && fields.every(field=>typeof field==='string' && names.has(field))
    ? [...new Set(fields as string[])] : undefined;
}

export function capabilityDefinition(id:Capability, mode:DependencyMode='bound') {
  return (mode==='bound'?engine:baselineEngine)[id];
}

export function dependencyOrder(capabilities: readonly Capability[], mode:DependencyMode='bound') {
  const sorted = new Set<Capability>();
  const visit = (id: Capability) => {
    if (sorted.has(id)) return;
    for (const dependency of capabilityDefinition(id,mode).requires) visit(dependency);
    sorted.add(id);
  };
  for (const id of capabilities) visit(id);
  return [...sorted];
}
export function manifestFile(folder: string, name: string, value: unknown) {
  const contents = JSON.stringify(value, null, 2) + '\n';
  const digest = sha256(contents);
  return { path: folder + '/' + name + '-' + digest.slice(0, 24) + '.json', sha256: digest, contents };
}

export function evaluateApplicability(task: Task, plan: RulePlan): Verdict | undefined {
  const unknown: string[] = [];
  for (const condition of plan.applicability) {
    let value: unknown = task.metadata;
    for (const part of condition.field.split('.')) {
      value = value && typeof value === 'object' && Object.hasOwn(value, part) ? (value as Record<string, unknown>)[part] : undefined;
    }
    if (condition.operator === 'integerAbove' ? !Number.isSafeInteger(value) || Number(value) < 1
      : typeof condition.expected !== typeof value || typeof value === 'string' && !value.trim()) {
      unknown.push(condition.field);
      continue;
    }
    const actual = typeof value === 'string' ? value.normalize('NFKC').trim() : value;
    if (condition.operator === 'equals' ? actual !== condition.expected : Number(actual) <= Number(condition.expected)) {
      const field = fieldNames[condition.field] ?? '该项商品信息';
      const format = (input: unknown) => typeof input==='boolean' ? input ? '是' : '否' : String(input);
      const reason = condition.field==='scenario.has_outer_package' && condition.expected===true
        ? '本条适用于有外包装的商品。当前申报为没有外包装，因此本条无需审核。'
        : '本条要求'+field+(condition.operator==='equals'?'为「':'大于「')+format(condition.expected)+
          '」，当前填写的是「'+format(actual)+'」，因此本条无需审核。';
      return {label:'pass', applicability:'not_applicable', reason_code:'rule_not_applicable',reason,evidence:[]};
    }
  }
  if (unknown.length) return {label:'ambiguous', applicability:'unknown', reason_code:'applicability_unknown',
    reason:'缺少或无法使用的申报条件：' + unknown.map(key=>fieldNames[key] ?? '商品信息').join('、')+'。请补充后再审单。', evidence:[]};
}
