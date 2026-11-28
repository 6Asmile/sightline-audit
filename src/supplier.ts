import { AuditError } from './config.ts';
import type { Task } from './protocol.ts';

const issues = {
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
  letter: string;
};
export function supplierBrief(
  task: Task,
  frozen: { title: string; rule: string; artifact_version: string },
  args: Record<string, unknown>,
): SupplierBrief {
  if (args.artifact_version !== frozen.artifact_version)
    throw new AuditError('revision_conflict', '规则产物已变更，请重新读取当前版本再开单。');
  const source = task.materials.find((m) => m.material_id === args.material && m.page_index === args.page);
  if (
    !source ||
    typeof args.issue !== 'string' ||
    !Object.hasOwn(issues, args.issue) ||
    typeof args.note !== 'string' ||
    !args.note.trim() ||
    args.note.trim().length > 500
  ) {
    throw new AuditError('bad_request', '请选择该单元的一份源页、补件原因，并填写 1 至 500 字的待核字段。');
  }
  const [issue, cn, en] = issues[args.issue as keyof typeof issues];
  const note = args.note.trim();
  const letter = [
    '供应商补拍要求 / Request for supporting material',
    '',
    '商品审核单元 / Item reference: ' + task.audit_unit_id,
    '规则 / Rule: ' + task.rule_id + ' @ ' + task.rule_version,
    '原材料 / Source: ' + source.material_id + ' · p. ' + source.page_index,
    '待核字段 / Field to verify (as supplied): ' + note,
    '',
    cn,
    en,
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
    letter,
  };
}
