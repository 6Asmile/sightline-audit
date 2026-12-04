import { nativeBox } from './annotation-box.ts';
import { bboxOk, type Evidence, type Task, type Verdict } from './protocol.ts';

type Input = string | number | boolean | string[] | number[];
type Field = { name: string; description: string; metadata?: string };
type Test =
  | { operator: 'equals' | 'models' | 'modelSet' | 'pages' | 'unique' | 'leftOf' | 'heightRatio' | 'upperHalf' | 'alternatives' | 'conflict' | 'numberCarrier' | 'textPair' | 'samePair' | 'threeNumbers' | 'cutLine' | 'ordered' | 'containsAll' | 'covered' | 'conditionalShape'; operands: string[]; parameter?: number | string | string[] };
export type ObservationPlan = { source_quote: string; fields: Field[]; test: Test };
const declaredOperators = {equals:[1,2],models:[2],modelSet:[2],pages:[2],unique:[1],leftOf:[2],heightRatio:[2],
  upperHalf:[2],alternatives:[2],ordered:[1],covered:[1,2],containsAll:[1,2,3,4]} as const;

export function validDeclaredObservation(value:unknown, source:string): value is ObservationPlan {
  if (!value || typeof value!=='object' || Array.isArray(value)) return false;
  const {source_quote,fields,test}=value as ObservationPlan;
  if (typeof source_quote!=='string' || source_quote.trim().length<6 || !source.includes(source_quote) ||
      !Array.isArray(fields) || !fields.length || fields.length>4 || !test || typeof test!=='object' ||
      !Object.hasOwn(declaredOperators,test.operator) || !Array.isArray(test.operands) ||
      !(declaredOperators[test.operator as keyof typeof declaredOperators] as readonly number[]).includes(fields.length)) return false;
  if (!fields.every(field=>field && typeof field.name==='string' && /^[A-Za-z][\w]{0,63}$/.test(field.name) &&
      typeof field.description==='string' && field.description.trim() && field.description.length<=500 &&
      (field.metadata===undefined || typeof field.metadata==='string' && /^[A-Za-z][\w]*(\.[A-Za-z][\w]*)*$/u.test(field.metadata))) ||
      !fields.some(field=>!field.metadata) || new Set(fields.map(field=>field.name)).size!==fields.length ||
      test.operands.length!==fields.length || !fields.every((field,i)=>test.operands[i]===field.name)) return false;
  const p=test.parameter;
  if (test.operator==='equals') return fields.length===1 ? Number.isSafeInteger(p) : p===undefined;
  if (test.operator==='heightRatio') return typeof p==='number' && Number.isFinite(p) && p>0;
  if (test.operator==='modelSet') return p===undefined || p==='includes';
  if (test.operator==='ordered' || test.operator==='containsAll' || test.operator==='covered' && fields.length===1) {
    return Array.isArray(p) && p.length<=100 && p.every(item=>typeof item==='string' && item.length<=500) &&
      (test.operator!=='containsAll' || p.length===fields.length);
  }
  return p===undefined;
}
type Spec = [string, Test['operator'], string[], (number | string | string[])?];
const meta: Record<string, string> = {
  requestedFaces:'required_faces', expectedPages:'expected_page_count', model:'declared_model', declaredModels:'declared_component_models',
  outerSize:'package_longest_edge_mm', expectedNumber:'declared_material_number', oldModel:'old_model',
  colorVersion:'scenario.declared_color_version', cutLines:'opening_cut_lines',
};

