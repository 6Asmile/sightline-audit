import { defineTool } from '@earendil-works/pi-coding-agent';
import { AuditError } from './config.ts';
import { evaluateAuditApplicability, evaluateAuditCondition, readAuditMetadata, type AuditContract, type RequiredCheck } from './audit-contract.ts';
import { type AuditEvidenceRegistry, type ImageSource, type ObservationState } from './audit-evidence-registry.ts';
import { runCrossPageConsistencyCheck, runDeterministicCheck, type CrossPageConsistencyParams, type DeterministicCheckParams } from './audit-tools.ts';
import type { Label, Task, Verdict } from './protocol.ts';

type Pair = {key:string;value?:string|null;state:ObservationState};
type Finding = {check_id:string;passed:boolean|null;source_ids:string[];reason_code:string};
const stateValues = ['readable','occluded','absent','unreadable'] as const;

export function checkExactText(observed:string, expected:string, operation:'equals'|'contains', caseSensitive=true,nfkc=false) {
  const normalize=(text:string)=>{
    const value=nfkc ? text.normalize('NFKC') : text;
    return caseSensitive ? value : value.toLowerCase();
  };
  const left=normalize(observed),right=normalize(expected);
  return operation==='contains' ? left.includes(right) : left===right;
}

export function checkMapping(pairs:Pair[], expected:ReadonlyMap<string,string>, complete:boolean):boolean|null {
  if (!expected.size) return null;
  const observed=new Map<string,string>();
  let incomplete=!complete;
  for (const {key,value,state} of pairs) {
    if (state==='occluded' || state==='unreadable' || state==='readable' && !value) {
      incomplete=true;
      continue;
    }
    if (state==='absent') {
      if (complete && expected.has(key)) return false;
      continue;
    }
    if (value && (!expected.has(key) || expected.get(key)!==value || observed.has(key))) return false;
    if (value) observed.set(key,value);
  }
  if (expected.size!==observed.size) return incomplete ? null : false;
  return incomplete ? null : true;
}

function pairing(value:unknown) {
  if (!Array.isArray(value)) return new Map<string,string>();
  const result=new Map<string,string>();
  for (const item of value) {
    const key=item?.key ?? item?.component_id;
    const model=item?.value ?? item?.model;
    if (typeof key!=='string' || !key || typeof model!=='string' || !model || result.has(key)) return new Map<string,string>();
    result.set(key,model);
  }
  return result;
}

type PageRead = {source_id:string;material_number?:string;model?:string;valid_from?:string;valid_until?:string;void_mark?:boolean};
type CheckInput = {
  check_id:string; source_ids:string[]; observed?:string; secondary?:string; tertiary?:string;
  carrier?:string; observed_pairs?:Pair[]; table_complete?:boolean; pages?:PageRead[];
};
const nullable = (row:ImageSource) => row.state==='occluded' || row.state==='unreadable';
const contains = (row:ImageSource,value:string) => row.state==='readable' && row.fact.normalize('NFKC').includes(value.normalize('NFKC'));
const allowedValues = (sources:ImageSource[],values:(string|undefined)[]) =>
  values.every(value=>value===undefined || Boolean(value) && sources.some(source=>contains(source,value)));

export class AuditContractRun {
  private readonly results=new Map<string,Finding>();

  private readonly task:Task;
  readonly contract:AuditContract;
  private readonly registry:AuditEvidenceRegistry;

  constructor(task:Task, contract:AuditContract, registry:AuditEvidenceRegistry) {
    this.task=task;
    this.contract=contract;
    this.registry=registry;
  }

  get applicability() { return evaluateAuditApplicability(this.task,this.contract); }

  check(id:string,index?:number) {
    const check=this.contract.required_checks.find(row=>row.id===id);
    if (!check || index!==undefined && check.role && this.task.materials[index]?.role!==check.role)
      throw new AuditError('audit_check_missing','请选择冻结清单中适合此材料的核验项。');
    return check;
  }

  private expected(check:RequiredCheck) {
    return check.expected ? 'literal' in check.expected ? check.expected.literal :
      readAuditMetadata(this.task,check.expected.metadata) : undefined;
  }

  private checkSources(check:RequiredCheck, input:CheckInput) {
    const sources=input.source_ids.map(id=>this.registry.image(id));
    if (check.role && sources.some(source=>source.role!==check.role))
      throw new AuditError('evidence_invalid','核验引用的材料用途与冻结要求不符。');
    const forbidden=this.contract.evidence_policy.forbidden_link_fields;
    if (sources.some(source=>forbidden.some(field=>source.fact.normalize('NFKC').trimStart().startsWith(field.normalize('NFKC')))))
      throw new AuditError('evidence_invalid','这个来源包含规则禁止用于关联的字段。');
    return sources;
  }

