import type { ImageContent } from '@earendil-works/pi-ai';
import type { RulePolicy } from './artifacts.ts';
import { AuditError, type Config } from './config.ts';
import { parseModelJson, restoreEvidenceBoxes } from './audit-output.ts';
import { checkAuditFindings, createAuditSubagentTools, type AuditPlan, type AuditToolFinding } from './audit-tools.ts';
import { confirmPageEvidence } from './audit-grounding.ts';
import { nativeBox } from './annotation-box.ts';
import { recognizeImage } from './models.ts';
import { sourceText } from './ocr-verification.ts';
import type { ObservationPlan } from './observations.ts';
import { checkEvidence, checkPredictionText, checkSchema, type Evidence, type Material, type Prediction, type Task, type Verdict } from './protocol.ts';
import { AUDIT_SUBAGENT_SYSTEM, buildAuditSelfRepairPrompt, buildAuditSubagentPrompt } from './prompts/audit-subagent.ts';
import { JSON_ONLY, UNTRUSTED_INPUT } from './prompts/shared.ts';
import { runAgent, type RunEvent } from './runtime.ts';

export type AuditSubagentTrace = {checks:Map<string,string>;plan?:AuditPlan;findings?:AuditToolFinding[]};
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
  const grounded=new Map<string,boolean>();
  let readFailure:AuditError|undefined;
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
    const key=(proof:Evidence)=>JSON.stringify([proof.material_id,proof.page_index,proof.fact,proof.bbox]);
    const compact=(text:string)=>text.normalize('NFKC').replace(/\s+/gu,'');
    const aligned=evidence.map(proof=>{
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
      const previous=grounded.get(key(proof));
      if (previous===false) throw new AuditError('evidence_invalid','原图不支持第 '+proof.page_index+' 页的证据。');
      if (previous===undefined) {
        const claims=pageClaims.get(index) ?? [];
        claims.push(proof);
        pageClaims.set(index,claims);
      }
      return proof;
    });
    for (const [index,claims] of pageClaims) {
      for (let offset=0;offset<claims.length;offset+=8) {
        const group=claims.slice(offset,offset+8);
        const supported=await confirmPageEvidence(cfg,await getImage(index),group,signal,onEvent);
        group.forEach((proof,position)=>grounded.set(key(proof),supported[position]));
        if (supported.includes(false)) throw new AuditError('evidence_invalid','原图不支持第 '+group[0].page_index+' 页的证据或标记位置。');
      }
    }
    return aligned;
  };
  const combine=(toolSignal?:AbortSignal)=>signal && toolSignal ? AbortSignal.any([signal,toolSignal]) : signal ?? toolSignal;
  const runOcr=async(index:number,toolSignal?:AbortSignal)=>{
    try {
      const existing=cache.get(index);
      const pending=existing ?? getImage(index).then(image=>recognizeImage(cfg,image,combine(toolSignal)));
      if (!existing) cache.set(index,pending);
      const read=await pending;
      if (!knownText.has(index)) knownText.set(index,sourceText(await getImage(index),read.content,task,index));
      return existing ? {...read,usage:undefined} : read;
    } catch(error) {
      cache.delete(index);
      readFailure=error instanceof AuditError ? error : new AuditError('ocr_failed','无法读取该源页文字。');
      throw readFailure;
    }
  };
  const validate=async(candidate:unknown)=>{
    if (!candidate || typeof candidate!=='object' || Array.isArray(candidate))
      throw new AuditError('invalid_schema','请提交一个结论对象。');
    const raw=candidate as Verdict;
    if (Array.isArray(raw.evidence) && raw.evidence.some(item=>item && typeof item==='object' && 'bbox_2d' in item && !nativeBox(item.bbox_2d)))
      throw new AuditError('evidence_invalid','证据坐标须是整图 0..1000 的有效左上右下坐标。');
    let verdict=restoreEvidenceBoxes(raw);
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
    checkAuditFindings(verdict,findings,trace.plan);
    if (verdict.label==='pass' && verdict.applicability==='applicable' && options.observation &&
        !findings.some(finding=>finding.tool==='evaluate_observation_facts'))
      throw new AuditError('audit_check_missing','冻结规则声明的结构化观察尚未执行。');
    const evidence=await groundEvidence(verdict.evidence);
    if (verdict.label==='pass') await groundEvidence(findings.flatMap(finding=>finding.evidence ?? []));
    return {...verdict,evidence};
  };
  const inspect=async(image:ImageContent,focus:string,question:string,toolSignal?:AbortSignal)=>{
    const response=await runAgent(cfg,{role:'vision',maxTurns:1,images:[image],signal:combine(toolSignal),subagent:identity,onEvent,
      system:AUDIT_SUBAGENT_SYSTEM,prompt:[UNTRUSTED_INPUT,'只描述这一页的局部事实。看不清时标记不可读，不判断整单。',
        JSON.stringify({focus,question}),JSON_ONLY,'字段为 facts 数组，每项可给 fact 和 bbox_2d。'].join('\n')});
    return parseModelJson(response.text);
  };
  const tools=createAuditSubagentTools({task,observation:options.observation,declaredObservation:true,getImage,runOcr,inspect,validate,
    onPlan:plan=>{trace.plan=plan;},recordCheck:(name,summary)=>trace.checks.set(name,summary),recordFinding:finding=>findings.push(finding)});
  const references=task.materials.map(({material_id,page_index,role},index)=>({material_id,page_index,role,image_index:index+1}));
  const observations:string[]=[];
  let direct:ImageContent[]=[];
  if (references.length<=8) direct=await Promise.all(references.map((_,index)=>getImage(index)));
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
  const prompt=buildAuditSubagentPrompt(policy,task,observations);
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