const captions: Record<string,string> = {
  edges:'包装主面是否清楚看到四条完整边界。完整为 true，确定裁掉为 false，遮挡看不清为 null。',
  faces:'所有可确认的实拍检查面 ID 数组，只统计已知来源为实拍的图。使用任务对应的 face_id。若整套材料检查范围有未知项，填写 null。',
  printedPages:'可见印刷页码的整数数组。不使用源文件页索引。某页不可读时填 null。',
  attached:'是否在同一画面看清附签、连接件与相连的商品或包装三者。',
  sources:'按任务 material_context 中明确给出的 source_type 列表。可用实拍中的目标字段才计入 photo。未知则填 null。',
  packageModel:'包装上型号的完整文字，保留空格、字符和连字符。',
  packageModels:'包装明确列出的全套组件型号数组。表格不完整填 null。',
  serials:'每个独立销售商品的序列号数组。完整可见商品确实缺号用空字符串，读不清填 null。',
  replacementFrom:'证明文件明确替代关系的原型号。未见一对一关系时为空字符串。',
  replacementTo:'该替代关系的目标型号。只同页列出的无对应型号不填。',
  frontModel:'指定包装正面是否出现主型号。未提交或不可辨认填 null，确认完整正面没有主型号填 false。',
  bodySerial:'商品本体是否有直接标记或固定的序列号。可自由拿掉的说明纸不算。',
  outerNumber:'材料编号是否在外包装上清楚可见。',
  tagNumber:'材料编号是否在固定附签上清楚可见并可以确认连接关系。',
  modelBounds:'可读型号文字的原图边界 [左,上,右,下]，0 至 1。必须与切线提供的来源页一致。',
  numberBounds:'可读材料编号文字的原图边界 [左,上,右,下]，0 至 1。必须与切线提供的来源页一致。',
  faceBounds:'标准正视图展示面的边界 [左,上,右,下]，0 至 1。非标准、透视或遮挡时填 null。',
  symbolBounds:'练习标志的完整边界 [左,上,右,下]，0 至 1。遮挡时填 null。',
  typeHeight:'同一标准正视图中同组型号字符高度，归一化为 0 至 1，无法准确测量填 null。',
  circle:'指定范围内是否有一个闭合、空心且内部没有文字的圆标。',
  outline:'三角形边框是否闭合，只报告形状观察。',
  internalDots:'数闭合三角边框内肉眼可见的实心点。内部完整清晰而为空白时填数字 0。只有实际遮挡、裁切或模糊才填 null。不要推测不可见或与背景同色的点。',
  allDots:'数同一图形组内外的全部可见实心点。完整可见且没有点时填 0。点在边框外不算内部点。',
  circleX:'指定包装正视图内圆标中心的归一化横坐标。',
  squareX:'同一指定包装正视图内方标中心的归一化横坐标。',
  color:'看清标识区圆点的实际颜色，统一为蓝色或黄色等常用颜色词。黑白或遮挡填 null。',
  stars:'正面未作废的实心星形数量。正面范围不完整填 null。',
  indoor:'包装是否清楚写有“仅供室内使用”。',
  outdoor:'同一包装是否清楚写有“适合室外长期放置”。',
  steps:'逐行按图中阅读顺序抄下步骤编号和文字，保留重复编号或额外步骤。',
  instructions:'逐行抄下与收纳和使用拆卸条件有关的实际文案。',
  firstPageNumber:'证明文件首页中的材料编号，不使用页脚、文件名或二维码读数。',
  coveredModels:'证明文件真实、逐项列出的全量覆盖型号。保留通配符或“全部型号”原文。',
  voidMark:'存在清晰的“作废”标记填 true。整个标记范围完整清晰且无作废填 false；模糊填 null。',
  packageNumber:'包装实际显示的材料编号。',
  certificateSpec:'证明文件中明确关联申报型号的规格原文。',
  packageSpec:'包装中该型号的规格原文。',
  annexModel:'证明附图中的完整型号。',
  annexNumber:'证明附图中的材料编号。',
  documentNumbers:'各份未作废文件的材料编号数组，需与对应联系方同序。作废文件不纳入。',
  contacts:'与材料编号同序的未作废文件联系方名称数组。',
  contents:'包装上是否清楚显示内含物清单。',
  hollowFront:'练习盒正面是否出现空心圆标。',
};
const specs: Spec[] = [
  ['包装主面四个边界的实拍图','equals',['edges'],1],
  ['列出的每个包装检查面都须提交实拍图','covered',['faces','requestedFaces']],
  ['须提交第 1 至 N 页且每页页码可核对','pages',['printedPages','expectedPages']],
  ['同时显示附签、连接件和相连的商品或包装','equals',['attached'],1],
  ['批次号和序列号只能由实拍图','covered',['sources'],['photo']],
  ['包装中标为“型号”的字段须与 declared_model','models',['packageModel','model']],
  ['组件型号集合须等于 declared_component_models','modelSet',['packageModels','declaredModels']],
  ['每件须有可读序列号且各序列号互不相同','unique',['serials']],
  ['须明确写出 old_model 到 declared_model 的一对一替代关系','samePair',['replacementFrom','replacementTo','oldModel','model']],
  ['不接受字母 O 或 I 替代','models',['packageModel','model']],
  ['主型号标签应位于任务指定的包装正面','equals',['frontModel'],1],
  ['序列号应直接标记或固定在商品本体上','equals',['bodySerial'],1],
  ['小于 80 时，材料编号可位于固定附签','numberCarrier',['outerSize','outerNumber','tagNumber'],80],
  ['两字段都不得被任务标明的开封切线穿过','cutLine',['modelBounds','numberBounds','cutLines']],
  ['练习标志的中心点须位于展示面上半区','upperHalf',['faceBounds','symbolBounds']],
  ['须展示一个闭合空心圆，圆内不得有文字','equals',['circle'],1],
  ['“三角点标”由闭合三角形边框与框内一个实心点组成','containsAll',['outline','internalDots','allDots'],['1','1','1']],
  ['圆标中心位于方标中心左侧','leftOf',['circleX','squareX']],
  ['声明“蓝版”的包装标识区须包含蓝色圆点','textPair',['colorVersion','color'],['蓝版','蓝色','黄版','黄色']],
  ['恰好出现三个未作废的实心星形标志','equals',['stars'],3],
  ['练习标志高度须不小于同组型号文字字符高度的 1.5 倍','heightRatio',['symbolBounds','typeHeight'],1.5],
  ['不得同时出现“适合室外长期放置”','conflict',['indoor','outdoor'],0],
  ['须按顺序标明“1 连接底座”“2 固定主体”“3 检查连接”','ordered',['steps'],['1 连接底座','2 固定主体','3 检查连接']],
  ['须同时给出“使用时不可拆卸”和“收纳时可拆卸”','covered',['instructions'],['使用时不可拆卸','收纳时可拆卸']],
  ['证明文件首页须有非空“材料编号”字段','covered',['firstPageNumber'],[]],
  ['“覆盖型号”须逐项列出完整型号并包含 declared_model','modelSet',['coveredModels','model'],'includes'],
  ['出现清晰“作废”标记时，不论有效期','equals',['voidMark'],0],
  ['包装、证明首页和商品申报的材料编号须三方一致','threeNumbers',['packageNumber','firstPageNumber','expectedNumber']],
  ['declared_model 对应规格须等于包装规格','equals',['certificateSpec','packageSpec']],
  ['同时与证明附图中的可见字段匹配','samePair',['packageModel','packageNumber','annexModel','annexNumber'],'identifier'],
  ['如果联系方名称不同，应判为 ambiguous','conflict',['documentNumbers','contacts'],1],
  ['包装须有“内含物”清单','equals',['contents'],1],
  ['或“固定附签上可见且连接关系明确”两种方案','alternatives',['outerNumber','tagNumber']],
  ['蓝色练习盒正面不得出现空心圆','conditionalShape',['colorVersion','hollowFront'],'蓝版'],
];
export function compileObservation(source: string, parameterized = false): ObservationPlan | undefined {
  const threshold=/package_longest_edge_mm\s*小于\s*(\d+(?:\.\d+)?)\s*(?:毫米|mm)?\s*时[，,]\s*材料编号可位于固定附签[；;]\s*大于或等于\s*(\d+(?:\.\d+)?)\s*(?:毫米|mm)?\s*时须在外包装/u.exec(source);
  const ratio=/练习标志高度须不小于同组型号文字字符高度的\s*(\d+(?:\.\d+)?)\s*倍/u.exec(source);
  const conflict=/同一包装若出现[“「"]([^”」"]+)[”」"][，,]\s*不得同时出现[“「"]([^”」"]+)[”」"]/u.exec(source);
  const spec:Spec|undefined =
    parameterized && threshold && Number(threshold[1])===Number(threshold[2]) ? [threshold[0],'numberCarrier',['outerSize','outerNumber','tagNumber'],Number(threshold[1])] :
    parameterized && ratio ? [ratio[0],'heightRatio',['symbolBounds','modelBounds'],Number(ratio[1])] :
    parameterized && conflict ? [conflict[0],'conflict',['indoor','outdoor'],[conflict[1],conflict[2]]] :
    specs.find(([quote,operator,operands])=>source.includes(quote) && (!parameterized ||
      !['heightRatio','numberCarrier'].includes(operator) && !(operator==='conflict' && operands.includes('indoor'))));
  if (!spec) return;
  const [source_quote,operator,operands,parameter] = spec;
  const descriptions = parameterized && operator==='conflict' && conflict ? {indoor:'包装上清楚可见 '+conflict[1],outdoor:'同一包装清楚可见 '+conflict[2]} : {};
  return { source_quote, fields: operands.map(name => ({ name, description: (descriptions as Record<string,string>)[name] ?? captions[name] ?? name, ...(meta[name] && {metadata:meta[name]}) })),
    test: {operator,operands,...(parameter !== undefined && {parameter})} };
}

