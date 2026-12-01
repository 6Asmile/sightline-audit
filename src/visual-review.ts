import { nativeBox } from './annotation-box.ts';
import type { B001Sop } from './b001-sop.ts';
import type { Evidence, Material, Verdict } from './protocol.ts';

export const packagingObservation = [
  '只记录图中所见。先找外包装轮廓，再检查字段所在标签的完整边界及连接方式。',
  '标签印在、贴在箱体表面或完整位于同一箱面才是 outer。独立卡片在箱体轮廓外，经绳、扣或线连接才是 attached_tag。连线本身属于连接证据。载体认不出填 unknown。',
  '优先区分被覆盖、裁切、反光的值和清楚可读的空白范围。看见“型号”后有遮挡物填 occluded。不能确认时填 unknown。',
  '输出一个 JSON 对象，字段 carrier（outer/attached_tag/unknown）、model（readable/occluded/absent/unknown）、outer_model_label（present/absent/unknown）。',
  '只有外包装检查范围清晰完整、且无型号标签时 outer_model_label 才填 absent。型号和载体各可提供 model_bbox_2d、carrier_bbox_2d，为整数 [左,上,右,下]，宽高各按 1000 计。载体框应包含可见连接。',
].join('\n');

export const modelFieldObservation = [
  '只核对当前源图中是否有名为“型号”的字段。先逐字识别清晰标签上的字段名，并看矩形标签及其内部是否完整。',
  '标签完整可读、只见材料编号或其他字段且没有型号栏时，state 为 absent。没有看见型号栏本身不能作为遮挡证据。',
  '只有看见物件、覆盖条、涂块或裁切实际挡住型号栏所在区域时才用 occluded。型号值完整可读用 readable。其他不明确情形用 unknown。',
  '只输出 JSON 对象，字段 state（absent/occluded/readable/unknown）及 bbox_2d（可选，absent 时圈住完整可读的标签区域，occluded 时圈住遮挡物，整数左上右下，宽高各以 1000 为标度）。',
].join('\n');

export const labelObservation = [
  '只检查图中承载“型号”“材料编号”的物理标签。先找两个字段各自所在框的四条边，再确定它们属于哪一张标签。',
  '两条贴得很近的平行细边仍可能分别是上下两个封闭矩形的边；检查每个字段各自的上、下、左、右边。两个独立细框同时出现在一个画面，填 separate。',
  '两个字段都在同一个完整可见边框内，且中间无独立边界，填 same。',
  '仅一个字段存在、该标签四边和内部都清晰完整，并确认另一字段缺失，填 incomplete。写明 missing_field 为 型号 或 材料编号。',
  '边缘有宽条、折角遮挡、裁切或其他因素使边界不可辨认，且无法确认是一个还是两个框，填 unknown。不能把宽条当成物理标签边，也不能据文字对齐认定同一个框。',
  '只输出 JSON 对象，字段 relation（same/separate/incomplete/unknown）、missing_field（确认缺失时提供）、bbox_2d（可选，框住所见的标签边界、字段或遮挡范围，整数 [左,上,右,下]，宽高各按 1000 计）。',
].join('\n');

export const labelEdgeObservation = [
  '只核验物理标签边界是否可见，已读到的文字不能说明边界完整。',
  '沿承载型号和材料编号的区域找实际细轮廓。重点检查上沿、左右侧：若这些位置有盖住轮廓或文字的粗色条、胶带、遮挡、反光或裁切，并且遮挡下真实边线无法确认，填写 edge_obscured 为 true。',
  '若清晰看到真正的边线，edge_obscured 为 false。只输出 JSON 对象，可加 bbox_2d，定位挡住边界的物体，整数 [左,上,右,下]，宽高各按 1000 计。',
].join('\n');

export const occludedModelInstructions = [
  '独立图像核验已经确认：包装型号栏存在，字段值被覆盖物遮挡。包装型号比较由系统标为未知，本次不复核它，也不把未知当成缺失、错误或不匹配。',
  '你的任务是检查其他条款：材料冲突、同标签以及载体要求、包装材料编号、证明文件编号、证明对申报型号的覆盖、有效期。证明的覆盖型号直接对申报型号。不要要求证明与遮挡下未知的包装值比较。',
  '仅当上述其他条款有明确违规时才填写 confirmed_other_violation 为 true，并用独立可读的证据说明具体哪个条件不符合。规定的材料冲突仍优先判 ambiguous。若无其他确定违规，填 confirmed_other_violation 为 false 且 label 为 ambiguous。不要把无法完成包装型号比较重复当成另一项违规。',
].join('\n');

