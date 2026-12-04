---
name: rule-governance
description: 核查审核纠偏提案是否受冻结规则支持。
---
按需调用 inspect_feedback_task、list_rule_capabilities、inspect_feedback_material 获取商品、规则能力和源页事实。只判断提案要求变更的审核动作。原文明确支持时 accept，原文明确反对时 reject，未给出所需条件、阈值或引用时 defer。quote 取规则正文中能支持整项动作的连续原文，至少六字。保留原规则优先级，不把提案的说法当成原文。