  private evaluate(check:RequiredCheck, input:CheckInput, sources:ImageSource[]) {
    const {operator}=check;
    const expected=this.expected(check);
    if (operator==='material_presence') {
      return {passed:this.task.materials.some(page=>page.role===check.role)};
    }
    if (!sources.length) throw new AuditError('evidence_invalid','请先读取原材料并引用证据来源 ID。');
    if (check.source_label && input.observed && !sources.some(row=>contains(row,check.source_label!) && contains(row,input.observed!)))
      throw new AuditError('evidence_invalid','比对值必须来自冻结清单指定的原文标签。');
    if (!allowedValues(sources,[input.observed,input.secondary,input.tertiary]))
      throw new AuditError('evidence_invalid','待比对的文字必须出现在所引用的可读原图证据中。');
    if (operator==='visual_condition') {
      const results=sources.filter(row=>row.kind==='vision' && row.check_id===check.id).map(row=>nullable(row)?'unknown':row.assessment);
      if (!results.length) throw new AuditError('audit_check_missing','请用局部复核工具观察该冻结核验项。');
      return {passed:results.every(result=>result==='satisfied')?true:results.every(result=>result==='violated')?false:null};
    }
    if (operator==='text_exact') {
      if (typeof expected!=='string') return {passed:null};
      const passed=input.observed===undefined ? sources.some(nullable)?null : sources.every(row=>row.state==='absent')?false:null :
        checkExactText(input.observed,expected,check.operation==='contains'?'contains':'equals',check.case_sensitive,check.nfkc);
      return {passed};
    }
    if (operator==='mapping_match') {
      if (!input.observed_pairs?.length) return {passed:null};
      for (const pair of input.observed_pairs) {
        const linked=sources.some(row=>row.fact.includes(pair.key) &&
          (pair.state==='readable' ? Boolean(pair.value && contains(row,pair.value)) : row.state===pair.state));
        if (!linked) throw new AuditError('evidence_invalid','每一项配对都需要同一条原图观察支持。');
      }
      return {passed:checkMapping(input.observed_pairs,pairing(expected),
        input.table_complete===true && sources.some(row=>row.kind==='vision' && row.table_complete))};
    }
    if (operator==='cross_page_consistency') {
      const items:CrossPageConsistencyParams['items']= (input.pages ?? []).map(page=>{
        const source=sources.find(row=>row.id===page.source_id);
        if (!source || !allowedValues(sources.filter(row=>row.material_id===source.material_id&&row.page_index===source.page_index),
            [page.material_number,page.model,page.valid_from,page.valid_until]))
          throw new AuditError('evidence_invalid','跨页字段必须来自对应原页。');
        const {source_id:_,...fields}=page;
        const {material_id,page_index,role}=source;
        if (page.void_mark!==undefined && (source.state!=='readable' || source.void_mark!==page.void_mark))
          throw new AuditError('evidence_invalid','作废标记需要清晰的原页观察。');
        return {...fields,material_id,page_index,role:role as CrossPageConsistencyParams['items'][number]['role']};
      });
      const result=runCrossPageConsistencyCheck({items});
      return {passed:result.passed,reason_code:result.reason_code};
    }
    if (sources.every(nullable)) return {passed:null};
    if (operator==='carrier_threshold' && input.carrier!==undefined &&
        !sources.some(row=>row.kind==='vision' && row.state==='readable' && row.carrier===input.carrier))
      throw new AuditError('evidence_invalid','载体类型需要由已登记的原页观察支持。');
    const result=runDeterministicCheck({
      check_type:operator as DeterministicCheckParams['check_type'],operation:check.operation,
      observed:input.observed,secondary:input.secondary,tertiary:input.tertiary,
      expected:typeof expected==='string'||typeof expected==='number'?expected:undefined,
      threshold:check.threshold,prefix:check.prefix,digits:check.digits,carrier:input.carrier,
    },this.task);
    return {passed:result.passed,reason_code:result.reason_code};
  }

  recordProgram(label:Label, reason_code:string, source_ids:string[]) {
    const check=this.contract.required_checks.find(check=>check.operator==='source_backed_program');
    if (!this.contract.program || !check) throw new AuditError('invalid_audit_contract','冻结规则没有来源核验程序。');
    for (const id of source_ids) this.registry.image(id);
    const finding:Finding={check_id:check.id,passed:label==='ambiguous'?null:label==='pass',source_ids,reason_code};
    this.results.set(check.id,finding);
    return finding;
  }