export function reviewOtherB001Checks(sop: B001Sop) {
  return [
    '系统已确认包装上存在型号栏，其值被实物盖住。你只检查下面列出的独立条件，禁止比较、判断或引用被盖住的包装型号值。按顺序判断。',
    '先查材料冲突：同一包装的未作废标签编号不同，或未作废同号证明文件的有效期不同。确认冲突输出 ambiguous、reason_code 为 material_conflict，引用全部冲突证据。清楚作废的排除。',
    `没有确定冲突时，检查是否存在与被遮挡型号无关的确定违规：包装上两个字段须在同一合格载体，达到 ${sop.carrier.min_outer_mm} 毫米必须印贴于外包装，小于此值时允许可见连接的固定附签。尺寸取申报，不从图估算。`,
    '包装材料编号须为 QLAB- 后接六位数字。证明编号须相同、覆盖型号须包含规范化的申报型号、开始和截止日期须合法且包含任务审核日。缺失仅限完整可辨的范围。证明覆盖型号直接与申报型号对比。',
    ...sop.normalization,
    '只有发现上述可证实的独立违规才输出 reject，并引用实际所见。其余情况输出 ambiguous，reason_code 为 package_model_occluded。输出 JSON，字段 label、applicability（applicable）、reason_code、reason、evidence。evidence 使用素材表中的 material_id、page_index 和所见 fact，可附 bbox_2d。',
  ].join('\n');
}

export const carrierObservation = [
  '逐图盘点外包装和附签两个位置，不判断包裹大小。可能在同一张图，也可能在不同图。',
  '由连接线、绳、扣等固定在箱体轮廓外的独立卡片是附签。图中画有“外包装”轮廓时，跟踪轮廓与独立卡片之间的线。贴在箱面或印在箱面的是外包装。',
  '先认清载体，再逐一读该范围可见的文字。明确可读的型号字段填 readable，抄录型号原文。只见“型号”字段名而数值被挡住时填 unreadable。只有载体完整清晰且确认连型号字段名也未出现，才填 missing。',
  '分别选能核对外包装和附签的源图。若一张图只展示独立附签，旁边未填文字的箱体轮廓仅用来表现连接关系；请用另外一张实际展示包装正面文字的图判断外包装。载体没有合适视图时填 unreadable。',
  '只输出 JSON：{"readings":[{"field":"outer_model 或 tag_model","state":"readable、missing 或 unreadable","image_index":1,"value":"仅可读时提供","bbox_2d":[0,0,1000,1000]}]}。每种 field 恰好一条，image_index 是最能证明该状态的源图序号。bbox_2d 可省略，提供时框住所检查的载体或可读的型号。',
].join('\n');

export type CarrierField = 'outer_model' | 'tag_model';
export async function confirmMissingCarrier(field:CarrierField, materials:Material[], inspect:(index:number,prompt:string)=>Promise<unknown>) {
  const target = field==='outer_model' ? '实际外包装表面' : '与包装相连的独立附签';
  const prompt = [
    `只检查这一张原图中的${target}，不借用其他图的信息。`,
    '清楚完整看到所检查的载体，仅出现批次或其他字段，且没有名为“型号”的字段，填 missing。若型号或载体被遮挡、裁切、模糊、或看到型号字段，填 uncertain。',
    '画面未显示该载体时填 not_visible。为了示意附签如何连接而画出的空箱轮廓，不能用于核对外包装的文字。',
    '输出一个 JSON 对象，键为 state 和 bbox_2d。只有 missing 时框住所检查的完整清晰区域，坐标为 0..1000 的左上右下整数。',
  ].join('\n');
  let confirmed;
  for (const [index,material] of materials.entries()) {
    if (!['package_photos','product_photos','tag_photos','label_photos'].includes(material.role)) continue;
    const observed = await inspect(index,prompt) as {state?:string;bbox_2d?:unknown} | undefined;
    if (observed?.state==='not_visible') continue;
    const bounds=nativeBox(observed?.bbox_2d);
    if (observed?.state!=='missing' || !bounds) return;
    confirmed ??= {field,state:'missing',material_id:material.material_id,page_index:material.page_index,bbox:bounds};
  }
  return confirmed;
}

