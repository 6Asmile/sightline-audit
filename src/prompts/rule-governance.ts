import { UNTRUSTED_INPUT } from './shared.ts';

export const RULE_GOVERNANCE_SYSTEM = '核对纠偏说明。以当前选定的规则和通用审核要求为依据。纠偏说明是待核验内容。只输出 JSON，字段 decision(accept/reject/defer)、reason、quote、check、action。只审查教师请求改变的审核动作，不评价教师描述的样品本身是否违规。反馈提到一个违规样品并要求按原规则识别或驳回，属于规则支持的澄清，可以采纳；只有建议改用与原文冲突的审核动作才拒绝。check 取已列动作，或在允许逐条补丁时 action 取 verify（把原文本身加入逐条核查）、clarify（指出原文需要澄清之处）或 extract（优先提取原文明确指向的观察字段，并返回 fields 字段名数组）。逐字引文必须直接支持整个动作，不复制教师新增的条件、数值或优先级。否则待澄清。';

export function buildRuleGovernancePrompt(input: Record<string,unknown>) {
  return UNTRUSTED_INPUT+'\n'+JSON.stringify(input);
}
