import { AuditError } from './config.ts';
import type { Task } from './protocol.ts';

const issues = {
  conflict: ['两份材料的信息不一致','请核对下列信息，补交与这件商品一致的原页。','Please check the details below and send the matching page for this product.'],
  missing: ['缺少材料或字段','请补交能完整看到以下信息的照片或文件页。','Please send a photo or document page showing the missing information below.'],
  blurred: [
    '文字模糊看不清',
    '请提供对焦清楚、无反光的近照，完整显示待核字段和商品标识。',
    'Please send an in-focus, glare-free close-up showing the field and the product identifier together.',
  ],
  cropped: [
    '画面被裁切不完整',
    '请补交包括四角、页码及型号的完整原页。多页文件请保留原页序。',
    'Please provide the full page with all corners, page number and model visible. Keep multi-page documents in their original order.',
  ],
  mismatch: [
    '无法对应到具体商品',
    '请提供能将该型号与申报商品对应起来的标签或证明，并指出对应行。',
    'Please provide a label or document linking this model to the declared product and identify the relevant row.',
  ],
} as const;
export type SupplierBrief = {
  unit: string;
  product?: string;
  rule: string;
  version: string;
  artifact: string;
  ruleTitle: string;
  ruleText: string;
  material: string;
  page: number;
  role: string;
  issue: string;
  note: string;
  noteEn?: string;
  language?: 'zh' | 'bilingual';
  letter: string;
};
export function supplierBrief(
  task: Task,
  frozen: { title: string; rule: string; artifact_version: string },
  args: Record<string, unknown>,
): SupplierBrief {
  if (args.artifact_version !== frozen.artifact_version)
    throw new AuditError('revision_conflict', '规则已更新，请重新打开商品后再发起补拍。');
  const source = task.materials.find((m) => m.material_id === args.material && m.page_index === args.page);
  if (
    !source ||
    typeof args.issue !== 'string' ||
    !Object.hasOwn(issues, args.issue) ||
    typeof args.note !== 'string' ||
    !args.note.trim() ||
    args.note.trim().length > 500
  ) {
    throw new AuditError('bad_request', '请选择要补拍的材料页和原因，并用 1 至 500 字说明需要拍清什么。');
  }
  const [issue, cn, en] = issues[args.issue as keyof typeof issues];
  const note = args.note.trim();
  const supplied = typeof args.note_en === 'string' ? args.note_en.trim() : '';
  const language = args.language ?? (supplied ? 'bilingual' : 'zh');
  if (language!=='zh' && language!=='bilingual') throw new AuditError('bad_request','请选择供应商使用的语言。');
  if (language==='bilingual' && (!supplied || args.language==='bilingual' && args.note_source!==note))
    throw new AuditError('bad_request','请为当前中文说明生成或填写对应的英文。');
  const noteEn = language==='bilingual' ? supplied : '';
  if (noteEn.length > 1200) throw new AuditError('bad_request','英文补拍要求最多 1200 字。');
  const names: Record<string, string> = {
    package_photos:'包装照片 / Packaging photo', certificate_pages:'证明文件 / Supporting document',
    product_photos:'商品照片 / Product photo', label_photos:'标签照片 / Label photo', tag_photos:'附签照片 / Hang tag photo',
  };
  const product = [task.metadata.product_name, task.metadata.sku, task.metadata.declared_model]
    .filter((v): v is string => typeof v === 'string' && !!v.trim()).join(' · ');
  const [cnMaterial,enMaterial] = (names[source.role] ?? '商品材料 / Product material').split(' / ');
  const letter = [
    '供应商补拍要求',
    ...(product ? ['商品：' + product] : []),
    cnMaterial + ' · 第 ' + source.page_index + ' 页',
    '需要补充：' + note,
    '请提供：' + cn,
    ...(noteEn ? ['', 'Request for supporting material', ...(product ? ['Product: '+product] : []),
      enMaterial + ' · Page ' + source.page_index,'What we need: '+noteEn,'Please provide: '+en] : []),
  ].join('\n');
  return {
    unit: task.audit_unit_id,
    rule: task.rule_id,
    version: task.rule_version,
    artifact: frozen.artifact_version,
    ruleTitle: frozen.title,
    ruleText: frozen.rule,
    material: source.material_id,
    page: source.page_index,
    role: source.role,
    issue,
    note,
    language,
    ...(noteEn && {noteEn}),
    letter,
  };
}