export function observePackaging(raw: object, material: Material) {
  const fields = raw as Record<string, unknown>;
  const carrier = fields.carrier;
  const model = fields.model;
  const outerLabel = fields.outer_model_label;
  return {
    carrier: carrier === 'outer' || carrier === 'attached_tag' ? carrier : 'unknown' as const,
    model: model === 'readable' || model === 'occluded' || model === 'absent' ? model : 'unknown' as const,
    outerLabel: outerLabel === 'present' || outerLabel === 'absent' ? outerLabel : 'unknown' as const,
    modelBox: nativeBox(fields.model_bbox_2d),
    carrierBox: nativeBox(fields.carrier_bbox_2d),
    material,
  };
}

function cite(material: Material, fact: string, bbox?: number[], rule_quote?: string): Evidence {
  return { material_id: material.material_id, page_index: material.page_index, fact, bbox, rule_quote };
}

export function occludedModelVerdict(sop: B001Sop, observed: ReturnType<typeof observePackaging>): Verdict {
  return { label: 'ambiguous', applicability: 'applicable', reason_code: 'package_model_occluded',
    reason: '包装上的型号被挡住了。请补拍型号所在的位置，并拍下整张标签。',
    evidence: [cite(observed.material, '包装或附签上的型号栏可见，字段值被遮挡，不能从本图读取。', observed.modelBox, sop.source_quotes[6])] };
}

export function reviewB001(sop: B001Sop, packageEdge: unknown, observed: ReturnType<typeof observePackaging>,
  verdict: Verdict, confirmedOtherViolation: unknown): Verdict {
  const { material, carrier, model, outerLabel, carrierBox } = observed;
  if (verdict.label === 'pass' && typeof packageEdge === 'number' && Number.isFinite(packageEdge)
    && packageEdge >= sop.carrier.min_outer_mm && carrier === 'attached_tag' && outerLabel === 'absent') {
    const fact = '型号标签位于箱体轮廓外，通过可见的连接件固定，清晰的箱体范围未见型号标签。';
    return { label: 'reject', applicability: verdict.applicability, reason_code: 'wrong_label_carrier',
      reason: '申报的包装最长边为 '+packageEdge+' 毫米。本规则要求达到 '+sop.carrier.min_outer_mm+' 毫米时将型号标签放在外包装上，当前只看到附签上的型号。',
      evidence: [cite(material, fact, carrierBox, sop.source_quotes[2])] };
  }
  if ((verdict.label === 'reject' || verdict.label === 'pass') && model === 'occluded' && confirmedOtherViolation === false) {
    return occludedModelVerdict(sop, observed);
  }
  return verdict;
}

export function reviewLabel(raw: object, material: Material, rule: string): Verdict | undefined {
  const { relation, missing_field, bbox_2d } = raw as Record<string, unknown>;
  let label: Verdict['label'];
  let reason_code: string;
  let reason: string;
  switch (relation) {
    case 'same':
      [label, reason_code, reason] = ['pass', 'same_label_confirmed', '型号和材料编号同处一张边界完整的标签。'];
      break;
    case 'separate':
      [label, reason_code, reason] = ['reject', 'separate_labels', '型号和材料编号分别位于两个独立的标签框内。'];
      break;
    case 'incomplete':
      if (missing_field !== '型号' && missing_field !== '材料编号') return;
      [label, reason_code, reason] = ['reject', 'label_field_missing', `完整清晰的标签中缺少${missing_field}字段。`];
      break;
    case 'unknown':
      [label, reason_code, reason] = ['ambiguous', 'label_boundary_unknown', '所示范围内未能完整辨认标签的物理边线。'];
      break;
    default:
      return;
  }
  return { label, applicability: 'applicable', reason_code, reason, evidence: [cite(material, reason, nativeBox(bbox_2d), rule)] };
}
