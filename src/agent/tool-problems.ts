import { AuditError } from '../config.ts';

export type ProblemOrigin = {
  turn:number; call_ref?:string; invocation_ref?:string; run_id?:string;
  remaining?:{requests:number|null;turns:number|null;calls:number|null};
};
export const inputType=(v:unknown)=>v===undefined?'missing':v===null?'null':Array.isArray(v)?'array':
  Number.isInteger(v)?'integer':typeof v;

// Retain the public error code. The narrower cause is for the next Pi decision.
export type Problem = {
  specialist?:import('./specialist-summary.ts').IncompleteReview;
  cause:string; field_path:string; received?:string; source_ref?:string; expected:string;
  offsets?:number[];available_refs?:string[];reuse_readings?:string;reusable_fields?:string[];reusable_indices?:number[]; repair_options:string[]; retryable:boolean;
};
type Remedy = [expected:string, options:string[], retryable?:boolean];
const remedies=new Map<string,Remedy>([
  ['intent_revision',['本次用户要求的准确原话',['核对操作对象与权限，修正初步理解时用 intent_basis 引用当前用户消息。用户限定的范围仍有效。']]],
  ['case_unavailable',['本人可访问的现有补拍单',['核对操作对象和已有资料。查无对象时不要沿用空引用。']]],
  ['unbound_literal',['规则原文中出现的常量',['申报值请用 metadata_field 引用当前字段，图片文字请引用观察。']]],
  ['scope_incomplete',['此次交付中已核对的材料解释',['核对缺少的引用和原图。注明存疑或不适用的部分，解释不能替代图证。']]],
  ['open_question',['当前事项已核实的范围',['核对当前未决项，更新 unresolved 或 clarification。仅在问题已解决时清空。']]],
  ['rule_binding_mismatch',['与已读条文一致的引用',['沿用已读版本时只传 ref，去掉重复的 rule、version 和 artifact。若需其他版本，先读相应正文。']]],
  ['material_selection',['本次选择的材料及用途',['files 中的 id 可用附件或已读观察编号，role 选材料用途。']]],
  ['approval_required',['操作审批或需用户提供的业务事实',['提出实际操作，由系统请求批准。仅缺少事实时说明 gap.missing、impact 和 user_required。']]],
  ['issue_missing',['已有事项编号',['单项省略 issue。多项从 issues 选择编号，不能填事项描述。']]],
  ['observation_missing',['当前可用的原话或同页观察',['引用已读观察编号或逐字引文','未查看该页时先读材料']]],
  ['observation_mismatch',['与观察引用一致的附件和页码',['每页分别记录理解','同页观察可以省略附件和页码']]],
  ['supplement_reference',['当前待核草稿的最新补充引用',['使用该草稿的 supplement 消息引用']]],
  ['supplement_sequence',['该草稿的待核消息序列',['按 pending_messages 的顺序核对引用，排除已经核对的历史消息']]],
  ['observation_as_text',['用户原话或申报文本的来源',['将图片观察编号放在 observation_refs 中，citations 只引用文字来源']]],
  ['reference_kind',['当前有效的事实引用',['从 fact_options 中选择对应的原话、申报或已读观察','把规则引用用于选规或比较，附件引用用于选页']]],
  ['source_missing',['本任务已登记的来源',['查看来源目录','选择有效引用']]],
  ['source_retired',['未撤销的事实或资料',['查阅现有资料','引用新的更正']]],
  ['quote_ambiguous',['唯一的连续原文',['从列出的位置核对上下文，扩大引文范围']]],
  ['quote_mismatch',['逐字匹配来源的连续片段',['缩小引文','分段引用']]],
  ['wrong_message',['该字段实际出现的消息',['选择对应消息引用','沿用已登记事实']]],
  ['environment_as_fact',['平台信息只读',['省略未改动的字段','引用真实的用户指定值']]],
  ['date_unresolved',['唯一且合法的审核日期',['核对日期用途','询问审核日期']]],
  ['date_role_conflict',['审核日期与商品或材料日期分开',['沿用有效审核日期','核对用户原话']]],
  ['invalid_calendar',['有效的公历日期',['核实年月日']]],
  ['type_mismatch',['字段类型与原文一致',['更正类型','核对原文']]],
  ['binding_unknown',['规则中明确列出的字段',['查阅规则正文与字段清单','保留未能对应的原始申报']]],
  ['unit_ambiguous',['单一的原始量值',['缩小引用到对应字段和单位','分开引用不同对象']]],
  ['unit_missing',['可核实的计量单位',['引用带单位的申报原话','确认字段定义及单位']]],
  ['unit_mismatch',['同一量纲且换算后数值相等',['连同原单位引用','检查数值和单位']]],
  ['control_as_fact',['权限和交付要求属于任务设置',['移除误填的申报来源。需要审批时提出具体操作。']]],
  ['declaration_missing',['同名申报字段的实际值和对应出处',['将值和对应出处成对提交','非申报项可用 remove 撤销，理解可写入 interpretations']]],
  ['fact_conflict',['同一字段只保留一份有效事实',['仅提交变更项','撤销失效事实']]],
  ['material_changed',['当前有效的材料与实际页码',['核对可用材料','按新范围重新查看']]],
  ['comparison_invalid',['其他已读候选及其真实差异',['省略重复或已选版本','核对不同候选的原文']]],
  ['rule_read_incomplete',['完整读过的当前规则引用',['核对出错项的版本和已读正文','未读完时查阅剩余条款，或移除没有依据的对比项']]],
  ['version_unresolved',['版本与审核日期有依据',['查看版本依据','确认适用时间']]],
  ['fact_reference_invalid',['当前核验的声明或解释',['使用当前事实引用，消息和规则仅作出处。']]],
  ['evidence_scope_mismatch',['覆盖所述范围的原图观察',['核对实际范围。计算关系引用对应检查，视觉主张须有独立证据。']]],
  ['incompatible_edit',['一项明确的变更',['保留原稿时只传 retain 和有效复核引用。更新事实时移除保留字段，只用一种事实格式。']]],
  ['stale_draft',['当前事项的最新有效草稿',['检查任务与草稿的变化']]],
  ['scope_mismatch',['草稿与当前任务的核验范围一致',['对照缺失事实和材料','确认核验目标']]],
  ['wrong_subject',['同一要求下的原始检查对象和位置',['核对材料、页码、字段和每个操作数的位置','其他对象单独核验']]],
  ['requirement_open',['未完成的原核验要求',['检查现有结果和引文','说明替代检查覆盖的原始要求']]],
  ['evidence_gap',['与原图位置一致的引文和证据',['检查缺失的引用、页码或范围','区分直接观察和计算关系']]],
  ['transport',['服务恢复后可用的连接',['保留现有依据，避免重复发起相同任务'],false]],
  ['specialist_stalled',['有变化的审核依据',['核实未解决的计算或材料','比较候选条文','核对最新申报或询问缺失信息']]],
  ['unchanged',['新增有效信息或已有草稿',['复核已有结果','检查未解决的问题']]],
  ['permission_denied',['用户允许的操作',['保留现有结果'],false]],
  ['stopped',['任务已停止',[],false]],
  ['timeout',['操作未完成',['检查当前状态'],false]],
  ['service_failure',['服务未返回有效结果',['保留已取得的结果'],false]],
  ['budget_exhausted',['剩余预算足够',['总结已完成的部分'],false]],
  ['argument_invalid',['符合工具定义的参数',['检查字段与有效引用']]],
]);
// Both the Pi proposal / schema path and the executed tool path use
// the same vocabulary. A valid negative check is never a failed tool.
const categories=new Map<string,string>();
for(const [category,list] of [
  ['schema','argument_invalid type_mismatch invalid_tool_arguments'],
  ['reference','reference_kind observation_as_text source_missing source_required fact_reference_invalid binding_unknown'],
  ['object','case_unavailable unknown_product product_scope'],['approval','approval_required'],
  ['date','date_unresolved invalid_calendar date_role_conflict'],
  ['selection','quote_ambiguous selector_no_match selector_ambiguous invalid_selector partial_quantity'],
  ['measurement','unit_missing unit_mismatch unit_ambiguous invalid_quantity'],
  ['rule_constant','rule_parameter_unbound quote_not_found unbound_literal'],
  ['comparison','comparison_invalid wrong_subject'],
  ['evidence','evidence_gap evidence_scope_mismatch recheck_incomplete claim_revision_required'],
  ['unsupported','evidence_not_supported'],
  ['applicability','applicability_unchecked applicability_mismatch'],
  ['reference_type','wrong_reference_type'],
  ['source','source_incomplete'],
  ['quota','agent_request_budget agent_turn_limit agent_context_budget agent_token_budget agent_tool_budget'],
  ['cancelled','cancelled user_cancelled chat_cancelled'],
  ['consistency','incompatible_edit stale_draft supplementary supplement_reference supplement_sequence material_changed version_unresolved source_retired'],
  ['permission','permission_denied intent_revision'],['transport','transport timeout service_failure'],
  ['stop','stopped budget_exhausted'],['progress','unchanged specialist_stalled'],
]) for(const name of list.split(' ')) categories.set(name,category);
export function problemCategory(code:string,cause=causeFor(code)){
  return categories.get(code)??categories.get(cause)??cause;
}
const reasons=new Map<string,string>();
for(const [cause,codes] of [
  ['requirement_open','applicability_unchecked applicability_mismatch'],
  ['wrong_subject','check_replacement_invalid check_superseded range_repair_invalid geometry_page_mismatch'],
  ['requirement_open','check_withdrawal_invalid check_conflict range_withdrawal_invalid calculation_pending range_incomplete recheck_incomplete'],
  ['source_missing','source_required source_unreadable metadata_missing quote_not_found rule_parameter_unbound'],
  ['type_mismatch','invalid_quantity partial_quantity selector_no_match selector_ambiguous invalid_selector operator_arguments'],
  ['evidence_gap','calculation_source_missing evidence_invalid evidence_scope_mismatch claim_revision_required evidence_not_supported'],
  ['transport','ocr_transport_error model_transport_error model_network_error model_connection_failed'],
  ['material_changed','chat_file_missing material_changed chat_file_invalid chat_page_invalid invalid_page'],
  ['comparison_invalid','rule_comparison_invalid'],
  ['rule_read_incomplete','rule_reference_missing rule_clause_invalid rule_not_built'],
  ['version_unresolved','rule_version_inactive rule_version_unresolved rule_version_missing'],
  ['stale_draft','revision_conflict draft_expired'],
  ['scope_mismatch','handoff_inconsistent draft_scope_mismatch'],
  ['unchanged','draft_unchanged'],
  ['specialist_stalled','agent_no_progress'],
  ['permission_denied','forbidden denied chat_forbidden approval_denied permission_denied chat_denied access_denied'],
  ['stopped','cancelled user_cancelled chat_cancelled'],
  ['timeout','tool_timeout agent_timeout ocr_timeout model_timeout'],
  ['service_failure','agent_incomplete tool_execution_failed audit_execution_error'],
  ['budget_exhausted','agent_context_budget agent_token_budget agent_tool_budget agent_request_budget agent_turn_limit session_timeout'],
  ['source_retired','context_reference_invalid context_page_missing'],
]) for(const code of codes.split(' ')) reasons.set(code,cause);

export function problem(cause:string,field_path:string,source_ref?:string,available_refs?:string[]):Problem {
  const [expected,repair_options,retryable=true]=remedies.get(cause)??remedies.get('argument_invalid')!;
  return {cause,field_path:field_path.slice(0,180),source_ref,expected,repair_options,retryable,
    ...(available_refs?.length&&{available_refs:available_refs.slice(0,8)})};
}
export function causeFor(code:string) {
  return reasons.get(code)??(remedies.has(code)?code:/^(?:model|ocr|http)_/.test(code)?'service_failure':'argument_invalid');
}
export class ValidationError extends AuditError {
  readonly issues:Problem[];
  constructor(message:string,issues:Problem[],code='task_fact_invalid') {
    super(code,message);
    this.issues=issues;
  }
}
export function invalid(cause:string,message:string,path='',source?:string,refs?:string[]):never {
  throw new ValidationError(message,[problem(cause,path,source,refs)]);
}
export function issuesOf(error:unknown,path:string) {
  if(!(error instanceof AuditError)) throw error;
  if(error instanceof ValidationError)
    return error.issues.map(i=>({...i,field_path:i.field_path||path}));
  return [problem(causeFor(error.code),path)];
}