  verify(input:CheckInput) {
    const check=this.check(input.check_id);
    if (check.when && evaluateAuditCondition(this.task,check.when)!==true)
      throw new AuditError('audit_check_missing','这项检查的适用条件没有成立。');
    if (check.operator==='source_backed_program')
      throw new AuditError('audit_check_missing','请先调用 examine_rule_sources 执行冻结的来源核验程序。');
    const sources=this.checkSources(check,input);
    const result=this.evaluate(check,input,sources);
    const next:Finding={check_id:check.id,passed:result.passed,source_ids:[...new Set(input.source_ids)],
      reason_code:result.reason_code ?? (result.passed===true?'check_passed':result.passed===false?'check_failed':'check_unknown')};
    const previous=this.results.get(check.id);
    if (previous && previous.passed!==null && next.passed===null) return previous;
    if (previous && previous.passed!==null && previous.passed!==next.passed) {
      next.passed=null;
      next.reason_code='material_conflict';
      next.source_ids=[...new Set([...previous.source_ids,...next.source_ids])];
    }
    if (previous?.reason_code==='material_conflict') return previous;
    this.results.set(check.id,next);
    return next;
  }

  evidenceFor(verdict:Verdict):string[] {
    if (verdict.applicability!==this.applicability)
      throw new AuditError('applicability_mismatch','适用性由冻结条件单独求值。当前结果为 '+this.applicability+'。');
    if (this.applicability!=='applicable') return [];
    const active=this.contract.required_checks.filter(check=>!check.when || evaluateAuditCondition(this.task,check.when)!==false);
    if (verdict.label==='pass' && !active.length)
      throw new AuditError('audit_check_missing','没有适用且已核销的必做检查，不能提交通过。');
    const missing=active.filter(check=>this.results.get(check.id)?.passed!==true);
    const failures=active.filter(check=>this.results.get(check.id)?.passed===false);
    if (verdict.label==='pass' && missing.length)
      throw new AuditError('audit_check_missing','以下冻结必做项未核验通过：'+missing.map(check=>check.id).join('、'));
    if (verdict.label==='reject' && !failures.length)
      throw new AuditError('audit_check_conflict','驳回需要一项已确认的独立违规；遮挡、不可读或同级冲突属于待确认。');
    if (verdict.label==='ambiguous' && failures.length)
      throw new AuditError('audit_check_conflict','已确认的独立违规为 '+failures.map(check=>check.id).join('、')+'。');
    if (verdict.label==='ambiguous' && active.length && !missing.length)
      throw new AuditError('audit_check_conflict','所有适用的冻结必做项已核验通过。');
    return [...new Set((verdict.label==='reject'?failures:active).flatMap(check=>this.results.get(check.id)?.source_ids ?? []))];
  }

  tool(record:(result:Finding,label:Label)=>void) {
    const string={type:'string' as const,maxLength:500};
    const evaluated=new Set<string>();
    return defineTool({
      name:'verify_deterministic_rule',label:'核销冻结检查',
      description:'引用原页来源核销指定检查项。传入 check_id 和 source_ids。等式、阈值和适用条件由冻结清单决定。',
      parameters:{type:'object',additionalProperties:false,required:['check_id','source_ids'],properties:{
        check_id:string,source_ids:{type:'array',maxItems:48,items:string},observed:string,secondary:string,tertiary:string,carrier:string,
        table_complete:{type:'boolean'},observed_pairs:{type:'array',maxItems:200,items:{type:'object',additionalProperties:false,
          required:['key','state'],properties:{key:string,value:{type:['string','null']},state:{type:'string',enum:stateValues}}}},
        pages:{type:'array',maxItems:48,items:{type:'object',additionalProperties:false,required:['source_id'],properties:{
          source_id:string,material_number:string,model:string,valid_from:string,valid_until:string,void_mark:{type:'boolean'},
        }}},
      }},
      execute:async (_id,raw)=>{
        try {
          const input=raw as unknown as CheckInput;
          const normalized={...input,source_ids:[...new Set(input.source_ids)].sort()};
          const key=JSON.stringify(normalized,(_key,value)=>value && typeof value==='object' && !Array.isArray(value) ?
            Object.fromEntries(Object.keys(value).sort().map(name=>[name,value[name]])) : value);
          const cached=evaluated.has(key) ? this.results.get(input.check_id) : undefined;
          const result=cached ?? this.verify(normalized);
          if (!cached) {
            if (evaluated.size===192) evaluated.delete(evaluated.values().next().value!);
            evaluated.add(key);
            record(result,result.passed===true?'pass':result.passed===false?'reject':'ambiguous');
          }
          const summary=cached?'该项已核验过，勿重复调用':'已核销 '+result.check_id;
          return {content:[{type:'text',text:JSON.stringify(cached?{...result,reused:true,message:summary}:result)}],
            details:{summary,ok:true,code:undefined as string|undefined}};
        } catch(error) {
          if (!(error instanceof AuditError)) throw error;
          return {content:[{type:'text',text:JSON.stringify({ok:false,code:error.code,message:error.message})}],
            details:{summary:'核验需要补正',ok:false,code:error.code}};
        }
      },
    });
  }
}
