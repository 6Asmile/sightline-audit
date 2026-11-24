export const reviewChecks = {
  threshold_gap: {
    source: /(?:未定义|没有定义|未给出|缺少).{0,32}(?:尺寸|范围|判别方法|阈值)/,
    instruction: '先确认未定义的阈值是否真的影响结论。证据已经满足与该阈值无关的共同条件时继续判定。只有结论依赖未定义阈值时才保留不确定，并引用具体材料。',
  },
  label_conflict: {
    source: /(?:冲突|不一致).{0,35}ambiguous|ambiguous.{0,35}(?:冲突|不一致)/,
    instruction: '先区分作废材料与有效材料，核对规则明确列出的冲突组合。发现原文指定的优先冲突时保留不确定，引用双方来源。',
  },
  inclusive_dates: {
    source: /包含起止日|包含两端|闭区间/,
    instruction: '分别核对起止日是否合法及顺序是否正确，再按原文的闭区间判定基准日期。区分字段缺失和图像无法读清。',
  },
  same_label: {
    source: /同一(?:张)?标签|同一载体/,
    instruction: '拆分核对各字段，确认目标字段出现在规则指定的同一标签或载体上。不可把不同材料中的字段拼成一张标签。',
  },
  attachment_link: {
    source: /连接关系|附签与.{0,12}连接|固定在包装/,
    instruction: '核对附签字段和连接关系两项证据。仅当所需连接可由具体材料确认时才采信附签。包装尺寸只取规则指定的数据源。',
  },
  unreadable: {
    source: /(?:无法|不能|难以)读清|不可读|图像质量.{0,16}证据不足/,
    instruction: '区分证据完整且明确缺字段与遮挡、模糊造成的不可读两种情况，遵循原文各自的判定要求。',
  },
} as const;

export type ReviewCheck = keyof typeof reviewChecks;
export function supportedReviewCheck(key: unknown, quote: unknown, text: string): key is ReviewCheck {
  return typeof key === 'string' && Object.hasOwn(reviewChecks, key) && typeof quote === 'string' && quote.length >= 6 &&
    text.includes(quote) && reviewChecks[key as ReviewCheck].source.test(quote);
}
