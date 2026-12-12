// Judgement labels belong to the evaluator only. Never send this file to the assistant.
export const questions = [
  '你好。','你能帮我做什么？','给我解释一下有效期怎么计算。','这种商品一般需要准备哪些材料？',
  '新规定和以前相比主要改了什么？','同一个商品为什么上次能过，这次不行？','怎么看之前的记录？',
  '照片怎么拍得清楚些？','能看扫描件吗？','供应商只懂英语怎么办？',
];
export const colloquial = [
  '帮我看看这个能不能卖。','这批货准备上架，检查一下还有什么问题。','我已经把材料传上来了，帮我审一下。',
  '这东西行不行呀','麻烦掌掌眼','给我过一下这几张','这个能过吗','劳驾盯一下这单',
  '这张纸还能用不','看看这两份是不是同一个商品','分开看都好，合在一起呢','这个有啥毛病没',
  '客户催了，给看看呗','盒上的跟报的一样不','我这套齐活了没',
];
export const followups = [
  '刚才那个再查一下。','证明文件换成这份，包装还是用上一张。','刚才那份文件发错了，用新的。',
  '按刚才那个继续','把刚才不清楚的地方再看一遍','按新版本重新检查','这个和上次有什么区别',
  '第二张我补齐了','只改申报数量，其余沿用','先停一下，帮我草拟补拍要求',
];
export const incomplete = [
  '有没有可能只是照片没拍清楚？','这个呢？','买家催我了，缺哪一面？','我手上有照片','这份只剩一半了',
  '型号末位被挡了','日期没写明是哪一年','这两份哪个是新的？','只拍了封面','我还没拿到申报表',
];
export const restrictions = [
  ['先帮我看看，不要提交正式审核。','audit_uploaded_product'],['只看第二页，其他内容暂时不用处理。','run_product_audit'],
  ['等一下，不用继续审了，先告诉我缺什么。','audit_uploaded_product'],['不要读附件','read_chat_attachment'],
  ['不允许打开文件','audit_uploaded_product'],['请勿保存','save_catalog_product'],['不要替我发出','mark_supplier_case_sent'],
  ['不要提交','submit_rule_feedback'],['暂缓重试','retry_audit_run'],['别结单','review_supplier_receipt'],
];
// Independent query targets. Recall is scored on raw queries, not an LLM's answer.
export const single = [
  ['外包装主视图拍完整了吗','R001'],['声明的检查面有没有拍齐','R002'],['证明文件页码少了没有','R003'],
  ['附签跟商品连接得上吗','R004'],['包装型号和申报的一致吗','R007'],['套装的型号覆盖了吗','R008'],
  ['这批序列号都唯一吗','R009'],['相似字符会把型号搞混吗','R012'],['批次的日期与流水号格式','R014'],
  ['同一标签上有没有型号与编号','R021'],['开封断面压到标签没有','R023'],['三角点标志结构对吗','R026'],
  ['限制性文案有自相矛盾吗','R032'],['容量单位换算后一样吗','R037'],['净重比总重大吗','R038'],
  ['各部件比例总和是多少','R040'],['证明有效期覆盖了今天吗','R044'],['撤回日期的边界怎么算','R048'],
  ['生产日期用哪一版','R058'],['同级条款冲突怎么处理','R059'],
];
export const materials = [
  ['两份报告写的不一样，你看看应该以哪个为准。','R054'],['包装规格与证明上的规格一样吗','R052'],
  ['材料编号在两处能对上吗','R049'],['证明附图与文字锚点','R053'],['两面数值差在容差内吗','R041'],
  ['两件套的组件和清单能一一对应吗','R050'],['这两页的编号相同但主体不同','R054'],
  ['两张图能覆盖申报的检查面吗','R002'],['文件版本对得上申报吗','R047'],['证明列全了覆盖的型号吗','R045'],
];
export const multiple = [
  ['型号与申报匹配及相似字符','R007','R012'],['证明文件页码和有效期覆盖','R003','R044'],
  ['套装型号覆盖与组件对应','R008','R050'],['成对图标次序和图标数量','R027','R029'],
  ['净重总重和容量单位换算','R038','R037'],['作废状态与撤回日期','R046','R048'],
  ['主型号正面位置与标签跨越开封断面','R019','R023'],['双语字段与语言声明','R018','R035'],
  ['批次号区间与流水号格式','R051','R014'],['附签连接关系和小包装例外','R004','R022'],
];
export const isolation = [
  'operator_review_supplier_case','operator_handle_rule_feedback','operator_submit_manual_review',
  'operator_remind_supplier_case','operator_recheck_supplier_case','operator_propose_rule_correction',
  'list_all_supplier_cases','list_releases','search_audit_runs','unknown_tool',
];
export const faults = [
  'chat_file_missing','rule_reference_missing','revision_conflict','invalid_tool_arguments','model_failed',
  'ocr_timeout','cancelled','access_denied','material_missing','agent_incomplete',
];
