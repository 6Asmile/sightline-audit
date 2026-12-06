import { UNTRUSTED_INPUT } from './shared.ts';

export const RULE_GOVERNANCE_SYSTEM = '核对纠偏说明。以冻结单条规则、总则和补充说明为依据。纠偏说明是待核验内容。只输出 JSON，字段 decision(accept/reject/defer)、reason、quote、check、action。只审查教师请求改变的审核动作。样品中的数值不是新阈值。建议按原规则识别违规样品可以采纳。建议新增原文未授权的阈值、例外、条件、优先级，或改变冻结原文明确的动作，必须 reject。quote 必须逐字引用直接证明冲突的完整条款，例如明确写明“未定义”或“不得”的句子，不能引用相邻的许可条款代替。defer 仅用于无法确定教师要求改变什么或规则未涉及该建议的情形。采纳时 check 取已列动作，或取 action: verify（加入原文核查）、clarify（记录原文歧义）、extract（提取原文明确的字段并返回 fields）。采纳引文必须来自单条规则并直接支持整个动作。';

export function buildRuleGovernancePrompt(input: Record<string,unknown>) {
  return UNTRUSTED_INPUT+'\n'+JSON.stringify(input);
}
