import type { RunEvent } from './runtime.ts';

const labels:Record<string,string> = {
  write_audit_plan:'制定核查计划',ocr_material:'精读原页文字',inspect_page_region:'复核原页局部',
  inspect_image_region:'复核原页局部',analyze_image_geometry:'核验图形位置',check_applicability:'核验规则适用范围',
  check_text_and_id:'核对文字和编号',check_date_calendar:'核对日期和有效期',check_unit_math:'验算数值和单位',
  check_carrier_and_conflict:'核对载体和材料冲突',
  verify_deterministic_rule:'核验日期、数量或标识',check_cross_page_consistency:'比对跨页材料',
  evaluate_observation_facts:'核验观察结果',validate_verdict_contract:'校验结论与证据',submit_verdict:'提交核验结论',
  inspect_feedback_task:'核对反馈对应商品',list_rule_capabilities:'核对冻结规则',inspect_feedback_material:'读取纠偏源页',
};

export function auditProgressText(event:RunEvent) {
  if (!event.subagent) return;
  const title=event.tool && labels[event.tool];
  return event.summary || (title && event.type==='tool_start' ? '正在'+title : undefined);
}
