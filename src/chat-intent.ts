const operations: Record<string, RegExp> = {
  audit_uploaded_product: /审单|审核|核验|复核/,
  run_product_audit: /审单|审核|核验|复核/,
  create_audit_batch: /批量|批次|一起审|集中审/,
  manage_audit_batch: /取消|停止|重试|再跑/,
  cancel_audit_run: /取消|停止|中止/,
  mark_supplier_case_sent: /标记(?:为)?已发|已发给供应商|已发送|确认发出/,
  cancel_supplier_case: /取消|撤销|终止/,
  submit_rule_feedback: /反馈|提交规则问题/,
  retry_audit_run: /重试|重新审|再跑|继续审单/,
  import_catalog_products: /导入|批量入库/,
  save_catalog_product: /保存|入库|归档|加入|更新|录入/,
  open_supplier_case: /补拍|补证|补件|工单/,
  register_supplier_receipt: /登记|上传|录入|替换|回件/,
  recheck_supplier_receipt: /复核|重审|重新审核|重新审单/,
  review_supplier_receipt: /结单|接纳|确认收件|通过回件|退回|重拍|重补/,
  operator_recheck_supplier_case: /复核|重审|重新审核|重新审单/,
  operator_review_supplier_case: /结单|接纳|确认收件|通过回件|复核通过|退回|重拍|重补|驳回回件/,
  operator_remind_supplier_case: /督办|催办|提醒|催促|跟进/,
  operator_submit_manual_review: /终审|人工复核|覆写|人工通过|人工驳回|退回补正|改判|人工判定/,
  operator_handle_rule_feedback: /采纳|接受反馈|转草稿|处理反馈|忽略反馈|关闭反馈|标记已处理/,
  operator_propose_rule_correction: /纠偏|生成候选|规则纠偏|修订规则|修复规则|发起纠偏/,
};

const inquiry = /(?:只想|先)?(?:看看|查看|查询|了解|解释|说明|告诉我|给我看)|还缺|缺什么|需要(?:哪些|什么|补|注意|审核吗|结单吗)|有哪些|是什么|是什么时候|如何|怎么|能否|要不要|是否|为什么|第一步|咨询|只(?:问|想了解|查看)|仅(?:查询|查看|了解)/;
const veto = /(?:不要|别|无需|不必|暂不|暂缓|先不|禁止|不用)(?:先|再|继续|替我|直接|去|给我|把|执行)*/g;
const imperative = /(?:^|[，,。；;]\s*)(?:请|帮我|直接|现在|开|开始|执行|继续|重新|用|对|把|登记|录入|接纳|结单|退回|创建|新建|建立|取消|撤销|重试|导入|标记|反馈|复核|审单|审核|核验|督办|催办|终审|采纳|忽略|纠偏|发起|触发|提交|改判)/;

export function toolIntent(prompt: string, tool: string, accepts?: boolean, hasAttachments = false): 'read' | 'denied' | 'requested' | 'confirm' {
  const match = (tool === 'review_supplier_receipt' || tool === 'operator_review_supplier_case') && accepts !== undefined
    ? accepts ? /接纳|结单|确认收件|通过回件|复核通过/ : /退回|重拍|重补|驳回回件/
    : tool === 'manage_audit_batch' && accepts !== undefined
      ? accepts ? /重试|再跑|重新审/ : /取消|停止|中止/
      : operations[tool];
  if (!match) return 'read';
  const normalized = prompt.trim().normalize('NFKC');
  // A question within the feedback body should not turn an explicit submit command into a lookup.
  const message = tool==='submit_rule_feedback' ? normalized.split(':',1)[0] : normalized;
  if (/(?:不要|别|禁止)(?:替我|给我|执行)?(?:任何操作|任何变更|动任何东西)/.test(message)) return 'denied';
  const clauses = message.split(/[，,。；;！？!?\n]+/);
  for (const clause of clauses) {
    for (const stop of clause.matchAll(veto)) {
      if (match.test(clause.slice(stop.index! + stop[0].length))) return 'denied';
    }
  }
  const asksToAct = /(?:能否|是否可以|可以|能不能|可否|能帮我|要不要)(?:帮我|直接|马上|立即|先|重新|发起|开始|执行)*/;
  const actionQuestion = clauses.some(clause => asksToAct.test(clause) && match.test(clause));
  if (/[？?]/.test(message) && (hasAttachments || actionQuestion || match.test(message) && !inquiry.test(message))) return 'confirm';
  if (clauses.some(clause => !inquiry.test(clause) && match.test(clause) && imperative.test(clause))) return 'requested';
  if (inquiry.test(message) || /[？?]/.test(message)) return hasAttachments || actionQuestion ? 'confirm' : 'denied';
  return 'confirm';
}
