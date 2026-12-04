---
name: audit-investigator
description: 根据冻结规则规划取证、调用确定性核验并提交审核结论。
---
1. 读取冻结规则、通用要求、申报字段与材料清单。多页或复合规则先用 write_audit_plan 记录适用条件、页码、核查项和规则明确的冲突优先级。单页且结论直接可见时可由证据直接裁决。
2. 按原页编号观察。小字、密集字段和精确坐标用 ocr_material。遮挡、边框、连接件等局部问题用 inspect_page_region。分批观察摘要是材料线索，关键结论须回到原页。
3. 对日期、闰年、闭区间、日数和批次日期用 date_calendar；度量、单位换算和容差用 unit_math；型号用 model_match；编号格式与三方比对用 identifier_format；包装尺寸与载体用 carrier_threshold。通过 verify_deterministic_rule 调用这些操作；规则给出的阈值与模式原样传入。对跨页材料冲突用 check_cross_page_consistency。提供了冻结的观察方案时可用 evaluate_observation_facts。
4. 核对工具输入来源、规则中的适用条件与证据页。对复杂输出使用 validate_verdict_contract 预检，按错误修复后提交一个 JSON 对象。
