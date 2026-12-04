import { bboxOk, type Evidence, type Task, type Verdict } from './protocol.ts';
import { nativeBox } from './annotation-box.ts';
import { fieldNames as materialNames } from './chat-materials.ts';

export type Verification =
  | { kind: 'primary_model' }
  | { kind: 'batch_date' }
  | { kind: 'weight_tolerance'; percent: string }
  | { kind: 'withdrawal' }
  | { kind: 'component_pairs' }
  | { kind: 'language_phrase' }
  | { kind: 'threshold_carrier' }
  | { kind: 'exact'; program: ExactProgram; parameters?: ExactParameters };

type ExactParameters = { phrase?:string; days?:number; cutoff?:string; before?:string; from?:string; prefix?:string; digits?:number };
export type Field = 'primary_model' | 'batch_code' | 'front_weight' | 'back_weight' | 'issued' | 'valid_from' | 'valid_until'
  | 'chinese_phrase' | 'english_phrase' | 'outer_model' | 'tag_model'
  | 'material_number' | 'count' | 'support_url' | 'start' | 'end' | 'zh_name' | 'en_name' | 'wording'
  | 'capacity' | 'net' | 'gross' | 'min_height' | 'max_height' | 'fill_a' | 'fill_b' | 'fill_c'
  | 'production' | 'document_version' | 'batch' | 'batch_min' | 'batch_max' | 'model';
type Reading = { field: Field; state: 'readable' | 'missing' | 'unreadable'; value?: string; evidence: Evidence };
const fields: Record<Verification['kind'], readonly Field[]> = {
  primary_model: ['primary_model'], batch_date: ['batch_code'], weight_tolerance: ['front_weight', 'back_weight'],
  withdrawal: ['issued', 'valid_from', 'valid_until'],
  component_pairs: [],
  language_phrase: ['chinese_phrase', 'english_phrase'], threshold_carrier: ['outer_model', 'tag_model'], exact: [],
};
const fieldNames: Record<Field, string> = { primary_model: '包装主型号（排除兼容型号）', batch_code: '包装批次号原始字符',
  front_weight: '包装正面标称重量（含单位）', back_weight: '包装背面标称重量（含单位）', issued: '证明文件签发日',
  valid_from: '有效起始日', valid_until: '有效截止日', chinese_phrase: '中文干燥提示原文', english_phrase: '英文干燥提示原文',
  outer_model: '外包装上的型号字段', tag_model: '附签上的型号字段',
  material_number: '材料编号原样值（排除档案号及页脚编号）', count: '包装件数（完整数字和单位）',
  support_url: '包装上印刷的支持地址', start: '完整起始日期', end: '完整截止日期', zh_name: '产品名称字段的值',
  en_name: 'Product Name 字段的值', wording: '从指定载体逐字抄录针对该条要求的实际可见文案',
  capacity: '包装容量（数字和单位）', net: '净重（数字和单位）', gross: '总重（数字和单位）',
  min_height: '可调高度最小值（数字和单位）', max_height: '可调高度最大值（数字和单位）',
  fill_a: '第一类填充物的百分比数值', fill_b: '第二类填充物的百分比数值', fill_c: '第三类填充物的百分比数值',
  production: '包装显示的生产日期', document_version: '证明文件版本（保留原始写法）',
  batch: '包装数字批次号（排除档案号或批次备注）', batch_min: '证明文件合法批次范围起点', batch_max: '证明文件合法批次范围终点',
  model: '包装目标型号原样值', };

const exactPrograms = {
  qlab: ['大写 QLAB- 后接恰好 6 位数字', ['material_number']],
  count: ['不带小数点的正整数，后接“件”', ['count']],
  url: ['须以 https:// 开头并具有非空主机名', ['support_url']],
  dates: ['须为合法日期且启用日不晚于截止日', ['start','end']],
  bilingual: ['“产品名称”和“Product Name”两个非空字段', ['zh_name','en_name']],
  six_chars: ['“仅供练习使用”六个汉字', ['wording']],
  warning: ['需要“请勿倒置”的包装', ['wording']],
  capacity: ['允许 1 L 等于 1000 mL 的换算', ['capacity']],
  weights: ['净重不大于总重', ['net','gross']],
  height: ['可调高度区间须包含 declared_height_cm', ['min_height','max_height']],
  fill: ['练习填充物百分比须均在 0 至 100 之间', ['fill_a','fill_b','fill_c']],
  elapsed: ['不晚于生产日加 30 个自然日', ['production']],
  validity: ['审核基准日期须位于闭区间内', ['start','end']],
  version: ['“版本”须与 required_document_version 完全一致', ['document_version']],
  batch_range: ['包装数字批次号须位于证明给出的数字闭区间内', ['batch','batch_min','batch_max']],
  power: ['包装须包含“充电前阅读说明”', ['wording']],
  model_prefix: ['早于 2026-01-01 时型号前缀要求 OLD-', ['model']],
} as const satisfies Record<string, readonly [string, readonly Field[]]>;
export type ExactProgram = keyof typeof exactPrograms;
export const requiredFields = (spec: Verification): readonly Field[] => spec.kind === 'exact' ? exactPrograms[spec.program][1] : fields[spec.kind];

