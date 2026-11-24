import { bboxOk, type Evidence, type Task, type Verdict } from './protocol.ts';
import { nativeBox } from './annotation-box.ts';

export type Verification =
  | { kind: 'primary_model' }
  | { kind: 'batch_date' }
  | { kind: 'weight_tolerance'; percent: string }
  | { kind: 'withdrawal' }
  | { kind: 'component_pairs' }
  | { kind: 'language_phrase' }
  | { kind: 'threshold_carrier' };

type Field = 'primary_model' | 'batch_code' | 'front_weight' | 'back_weight' | 'issued' | 'valid_from' | 'valid_until'
  | 'chinese_phrase' | 'english_phrase' | 'outer_model' | 'tag_model';
type Reading = { field: Field; state: 'readable' | 'missing' | 'unreadable'; value?: string; evidence: Evidence };
const fields: Record<Verification['kind'], readonly Field[]> = {
  primary_model: ['primary_model'], batch_date: ['batch_code'], weight_tolerance: ['front_weight', 'back_weight'],
  withdrawal: ['issued', 'valid_from', 'valid_until'],
  component_pairs: [],
  language_phrase: ['chinese_phrase', 'english_phrase'], threshold_carrier: ['outer_model', 'tag_model'],
};
const fieldNames: Record<Field, string> = { primary_model: '包装主型号（排除兼容型号）', batch_code: '包装批次号原始字符',
  front_weight: '包装正面标称重量（含单位）', back_weight: '包装背面标称重量（含单位）', issued: '证明文件签发日',
  valid_from: '有效起始日', valid_until: '有效截止日', chinese_phrase: '中文干燥提示原文', english_phrase: '英文干燥提示原文',
  outer_model: '外包装上的型号字段', tag_model: '附签上的型号字段' };

export function compileVerification(text: string, modern = true): Verification | undefined {
  if (text.includes('declared_model 必须与“主型号”字段匹配') && text.includes('“兼容型号”列表')) return { kind: 'primary_model' };
  if (text.includes('真实公历日期 YYYYMMDD、一个半角连字符、3 位数字流水号')) return { kind: 'batch_date' };
  const percent = /包装正面与背面标称重量换算为 g 后，相差不得超过较大值的 (\d+(?:\.\d+)?)%/.exec(text)?.[1];
  if (percent && text.includes('两个值均须大于零') && text.includes('允许')) return { kind: 'weight_tolerance', percent };
  if (text.includes('撤回日合法但早于签发日则判为 ambiguous')) return { kind: 'withdrawal' };
  if (text.includes('component_id 与型号配对须和申报清单逐项一致')) return { kind: 'component_pairs' };
  if (modern && text.includes('“保持干燥”') && text.includes('“Keep dry”') && text.includes('英文大小写按原文精确比较')) {
    return { kind: 'language_phrase' };
  }
}

