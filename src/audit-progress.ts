import type { RunEvent } from './runtime.ts';

const labels:Record<string,string> = {
  inspect_task_context:'查看申报与条款',inspect_image_region:'查看原图细节',analyze_image_geometry:'核对图中位置',
  check_applicability:'确认适用范围',check_text_and_id:'核对文字和编号',check_date_calendar:'核对日期',
  check_unit_math:'核算数值与单位',check_carrier_and_conflict:'比对材料与标识',
  write_audit_plan:'制定核查计划',ocr_material:'精读原页文字',inspect_page_region:'复核原页局部',
  verify_deterministic_rule:'核验日期、数量或标识',check_cross_page_consistency:'比对跨页材料',
  evaluate_observation_facts:'核验观察结果',validate_verdict_contract:'校验结论与证据',submit_verdict:'提交核验结论',
  inspect_feedback_task:'核对反馈对应商品',list_rule_capabilities:'核对冻结规则',inspect_feedback_material:'读取纠偏源页',
};

export function auditProgressText(event:RunEvent) {
  if (!event.subagent) return;
  if (event.type==='tool_end' && event.ok && event.tool==='write_audit_plan') return '已制定核查计划';
  const title=event.tool && labels[event.tool];
  return event.summary || (title && event.type==='tool_start' ? '正在'+title : undefined);
}

// Project only checks that actually ran. Preserve the display labels of older saved runs.
export function verifiedItems(trace?:{verified_items?:string[];events?:RunEvent[];verified_checks?:string[]}|null) {
  if (trace?.verified_items?.length) return trace.verified_items;
  const active=new Set(trace?.verified_checks ?? []);
  const titles=new Set<string>();
  for (const event of trace?.events ?? []) {
    if (event.type!=='registry_dispatch' || !event.ok || !event.tool) continue;
    const op=(event.input as {operation?:string})?.operation;
    if (event.tool==='submit_verdict' && (event.output as {accepted?:boolean})?.accepted) titles.add('结论与证据预检');
    else if (active.has(event.tool) && labels[event.tool])
      titles.add(op==='model_norm_equals' ? '型号一致性核验' : labels[event.tool]);
  }
  return [...titles];
}
