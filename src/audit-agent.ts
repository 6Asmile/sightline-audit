import type { ImageContent } from '@earendil-works/pi-ai';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { candidateExecutor, type RulePolicy } from './artifacts.ts';
import { AuditError, type Config } from './config.ts';
import { parseAuditSubmission, parseModelJson, restoreEvidenceBoxes } from './audit-output.ts';
import { checkAuditFindings, createAuditSubagentTools, type AuditPlan, type AuditToolFinding } from './audit-tools.ts';
import { examineSourceBackedProgram } from './audit-source-program.ts';
import { AuditContractRun } from './audit-contract-tools.ts';
import { AuditEvidenceRegistry, type EvidenceRef } from './audit-evidence-registry.ts';
import { confirmPageEvidence } from './audit-grounding.ts';
import { nativeBox } from './annotation-box.ts';
import { recognizeImage } from './models.ts';
import { retryModel } from './model-retry.ts';
import { sourceText } from './ocr-verification.ts';
import type { ObservationPlan } from './observations.ts';
import { checkEvidence, checkPredictionText, checkSchema, type Evidence, type Material, type Prediction, type Task, type Verdict } from './protocol.ts';
import { AUDIT_SUBAGENT_SYSTEM, buildAuditSelfRepairPrompt, buildAuditSubagentPrompt } from './prompts/audit-subagent.ts';
import { JSON_ONLY, UNTRUSTED_INPUT } from './prompts/shared.ts';
import { runAgent, type RunEvent } from './runtime.ts';

export type AuditSubagentTrace = {checks:Map<string,string>;plan?:AuditPlan;findings?:AuditToolFinding[];
  grounding?:{evidence:Evidence;supported:boolean}[]};
type AuditOptions = {
  cfg:Config;task:Task;policy:RulePolicy;visualRequired:boolean;
  base:()=>Pick<Prediction,'audit_unit_id'|'rule_id'|'rule_version'|'trace_id'|'artifact_version'|'latency_ms'|'cost_units'>;
  getImage:(material:Material)=>Promise<ImageContent>;signal?:AbortSignal;onEvent?:(event:RunEvent)=>void;
  trace:AuditSubagentTrace; observation?:ObservationPlan; ocr?:Map<number,ReturnType<typeof recognizeImage>>;
};
const repairable=new Set(['model_json_invalid','invalid_schema','evidence_invalid','required_visual_evidence_missing','prediction_text_invalid','audit_check_conflict','audit_check_missing']);
const identity='audit_investigator';

export function canRepairAuditVerdict(error:unknown, signal?:AbortSignal): error is AuditError {
  return error instanceof AuditError && repairable.has(error.code) && !signal?.aborted;
}