const runtimeGuidance: Record<string,string> = {
  edges:'沿包装主面逐一追踪上、右、下、左四条边。如果某条线走出照片边界，实际主面的边已经被裁掉，填 false。不要把照片边缘、文字框、证件表格或背景线充作包装边。证据框贴近裁断处或四边。',
  outerNumber:'只看材料编号是不是实印、实贴在外包装面。照片中若可见编号在连接件另一端的独立签卡，与外包装不在同一个物理表面，即使同框也不计入 outerNumber。',
  tagNumber:'只有实际写明材料编号的独立签卡连在外包装或商品上才算 true。看清独立签卡的整个边缘且没有连接件时填 false。',
  attached:'只有同时看到附签、连接件和相连载体才填 true。整张附签独立可见且无连接件或载体时填 false。定位附签及连接件原本应出现的位置。',
  firstPageNumber:'首页字段区完整清楚但没有材料编号时，value 用空字符串并框出字段区。页脚流水号不能算正文编号。首页未提供或字段区模糊时才用 null。',
  typeHeight:'可用 1 至 1000 标度的整数报告字符高度：观察单个同组型号字符的字形外沿，取下边减上边。不要用行距或整个标签高度。',
  symbolBounds:'可用 0 至 1000 的整数坐标。标志很小但边缘清楚也要给坐标，不能因为尺寸不达标就填空。',
};