export function verificationPrompt(verification: Verification, modern = false) {
  const location = modern ? '来源只填 image_index（附件序号，从 1 开始）。可定位时填 bbox_2d [左,上,右,下]，宽高各以 1000 为标度。' : '';
  if (verification.kind === 'component_pairs') return [
    '仅从证明文件提取实际存在的组件编号与型号配对。不要补写申报里的值。普通表按行读取。矩阵按图中图例和实际行列标题读取，黑点为存在，空白为不存在，斜纹为不可读。',
    `输出 JSON 对象，键 tables 为数组。每张表有 ${modern ? 'image_index' : 'material_id、page_index'}、complete、pairs、unreadable。complete 表示已看过完整表格范围。`,
    'pairs 是可确认存在的记录，每项为 component_id 和 model 字符串。unreadable 是存在不可读格或字段的组件编号数组，组件编号本身不可读用空字符串。可选 bbox 圈整表。',
    location, '只输出这些字段，不推导结论、不输出解释或 Markdown。',
  ].join('\n');
  return ['只提取图像中可核对的字段，规则判定由程序执行。',
    ...fields[verification.kind].map((field) => `${field} 表示${fieldNames[field]}`),
    `输出 JSON 对象 readings 数组，每个字段各一项。每项 keys 为 field、state、value、${modern ? 'image_index' : 'material_id、page_index，可选 bbox'}。`,
    '保留字段原样字符，日期不要替换或推算。state 为 readable、missing、unreadable。清楚完整的检查范围中不存在才标 missing，出现但看不清或载体身份无法确认标 unreadable。非 readable 时省略 value。未提交任何图片时输出空 readings。',
    ...(verification.kind === 'threshold_carrier' ? ['型号字段身份可确认即可，不要求读出具体型号。分别记录外包装与通过卡片/连接关系辨明的附签。同一附件是盒还是附签无法确认时填 unreadable。只在可见范围完整地排除某位置的字段时填 missing。'] : []),
    ...(verification.kind === 'language_phrase' ? ['如读到近似的英文提示，逐字保留大小写，不替换成规范文本。'] : []),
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

function isoDate(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  return date && dateParts(Number(date[1]), Number(date[2]), Number(date[3])) ? date[0] : undefined;
}

function decimal(text: string) {
  const value = /^([+-]?)(\d{1,18})(?:\.(\d{1,12}))?$/.exec(text);
  if (!value) return undefined;
  const fraction = value[3] ?? '';
  return { n: BigInt(`${value[1]}${value[2]}${fraction}`), d: 10n ** BigInt(fraction.length) };
}

function grams(raw: string) {
  const value = /^([+-]?\d{1,18}(?:\.\d{1,12})?)\s*(mg|kg|g|毫克|千克|克)$/i.exec(raw.normalize('NFKC').trim());
  const quantity = value && decimal(value[1]);
  if (!quantity) return undefined;
  const unit = value[2].toLowerCase();
  if (unit === 'kg' || unit === '千克') return { n: quantity.n * 1000n, d: quantity.d };
  if (unit === 'mg' || unit === '毫克') return { n: quantity.n, d: quantity.d * 1000n };
  return quantity;
}

function readings(value: object, type: Verification['kind'], task: Task) {
  const incoming = (value as { readings?: unknown }).readings;
  if (!Array.isArray(incoming) || incoming.length !== fields[type].length) return undefined;
  const parsed = new Map<Field, Reading>();
  for (const raw of incoming) {
    if (!raw || !fields[type].includes(raw.field) || parsed.has(raw.field) || !['readable', 'missing', 'unreadable'].includes(raw.state)) return undefined;
    if (raw.state === 'readable' && (typeof raw.value !== 'string' || !raw.value.trim() || raw.value.length > 128)) return undefined;
    if (!task.materials.some((material) => material.material_id === raw.material_id && material.page_index === raw.page_index)) return undefined;
    const field = raw.field as Field;
    const label = fieldNames[field];
    const fact = raw.state === 'readable' ? `可见${label}为 ${raw.value}` : raw.state === 'missing' ? `该视图的完整可读检查区域未见${label}` : `${label}无法确认`;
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
    expected.set(id, normalizeModel(model));
  }
  const seen = new Set<string>();
  const modelUnknown = new Set<string>();
  const evidence: Evidence[] = [];
  let complete = true;
  let mismatch = false;
  for (const table of tables) {
    if (!table || typeof table.complete !== 'boolean' || !Array.isArray(table.pairs) || !Array.isArray(table.unreadable)) return undefined;
    if (!task.materials.some((item) => item.material_id === table.material_id && item.page_index === table.page_index)) return undefined;
    complete &&= table.complete;
    const facts: string[] = [];
    for (const pair of table.pairs) {
      const id = token(pair?.component_id); const model = token(pair?.model);
      if (!id || !model) return undefined;
      seen.add(id);
      mismatch ||= expected.get(id) !== normalizeModel(model);
      facts.push(`${id} → ${model}`);
    }
    for (const item of table.unreadable) {
      if (typeof item !== 'string') return undefined;
      const id = token(item) ?? '';
      modelUnknown.add(id);
      facts.push(id ? `${id} 的配对不可读` : '有组件编号不可读');
    }
    evidence.push({ material_id: table.material_id, page_index: table.page_index,
      fact: facts.length ? `组件表：${facts.join('；')}` : '该证明页未读到组件型号配对。',
      rule_quote: rule, ...(bboxOk(table.bbox) ? { bbox: table.bbox } : {}) });
  }
  const absent = [...expected.keys()].filter((id) => !seen.has(id) && !modelUnknown.has(id));
  if (mismatch || (complete && !modelUnknown.has('') && absent.length)) {
    return { label: 'reject', applicability: 'applicable', reason_code: 'component_pair_mismatch',
      reason: '证明文件的组件编号与型号配对存在已确认的缺项、额外项或错配。', evidence };
  }
  if (!complete || modelUnknown.size) return { label: 'ambiguous', applicability: 'applicable',
    reason_code: 'component_pair_unreadable', reason: '部分组件配对无法从证明材料确认。', evidence };
  return { label: 'pass', applicability: 'applicable', reason_code: 'component_pairs_match', reason: '证明文件与申报的组件编号及型号逐项一致。', evidence };
}

export function verifyReadings(type: Verification, value: object, task: Task, rule: string): Verdict | undefined {
  if (type.kind === 'component_pairs') return verifyPairs(value, task, rule);
  const parsed = readings(value, type.kind, task);
  if (!parsed) return undefined;
  const conclude = (label: Verdict['label'], reason_code: string, reason: string, keys = fields[type.kind]): Verdict => ({ label, applicability: 'applicable',
    reason_code, reason, evidence: keys.map((key) => ({ ...parsed.get(key)!.evidence, rule_quote: rule })) });
  const raw = (field: Field) => parsed.get(field)?.value;

  if (type.kind === 'threshold_carrier') {
    const outer = parsed.get('outer_model')!.state;
    const tag = parsed.get('tag_model')!.state;
    if (outer === 'readable') return conclude('pass', 'outer_model_present', '外包装已有型号字段，符合可判定的位置要求。', ['outer_model']);
    if (outer === 'missing' && tag === 'missing') return conclude('reject', 'model_absent_all_carriers', '可核对的外包装和附签范围均无型号字段。');
    return conclude('ambiguous', 'carrier_or_threshold_unknown', '证据不足或结论依赖未定义的小盒阈值。');
  }

  if (type.kind === 'language_phrase') {
    const mode = task.metadata.language_mode;
    const required: [Field, string][] = mode === '双语' ? [['chinese_phrase', '保持干燥'], ['english_phrase', 'Keep dry']]
      : mode === '中文' ? [['chinese_phrase', '保持干燥']] : mode === '英文' ? [['english_phrase', 'Keep dry']] : [];
    if (!required.length) return undefined;
    const wrong = required.filter(([key, expected]) => parsed.get(key)!.state === 'missing' ||
      (parsed.get(key)!.state === 'readable' && raw(key)!.normalize('NFKC').trim() !== expected));
    if (wrong.length) return conclude('reject', 'required_phrase_mismatch', '可读检查范围中的提示语缺失或与指定文案不一致。', wrong.map(([key]) => key));
    const unknown = required.filter(([key]) => parsed.get(key)!.state === 'unreadable');
    if (unknown.length) return conclude('ambiguous', 'required_phrase_unreadable', '指定语言的提示语无法读取。', unknown.map(([key]) => key));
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

  const missing = [...parsed.values()].filter((item) => item.state === 'missing');
  if (missing.length) return conclude('reject', 'required_field_missing', '完整清晰的检查范围内未见必需字段。', missing.map((item) => item.field));
  const unreadable = [...parsed.values()].filter((item) => item.state === 'unreadable');
  if (unreadable.length) return conclude('ambiguous', 'required_field_unreadable', '必需字段或所在载体无法确认。', unreadable.map((item) => item.field));
  if (type.kind === 'primary_model') {
    const expected = task.metadata.declared_model;
    if (typeof expected !== 'string' || !normalizeModel(expected)) return conclude('ambiguous', 'declared_model_missing', '申报型号缺失。');
    const observed = raw('primary_model')!;
    const same = normalizeModel(observed) === normalizeModel(expected);
    return conclude(same ? 'pass' : 'reject', same ? 'primary_model_matched' : 'primary_model_mismatch',
      `包装主型号 ${observed} 和申报型号 ${expected} 归一化后${same ? '一致' : '不同'}。`);
  }
  if (type.kind === 'batch_date') {
    const observed = raw('batch_code')!;
    const match = /^(\d{4})(\d{2})(\d{2})-[0-9]{3}$/.exec(observed.trim());
    const valid = !!match && dateParts(Number(match[1]), Number(match[2]), Number(match[3]));
    return conclude(valid ? 'pass' : 'reject', valid ? 'batch_date_valid' : 'batch_date_invalid', `读到批次号 ${observed}，日期和批次格式${valid ? '均合法' : '至少一项不合法'}。`);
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
