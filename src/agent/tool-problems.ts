import { AuditError } from '../config.ts';

// Retain the public error code. The narrower cause is for the next Pi decision.
export type Problem = {
  cause:string; field_path:string; source_ref?:string; expected:string;
  available_refs?:string[]; repair_options:string[]; retryable:boolean;
};
type Remedy = [expected:string, options:string[], retryable?:boolean];
const remedies=new Map<string,Remedy>([
  ['observation_missing',['当前可用的原话或同页观察',['引用已读观察编号或逐字引文','未查看该页时先读材料']]],
  ['observation_mismatch',['与观察引用一致的附件和页码',['每页分别记录理解','同页观察可以省略附件和页码']]],
  ['reference_kind',['当前有效的事实引用',['从 fact_options 中选择对应的原话、申报或已读观察','把规则引用用于选规或比较，附件引用用于选页']]],
  ['source_missing',['本任务已登记的来源',['查看来源目录','选择有效引用']]],
  ['source_retired',['未撤销的事实或资料',['查阅现有资料','引用新的更正']]],
  ['quote_mismatch',['逐字匹配来源的连续片段',['缩小引文','分段引用']]],
  ['wrong_message',['该字段实际出现的消息',['选择对应消息引用','沿用已登记事实']]],
  ['environment_as_fact',['平台信息只读',['省略未改动的字段','引用真实的用户指定值']]],
  ['date_unresolved',['唯一且合法的审核日期',['核对日期用途','询问审核日期']]],
  ['date_role_conflict',['审核日期与商品或材料日期分开',['沿用有效审核日期','核对用户原话']]],
  ['invalid_calendar',['有效的公历日期',['核实年月日']]],
  ['type_mismatch',['字段类型与原文一致',['更正类型','核对原文']]],
  ['unit_mismatch',['同一量纲且换算后数值相等',['连同原单位引用','检查数值和单位']]],
  ['declaration_missing',['同名申报字段的实际值和对应出处',['在 declarations 或 metadata 中给出字段值和匹配的来源','非申报项可用 remove 撤销，理解可写入 interpretations']]],
  ['fact_conflict',['同一字段只保留一份有效事实',['仅提交变更项','撤销失效事实']]],
  ['material_changed',['当前有效的材料与实际页码',['核对可用材料','按新范围重新查看']]],
  ['comparison_invalid',['其他已读候选及其真实差异',['省略重复或已选版本','核对不同候选的原文']]],
  ['rule_read_incomplete',['完整读过的当前规则引用',['核对未读条款','读取剩余内容']]],
  ['version_unresolved',['版本与审核日期有依据',['查看版本依据','确认适用时间']]],
  ['stale_draft',['当前事项的最新有效草稿',['检查任务与草稿的变化']]],
  ['scope_mismatch',['草稿与当前任务的核验范围一致',['对照缺失事实和材料','确认核验目标']]],
  ['specialist_stalled',['有变化的审核依据',['核实未解决的计算或材料','比较候选条文','核对最新申报或询问缺失信息']]],
  ['unchanged',['新增有效信息或已有草稿',['复核已有结果','检查未解决的问题']]],
  ['permission_denied',['用户允许的操作',['保留现有结果'],false]],
  ['stopped',['任务已停止',[],false]],
  ['timeout',['操作未完成',['检查当前状态'],false]],
  ['service_failure',['服务未返回有效结果',['保留已取得的结果'],false]],
  ['budget_exhausted',['剩余预算足够',['总结已完成的部分'],false]],
  ['argument_invalid',['符合工具定义的参数',['检查字段与有效引用']]],
]);
const reasons=new Map<string,string>();
for(const [cause,codes] of [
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
  return reasons.get(code)??(/^(?:model|ocr|http)_/.test(code)?'service_failure':'argument_invalid');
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