export function observationPrompt(plan: ObservationPlan) {
  return [
    '逐项记录可观察事实。你只读图，不给审核结论，不从申报值抄成图片读数。只用图中明确可见的数据。',
    ...plan.fields.filter(item=>!item.metadata).map(item => item.name+'：'+item.description),
    ...plan.fields.flatMap(item=>runtimeGuidance[item.name] ? [runtimeGuidance[item.name]] : []),
    '返回 JSON 对象，唯一键 observations。每项包含 field（上面的名称）、value（规定类型；看不清为 null）、evidence（源页数组）。数组条目为 image_index（从 1 开始）、fact（该图的一个直接事实）、bbox_2d（可选，左上右下，0..1000）。',
    '对布尔项，清楚看见反例时填 false，并框出反例。检查完整、清晰的指定区域后确认目标缺失时也填 false，框出已检查的区域；只有区域遮挡、模糊或缺页而无法判断时填 null。对明确检查完毕的清单字段，缺失用空数组，数值字段看不清用 null。',
    '不把对比结果、申报数据、跨页推导或同一物体的另一面写成该页的事实。每项可定位的事实都给出 bbox_2d，包括反例、留白、裁边和遮挡。需要说明两个位置时分别引证。',
  ].join('\n');
}

const normalize = (value: string) => value.normalize('NFKC').trim();
const model = (value: string) => normalize(value).replace(/[ -]/g, '').toLowerCase();
const asText = (value: unknown) => typeof value === 'string' ? normalize(value) : undefined;
const numbers = (value: unknown): value is number[] => Array.isArray(value) && value.every(x=>typeof x==='number' && Number.isFinite(x));
const texts = (value: unknown): value is string[] => Array.isArray(value) && value.every(x=>typeof x==='string');
const box = (value: unknown): value is number[] => numbers(value) && value.length===4 && value.every(x=>x>=0 && x<=1) && value[0]<value[2] && value[1]<value[3];
function pathValue(root: unknown, path: string) {
  for (const part of path.split('.')) root = root && typeof root === 'object' && Object.hasOwn(root,part) ? (root as Record<string,unknown>)[part] : undefined;
  return root;
}
function tests(spec: Test, values: unknown[], task: Task, sources: Map<string,Evidence[]>): boolean | undefined {
  const [a,b,c,d] = values;
  const p = spec.parameter;
  const strA=asText(a), strB=asText(b);
  const sequence = (raw: string) => normalize(raw).replace(/\s+/g,' ');
  switch (spec.operator) {
    case 'equals': return p === undefined ? strA !== undefined && strB !== undefined ? strA === strB : undefined
      : typeof a === 'boolean' || Number.isSafeInteger(a) ? Number(a) === p : undefined;
    case 'models': return strA !== undefined && !!strB ? model(strA) === model(strB) : undefined;
    case 'modelSet': {
      if (!texts(a)) return;
      const values = new Set(a.map(model));
      if (p === 'includes') return strB ? a.every(value => /\d/.test(value) && !/[*?？＊]|全部|系列/.test(value)) && values.has(model(strB)) : undefined;
      return texts(b) ? values.size === new Set(b.map(model)).size && b.every(value=>values.has(model(value))) : undefined;
    }
    case 'covered': {
      if (strA !== undefined && Array.isArray(p) && !p.length) return Boolean(strA);
      const expected = texts(p) ? p : texts(b) ? b : undefined;
      return texts(a) && expected?.length ? expected.every(value => a.map(normalize).includes(normalize(value))) : undefined;
    }
    case 'pages':
      return numbers(a) && typeof b==='number' && Number.isSafeInteger(b) && b>0 ? new Set(a).size===b && a.every(n=>Number.isSafeInteger(n) && n>=1 && n<=b) : undefined;
    case 'unique': return texts(a) && a.length ? a.every(x=>normalize(x)) && new Set(a.map(normalize)).size===a.length : undefined;
    case 'leftOf': return typeof a==='number' && typeof b==='number' && a>=0 && a<=1 && b>=0 && b<=1 ? a<b : undefined;
    case 'heightRatio': {
      const textHeight=box(b) ? b[3]-b[1] : b;
      if (!box(a) || typeof textHeight!=='number' || textHeight<=0 || textHeight>1 || typeof p!=='number') return;
      const symbolSource=sources.get(spec.operands[0])?.[0], textSource=sources.get(spec.operands[1])?.[0];
      if (box(b) && (!symbolSource || !textSource || symbolSource.material_id!==textSource.material_id ||
         symbolSource.page_index!==textSource.page_index)) return;
      return a[3]-a[1]+1e-9 >= textHeight*p;
    }
    case 'upperHalf': return box(a) && box(b) && b[1]>=a[1] && b[3]<=a[3] ? b[1]+b[3]<=a[1]+a[3]+Number.EPSILON : undefined;
    case 'alternatives': return a===true || b===true ? true : a===false && b===false ? false : undefined;
    case 'conflict':
      if (p===0 || Array.isArray(p)) return a===false || b===false ? true : a===true && b===true ? false : undefined;
      if (!texts(a) || !texts(b) || a.length!==b.length || !a.every(Boolean) || !b.every(Boolean) || a.length<2) return;
      return a.some((id,index)=>a.some((other,i)=>i>index && normalize(id)===normalize(other) && normalize(b[index])!==normalize(b[i]))) ? undefined : true;
    case 'numberCarrier':
      if (typeof a!=='number' || !Number.isFinite(a) || a<0 || typeof p!=='number') return;
      return a>=p ? typeof b==='boolean' ? b : undefined : b===true || c===true ? true : b===false && c===false ? false : undefined;
    case 'ordered': return texts(a) && texts(p) ? JSON.stringify(a.map(sequence))===JSON.stringify(p.map(sequence)) : undefined;
    case 'containsAll': {
      if (!texts(p)) return;
      const known=(value:unknown)=>typeof value==='boolean' || Number.isSafeInteger(value);
      if (values.some((value,index)=>known(value) && String(Number(value))!==p[index])) return false;
      return values.every(known) ? true : undefined;
    }
    case 'textPair': {
      const index = Array.isArray(p) && strA ? p.findIndex((value,i)=>i%2===0 && value===strA) : -1;
      return index>=0 && strB !== undefined && Array.isArray(p) ? p[index+1]===strB : undefined;
    }
    case 'samePair': {
      const strC=asText(c), strD=asText(d);
      return strA!==undefined && strB!==undefined && !!strC && !!strD ? model(strA)===model(strC) &&
        (p==='identifier' ? strB===strD : model(strB)===model(strD)) : undefined;
    }
    case 'threeNumbers': return strA!==undefined && strB!==undefined && !!asText(c) ? strA===strB && strB===asText(c) : undefined;
    case 'conditionalShape': return typeof b==='boolean' && strA && strA!==p && strA!=='蓝色' ? b : undefined;
    case 'cutLine': {
      if (!box(a) || !box(b) || !Array.isArray(c)) return;
      const hits = [a,b].flatMap((bounds,index)=>{
        const page = sources.get(spec.operands[index])?.[0];
        return c.flatMap(line=>line && typeof line==='object' && page && line.material_id===page.material_id &&
          (line.page_index===undefined || line.page_index===page.page_index) && numbers(line.p1) && numbers(line.p2) &&
          line.p1.length===2 && line.p2.length===2 ? [crosses(bounds,line.p1,line.p2)] : []);
      });
      return hits.length ? !hits.includes(true) : undefined;
    }
  }
}
function crosses(bounds:number[], from:number[], to:number[]) {
  let start=0, end=1;
  for (let axis=0; axis<2; axis++) {
    const step=to[axis]-from[axis];
    if (!step) { if (from[axis]<bounds[axis] || from[axis]>bounds[axis+2]) return false; continue; }
    const a=(bounds[axis]-from[axis])/step, b=(bounds[axis+2]-from[axis])/step;
    start=Math.max(start,Math.min(a,b)); end=Math.min(end,Math.max(a,b));
  }
  return start<end;
}

