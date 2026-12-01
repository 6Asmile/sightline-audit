import { sha256 } from './protocol.ts';

export const b001Applicability = { market: 'Q', category: '桌面灯', power_mode: '可充电' };

export function compileB001(version: string, text: string, legacyPunctuation = false) {
  const threshold = /包装最长边不小于 (\d+) 毫米时/.exec(text);
  const clauses = text.split(legacyPunctuation ? /\n\s*(?=\d\. )/ : /\n\s*(?=\d[.、．][ \t]*)/).map((line) => line.trim());
  if (!threshold || clauses.length !== 7 || !clauses[0].includes('练习市场 Q') ||
      !clauses[6].includes('先检查第 5 项定义的冲突')) return undefined;
  return {
    rule_id: 'B001',
    rule_version: version,
    source_hash: sha256(text),
    source_quotes: clauses,
    applicability: b001Applicability,
    carrier: { size_field: 'package_longest_edge_mm', min_outer_mm: Number(threshold[1]) },
    identifier_pattern: '^QLAB-[0-9]{6}$',
    facts_to_check: [
      '逐张辨认物理标签或附签边界，分别记录载体、连接、作废标识、型号、材料编号。只有目标区域可读才从该图取该字段。',
      '逐份记录证明材料编号、覆盖的完整型号、有效起始日和截止日。覆盖型号仅用于证明材料核查。',
      '同一标签经多次拍摄只计同一个对象。保留每个可见有效来源。作废标签或文件排除。',
    ],
    normalization: [
      '型号先做 NFKC 和首尾去空白，再忽略 ASCII 空格、半角连字符及拉丁字母大小写。O 与 0、I 与 1 保持区分。',
      '编号须用大写 QLAB- 接恰好六位 ASCII 数字。日期按真实公历核验，与申报的审核基准日期作闭区间比较。',
    ],
    decision_order: ['applicability', 'priority_conflicts', 'confirmed_violation', 'decision_relevant_unknown', 'all_requirements_met'],
    label_conditions: {
      pass: ['明确不适用时用 rule_not_applicable。适用时必须由同一合格标签证明两个字段，再核对证明编号、覆盖型号及有效闭区间。'],
      reject: ['无优先材料冲突时，完整清晰范围确认字段缺失、错误载体、编号或型号不一致、日期缺失或非法、日期超过闭区间。'],
      ambiguous: [
        '适用条件未知。或同一包装有不同编号的未作废标签、未作废同号证明存在不同有效区间，原文冲突优先。',
        '未确认更高优先级违规时，型号值被遮住、日期读不清、载体身份或连接无法辨认、所需尺寸未知。证明或申报中的型号不得填进包装字段。',
      ],
    },
    evidence_requirements: [
      '证据逐项绑定材料和源页。型号或编号事实仅引用实际看到该值的照片。定位到原图的字段、遮挡、标签边缘或连接处。',
      '明确区分由细线固定的独立卡片与印制、粘贴在箱体表面的标签。包装尺寸读申报，证书日期只在证明材料取证。',
    ],
  };
}

export type B001Sop = NonNullable<ReturnType<typeof compileB001>>;

export function b001Instructions(sop: B001Sop) {
  return [
    '逐件盘点可见事实，按以下顺序裁决。先检查规定冲突，明确违规优先于证据不足。',
    ...sop.facts_to_check,
    ...sop.normalization,
    `申报最长边达到 ${sop.carrier.min_outer_mm} mm（含端点）时，必须看到印制或粘贴在外包装表面的标签。小于阈值时才允许有可见连接的附签。单独以细线相连的卡片仍为附签。`,
    ...Object.values(sop.label_conditions).flat(),
    ...sop.evidence_requirements,
    '先确认实拍包装中的“型号”整行原文。灰块、斜纹或覆盖物挡住值时，记录包装型号不可读；包装无此值可比较，不得称其一致、不一致或确认缺失。只有独立的确定违规可在此时导致驳回。',
  ];
}