export async function runAuditSubagent(options:AuditOptions) {
  const {cfg,task,policy,signal,onEvent,trace}=options;
  const images=new Map<number,Promise<ImageContent>>();
  const cache=options.ocr ?? new Map<number,ReturnType<typeof recognizeImage>>();
  const knownText=new Map<number,ReturnType<typeof sourceText>>();
  const findings:AuditToolFinding[]=trace.findings ??= [];
  const terminal = policy.executor === candidateExecutor;
  const registry = terminal ? new AuditEvidenceRegistry(task,[policy.rule.rule_text,policy.general,policy.supplement],
    policy.audit_contract?.required_checks.map(row=>row.quote)) : undefined;
  const judge = registry && policy.audit_contract ? new AuditContractRun(task,policy.audit_contract,registry) : undefined;
  const ocrGrounded = new Set<string>();
  const evidenceKey = (proof:Evidence)=>JSON.stringify([proof.material_id,proof.page_index,proof.fact,proof.bbox]);
  const grounded=new Map<string,boolean>();
  let readFailure:AuditError|undefined;
  const retryRead=<T>(run:()=>Promise<T>,requestSignal?:AbortSignal)=>terminal ?
    retryModel(run,{signal:requestSignal ?? signal,onRetry:error=>onEvent?.({type:'start',time:new Date().toISOString(),
      subagent:identity,summary:'正在重试模型读取',code:error instanceof AuditError?'retry_'+error.code:'retry_transport'})}) : run();
  const getImage=(index:number)=>{
    if (signal?.aborted) throw new AuditError('cancelled','审核已取消。');
    const existing=images.get(index);
    if (existing) return existing;
    if (images.size>=8) images.delete(images.keys().next().value!);
    const current=options.getImage(task.materials[index]);
    images.set(index,current);
    return current;
  };
  const groundEvidence=async(evidence:Evidence[])=>{
    const pageClaims=new Map<number,Evidence[]>();
    const compact=(text:string)=>text.normalize('NFKC').replace(/\s+/gu,'');
    const aligned=evidence.map(proof=>{
      if (ocrGrounded.has(evidenceKey(proof))) return proof;
      const index=task.materials.findIndex(row=>row.material_id===proof.material_id && row.page_index===proof.page_index);
      const matches=knownText.get(index)?.filter(row=>compact(row.text)===compact(proof.fact)) ?? [];
      if (matches.length===1) {
        const bbox=matches[0].bbox;
        if (proof.bbox) {
          const [x1,y1,x2,y2]=bbox, [left,top,right,bottom]=proof.bbox;
          const overlap=Math.max(0,Math.min(x2,right)-Math.max(x1,left))*Math.max(0,Math.min(y2,bottom)-Math.max(y1,top));
          if (overlap<0.65*(x2-x1)*(y2-y1)) throw new AuditError('evidence_invalid','证据标记区域与原图文字位置不符。');
        }
        return {...proof,bbox};
      }
      const previous=grounded.get(evidenceKey(proof));
      if (previous===false) throw new AuditError('evidence_invalid','原图不支持第 '+proof.page_index+' 页的证据。');
      if (previous===undefined) {
        const claims=pageClaims.get(index) ?? [];
        claims.push(proof);
        pageClaims.set(index,claims);
      }
      return proof;
    });
    const checkPage=async([index,claims]:[number,Evidence[]])=>{
      for (let offset=0;offset<claims.length;offset+=8) {
        const group=claims.slice(offset,offset+8);
        const image=await getImage(index);
        const supported=await retryRead(()=>confirmPageEvidence(cfg,image,group,signal,onEvent,terminal));
        group.forEach((proof,position)=>{
          grounded.set(evidenceKey(proof),supported[position]);
          if (terminal) (trace.grounding ??= []).push({evidence:proof,supported:supported[position]});
        });
        if (supported.includes(false)) throw new AuditError('evidence_invalid','原图不支持第 '+group[0].page_index+' 页的证据或标记位置。');
      }
    };
    const batches=[...pageClaims.entries()];
    const parallel=terminal ? Math.min(4,Math.max(1,cfg.modelConcurrency)) : 1;
    for (let start=0;start<batches.length;start+=parallel) {
      const checked=await Promise.allSettled(batches.slice(start,start+parallel).map(checkPage));
      const failure=checked.find(result=>result.status==='rejected');
      if (failure) throw failure.reason;
    }
    return aligned;
  };
  const combine=(toolSignal?:AbortSignal)=>signal && toolSignal ? AbortSignal.any([signal,toolSignal]) : signal ?? toolSignal;
  const runOcr=async(index:number,toolSignal?:AbortSignal)=>{
    try {
      const existing=cache.get(index);
      const active=combine(toolSignal);
      const pending=existing ?? getImage(index).then(image=>retryRead(()=>recognizeImage(cfg,image,active),active));
      if (!existing) cache.set(index,pending);
      const read=await pending;
      if (!knownText.has(index)) knownText.set(index,sourceText(await getImage(index),read.content,task,index));
      const content = registry ? registry.addOcr(knownText.get(index)!,task.materials[index].role) : read.content;
      return {...read,content,...(existing && {usage:undefined})};
    } catch(error) {
      cache.delete(index);
      readFailure=error instanceof AuditError ? error : new AuditError('ocr_failed','无法读取该源页文字。');
      throw readFailure;
    }
  };
  const validate=async(candidate:unknown)=>{
    if (!candidate || typeof candidate!=='object' || Array.isArray(candidate))
      throw new AuditError('invalid_schema','请提交一个结论对象。');
    const raw=candidate as Verdict & {evidence_refs?:EvidenceRef[]};
    if (registry) {
      const refs = Array.isArray(raw.evidence_refs) ? raw.evidence_refs :
        Array.isArray(raw.evidence) ? raw.evidence.map(proof=>registry.reference(proof)) : undefined;
      if (!refs) throw new AuditError('evidence_invalid','提交时请提供原图证据引用列表。');
      const required=judge?.evidenceFor(raw) ?? [];
      const selected=refs.filter(ref=>ref && typeof ref.source_id==='string');
      if (selected.length!==refs.length) throw new AuditError('evidence_invalid','证据引用须包含来源 ID。');
      const resolved=[...selected,...required.filter(id=>!selected.some(ref=>ref.source_id===id)).map(source_id=>({source_id}))]
        .map(ref=>registry.resolve(ref));
      for (const {source,evidence} of resolved) if (source.kind==='ocr') ocrGrounded.add(evidenceKey(evidence));
      const {evidence_refs: _, ...verdict}=raw;
      candidate={...verdict,evidence:resolved.map(row=>row.evidence)};
    }
    const settled=candidate as Verdict;
    if (Array.isArray(settled.evidence) && settled.evidence.some(item=>item && typeof item==='object' && 'bbox_2d' in item && !nativeBox(item.bbox_2d)))
      throw new AuditError('evidence_invalid','证据坐标须是整图 0..1000 的有效左上右下坐标。');
    const verdict=restoreEvidenceBoxes(settled);
    const prediction:Prediction={...verdict,...options.base(),execution_status:'completed'};
    checkSchema(cfg,'output',prediction);
    try {
      checkPredictionText(prediction);
      if (prediction.applicability==='not_applicable' && (prediction.label!=='pass' || prediction.reason_code!=='rule_not_applicable') ||
          prediction.applicability==='unknown' && prediction.label!=='ambiguous')
        throw new AuditError('prediction_text_invalid','适用性与三态结论不一致。');
    } catch(error) {
      if (!(error instanceof AuditError)) throw error;
      throw new AuditError('prediction_text_invalid',error.message);
    }
    try {
      checkEvidence(task,verdict.evidence);
      if (verdict.evidence.some(item=>item.rule_quote!==undefined &&
        ![policy.rule.rule_text,policy.general,policy.supplement].some(text=>text.includes(item.rule_quote!))))
        throw new AuditError('wrong_rule_quote','证据所用引文不在冻结规则中。');
    } catch(error) {
      if (!(error instanceof AuditError)) throw error;
      throw new AuditError('evidence_invalid',error.message);
    }
    if (options.visualRequired && verdict.applicability==='applicable' && !verdict.evidence.length)
      throw new AuditError('required_visual_evidence_missing','适用的审核结论需要当前材料的图像证据。');
    if (!judge) checkAuditFindings(verdict,findings,trace.plan);
    if (!judge && verdict.label==='pass' && verdict.applicability==='applicable' && options.observation &&
        !findings.some(finding=>finding.tool==='evaluate_observation_facts'))
      throw new AuditError('audit_check_missing','冻结规则声明的结构化观察尚未执行。');
    const evidence=await groundEvidence(verdict.evidence);
    if (verdict.label==='pass') await groundEvidence(findings.flatMap(finding=>finding.evidence ?? []));
    return {...verdict,evidence};
  };
  const recordContractFinding=(result:ReturnType<AuditContractRun['verify']>,label:Verdict['label'])=>{
    trace.checks.set(result.check_id,'冻结核验 '+result.check_id);
    findings.push({tool:'verify_deterministic_rule',label,detail:result.check_id+' · '+result.reason_code,
      check_id:result.check_id,passed:result.passed,source_ids:result.source_ids});
  };
  const inspect=async(image:ImageContent,focus:string,question:string,toolSignal?:AbortSignal,index?:number,checkId?:string)=>{
    const visualChecks=judge?.contract.required_checks.filter(row=>row.operator==='visual_condition' && !row.when &&
      (!row.role || index!==undefined && task.materials[index]?.role===row.role)) ?? [];
    const inferred=visualChecks.length===1 ? visualChecks[0] : undefined;
    const check=checkId ? judge?.check(checkId,index) : inferred;
    const active=combine(toolSignal);
    const response=await retryRead(()=>runAgent(cfg,{role:'vision',maxTurns:1,images:[image],signal:active,subagent:identity,onEvent,
      system:AUDIT_SUBAGENT_SYSTEM,prompt:[UNTRUSTED_INPUT,'只描述这一页的局部事实。看不清时标记不可读，不判断整单。',
        JSON.stringify({focus,question,...(check && {check:{id:check.id,quote:check.quote,instruction:check.instruction}})}),JSON_ONLY,
        ...(check ? ['按这个结构输出 {"facts":[{"fact":"同页明确可证的事实","state":"readable","assessment":"satisfied","bbox_2d":[100,100,700,300]}]}。示例坐标不可照抄。每一条 facts 都在同一个对象内写 assessment（satisfied / violated / unknown），它表示对上述冻结核验项的支持情况。只能用这一页明确可见的事实，信息不足为 unknown。表格完整清晰时可给 table_complete:true。清晰可见的载体可给 carrier（outer/attached_tag），可确认存在或不存在作废标记时可给 void_mark 布尔值。'] : []), registry ?
          'facts 每项给可在同一页独立确认的 fact、state（readable/occluded/absent/unreadable）及 bbox_2d（整图左上右下 0..1000）。只观察，不抄写申报或规则。看不到全区域时不能声称缺失。' :
          '字段为 facts 数组，每项可给 fact 和 bbox_2d。'].join('\n')}),active);
    const result = parseModelJson(response.text);
    if (!registry || index===undefined) return result;
    const facts=registry.addVision(result,task.materials[index],check?.id);
    const sources=facts.filter(fact=>fact.assessment!==undefined).map(fact=>fact.id);
    if (!judge || check?.operator!=='visual_condition' || check.when || !sources.length) return {facts};
    const finding=judge.verify({check_id:check.id,source_ids:sources});
    recordContractFinding(finding,finding.passed===true?'pass':finding.passed===false?'reject':'ambiguous');
    return {facts,verified_check:finding};
  };
  const tools=createAuditSubagentTools({task,observation:options.observation,declaredObservation:true,getImage,runOcr,inspect,validate,checkAware:Boolean(judge),
    onPlan:plan=>{trace.plan=plan;},recordCheck:(name,summary)=>trace.checks.set(name,summary),recordFinding:finding=>findings.push(finding)});
  const submission:{accepted?:Verdict; issue?:AuditError; attempted?:boolean} = {};
  const program = judge?.contract.program;
  let programCandidate:(Omit<Verdict,'evidence'>&{evidence_refs:EvidenceRef[]})|undefined;
  let programRechecked=false;
  const examine = defineTool({
    name:'examine_rule_sources',label:'执行原页结构化核验',
    description:'按冻结规则读取原图、OCR 和申报并核算，返回已核销的结论及证据 ID。',
    parameters:{type:'object',additionalProperties:false,properties:{}},
    async execute(_id,_input,toolSignal) {
      if (!judge || !program || !registry) throw new AuditError('invalid_audit_contract','缺少冻结核验程序。');
      if (programCandidate) return {content:[{type:'text',text:JSON.stringify(programCandidate)}],details:{summary:'已核对冻结核验项'}};
      if (judge.applicability!=='applicable') {
        const notApplicable=judge.applicability==='not_applicable';
        programCandidate={label:notApplicable?'pass':'ambiguous',applicability:judge.applicability,
          reason_code:notApplicable?'rule_not_applicable':'applicability_unknown',
          reason:notApplicable?'申报不满足本规则的适用条件。':'申报中的规则适用条件无法确认。',evidence_refs:[]};
        return {content:[{type:'text',text:JSON.stringify(programCandidate)}],details:{summary:'已核对适用条件'}};
      }
      const source:Parameters<typeof examineSourceBackedProgram>[0]={program,task,rule:policy.rule.rule_text,image:getImage,
        ocr:async index=>{await runOcr(index,toolSignal); return knownText.get(index) ?? [];},
        inspect:async (question,indexes)=>{
          const active=combine(toolSignal);
          const images=await Promise.all(indexes.map(getImage));
          let response:Awaited<ReturnType<typeof runAgent>>;
          try {
            response=await retryRead(()=>runAgent(cfg,{role:'vision',maxTurns:1,images,
              signal:active,subagent:identity,onEvent,system:AUDIT_SUBAGENT_SYSTEM,prompt:question}),active);
          } catch(error) {
            if (error instanceof AuditError) readFailure=error;
            throw error;
          }
          try { return parseAuditSubmission(response.text); }
          catch(error) {
            if (!(error instanceof AuditError) || error.code!=='model_json_invalid') throw error;
            return undefined;
          }
        }};
      let proof=await examineSourceBackedProgram(source);
      if (!proof?.evidence.length && !signal?.aborted && !toolSignal?.aborted)
        proof=await examineSourceBackedProgram(source);
      if (!proof?.evidence.length) throw new AuditError('evidence_invalid','缺少能独立支持核验的原页观察。');
      const {evidence,...rest}=proof;
      const refs=evidence.map(item=>registry.addProgramEvidence(item,task));
      const finding=judge.recordProgram(proof.label,proof.reason_code,refs.map(ref=>ref.source_id));
      trace.checks.set(finding.check_id,'冻结核验 '+finding.check_id);
      const entry={tool:'examine_rule_sources',label:proof.label,detail:finding.reason_code,...finding};
      const old=findings.findIndex(item=>item.check_id===finding.check_id);
      if (old===-1) findings.push(entry);
      else findings[old]=entry;
      programCandidate={...rest,evidence_refs:refs};
      return {content:[{type:'text',text:JSON.stringify(programCandidate)}],details:{summary:'已核对冻结核验项'}};
    },
  });
  const submit = defineTool({
    name:'submit_verdict', label:'提交审单结论',
    description:'单独调用。通过后完成本次审核；若返回问题，请在当前会话仅补正这些字段。',
    parameters:program ? {type:'object',additionalProperties:false,properties:{}} :
      {type:'object',additionalProperties:false,required:['label','applicability','reason_code','reason','evidence_refs'],
      properties:{
        label:{type:'string',enum:['pass','reject','ambiguous']},
        applicability:{type:'string',enum:['applicable','not_applicable','unknown']},
        reason_code:{type:'string'},reason:{type:'string'},
        evidence_refs:{type:'array',maxItems:40,items:{type:'object',additionalProperties:false,required:['source_id'],
          properties:{source_id:{type:'string'},quote_id:{type:'string'}}}},
      }},
    async execute(_id,candidate) {
      try {
        if (program && !programCandidate) throw new AuditError('audit_check_missing','请先执行原页结构化核验。');
        submission.accepted = await validate(programCandidate ?? candidate);
        trace.checks.set('submit_verdict','已提交结论与证据');
        return {content:[{type:'text',text:'结论已提交。'}],details:{summary:'结论与证据已提交',ok:true,code:undefined as string|undefined},terminate:true};
      } catch(error) {
        if (!(error instanceof AuditError) || signal?.aborted) throw error;
        submission.issue = error;
        const recheck=Boolean(program && programCandidate && !programRechecked && error.code==='evidence_invalid');
        if (recheck) {
          programRechecked=true;
          programCandidate=undefined;
        }
        const field = error.code.startsWith('evidence') || error.code==='required_visual_evidence_missing' ? 'evidence' :
          error.code.startsWith('audit_check') ? 'required_checks' : error.code==='applicability_mismatch' ? 'applicability' : 'verdict';
        const message=recheck?error.message+'请在当前会话再调用一次 examine_rule_sources，以原图重新取证后再提交。':error.message;
        return {content:[{type:'text',text:JSON.stringify({ok:false,issues:[{field,code:error.code,message}]})}],
          details:{summary:'结论需要补正',ok:false,code:error.code}};
      }
    },
  });
  const references=task.materials.map(({material_id,page_index,role},index)=>({material_id,page_index,role,image_index:index+1}));
  const observations:string[]=[];
  let direct:ImageContent[]=[];
  if (program) direct=[];
  else if (references.length<=8) direct=await Promise.all(references.map((_,index)=>getImage(index)));
  else {
    for (let start=0;start<references.length;start+=6) {
      const group=references.slice(start,start+6);
      const result=await runAgent(cfg,{role:'vision',maxTurns:1,subagent:identity,onEvent,signal,system:AUDIT_SUBAGENT_SYSTEM,
        images:await Promise.all(group.map(page=>getImage(page.image_index-1))),
        prompt:[UNTRUSTED_INPUT,'根据冻结原文记录这一批源页的可见事实与不确定项。保留原始材料编号、页码和位置。只做观察。',
          JSON.stringify({rule:policy.rule.rule_text,materials:group})].join('\n')});
      observations.push(result.text.slice(0,4500));
    }
  }
  const submitInstructions = [
    '先用 ocr_material 读取需要逐字比对的文字，或用 inspect_page_region 获取局部视觉事实的来源 ID。',
    '同一轮并行发出互不依赖的原页读取和已有来源的核验。等工具给出来源 ID 后再发出依赖它的核验。已经核销的同一组参数无需再查。',
    '最后单独调用 submit_verdict。evidence_refs 仅引用 O 或 V 来源与可选 Q 引文。M 申报值只用于比对。提交失败时只补正 issues 中的字段。',
    ...(judge ? [
      ...(task.materials.length<=1 || judge.contract.required_checks.length<=2 ?
        ['直接发出所需读页和核验工具，不用为简单任务单独编写一轮计划。'] : []),
      '适用性由冻结条件得出，按下面的 applicability 提交。适用且需要通过时按 check_id 核销全部适用的必做项。',
      '视觉条件使用 inspect_page_region 并传相应 check_id；返回 verified_check 时这项已核销。其余核验使用 verify_deterministic_rule，source_ids 填工具实际返回的 id。对 text_exact 或 model_match 的 observed 填来源原文中的目标值，保留大小写。已有明确独立违规时驳回，遮挡或待查且无确认违规时待确认。',
      JSON.stringify({applicability:judge.applicability,contract:judge.contract}),
    ] : []),
    JSON.stringify(registry?.context()),
  ].join('\n');
  const prompt=buildAuditSubagentPrompt(policy,task,observations,terminal ? submitInstructions : undefined);
  if (terminal) {
    const replaced = new Set(['validate_verdict_contract',...(judge?['verify_deterministic_rule','check_cross_page_consistency','evaluate_observation_facts']:[]),
      ...(judge && (task.materials.length<=1 || judge.contract.required_checks.length<=2)?['write_audit_plan']:[])]);
    const deterministicTool = judge?.tool(recordContractFinding);
    const result=await retryRead(()=>runAgent(cfg,{role:'vision',maxTurns:10,skills:['audit-investigator','evidence-grounding'],
      system:AUDIT_SUBAGENT_SYSTEM,prompt:program ?
        (programCandidate?'原页核验已有结果。单独调用 submit_verdict，无需参数。' :
          '此任务有冻结的原页核验程序。先单独调用 examine_rule_sources。获得已核验结果后单独调用 submit_verdict，两个工具都无需参数。') : prompt,
      images:direct,tools:program ? [examine,submit] : [...tools.filter(tool=>!replaced.has(tool.name)),...(deterministicTool?[deterministicTool]:[]),submit],signal,subagent:identity,onEvent,
      terminalTool:{name:submit.name,accepted:()=>Boolean(submission.accepted),onAttempt:()=>{submission.attempted=true;}}}));
    if (submission.accepted) return {...result,verdict:submission.accepted};
    if (program && !programCandidate && readFailure) throw readFailure;
    if (submission.issue) throw submission.issue;
    if (submission.attempted) throw new AuditError('invalid_schema','最后一次结构化提交无效。');
    if (readFailure) throw readFailure;
    if (programCandidate) return {...result,verdict:await validate(programCandidate)};
    return {...result,verdict:await validate(parseAuditSubmission(result.text))};
  }
  const resolveVerdict=async(extra='')=>{
    const response=await runAgent(cfg,{role:'vision',maxTurns:10,skills:['audit-investigator','evidence-grounding'],system:AUDIT_SUBAGENT_SYSTEM,
      prompt:[prompt,extra].filter(Boolean).join('\n\n'),images:direct,tools,signal,subagent:identity,onEvent});
    if (readFailure) throw readFailure;
    return response;
  };
  let response=await resolveVerdict();
  try { return {...response,verdict:await validate(parseModelJson(response.text))}; }
  catch(error) {
    if (!canRepairAuditVerdict(error,signal)) throw error;
    onEvent?.({type:'start',time:new Date().toISOString(),subagent:identity,summary:'正在修正结论和证据格式',code:error.code});
    response=await resolveVerdict(buildAuditSelfRepairPrompt(response.text,error.code,error.message));
    return {...response,verdict:await validate(parseModelJson(response.text))};
  }
}