export function evaluateObservation(plan: ObservationPlan, raw: object, task: Task, declared = false): Verdict | undefined {
  const rows = (raw as {observations?:unknown[]}).observations;
  if (!Array.isArray(rows)) return;
  const sources = new Map<string,Evidence[]>();
  const observed = new Map<string,Input|null>();
  const booleanFields=new Set(['edges','attached','frontModel','bodySerial','outerNumber','tagNumber','circle','outline','indoor','outdoor','voidMark','contents','hollowFront']);
  const numericFields=new Set(['internalDots','allDots','circleX','squareX','stars','typeHeight']);
  const positionFields=new Set(['circleX','squareX','typeHeight']);
  const boxFields=new Set(['faceBounds','symbolBounds','modelBounds','numberBounds']);
  for (const row of rows) {
    if (!row || typeof row!=='object') return;
    const {field,evidence} = row as Record<string,unknown>;
    let value=(row as Record<string,unknown>).value;
    if (typeof field!=='string' || observed.has(field) || !plan.fields.some(item=>item.name===field && !item.metadata) || !Array.isArray(evidence)) return;
    if (!declared) {
      if (booleanFields.has(field) && typeof value==='string' && /^(?:true|false)$/i.test(value.trim())) value=value.trim().toLowerCase()==='true';
      if (numericFields.has(field) && typeof value==='string' && /^\d+(?:\.\d+)?$/.test(value.trim())) value=Number(value.trim());
      if (positionFields.has(field) && typeof value==='number' && value>1 && value<=1000) value/=1000;
      if (boxFields.has(field) && Array.isArray(value) && !bboxOk(value)) value=nativeBox(value)??null;
    }
    if (!(value===null || typeof value==='string' || typeof value==='boolean' || typeof value==='number' && Number.isFinite(value) || texts(value) || numbers(value))) return;
    const proof: Evidence[] = [];
    for (const item of evidence.slice(0,Math.max(12,task.materials.length))) {
      const index=typeof item?.image_index==='string' && /^\d+$/.test(item.image_index)?Number(item.image_index):item?.image_index;
      const material=Number.isSafeInteger(index)?task.materials[index-1]:task.materials.find(source=>
        source.material_id===item?.material_id && source.page_index===Number(item?.page_index));
      if (!material || typeof item.fact!=='string' || !item.fact.trim()) continue;
      const bounds = nativeBox(item.bbox_2d) ?? (bboxOk(item.bbox) ? item.bbox : undefined)
        ?? (!declared && boxFields.has(field) && Array.isArray(value) && bboxOk(value) && evidence.length===1 ? value : undefined);
      proof.push({ material_id:material.material_id,page_index:material.page_index, fact:item.fact.trim().slice(0,280),
        ...(bounds && {bbox:bounds}),rule_quote:plan.source_quote });
    }
    observed.set(field,proof.length ? value as Input|null : null);
    sources.set(field,proof);
  }
  const fields = plan.fields.filter(item=>!item.metadata);
  if (fields.some(item=>!observed.has(item.name))) return;
  if (!declared && plan.test.operands.includes('faces') && observed.has('faces')) {
    const context=task.metadata.material_context as Record<string,{source_type?:string;face_id?:string}>|undefined;
    const photos=task.materials.filter(item=>item.role==='package_photos').map(item=>context?.[item.material_id]);
    if (photos.length && photos.every(item=>item?.source_type && item.source_type!=='unknown')) {
      const valid=new Set(photos.filter(item=>item?.source_type==='photo').flatMap(item=>item?.face_id?[item.face_id]:[]));
      const fromImage=observed.get('faces');
      if (texts(fromImage)) for (const face of fromImage) {
        if (!photos.some(item=>item?.face_id===face && item.source_type!=='photo')) valid.add(face);
      }
      observed.set('faces',[...valid]);
    }
  }
  let evidence = [...new Map([...sources.values()].flat().map(item=>[JSON.stringify(item),item])).values()];
  if (!evidence.length) return;
  const result = tests(plan.test,plan.fields.map(field=>field.metadata ? pathValue(task.metadata,field.metadata) : observed.get(field.name)),task,sources);
  const dotIndex = plan.test.operands.indexOf('internalDots');
  const inside = observed.get('internalDots');
  if (!declared && result===false && plan.test.operator==='containsAll' && dotIndex!==-1 && texts(plan.test.parameter) &&
      typeof inside==='number' && Number.isSafeInteger(inside) && inside>=0 && String(inside)!==plan.test.parameter[dotIndex]) {
    evidence = sources.get('internalDots')!.map(item=>({...item,fact:inside===0 ? '三角形区域内未见实心点。' : `三角形区域内可见 ${inside} 个实心点。`}));
  }
  const facts = [...new Set(evidence.map(item=>item.fact))].slice(0,3).join('；');
  const names:Record<string,string> = {declared_model:'申报型号',old_model:'原型号',declared_component_models:'申报组件型号',required_faces:'应拍摄的包装面',expected_page_count:'应有页数'};
  const requirement = plan.source_quote.replace(/[a-z]+(?:_[a-z]+)+/g,key=>names[key] ?? '申报信息');
  return { label: result===undefined?'ambiguous':result?'pass':'reject', applicability:'applicable',
    reason_code: result===undefined?'observation_incomplete':result?'rule_check_met':'rule_check_failed',
    reason: result===undefined ? '请补充能核对「'+requirement+'」的材料或申报信息。现有材料显示：'+facts :
      (result?'符合':'未达到')+'「'+requirement+'」的要求。'+facts,
    evidence };
}