function compileExactParameters(text: string): {program:ExactProgram;parameters:ExactParameters}|undefined {
  const quoted='[“「"]([^”」"\\n]+)[”」"]';
  const wording: [ExactProgram,RegExp][]=[
    ['six_chars',new RegExp('包装须完整出现\\s*'+quoted+'\\s*(?:[0-9一二三四五六七八九十]+个汉字|[，。；])','u')],
    ['warning',new RegExp('需要\\s*'+quoted+'\\s*的包装','u')],
    ['power',new RegExp('包装须包含\\s*'+quoted,'u')],
  ];
  for (const [program,pattern] of wording) {
    const match=pattern.exec(text);
    if (match) return {program,parameters:{phrase:match[1]}};
  }
  const elapsed=/审核基准日期须不早于生产日且不晚于生产日\s*(?:加|\+)\s*(\d{1,6})\s*个?自然日/u.exec(text);
  if (elapsed) return {program:'elapsed',parameters:{days:Number(elapsed[1])}};
  const prefix=/生产日期早于\s*(\d{4}-\d{2}-\d{2})\s*时型号前缀要求\s*([A-Za-z0-9-]+)\s*[，,]\s*当天及之后要求\s*([A-Za-z0-9-]+)/u.exec(text);
  if (prefix && isoDate(prefix[1])) return {program:'model_prefix',parameters:{cutoff:prefix[1],before:prefix[2],from:prefix[3]}};
  const id=/材料编号[”」"]?\s*须为大写\s*([A-Z][A-Z0-9]*-)\s*后接恰好\s*([1-9]\d?)\s*位(?:十进制)?数字/u.exec(text);
  if (id) return {program:'qlab',parameters:{prefix:id[1],digits:Number(id[2])}};
}

export function compileVerification(text: string, modern = true, advanced = false, parameterized = false): Verification | undefined {
  if (text.includes('declared_model 必须与“主型号”字段匹配') && text.includes('“兼容型号”列表')) return { kind: 'primary_model' };
  if (text.includes('真实公历日期 YYYYMMDD、一个半角连字符、3 位数字流水号')) return { kind: 'batch_date' };
  const percent = /包装正面与背面标称重量换算为 g 后，相差不得超过较大值的 (\d+(?:\.\d+)?)%/.exec(text)?.[1];
  if (percent && text.includes('两个值均须大于零') && text.includes('允许')) return { kind: 'weight_tolerance', percent };
  if (text.includes('撤回日合法但早于签发日则判为 ambiguous')) return { kind: 'withdrawal' };
  if (text.includes('component_id 与型号配对须和申报清单逐项一致')) return { kind: 'component_pairs' };
  if (modern && text.includes('“保持干燥”') && text.includes('“Keep dry”') && text.includes('英文大小写按原文精确比较')) {
    return { kind: 'language_phrase' };
  }
  if (advanced) {
    const dynamic=parameterized ? compileExactParameters(text) : undefined;
    if (dynamic) return {kind:'exact',...dynamic};
    const program = (Object.keys(exactPrograms) as ExactProgram[]).find(key => text.includes(exactPrograms[key][0]) &&
      (!parameterized || !['qlab','six_chars','warning','power','elapsed','model_prefix'].includes(key)));
    if (program) return {kind:'exact', program};
  }
}

export function verificationPrompt(verification: Verification, modern = false) {
  const location = modern ? '来源只填 image_index（附件序号，从 1 开始）。可定位时填 bbox_2d [左,上,右,下]，宽高各以 1000 为标度。' : '';
  if (verification.kind === 'component_pairs') return [
    '仅从证明文件提取实际存在的组件编号与型号配对。不要补写申报里的值。普通表按行读取。矩阵按图中图例和实际行列标题读取，黑点为存在，空白为不存在，斜纹为不可读。',
    `输出 JSON 对象，键 tables 为数组。每张表有 ${modern ? 'image_index' : 'material_id、page_index'}、complete、pairs、unreadable。complete 表示已看过完整表格范围。给表格和每个配对添加 bbox_2d，配对框只圈可见的一行或有记录的交叉格。`,
    'pairs 是可确认存在的记录，每项为 component_id 和 model 字符串。unreadable 是存在不可读格或字段的组件编号数组，组件编号本身不可读用空字符串。可选 bbox 圈整表。',
    location, '只输出这些字段，不推导结论、不输出解释或 Markdown。',
  ].join('\n');
  return ['只提取图像中可核对的字段，规则判定由程序执行。',
    ...requiredFields(verification).map((field) => `${field} 表示${fieldNames[field]}`),
    `输出 JSON 对象 readings 数组，每个字段各一项。每项 keys 为 field、state、value、${modern ? 'image_index' : 'material_id、page_index，可选 bbox'}。`,
    '保留字段原样字符，日期不要替换或推算。state 为 readable、missing、unreadable。清楚完整的检查范围中不存在才标 missing，出现但看不清或载体身份无法确认标 unreadable。非 readable 时省略 value。未提交任何图片时输出空 readings。',
    ...(verification.kind === 'threshold_carrier' ? ['型号字段身份可确认即可，不要求读出具体型号。分别记录外包装与通过卡片/连接关系辨明的附签。同一附件是盒还是附签无法确认时填 unreadable。只在可见范围完整地排除某位置的字段时填 missing。'] : []),
    ...(verification.kind === 'language_phrase' ? ['如读到近似的英文提示，逐字保留大小写，不替换成规范文本。'] : []),
    ...(verification.kind === 'exact' ? ['忽略档案号、运输记录、批次备注。不可读与明确缺失分别标记。多个有效来源有不同值时保留冲突，返回空 readings 交由后续复核。'] : []),
    location, '只输出读取结果，不要输出结论、解释、计算过程或 Markdown。',
  ].join('\n');
}

export function restoreSources(raw: object, type: Verification, task: Task) {
  const root = raw as { readings?: unknown; tables?: unknown };
  const key = type.kind === 'component_pairs' ? 'tables' : 'readings';
  const rows = Array.isArray(raw) ? raw : root[key];
  if (!Array.isArray(rows)) return raw;
  return { [key]: rows.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const material = Number.isInteger(item.image_index) ? task.materials[item.image_index - 1] : undefined;
    const box = nativeBox(item.bbox_2d);
    const field = item.field;
    const value = typeof item.value === 'string' && ['front_weight', 'back_weight'].includes(field)
      ? item.value.replace(/^\s*(?:标称重量|净重|重量)\s*[:：]\s*/, '') + (typeof item.unit === 'string' && /^[-+]?\d+(\.\d+)?$/.test(item.value.trim()) ? ' ' + item.unit : '')
      : item.value;
    return { ...item, value, ...(box ? { bbox: box } : {}), ...(material ? { material_id: material.material_id, page_index: material.page_index } : {}) };
  }) };
}

export function normalizeModel(value: string) {
  return value.normalize('NFKC').trim().replace(/[ -]/g, '').replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function dateParts(year: number, month: number, day: number) {
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

export function isoDate(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  return date && dateParts(Number(date[1]), Number(date[2]), Number(date[3])) ? date[0] : undefined;
}

export function decimal(text: string) {
  const value = /^([+-]?)(\d{1,18})(?:\.(\d{1,12}))?$/.exec(text);
  if (!value) return undefined;
  const fraction = value[3] ?? '';
  return { n: BigInt(`${value[1]}${value[2]}${fraction}`), d: 10n ** BigInt(fraction.length) };
}

export function parseQuantity(text: string, units: Record<string,bigint>) {
  const value = /^([+-]?\d{1,18}(?:\.\d{1,12})?)\s*([^\s\d]+)$/u.exec(text.normalize('NFKC').trim());
  const quantity = value && decimal(value[1]);
  const unit = value?.[2].toLowerCase();
  if (!quantity || !unit || !Object.hasOwn(units,unit)) return undefined;
  return {n:quantity.n*units[unit],d:quantity.d};
}

export function compareRational(a: {n:bigint;d:bigint}, b: {n:bigint;d:bigint}) {
  return a.n*b.d - b.n*a.d;
}

export function grams(raw: string) {
  const value = /^([+-]?\d{1,18}(?:\.\d{1,12})?)\s*(mg|kg|g|毫克|千克|克)$/i.exec(raw.normalize('NFKC').trim());
  const quantity = value && decimal(value[1]);
  if (!quantity) return undefined;
  const unit = value[2].toLowerCase();
  if (unit === 'kg' || unit === '千克') return { n: quantity.n * 1000n, d: quantity.d };
  if (unit === 'mg' || unit === '毫克') return { n: quantity.n, d: quantity.d * 1000n };
  return quantity;
}

function readings(value: object, spec: Verification, task: Task) {
  const required = requiredFields(spec);
  const incoming = (value as { readings?: unknown }).readings;
  if (!Array.isArray(incoming) || incoming.length !== required.length) return undefined;
  const parsed = new Map<Field, Reading>();
  for (const raw of incoming) {
    if (!raw || !required.includes(raw.field) || parsed.has(raw.field) || !['readable', 'missing', 'unreadable'].includes(raw.state)) return undefined;
    if (raw.state === 'readable' && (typeof raw.value !== 'string' || raw.value.length > 128)) return undefined;
    if (!task.materials.some((material) => material.material_id === raw.material_id && material.page_index === raw.page_index)) return undefined;
    const field = raw.field as Field;
    const label = fieldNames[field];
    const transcription = { primary_model: '主型号', issued: '签发日', valid_from: '有效起始日', valid_until: '有效截止日' }[field as 'primary_model' | 'issued' | 'valid_from' | 'valid_until'];
    const fact = raw.state === 'readable'
      ? (transcription ? `${transcription}：${raw.value}` : `可见${label}为 ${raw.value}`)
      : raw.state === 'missing'
        ? (field === 'outer_model' && bboxOk(raw.bbox) ? '框选的外包装正面范围内未显示型号字段。' : `该视图的完整可读检查区域未见${label}`)
        : `${label}无法确认`;
    const evidence: Evidence = { material_id: raw.material_id, page_index: raw.page_index, fact, ...(bboxOk(raw.bbox) ? { bbox: raw.bbox } : {}) };
    parsed.set(field, { field, state: raw.state, value: raw.state === 'readable' ? raw.value : undefined, evidence });
  }
  return parsed;
}

function verifyPairs(value: object, task: Task, rule: string): Verdict | undefined {
  const tables = (value as { tables?: unknown }).tables;
  const declarations = task.metadata.declared_components;
  if (!Array.isArray(tables) || !tables.length || !Array.isArray(declarations) || !declarations.length) return undefined;
  const expected = new Map<string, string>();
  const token = (raw: unknown) => typeof raw === 'string' && raw.trim() ? raw.normalize('NFKC').trim() : undefined;
  for (const entry of declarations) {
    const id = token(entry?.component_id); const model = token(entry?.model);
    if (!id || !model || expected.has(id)) return undefined;
    expected.set(id, model);
  }
  const seen = new Set<string>();
  const modelUnknown = new Set<string>();
  const evidence: Evidence[] = [];
  let complete = true;
  const mismatches: string[] = [];
  for (const table of tables) {
    if (!table || typeof table.complete !== 'boolean' || !Array.isArray(table.pairs) || !Array.isArray(table.unreadable)) return undefined;
    if (!task.materials.some((item) => item.material_id === table.material_id && item.page_index === table.page_index)) return undefined;
    complete &&= table.complete;
    const facts=new Map<string,number[]|undefined>();
    for (const pair of table.pairs) {
      const id = token(pair?.component_id); const model = token(pair?.model);
      if (!id || !model) return undefined;
      seen.add(id);
      const submitted = expected.get(id);
      if (!submitted || normalizeModel(submitted)!==normalizeModel(model)) {
        const where = '证明文件第 '+table.page_index+' 页';
        mismatches.push(submitted ? where+'的组件「'+id+'」写的是「'+model+'」，申报填写的是「'+submitted+'」。'
          : where+'出现组件「'+id+'」，申报中没有这一项。');
      }
      facts.set(`组件表中，${id} 对应 ${model}。`,nativeBox(pair.bbox_2d) ?? (bboxOk(pair.bbox)?pair.bbox:undefined));
    }
    for (const item of table.unreadable) {
      if (typeof item !== 'string') return undefined;
      const id = token(item) ?? '';
      modelUnknown.add(id);
      facts.set(id ? `组件表中，${id} 的配对状态无法读出。` : '组件表中有一处编号不可读。',undefined);
    }
    if (!facts.size) facts.set('该证明页未读到组件型号配对。',undefined);
    for (const [fact,box] of facts) {
      const bbox=box ?? (bboxOk(table.bbox)?table.bbox:undefined);
      evidence.push({material_id:table.material_id,page_index:table.page_index,fact,rule_quote:rule,...(bbox && {bbox})});
    }
  }
  const confirmedAbsent = complete && !modelUnknown.has('')
    ? [...expected.keys()].filter(id=>!seen.has(id) && !modelUnknown.has(id)) : [];
  if (mismatches.length || confirmedAbsent.length) {
    return { label: 'reject', applicability: 'applicable', reason_code: 'component_pair_mismatch',
      reason: mismatches.slice(0,3).join('') + (confirmedAbsent.length ? '证明文件缺少组件「'+confirmedAbsent.slice(0,3).join('、')+'」。' : '') +
        '请核对申报或换传对应的证明页。' +
        (modelUnknown.has('') ? '另有一行组件编号看不清，请补拍这一行，同时拍到编号和完整型号。' : ''), evidence };
  }
  if (!complete || modelUnknown.size) return { label: 'ambiguous', applicability: 'applicable',
    reason_code: 'component_pair_unreadable', reason: (modelUnknown.has('') || !modelUnknown.size ? '有组件的编号或型号未能确认。' :
      '看不清组件「'+[...modelUnknown].slice(0,3).join('、')+'」的型号。') + '请补拍对应行，同时拍到组件编号和完整型号。', evidence };
  return { label: 'pass', applicability: 'applicable', reason_code: 'component_pairs_match', reason: '证明文件与申报的组件编号及型号逐项一致。', evidence };
}

function checkExact(spec: Extract<Verification,{kind:'exact'}>, task: Task, rule: string, get: (field: Field) => string | undefined): Verdict['label'] | undefined {
  const {program,parameters}=spec;
  const keys = exactPrograms[program][1];
  const values = keys.map(get);
  if (values.some(value => value === undefined)) return;
  const [a,b,c] = values as string[];
  const catalog = task.metadata;
  const label = (condition: unknown) => condition ? 'pass' as const : 'reject' as const;
  const quantity = parseQuantity;
  const declared = (key: string) => typeof catalog[key] === 'number' && Number.isFinite(catalog[key]) ? decimal(String(catalog[key])) : undefined;
  const compare = compareRational;
  switch (program) {
    case 'qlab': {
      const prefix=parameters?.prefix ?? 'QLAB-';
      const suffix=a.slice(prefix.length);
      return label(a.startsWith(prefix) && /^\d+$/.test(suffix) && suffix.length===(parameters?.digits ?? 6));
    }
    case 'count': return label(/^[0-9]+\s*件$/.test(a) && BigInt(a.replace(/件$/, '').trim()) > 0n);
    case 'url': {
      try { return label(a.startsWith('https://') && !/\s/.test(a) && new URL(a).hostname); }
      catch { return 'reject'; }
    }
    case 'dates': return label(isoDate(a) && isoDate(b) && a <= b);
    case 'bilingual': return label(a && b);
    case 'six_chars': return label(a.replace(/\r?\n\s*/g, '').includes(parameters?.phrase ?? '仅供练习使用'));
    case 'warning': return label(a.includes(parameters?.phrase ?? '请勿倒置'));
    case 'power': return label(a.includes(parameters?.phrase ?? '充电前阅读说明'));
    case 'capacity': {
      const expected = declared('declared_capacity_ml');
      const observed = quantity(a, {ml:1n,'毫升':1n,l:1000n,'升':1000n});
      return expected ? label(observed && compare(observed,expected) === 0n) : 'ambiguous';
    }
    case 'weights': {
      const units = {g:1n,kg:1000n,'克':1n,'千克':1000n};
      const net = quantity(a,units);
      const gross = quantity(b,units);
      return label(net && gross && net.n > 0n && gross.n > 0n && compare(net,gross) <= 0n);
    }
    case 'height': {
      const expected = declared('declared_height_cm');
      const units = {cm:10n,mm:1n,'厘米':10n,'毫米':1n};
      const unit=b.match(/(mm|cm|毫米|厘米)$/i)?.[0];
      const min = quantity(unit && /^[+-]?\d+(?:\.\d+)?$/.test(a) ? a+unit:a,units);
      const max = quantity(b,units);
      const height = expected && { n:expected.n * 10n, d:expected.d };
      return height ? label(min && max && compare(min,height) <= 0n && compare(max,height) >= 0n) : 'ambiguous';
    }
    case 'fill': {
      const parts = [a,b,c].map(value => decimal(value.replace(/%$/, '').trim()));
      if (parts.some(part => !part || part.n < 0n || part.n > 100n * part.d)) return 'reject';
      const numbers = parts as NonNullable<ReturnType<typeof decimal>>[];
      const denominator = numbers.reduce((product, item) => product * item.d, 1n);
      return label(numbers.reduce((sum,item) => sum + item.n * (denominator / item.d), 0n) === 100n * denominator);
    }
    case 'elapsed': {
      const review = isoDate(task.review_date);
      if (!review) return 'ambiguous';
      if (!isoDate(a)) return 'reject';
      const days = (Date.parse(review) - Date.parse(a)) / 86400000;
      return label(days >= 0 && days <= (parameters?.days ?? 30));
    }
    case 'validity': {
      const review = isoDate(task.review_date);
      return review ? label(isoDate(a) && isoDate(b) && a <= review && review <= b) : 'ambiguous';
    }
    case 'version': {
      const expected = catalog.required_document_version;
      return typeof expected === 'string' && expected.trim() ? label(a === expected.normalize('NFKC').trim()) : 'ambiguous';
    }
    case 'batch_range':
      return label(/^\d+$/.test(a) && /^\d+$/.test(b) && /^\d+$/.test(c) && BigInt(b) <= BigInt(a) && BigInt(a) <= BigInt(c));
    case 'model_prefix': {
      const cutoff = /早于 (\d{4}-\d{2}-\d{2}) 时型号前缀要求 ([A-Z]+-)，当天及之后要求 ([A-Z]+-)/.exec(rule);
      const date = isoDate(catalog.production_date);
      const limit=parameters?.cutoff ?? cutoff?.[1], before=parameters?.before ?? cutoff?.[2], from=parameters?.from ?? cutoff?.[3];
      return limit && date && before && from ? label(a.startsWith(date < limit ? before : from)) : 'ambiguous';
    }
  }
}

export function verifyReadings(type: Verification, value: object, task: Task, rule: string): Verdict | undefined {
  if (type.kind === 'component_pairs') return verifyPairs(value, task, rule);
  const parsed = readings(value, type, task);
  if (!parsed) return undefined;
  const conclude = (label: Verdict['label'], reason_code: string, reason: string, keys = requiredFields(type)): Verdict => ({ label, applicability: 'applicable',
    reason_code, reason, evidence: keys.map((key) => ({ ...parsed.get(key)!.evidence, rule_quote: rule })) });
  const raw = (field: Field) => parsed.get(field)?.value;

  if (type.kind === 'threshold_carrier') {
    const outer = parsed.get('outer_model')!.state;
    const tag = parsed.get('tag_model')!.state;
    if (outer === 'readable') return conclude('pass', 'outer_model_present', '外包装已有型号字段，符合可判定的位置要求。', ['outer_model']);
    if (outer === 'missing' && tag === 'missing') return conclude('reject', 'model_absent_all_carriers', '可核对的外包装和附签范围均无型号字段。');
    return conclude('ambiguous', 'carrier_or_threshold_unknown', '外包装和附签的型号位置仍无法确定是否合规。请核对外包装上的型号；如只印在附签上，还需确认规则允许的包装尺寸。');
  }

  if (type.kind === 'language_phrase') {
    const mode = task.metadata.language_mode;
    const required: [Field, string][] = mode === '双语' ? [['chinese_phrase', '保持干燥'], ['english_phrase', 'Keep dry']]
      : mode === '中文' ? [['chinese_phrase', '保持干燥']] : mode === '英文' ? [['english_phrase', 'Keep dry']] : [];
    if (!required.length) return undefined;
    const wrong = required.filter(([key, expected]) => parsed.get(key)!.state === 'missing' ||
      (parsed.get(key)!.state === 'readable' && raw(key)!.normalize('NFKC').trim() !== expected));
    if (wrong.length) return conclude('reject', 'required_phrase_mismatch', wrong.map(([key,expected])=> {
      const actual = raw(key);
      return (actual ? '材料写的是「'+actual+'」。' : '材料上未找到该提示语。') + '本条要求「'+expected+'」。';
    }).join('')+'请按要求修改后补交照片。', wrong.map(([key]) => key));
    const unknown = required.filter(([key]) => parsed.get(key)!.state === 'unreadable');
    if (unknown.length) return conclude('ambiguous', 'required_phrase_unreadable', unknown.map(([key])=>{
      const source=parsed.get(key)!.evidence;
      const role=task.materials.find(item=>item.material_id===source.material_id && item.page_index===source.page_index)?.role;
      return (materialNames[role ?? ''] ?? '材料')+'第 '+source.page_index+' 页的'+(key==='chinese_phrase'?'中文':'英文')+'提示语看不清。';
    }).join('')+'请补拍整行文字，避开反光。', unknown.map(([key]) => key));
    return conclude('pass', 'required_phrase_exact', '指定语言的提示语逐字匹配。', required.map(([key]) => key));
  }

  if (type.kind === 'withdrawal') {
    const withdrawal = isoDate(task.metadata.withdrawal_date);
    const review = isoDate(task.review_date);
    const issued = isoDate(raw('issued'));
    if (!withdrawal || !review || !issued) return conclude('ambiguous', 'withdrawal_prerequisite_unknown', '撤回日、审核基准日或签发日无法确认。', ['issued']);
    if (withdrawal < issued) return conclude('ambiguous', 'withdrawal_before_issue', `撤回日 ${withdrawal} 早于签发日 ${issued}。`, ['issued']);
    if (review >= withdrawal) return conclude('reject', 'certificate_withdrawn', `审核基准日 ${review} 已达撤回日 ${withdrawal}。`, ['issued']);
    const from = isoDate(raw('valid_from'));
    const until = isoDate(raw('valid_until'));
    if ([from, until].some((item, index) => !item && parsed.get((['valid_from', 'valid_until'] as const)[index])!.state !== 'unreadable')) {
      return conclude('reject', 'invalid_validity_period', '有效期字段缺失或日期非法。');
    }
    if (!from || !until) return conclude('ambiguous', 'validity_period_unreadable', '撤回日前的有效期无法确认。');
    const valid = from <= until && from <= review && review <= until;
    return conclude(valid ? 'pass' : 'reject', valid ? 'validity_period_ok' : 'invalid_validity_period', `审核基准日 ${review}${valid ? '位于' : '不在合法的'}有效期间 ${from} 至 ${until}。`);
  }

  if (type.kind === 'exact') {
    const result = checkExact(type, task, rule, field => {
      const value = raw(field);
      return value?.normalize('NFKC').trim();
    });
    if (result === 'reject') {
      const values = requiredFields(type).map(field => fieldNames[field].split('（')[0] + '「' + (raw(field) ?? '未读到') + '」');
      return conclude('reject','verified_rule_mismatch',values.join('、') + '。请对照本项要求核对原页：' + (type.parameters ? rule : exactPrograms[type.program][0]));
    }
    if (result === 'ambiguous') {
      const conditions: Partial<Record<ExactProgram,string>> = {capacity:'申报容量（毫升）',height:'申报高度（厘米）',
        version:'要求的证明文件版本',model_prefix:'生产日期和对应的型号前缀',validity:'审核日期',elapsed:'审核日期'};
      return conclude('ambiguous','declared_condition_unknown','请核对并补充'+(conditions[type.program] ?? '本项要求的申报信息')+'，再重新审核。');
    }
  }
  const missing = [...parsed.values()].filter((item) => item.state === 'missing');
  if (missing.length) return conclude('reject', 'required_field_missing', '请补交能看到'+missing.map(item=>fieldNames[item.field].split('（')[0]).join('、')+'的完整原页。', missing.map((item) => item.field));
  const unreadable = [...parsed.values()].filter((item) => item.state === 'unreadable');
  if (unreadable.length) return conclude('ambiguous', 'required_field_unreadable', '请重新拍清'+unreadable.map(item=>fieldNames[item.field].split('（')[0]).join('、')+'所在的位置。', unreadable.map((item) => item.field));
  if (type.kind === 'primary_model') {
    const expected = task.metadata.declared_model;
    if (typeof expected !== 'string' || !normalizeModel(expected)) return conclude('ambiguous', 'declared_model_missing', '申报型号缺失。');
    const observed = raw('primary_model')!;
    const same = normalizeModel(observed) === normalizeModel(expected);
    return conclude(same ? 'pass' : 'reject', same ? 'primary_model_matched' : 'primary_model_mismatch',
      same ? '包装型号与申报型号一致。' : '包装型号是「'+observed+'」，申报型号是「'+expected+'」。请核对后修改申报，或换传这件商品的包装照片。');
  }
  if (type.kind === 'batch_date') {
    const observed = raw('batch_code')!;
    const match = /^(\d{4})(\d{2})(\d{2})-[0-9]{3}$/.exec(observed.trim());
    const valid = !!match && dateParts(Number(match[1]), Number(match[2]), Number(match[3]));
    const reason = valid ? '批次号「'+observed+'」符合要求。' : match ? '批次号中的日期「'+match.slice(1,4).join('')+'」不存在，请核对原标签。' : '批次号读到「'+observed+'」。请核对原标签是否为 8 位日期、一个短横线和 3 位序号。';
    return conclude(valid ? 'pass' : 'reject', valid ? 'batch_date_valid' : 'batch_date_invalid', reason);
  }
  if (type.kind === 'exact') {
    const valid = checkExact(type, task, rule, field => raw(field)?.normalize('NFKC').trim());
    if (!valid) return undefined;
    return conclude(valid, valid === 'pass' ? 'verified_fields_match' : 'declared_condition_unknown',
      valid === 'pass' ? '材料所示字段逐项符合规则原文。' : '申报中的必要字段无法确认。');
  }
  const front = grams(raw('front_weight')!);
  const back = grams(raw('back_weight')!);
  const threshold = decimal(type.percent)!;
  if (!front || !back) return conclude('reject', 'weight_format_invalid', '标称重量无法按规则明确换算为克。');
  if (front.n <= 0n || back.n <= 0n) return conclude('reject', 'weight_not_positive', '两面的标称重量未同时大于零。');
  const a = front.n * back.d;
  const b = back.n * front.d;
  const max = a > b ? a : b;
  const diff = a > b ? a - b : b - a;
  const pass = diff * threshold.d * 100n <= max * threshold.n;
  return conclude(pass ? 'pass' : 'reject', pass ? 'weight_within_tolerance' : 'weight_exceeds_tolerance',
    `正面 ${raw('front_weight')}、背面 ${raw('back_weight')} 换算后，差值${pass ? '未超过' : '超过'}较大值的 ${type.percent}%。`);
}

export function reviewGuidance(text: string, structured = false) {
  if (text.includes('先检查第 5 项定义的冲突')) return [
    '分别检查包装和证明。第5项冲突仅指同一包装内多张有效标签编号不同，或多份未作废的同号证明期限不同。单张包装标签和单份证明编号不同是跨材料比对失败，按驳回处理。',
    '使用本规则原文中的尺寸阈值。细线连接的小卡是附签；能看到连接也不代表标签印制或粘贴于包装。具体值被遮挡不可读与完整清晰范围内没显示该字段分开处理。',
  ];
  if (text.includes('同一张具有可辨认边界的标签')) return [
    '先定位两个字段所属的完整物理标签边界。白色背景或同一画面不能证明同一张标签。边界被遮住而不能判同一或不同，保留不确定。',
    ...(structured ? ['先检查四边及两个字段之间有无遮挡。若清晰完整的目标标签内只有一项，按字段缺失驳回。若两项都可读但边线或中间分界因遮挡不可确认，判不确定。不得将图片边缘、浅色底或遮挡块边缘当作标签边线。'] : []),
  ];
  if (text.includes('同一字段无遮挡的补充视图')) return [
    '核对补图展示的目标字段与主图可见的业务锚点。业务编号一致可支持同一字段，随机档案号不参与判断。可用补图能补足主图遮挡。',
    ...(structured ? ['分别读取主图和补图两处可见业务编号并作同字段比较。主图被挡住的型号没有可比较值。两图可见材料编号相同、补图揭示目标字符且没有相反业务证据时，补图可采信。明确没有合格补图才驳回，无法确认身份时按原文判不确定。'] : []),
  ];
  if (text.includes('component_id 与型号配对')) return ['逐项检查组件编号与型号配对。斜纹遮挡属于不可读，不能当作缺失或断言不匹配。矩阵先读取实际行列标题和图例，空白和斜纹分开。可确认的错配优先于其他单项未知。'];
  return [];
}
