import { randomUUID } from 'node:crypto';
import { compileVerification, reviewGuidance } from './verification.ts';
import { compileB001 } from './b001-sop.ts';
import type { RulePolicy } from './artifacts.ts';
import { execFile } from 'node:child_process';
import { fieldNames } from './chat-materials.ts';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { ImageContent } from '@earendil-works/pi-ai';
import { AuditError, type Config } from './config.ts';
import { currentExecutor, loadArtifacts, usesAuditAgent } from './audit-fallback-artifacts.ts';
import { checkAuditFindings, createAuditSubagentTools, type AuditToolFinding } from './audit-tools.ts';
import { canRepairAuditVerdict, runAuditSubagent, type AuditSubagentTrace } from './audit-agent.ts';
import { checkCompletedPrediction, parseJson, parseModelJson, restoreEvidenceBoxes } from './audit-output.ts';
import { AUDIT_SUBAGENT_SYSTEM, buildAuditSelfRepairPrompt } from './prompts/audit-subagent.ts';
export { parseModelJson } from './audit-output.ts';
import { aggregateConflicts, conflictObservation, hasPagedCertificates } from './b001-conflicts.ts';
import { b001Applicability, b001Instructions } from './b001-sop.ts';
import { auditModels, recognizeImage } from './models.ts';
import { runAgent, type RunEvent } from './runtime.ts';
import { retryModel, retriableModelError } from './model-retry.ts';
import { readPageObservations } from './page-observations.ts';
import { readContained, type Material, type Prediction, type Task, type Verdict } from './protocol.ts';
import { modelCost } from './costs.ts';
import { evaluateObservation, observationPrompt } from './observations.ts';
import { evaluateApplicability } from './rule-plan.ts';
import { reviewChecks, type ReviewCheck } from './review-checks.ts';
import { restoreSources, verifyReadings, verificationPrompt, type Verification } from './verification.ts';
import { nativeBox, textLines } from './annotation-box.ts';
import { anchorTranscriptions, b001OtherFieldsMatch, certificateCoversDeclaredModel, checkCarrierReadings, checkSupplementIdentity, extractExactFields, extractLiteralFields, literalFieldValues, sourceText } from './ocr-verification.ts';
import { carrierObservation, confirmMissingCarrier, labelEdgeObservation, labelObservation, modelFieldObservation, observePackaging, occludedModelInstructions, occludedModelVerdict,
  packagingObservation, reviewB001, reviewLabel, reviewOtherB001Checks } from './visual-review.ts';

export const auditSystem = AUDIT_SUBAGENT_SYSTEM;

export function fallbackAllowed(code: string) {
  return new Set(['agent_turn_limit', 'session_timeout', 'model_failed', 'model_access_denied', 'model_not_found', 'model_rate_limited', 'model_connection_failed']).has(code);
}

type MaterialTracking = {
  image?: (material: Material) => Promise<ImageContent>;
  ocr?: Map<number, ReturnType<typeof recognizeImage>>;
};

/** The sole final-failure boundary. Never exposed as an Agent tool. */
export async function runAuditFallback(cfg: Config, task: Task, visualRequired: boolean, inputRoot: string,
  artifact: { entry: ReturnType<typeof loadArtifacts>['entries'][number]; policy: RulePolicy }, signal?: AbortSignal,
  onEvent?: (event: RunEvent) => void, tracking?: MaterialTracking) {
  const source = artifact.policy;
  const policy: RulePolicy = { ...source, executor: currentExecutor, audit_contract: undefined,
    verification: compileVerification(source.rule.rule_text, true, true, true), guidance: reviewGuidance(source.rule.rule_text, true),
    sop: compileB001(source.rule.version, source.rule.rule_text) };
  const isolated = { entries: [artifact.entry], resolve: () => ({ entry: artifact.entry, policy, plan: undefined, dependencies: [] }) };
  return legacyAuditUnit(cfg, task, visualRequired, inputRoot, isolated, signal, { onEvent, image: tracking?.image, ocr: tracking?.ocr });
}

export async function readImage(root: string, material: Material): Promise<ImageContent> {
  const bytes = readContained(root, material.relative_path, 12 * 1024 * 1024);
  return renderMaterial(bytes, material.media_type, material.page_index);
}

export async function renderMaterial(bytes: Buffer, mediaType: string, pageIndex = 1): Promise<ImageContent> {
  if (mediaType === 'application/pdf') {
    if (!bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw new AuditError('material_signature_mismatch', '材料文件与申报 PDF 类型不一致');
    const page = String(pageIndex);
    const preview = await new Promise<Buffer>((resolve,reject)=>{
      const child = execFile('pdftoppm',['-f',page,'-l',page,'-singlefile','-scale-to','2500','-png'],
        {encoding:'buffer',maxBuffer:16*1024*1024,timeout:10000,windowsHide:true},(error,stdout)=>{
          if (error?.code==='ENOENT') reject(new AuditError('pdf_renderer_missing','当前无法打开 PDF，可先上传需要审核的页面照片。'));
          else if (error || !stdout.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))
            reject(new AuditError('pdf_page_render_failed','无法打开 PDF 的第 '+page+' 页，请检查文件或上传该页照片。'));
          else resolve(stdout);
        });
      child.stdin?.on('error',()=>{});
      child.stdin?.end(bytes);
    });
    return {type:'image',mimeType:'image/png',data:preview.toString('base64')};
  }
  if (mediaType !== 'image/png' && mediaType !== 'image/jpeg') {
    throw new AuditError('unsupported_media', '当前材料适配器支持 PNG、JPEG 和 PDF');
  }
  const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if ((mediaType === 'image/png' && !png) || (mediaType === 'image/jpeg' && !jpeg)) {
    throw new AuditError('material_signature_mismatch', '材料文件与申报图片类型不一致');
  }
  return { type: 'image', mimeType: mediaType, data: bytes.toString('base64') };
}

function checkApplicability(task: Task, conditions?:typeof b001Applicability): Verdict | undefined {
  if (!conditions && task.rule_id!=='B001') return;
  const missing: string[] = [];
  const mismatch: string[] = [];
  for (const [name, expected] of Object.entries(conditions ?? b001Applicability)) {
    const value = task.metadata[name];
    if (typeof value !== 'string' || !value.trim()) missing.push(name);
    else if (value.normalize('NFKC').trim() !== expected) mismatch.push(name);
  }
  if (mismatch.length) return { label: 'pass', applicability: 'not_applicable', reason_code: 'rule_not_applicable', reason: `不在适用范围：${mismatch.map(name=>fieldNames[name] ?? '商品信息').join('、')}`, evidence: [] };
  if (missing.length) return { label: 'ambiguous', applicability: 'unknown', reason_code: 'applicability_unknown', reason: `缺少适用条件：${missing.map(name=>fieldNames[name] ?? '商品信息').join('、')}`, evidence: [] };
}

export async function legacyAuditUnit(cfg: Config, task: Task, visualRequired: boolean, inputRoot: string, artifacts: ReturnType<typeof loadArtifacts>, signal?: AbortSignal,
  tracking?: MaterialTracking & { traceId?: string; onEvent?: (event: RunEvent) => void }) {
  const traceId = tracking?.traceId ?? randomUUID();
  const started = performance.now();
  const events: RunEvent[] = [];
  const report = (event: RunEvent) => { events.push(event); tracking?.onEvent?.(event); };
  let artifactVersion = 'unresolved';
  const subagent: AuditSubagentTrace = {checks:new Map()};
  let artifactSha: string | undefined;
  let modelId: string | undefined;
  let sessionId: string | undefined;
  let policyChecks: ReviewCheck[] | undefined;
  let verification: Verification['kind'] | 'material_conflict' | undefined;
  const base = () => {
    const calls=events.filter(event=>event.type==='model_end' || event.type==='tool_end' && event.tool==='ocr_material' && event.usage);
    const costs=calls.map(event=>modelCost(event.model_id,event.usage,cfg.costRates));
    return {audit_unit_id:task.audit_unit_id,rule_id:task.rule_id,rule_version:task.rule_version,trace_id:traceId,artifact_version:artifactVersion,
      latency_ms:performance.now()-started,cost_units:costs.length && costs.every(Boolean) ? costs.reduce((sum,item)=>sum+item!.units,0) : null};
  };

  let prediction: Prediction;
  try {
    if (signal?.aborted) throw new AuditError('cancelled', '审核已取消');
    const { entry, policy, plan } = artifacts.resolve(task.rule_id, task.rule_version);
    artifactVersion = entry.artifact_version;
    artifactSha = entry.sha256;
    const adaptive = usesAuditAgent(policy.executor);
    let verdict = adaptive ? undefined : checkApplicability(task, policy.sop?.applicability) ?? (plan && evaluateApplicability(task, plan));
    if (adaptive) {
      const modelCfg = auditModels(cfg,policy.models);
      modelId = modelCfg.model.vision;
      policyChecks = policy.review;
      const result = await runAuditSubagent({cfg:modelCfg,task,policy,visualRequired,base,signal,onEvent:report,trace:subagent,
        getImage:material=>tracking?.image ? tracking.image(material) : readImage(inputRoot,material),ocr:tracking?.ocr,
        observation:policy.rule.observation});
      verdict = result.verdict;
      modelId = result.modelId;
      sessionId = result.sessionId;
    } else if (!verdict) {
      const modelCfg = auditModels(cfg, policy.models);
      modelId = modelCfg.model.vision;
      policyChecks = policy.review;
      const current=policy.executor===currentExecutor;
      const indexes=task.materials.map((_,index)=>index);
      const imageCount=indexes.length;
      const images=new Map<number,ImageContent>();
      const getImage=async(index:number)=>{
        const material=task.materials[index];
        if (!material) throw new AuditError('material_missing','找不到引用的原页。');
        let result=images.get(index);
        if (!result) {
          if (signal?.aborted) throw new AuditError('cancelled','审核已取消');
          result=tracking?.image ? await tracking.image(material) : await readImage(inputRoot,material);
          if (images.size>=8) images.delete(images.keys().next().value!);
          images.set(index,result);
        }
        return result;
      };
      const readImages=async(selected=indexes)=>{
        const source:ImageContent[]=[];
        for (const index of selected) source.push(await getImage(index));
        return source;
      };
      const cached = tracking?.ocr ?? new Map<number, ReturnType<typeof recognizeImage>>();
      const runOcr = (index: number, toolSignal?: AbortSignal) => {
        if (!cached.has(index)) {
          const combined=signal && toolSignal ? AbortSignal.any([signal,toolSignal]) : toolSignal ?? signal;
          const recognized=getImage(index).then(image=>retryModel(()=>recognizeImage(modelCfg,image,combined),{
            signal:combined,onRetry:error=>report({type:'tool_start',time:new Date().toISOString(),tool:'ocr_material',
              code:error instanceof AuditError?'retry_'+error.code:'retry_transport'}),
          }));
          cached.set(index,recognized.catch((error) => {
          cached.delete(index);
            throw error instanceof AuditError ? error : new AuditError('ocr_failed', 'OCR 执行失败');
          }));
        }
        return cached.get(index)!;
      };
      let ocrFailure: AuditError | undefined;
      const tools = imageCount ? [defineTool({
        name: 'ocr_material', label: '识别指定材料', description: '读取当前审核单元指定图片的 OCR。image_index 从 1 起。',
        parameters: { type: 'object', properties: { image_index: { type: 'integer', minimum: 1, maximum: imageCount } }, required: ['image_index'], additionalProperties: false },
        async execute(_id, params, toolSignal) {
          const imageIndex = (params as { image_index: number }).image_index - 1;
          if (!task.materials[imageIndex]) throw new Error('材料序号超出范围');
          try {
            const reused=cached.has(imageIndex);
            const result = await runOcr(imageIndex, toolSignal);
            return { content: [{ type: 'text' as const, text: JSON.stringify(result.content) }], details: { model: result.model, usage: reused ? undefined : result.usage } };
          } catch (error) {
            ocrFailure ??= error instanceof AuditError ? error : new AuditError('ocr_failed', 'OCR 执行失败');
            throw ocrFailure;
          }
        },
      })] : [];
      const { metadata, review_date } = task;
      const materials = task.materials.map(({ relative_path: _, ...ref }, index) => ({ ...ref, image_index: index + 1 }));
      const run = async (system: string, prompt: string, observationImages?: ImageContent[], supplementalTools:ToolDefinition[] = []) => {
        try {
          const send=(system:string,prompt:string,images:ImageContent[],withTools:boolean)=>retryModel(
            ()=>runAgent(modelCfg,{role:'vision',images,tools:withTools?[...tools,...supplementalTools]:[],signal,onEvent:report,system,prompt,subagent:'audit_investigator',
              ...(withTools && supplementalTools.length && {maxTurns:8,skills:['audit-investigator','evidence-grounding']})}),
            {signal,retry:error=>!ocrFailure && retriableModelError(error)});
          if (observationImages) return await send(system,prompt,observationImages,false);
          if (imageCount<=8) return await send(system,prompt,await readImages(),true);
          const pages:string[]=[];
          for (let offset=0;offset<imageCount;offset+=6) {
            const selected=indexes.slice(offset,offset+6);
            const part=await send(auditSystem,[
              policy.rule.rule_text,'只记录这批图的清晰事实和不确定项，保留关联的原材料 ID、页码、位置和框。禁止为图片推断整单结论。',
              '本轮图片的全局引用：'+JSON.stringify(selected.map(index=>materials[index])),
            ].join('\n'),await readImages(selected),false);
            pages.push(part.text);
          }
          return await send(system,prompt+'\n\n以上附件分批读取，逐批来源与观察如下。按引用合并，必要时用 OCR 核对原图：\n'+pages.join('\n'),[],true);
        } finally {
          // Pi can pass a tool error back to the model and continue the turn.
          if (ocrFailure) throw ocrFailure;
        }
      };
      const taskData = `任务数据：${JSON.stringify({ metadata, review_date, materials })}`;
      const preRead = policy.executor === 'pi-visual-6';
      const executorVersion = Number(policy.executor.slice('pi-visual-'.length));
      const confirmModelField = executorVersion >= 13;
      const confirmOcclusion = executorVersion >= 12;
      const confirmSources = executorVersion >= 11;
      const corroborate = executorVersion >= 10;
      const compareFacts = executorVersion >= 9;
      const precise = executorVersion >= 8;
      const focused = executorVersion >= 7;
      const structured = focused || preRead || policy.executor === 'pi-visual-5';
      const literalOcr = structured || policy.executor === 'pi-visual-4';
      const modern = literalOcr || policy.executor === 'pi-visual-3';
      const refined = policy.executor !== 'pi-visual-1';
      const preReadOcr = async (index: number) => {
        const existing=cached.get(index);
        if (existing) return existing;
        const ocrStarted=performance.now();
        report({ type: 'tool_start', time: new Date().toISOString(), tool: 'ocr_material' });
        try {
          const result = await runOcr(index, signal);
          report({ type: 'tool_end', time: new Date().toISOString(), tool: 'ocr_material', ok: true, usage: result.usage,model_id:result.model,duration_ms:performance.now()-ocrStarted });
          return result;
        } catch (error) {
          report({ type: 'tool_end', time: new Date().toISOString(), tool: 'ocr_material', ok: false,
            code: error instanceof AuditError ? error.code : 'ocr_failed' });
          throw error;
        }
      };
      const readPages = async (selected=indexes) => {
        const lines:ReturnType<typeof sourceText>=[];
        for (let offset=0;offset<selected.length;offset+=4) {
          const batch=selected.slice(offset,offset+4);
          const results=await Promise.allSettled(batch.map(async index=>sourceText(await getImage(index),
            (await preReadOcr(index)).content,task,index)));
          for (const result of results) {
            if (result.status==='rejected') throw result.reason;
            lines.push(...result.value);
          }
        }
        return lines;
      };
      const supplemental = plan?.strategy === 'supplement_identity' || policy.rule.rule_text.includes('同一字段无遮挡的补充视图');
      const sameLabel = plan?.strategy === 'label_boundaries' || policy.rule.rule_text.includes('同一张具有可辨认边界的标签');
      const packageIndexes = task.materials.flatMap((material, index) => material.role === 'package_photos' ? [index] : []);
      let selectedPackage = packageIndexes.length === 1 ? packageIndexes[0] : undefined;
      const inspect = async (question: string, selected: ImageContent[]) => {
        const result = await run(auditSystem, question, selected);
        modelId = result.modelId;
        sessionId = result.sessionId;
        try { return parseModelJson(result.text); }
        catch (error) { if (!(error instanceof AuditError) || error.code !== 'model_json_invalid') throw error; }
      };
      if (executorVersion >= 16 && policy.sop) {
        const crossPage=executorVersion>=17 && hasPagedCertificates(task);
        const pages = [];
        for (const [index, material] of task.materials.entries()) {
          if (!['package_photos','tag_photos','certificate_pages'].includes(material.role)) continue;
          pages.push({material, observed: await inspect(conflictObservation(material.role === 'certificate_pages',crossPage), [await getImage(index)])});
        }
        const possible = aggregateConflicts(policy.sop, pages, undefined, executorVersion >= 17 ? task : undefined);
        const loosePages=current && !crossPage && !possible && pages.filter(row=>row.material.role==='certificate_pages').length>1 &&
          pages.some(({material,observed})=>{
            if (material.role!=='certificate_pages') return false;
            const records=(observed as {records?:unknown}|undefined)?.records;
            return Array.isArray(records) && records.some(row=>row && (!row.number || !row.start || !row.end));
          });
        if (loosePages) {
          for (const row of pages.filter(item=>item.material.role==='certificate_pages')) {
            const index=task.materials.indexOf(row.material);
            row.observed=await inspect(conflictObservation(true,true),[await getImage(index)]) ?? row.observed;
          }
        }
        if (possible || crossPage || loosePages) {
          verdict = modelCfg.model.ocrTask==='advanced_recognition' ? aggregateConflicts(policy.sop,pages,await readPages(),executorVersion >= 17 ? task : undefined) : possible;
          if (verdict) verification = 'material_conflict';
        }
      }
      let packaging: ReturnType<typeof observePackaging> | undefined;
      const packageObservations:{image_index:number;observation:object}[]=[];
      if (!verdict && focused && policy.sop) {
        const framing = '如确认是固定附签，请将外包装轮廓、连线和附签都纳入 carrier_bbox_2d；只能圈到卡片时省略该框。';
        const selected=current ? packageIndexes : selectedPackage===undefined?[]:[selectedPackage];
        const readings=[];
        for (const index of selected) {
          const observation=await inspect(precise ? packagingObservation + '\n' + framing : packagingObservation,[await getImage(index)]);
          if (!observation) continue;
          packageObservations.push({image_index:index+1,observation});
          const row=observePackaging(observation,task.materials[index]);
          if (row) readings.push({index,row});
        }
        const recognized=readings.filter(({row})=>row.carrier!=='unknown');
        const signatures=new Set(recognized.map(({row})=>[row.carrier,row.model,row.outerLabel].join(':')));
        const picked=readings.length===1?readings[0]:signatures.size===1?recognized[0]:undefined;
        if (picked) {
          selectedPackage=picked.index;
          packaging=picked.row;
        }
      }
      if (confirmModelField && policy.sop && selectedPackage !== undefined && packaging &&
        (packaging.model === 'occluded' || executorVersion >= 14 && packaging.model !== 'absent')
        && modelCfg.model.ocrTask === 'advanced_recognition') {
        const packageLines = await readPages([selectedPackage]);
        const observedField = packageLines.some(({text}) => /^型号(?:\s*[:：]|\s|$)/.test(text.normalize('NFKC').trim()));
        if (packageLines.length && !observedField) {
          const field = await inspect(modelFieldObservation, [await getImage(selectedPackage)]) as { state?: string; bbox_2d?: unknown } | undefined;
          if (field?.state === 'absent' || field?.state === 'readable') {
            packaging = { ...packaging, model: field.state, modelBox: nativeBox(field.bbox_2d) };
          }
        }
      }
      if (confirmSources && policy.sop && packaging?.model === 'occluded' && packaging.carrier === 'outer'
        && packaging.carrierBox && selectedPackage !== undefined && (current || imageCount===2) && modelCfg.model.ocrTask === 'advanced_recognition') {
        const certificates=indexes.filter(index=>task.materials[index].role==='certificate_pages');
        if (certificates.length) {
          const stamped=await readPages([selectedPackage]);
          const whole=await readPages(certificates);
          const fromPage=(index:number)=>whole.filter(line=>line.material_id===task.materials[index].material_id &&
            line.page_index===task.materials[index].page_index);
          if (certificates.some(index=>b001OtherFieldsMatch(stamped,fromPage(index),task,packaging!.carrierBox!))) {
            verdict=occludedModelVerdict(policy.sop,packaging);
          }
        }
      }
      if (!verdict && compareFacts && policy.sop && packaging?.model === 'occluded') {
        const coverageCode = 'certificate_model_coverage';
        const raw = await run(auditSystem, [reviewOtherB001Checks(policy.sop), taskData, ...(corroborate ? [
          `仅证明的覆盖型号不符而无其他独立违规时，reason_code 取 ${coverageCode}。覆盖型号和申报型号都读成同一完整字符串时，这一项满足。多项独立违规时逐项列证据，使用其他原因码。`,
        ] : [])].join('\n\n'));
        modelId = raw.modelId;
        sessionId = raw.sessionId;
        try {
          const other = restoreEvidenceBoxes(parseModelJson(raw.text) as Verdict);
          if (other.label === 'ambiguous' && other.reason_code === 'package_model_occluded') verdict = occludedModelVerdict(policy.sop, packaging);
          else if ((other.label === 'reject' || (other.label === 'ambiguous' && other.reason_code === 'material_conflict'))
            && other.applicability === 'applicable' && other.evidence?.length) verdict = other;
          if (corroborate && verdict?.label === 'reject' && [coverageCode, 'model_mismatch'].includes(other.reason_code)
            && modelCfg.model.ocrTask === 'advanced_recognition') {
            const certificate = task.materials.flatMap((material, index) => material.role === 'certificate_pages' ? [index] : []);
            if (certificate.length && (current || certificate.length===1) && certificateCoversDeclaredModel(await readPages(certificate), metadata.declared_model)) {
              verdict = occludedModelVerdict(policy.sop, packaging);
            }
          }
        } catch (error) { if (!(error instanceof AuditError) || error.code !== 'model_json_invalid') throw error; }
      }
      const pageObservations = [...packageObservations];
      if (!current && !verdict && executorVersion >= 14 && (policy.sop || sameLabel) && (packageIndexes.length > 1 || sameLabel && imageCount > 1)) {
        for (const index of packageIndexes) {
          const observation = await inspect(policy.sop ? packagingObservation : labelObservation, [await getImage(index)]);
          if (observation) pageObservations.push({ image_index: index + 1, observation });
        }
      }
      if (!verdict && focused && sameLabel) {
        const selected=current ? packageIndexes : imageCount===1 && selectedPackage!==undefined?[selectedPackage]:[];
        const findings:Verdict[]=[];
        for (const index of selected) {
          const image=[await getImage(index)];
          let observation=await inspect(labelObservation,image);
          if (precise && (observation as {relation?:string}|undefined)?.relation==='same') {
            const outline=await inspect(labelEdgeObservation,image) as {edge_obscured?:boolean;bbox_2d?:unknown}|undefined;
            if (outline?.edge_obscured===true) observation={relation:'unknown',bbox_2d:outline.bbox_2d};
          }
          if (observation) {
            const finding=reviewLabel(observation,task.materials[index],policy.rule.rule_text);
            if (finding) findings.push(finding);
          }
        }
        if (findings.length) {
          const outcome=new Set(findings.map(item=>item.label));
          if (outcome.size===1 || findings.length===1) verdict=findings[0];
          else if (!outcome.has('reject')) verdict=findings.find(item=>item.label==='pass');
        }
      }
      const useOcrHints = modelCfg.model.ocrTask === 'advanced_recognition'
        && ((preRead && (policy.sop || supplemental || sameLabel)) || (focused && supplemental) || (executorVersion >= 15 && policy.sop));
      const ocrHints = useOcrHints && verification !== 'material_conflict' ? await readPages() : [];
      const contextualReadings = ocrHints.length ? `逐页 OCR 原文（作为资料斟酌）：${JSON.stringify(materials.map((material) => ({
        image_index: material.image_index,
        text: ocrHints.filter((line) => line.material_id === material.material_id && line.page_index === material.page_index).map((line) => line.text),
      })))}。空的“型号：”表示 OCR 未读到冒号后的值，仔细检查值是否被物件盖住。禁止用别页的型号推断该页的值。读取附签和外包装需依据照片中的边界及连接件。\n` : '';
      const visualHints = !preRead ? [] : [
        ...(sameLabel ? ['标签的物理薄边线与覆盖其边缘的宽色块分开。若一个字段不存在且目标标签整块清晰，裁决字段缺失。若有两处清晰的独立物理边框，分别核对其字段，分框是明确违规。'] : []),
        ...(supplemental ? ['先逐页读取 target_field 和未遮挡的材料编号，并比较两页材料编号原文。可见业务编号完全相同的图片覆盖同一待核验字段时，主视图被遮住与补图可读是预期差别。档案、运输记录、批次备注不得作对比。'] : []),
        ...(policy.sop ? ['箱体外框与标签框分别寻找。字段所在的卡片在箱体边缘以外且只经一条细线相连时，令载体为附签。逐图核对外框边界，使用申报的原数字执行阈值判定。'] : []),
      ];
      if (focused && supplemental) visualHints.push(
        '只用实际包装上共同可见的业务标识、字段语义及位置来关联补图。档案号、运输记录、批次备注不用于关联。同一材料编号、同一包装面和对应字段位置都可见时，可以确认补图；没有足够共同事实且未能证实是别的字段时，判不确定。证据应同时引用主图中的遮挡和补图所见。',
      );
      if (compareFacts && supplemental) visualHints.push(
        '主图有可见遮挡时，清晰可见的材料编号互相矛盾，代表这张补图属于另一张标签。全部补图均已证实是其他标签时，按未收到合格补图判 reject。只有关联键缺失、不可读或证据不足确认身份时才保留 ambiguous。',
        '额外输出 occluded_image_index。能从图像直接确认遮挡时，填被挡主图的 image_index；无法确认实际可见遮挡时填 null。OCR 没读到文字不能单独证明遮挡。',
      );
      if (corroborate && supplemental) visualHints.push(
        '同一张标签的两个视图共用可读的材料编号且都可确认同名目标字段时，补图可用。主图目标值在遮挡下无法比对是补图的触发条件。不要要求主图原值或任何档案编号额外一致。',
      );
      if (focused && sameLabel) visualHints.push(labelObservation.split('\n').slice(0, -1).join('\n'));
      if (pageObservations.length) visualHints.push(
        '以下逐页观察按源图序号对应。逐个标签边框和载体核验；区分别页补足与同级材料冲突。两个可读且不一致的业务值都要引用。只把作废状态用于同一标签或文件。',
        JSON.stringify(pageObservations),
      );
      if (packaging) visualHints.push(
        `独立图片观察（对照源图）：${JSON.stringify(precise ? { carrier: packaging.carrier, model: packaging.model, outerLabel: packaging.outerLabel } : packaging)}。附签位于箱体轮廓外且以连接件固定时，使用指定版本和申报毫米值核对载体。`,
        '如果型号值被遮挡，只有确认有独立违规才能驳回。输出时另外填写 confirmed_other_violation（布尔值），表示是否确认了独立于型号值不可读的违规。能确认违规时在证据和理由中指出实际发现。',
      );
      if (confirmModelField && packaging?.model === 'absent') visualHints.push(
        '针对型号栏的图像核验确认承载区域清晰完整，只有其他字段，没有型号栏。完整可见范围的缺失属于确定违规。保留规则规定的材料冲突优先级。',
      );
      const prompt = [policy.general, policy.supplement, `指定规则 ${task.rule_id}@${task.rule_version}`, policy.rule.rule_text,
        plan?.metadata_fields.length ? '根据原文核对这些上下文字段：' + plan.metadata_fields.join('、') + '。是否适用按原文字义判断。' : '',
        ...(plan?.clarifications.filter(item=>item.action!=='extract').map(({quote,action}) =>
          (action === 'verify' ? '用材料逐项核对原文：' : '说明这一原文条件具体缺少什么：') + quote) ?? []),
          ...(policyChecks ?? []).map((check) => reviewChecks[check].instruction),
          ...(refined ? policy.guidance ?? [] : []),
          ...(policy.sop ? b001Instructions(policy.sop) : []),
          taskData,
          contextualReadings,
          ...visualHints,
          `按附件顺序对应 image_index。只输出 JSON 对象，字段为 label、applicability、reason_code、reason、evidence${confirmOcclusion && supplemental ? '、occluded_image_index' : ''}。`,
          'evidence 数组元素包含 material_id、page_index 和 fact，可包含按源图宽高归一化的 bbox。没有可靠定位时可省略 bbox。',
          executorVersion >= 15 ? '每条 fact 只写指定源页的一项可见事实。比较、申报值或推断放在 reason。两页比较分别引两页。字段证据抄录可见字段名和完整值，每个字段独立写一条。' : '',
          modern ? '能在原图定位时，优先用 bbox_2d 给出目标区域的整数 [左,上,右,下]，宽高各以 1000 为标度。只框支撑事实的区域。非视觉推断、无法可靠定位或需要整页时省略。' : '',
          '适用性取 applicable、not_applicable、unknown。不适用输出 pass 及 rule_not_applicable。适用性未知输出 ambiguous。',
          refined ? '先完成判断再写 JSON。reason 用一到两句说明决定性依据，最多 150 字，不重复演算或自我纠结。图片字段存在但看不清与确认字段缺失分开。' : '',
          policy.sop ? '本审核单元已确认适用。' : '',
        ].filter(Boolean).join('\n\n');
      const scenario = task.metadata.scenario as { is_practice_box?: boolean } | undefined;
      const carrier = modern && (executorVersion >= 14 || policyChecks?.includes('threshold_gap')) && scenario?.is_practice_box === true &&
        (plan?.strategy === 'threshold_carrier' || policy.rule.rule_text.includes('其他练习盒须把型号放在外包装'));
      const check: Verification | undefined = carrier ? { kind: 'threshold_carrier' } : refined ? policy.verification : undefined;
      if (!verdict && check && imageCount) {
        const lines: ReturnType<typeof sourceText> = [];
        if (current && check.kind==='exact' && modelCfg.model.ocrTask==='advanced_recognition') {
          const exact=extractExactFields(check,task,await readPages());
          if (exact) verdict=verifyReadings(check,exact,task,policy.rule.rule_text);
        }
        if (literalOcr && modelCfg.model.ocrTask === 'advanced_recognition' && ['primary_model', 'language_phrase', 'threshold_carrier'].includes(check.kind)) {
          lines.push(...await readPages());
          const extracted = extractLiteralFields(check, task, lines, executorVersion >= 14);
          if (extracted) verdict = verifyReadings(check, extracted, task, policy.rule.rule_text);
        }
        if (executorVersion >= 14 && check.kind === 'weight_tolerance' && modelCfg.model.ocrTask === 'advanced_recognition') {
          const contexts = metadata.material_context as Record<string, {face_id?: string}> | undefined;
          const indexed = ['front','back'].map(face => packageIndexes.filter(index => contexts?.[task.materials[index].material_id]?.face_id === face));
          if (indexed.every(group => group.length)) {
            const fieldReadings = await Promise.all(indexed.map(async (indexes,offset) => {
              const hits = literalFieldValues(await readPages(indexes), '标称重量', /^[+-]?\d+(?:\.\d+)?\s*(?:kg|g|千克|克)$/i, 2);
              if (!hits.length || new Set(hits.map(hit=>hit.value)).size !== 1) return undefined;
              return {...hits[0].line, value:hits[0].value, state:'readable', field:offset === 0 ? 'front_weight' : 'back_weight'};
            }));
            if (fieldReadings.every(Boolean)) verdict = verifyReadings(check,{readings:fieldReadings},task,policy.rule.rule_text);
          }
        }
        if (executorVersion >= 14 && check.kind === 'batch_date' && modelCfg.model.ocrTask === 'advanced_recognition') {
          const candidates = literalFieldValues(await readPages(packageIndexes.length ? packageIndexes : undefined), '批次号', /^[0-9][A-Za-z0-9_-]{3,31}$/);
          if (candidates.length && new Set(candidates.map(item => item.value)).size === 1) {
            const {line,value} = candidates[0];
            verdict = verifyReadings(check,{readings:[{...line, field:'batch_code', state:'readable', value}]},task,policy.rule.rule_text);
          }
        } else if (modern && check.kind === 'batch_date' && imageCount === 1 && modelCfg.model.ocrTask === 'advanced_recognition') {
          const recognized = await preReadOcr(0);
          const hits = textLines(await getImage(0), recognized.content).flatMap((line) => {
            const value = /^批次号\s*[:：]\s*(\S+)\s*$/.exec(line.text)?.[1];
            return value ? [{ field: 'batch_code', state: 'readable', value, bbox: line.bbox,
              material_id: task.materials[0].material_id, page_index: task.materials[0].page_index }] : [];
          });
          if (hits.length === 1) verdict = verifyReadings(check, { readings: hits }, task, policy.rule.rule_text);
        }
        if (!verdict) {
          const ocrContext = literalOcr && carrier && lines.length
            ? `同页 OCR 只用于辅助确认文字，不据此推定载体或范围：${JSON.stringify(lines.map(({ material_id, text }) => ({ image_index: materials.find((row) => row.material_id === material_id)?.image_index, text })))}。档案和批次字段不属于型号。仅看完整范围时可确认缺失。` : '';
          const carrierContext = structured && carrier
            ? '只需检查发生在图中的两种位置。不判断盒子大小。完整的外包装标签和已展示的完整附签都只有其他字段时，两项均填 missing；某个载体裁切、遮挡或没有可确认视图时才对该载体填 unreadable。'
            : '';
          const extracted = await run(auditSystem, focused && carrier
            ? [carrierObservation, '源图按附件顺序对应 image_index。', ocrContext, ...(compareFacts ? [
              '有多张源图时，各自解释显示了哪个载体。注意只有附签细节的视图内，画出的箱体轮廓可能只用于展示连接，不能用这处空轮廓覆盖另一个清晰外包装视图的明确读数或遮挡。引用实际显示对应载体和字段状态的源图。'] : [])].join('\n\n')
            : [policy.rule.rule_text, taskData, '按附件顺序对应 image_index。', verificationPrompt(check, modern), ocrContext, carrierContext].join('\n\n'),
          focused && carrier && imageCount<=8 ? await readImages() : undefined);
          modelId = extracted.modelId;
          sessionId = extracted.sessionId;
          try {
            const raw = parseJson(extracted.text, modern);
            const adjusted = modern ? restoreSources(raw, check, task) : raw;
            let checked = literalOcr && carrier ? checkCarrierReadings(adjusted, lines) : adjusted;
            const pair = (checked as {readings?:{field:string;state:string}[]}).readings;
            if (current && carrier && lines.length && Array.isArray(pair) && pair.length===2 &&
                pair.some(row=>row?.state==='missing') && !lines.some(row=>/^型号\s*(?:[:：]|$)/u.test(row.text.normalize('NFKC').trim()))) {
              const unread = pair.find(row=>row?.state==='unreadable' && (row.field==='outer_model' || row.field==='tag_model'));
              if (unread?.field==='outer_model' || unread?.field==='tag_model') {
                const confirmed = await confirmMissingCarrier(unread.field,task.materials,
                  async (index,question)=>inspect(question,[await getImage(index)])).catch(()=>undefined);
                if (confirmed) checked = {readings:pair.map(row=>row===unread ? confirmed : row)};
              }
            }
            verdict = verifyReadings(check, checked, task, policy.rule.rule_text);
          } catch (error) { if (!(error instanceof AuditError) || error.code !== 'model_json_invalid') throw error; }
        }
        if (verdict) verification = check.kind;
      }
      if (!verdict && executorVersion >= 16 && modelCfg.model.ocrTask==='advanced_recognition') {
        if (policy.verification?.kind==='exact' && policy.verification.program==='six_chars') {
          const title=policy.verification.parameters?.phrase ?? '仅供练习使用';
          for (const index of packageIndexes) {
            const lines=(await readPages([index])).sort((a,b)=>a.bbox[1]-b.bbox[1]);
            for (let start=0;start<lines.length && !verdict;start++) {
              for (let count=1;count<=3 && start+count<=lines.length && !verdict;count++) {
                const group=lines.slice(start,start+count);
                const close=group.slice(1).every((line,i)=>line.bbox[1]-group[i].bbox[3]<.055);
                if (!close || !group.map(line=>line.text.replace(/\s/g,'')).join('').includes(title)) continue;
                const bbox=[Math.min(...group.map(line=>line.bbox[0])),Math.min(...group.map(line=>line.bbox[1])),
                  Math.max(...group.map(line=>line.bbox[2])),Math.max(...group.map(line=>line.bbox[3]))];
                verdict=verifyReadings(policy.verification,{readings:[{...group[0],field:'wording',state:'readable',value:title,bbox}]},task,policy.rule.rule_text);
              }
            }
          }
        }
        if (plan?.observation?.test.operator==='conflict' && plan.observation.test.operands.includes('indoor')) {
          for (const index of packageIndexes) {
            const lines=await readPages([index]);
            const [insideText,outsideText]=Array.isArray(plan.observation.test.parameter)?plan.observation.test.parameter:['仅供室内使用','适合室外长期放置'];
            const matches=(line:typeof lines[number],phrase:string)=>line.text.replace(/\s/g,'').replace(/[。！!]$/u,'')===phrase;
            const indoor=lines.find(line=>matches(line,insideText));
            const outdoor=lines.find(line=>matches(line,outsideText));
            if (!indoor || !outdoor) continue;
            verdict=evaluateObservation(plan.observation,{observations:[{field:'indoor',line:indoor},{field:'outdoor',line:outdoor}].map(({field,line})=>({
              field,value:true,evidence:[{image_index:index+1,fact:line.text,bbox:line.bbox}],
            }))},task);
            if (verdict) break;
          }
        }
        if (plan?.observation?.test.operator==='modelSet' && plan.observation.test.parameter==='includes') {
          const scopes=task.materials.flatMap((material,index)=>material.role==='certificate_pages'?[index]:[]);
          const lines=await readPages(scopes);
          const invalid=lines.find(line=>{
            const value=/^覆盖型号\s*(?:[:：]\s*|\s+)(.+)$/u.exec(line.text.normalize('NFKC').trim())?.[1];
            return value && value.split(/[,、;/]/u).some(part=>/^(?:[A-Za-z0-9_-]*[?*][A-Za-z0-9?*_-]*|全部型号|[A-Za-z0-9_-]+系列)$/u.test(part.trim()));
          });
          if (invalid) verdict={label:'reject',applicability:'applicable',reason_code:'covered_model_not_explicit',
            reason:'证明文件的覆盖型号包含通配符或系列，未按要求逐项列出完整型号。',
            evidence:[{material_id:invalid.material_id,page_index:invalid.page_index,fact:invalid.text,
              bbox:invalid.bbox,rule_quote:plan.observation.source_quote}]};
        }
        if (!verdict && plan?.observation?.test.operator==='pages') {
          const indexes=task.materials.flatMap((item,index)=>item.role==='certificate_pages'?[index]:[]);
          const sources=await readPages(indexes);
          const entries=indexes.flatMap(index=>{
            const material=task.materials[index];
            const hits=sources.filter(line=>line.material_id===material.material_id && line.page_index===material.page_index)
              .flatMap(line=>[...line.text.normalize('NFKC').matchAll(/第\s*(\d+)\s*页/gu)].map(match=>({line,value:Number(match[1])})));
            return hits.length===1?[{...hits[0],index}]:[];
          });
          if (entries.length && entries.length===indexes.length) verdict=evaluateObservation(plan.observation,{observations:[{
            field:'printedPages',value:entries.map(entry=>entry.value),
            evidence:entries.map(({line,index})=>({image_index:index+1,fact:line.text,bbox:line.bbox})),
          }]},task);
        }
      }
      if (!verdict && current && plan?.observation && imageCount) {
        verdict=await readPageObservations({task,plan:plan.observation,image:getImage,
          inspect:async(index,question)=>inspect(question,[await getImage(index)]),
          ocr:index=>modelCfg.model.ocrTask==='advanced_recognition'?readPages([index]):Promise.resolve([])});
      }
      if (!verdict && plan?.observation && imageCount) {
        const priority = new Set(plan.clarifications.flatMap(item=>item.action==='extract'?item.fields:[]));
        const observedPlan = {...plan.observation,fields:[...plan.observation.fields].sort((a,b)=>Number(priority.has(b.name))-Number(priority.has(a.name)))};
        const size = metadata.package_longest_edge_mm;
        const boundary=observedPlan.test.parameter;
        if (!current && executorVersion>=17 && policy.review?.includes('large_package_number') && observedPlan.test.operator==='numberCarrier' &&
            typeof size==='number' && typeof boundary==='number' && size>=boundary && packageIndexes.length===1 && imageCount===1) {
          const carrier=await inspect([
            '只查图上可读的材料编号实际位于哪里。外包装表面实际带编号填 outer_surface；编号只在包装面外经吊绳、连线或固定件相连的独立签上，并能看到外包装面的编号区域为空，填 separate_tag。',
            '包装面完整清楚且没有编号、也没找到附签编号则填 absent。有遮挡或无法确定是同一表面，就填 unclear。保持图中标注的物理分界。',
            '只回 JSON，键 placement（上述四个词之一）、bbox_2d（给出对应编号或已查包装范围的紧贴坐标，左上右下 0..1000）、fact（描述图中所见）。',
          ].join('\n'),await readImages()) as {placement?:string;bbox_2d?:unknown;fact?:unknown}|undefined;
          const location=nativeBox(carrier?.bbox_2d);
          if (location && typeof carrier?.fact==='string' && carrier.fact.trim() &&
              ['outer_surface','separate_tag','absent'].includes(carrier.placement ?? '')) {
            const material=task.materials[packageIndexes[0]];
            const met=carrier.placement==='outer_surface';
            verdict={label:met?'pass':'reject',applicability:'applicable',reason_code:met?'outer_number_present':'outer_number_missing',
              reason:met?'在外包装面找到材料编号。':'提交的照片在外包装面缺少可读的材料编号。',
              evidence:[{material_id:material.material_id,page_index:material.page_index,bbox:location,fact:carrier.fact.trim(),rule_quote:observedPlan.source_quote}]};
          }
        }
        if (!verdict) {
          const result = await run(auditSystem,[policy.rule.rule_text,taskData,observationPrompt(observedPlan)].join('\n\n'));
          modelId = result.modelId;
          sessionId = result.sessionId;
          try { verdict = evaluateObservation(plan.observation, parseModelJson(result.text), task); }
          catch (error) { if (!(error instanceof AuditError) || error.code !== 'model_json_invalid') throw error; }
        }
        if (!current && executorVersion >= 17 && policy.review?.includes('detached_tag') &&
            task.materials.length===1 && observedPlan.test.operands.includes('attached') && (!verdict || verdict.label==='ambiguous')) {
          const detached=await inspect([
            '逐页核对是否只拍了独立的附签。只在附签整张清楚、四周可见、没有固定件和相连载体时确认 detached。被裁、模糊、或可能有连接件时保留未知。',
            '只输出 JSON，键 detached_image_index（从 1 开始或 null）和 bbox_2d（独立附签的左上右下整数坐标，0..1000）。',
          ].join('\n'),await readImages()) as {detached_image_index?:number; bbox_2d?:unknown}|undefined;
          const material=detached?.detached_image_index ? task.materials[detached.detached_image_index-1] : undefined;
          const bbox=nativeBox(detached?.bbox_2d);
          if (material && bbox) verdict={label:'reject',applicability:'applicable',reason_code:'detached_tag',
            reason:'照片仅显示脱离载体的附签，未显示连接件和相连包装或商品。',evidence:[{
              material_id:material.material_id,page_index:material.page_index,bbox,fact:'照片显示独立附签，四周无连接件和相连载体。',
              rule_quote:observedPlan.source_quote,
            }]};
        }
      }
      if (!verdict) {
        const system = precise && packaging?.model === 'occluded' ? auditSystem + '\n' + occludedModelInstructions : auditSystem;
        const findings:AuditToolFinding[]=subagent.findings ??= [];
        const validateFallback=async(candidate:unknown)=>{
          const {occluded_image_index:_,confirmed_other_violation:_other,...proposed}=candidate as Verdict & {occluded_image_index?:unknown;confirmed_other_violation?:unknown};
          const current=modern ? restoreEvidenceBoxes(proposed) : proposed;
          checkAuditFindings(current,findings,subagent.plan);
          try { checkCompletedPrediction(cfg,task,{...current,...base(),execution_status:'completed'},visualRequired); }
          catch(error) {
            if (!(error instanceof AuditError) || ['invalid_schema','required_visual_evidence_missing'].includes(error.code)) throw error;
            throw new AuditError('evidence_invalid',error.message);
          }
          return current;
        };
        // Compiled SOPs retain their frozen tool contract. Generic legacy reviews can use the shared toolbox.
        const supplementalTools=policy.sop ? [] : createAuditSubagentTools({task,observation:plan?.observation,getImage,runOcr,
          inspect:async (image,focus,question)=>{
            const detail=await run(auditSystem,'只描述这页指定区域可见的客观事实，返回 JSON。\n'+JSON.stringify({focus,question}),[image]);
            return parseModelJson(detail.text);
          },
          validate:validateFallback,recordFinding:finding=>findings.push(finding),
          onPlan:current=>{subagent.plan=current;},recordCheck:(name,summary)=>subagent.checks.set(name,summary),
        }).filter(tool=>tool.name!=='ocr_material');
        const parseFallback=async(raw:string)=>{
          const current=parseModelJson(raw) as Verdict;
          // Some frozen paths add their own evidence after the model returns.
          if (supplementalTools.length && !supplemental) await validateFallback(current);
          else checkAuditFindings(current,findings,subagent.plan);
          return current;
        };
        let result = await run(system, prompt, undefined, supplementalTools);
        try { verdict = await parseFallback(result.text); }
        catch (error) {
          if (!canRepairAuditVerdict(error,signal) || !supplementalTools.length && (!refined || error.code!=='model_json_invalid')) throw error;
          const repair=supplementalTools.length ? buildAuditSelfRepairPrompt(result.text,error.code,error.message) :
            '格式恢复：直接输出一个紧凑 JSON 对象。reason 和每条 fact 各用一句话。没有可靠框坐标就省略 bbox。';
          result = await run(system, prompt + '\n\n' + repair, undefined, supplementalTools);
          verdict = await parseFallback(result.text);
        }
        modelId = result.modelId;
        sessionId = result.sessionId;
        if (modern) verdict = restoreEvidenceBoxes(verdict);
        if (compareFacts && supplemental) {
          const { occluded_image_index, ...checked } = verdict as Verdict & { occluded_image_index?: unknown };
          verdict = checkSupplementIdentity(checked, occluded_image_index, task, ocrHints, policy.rule.rule_text, corroborate, confirmSources);
          if (confirmOcclusion && verdict === checked && checked.label !== 'pass' && ocrHints.length
            && packageIndexes.length >= (executorVersion >= 17 ? 1 : 2) && typeof metadata.target_field === 'string') {
            let occluded: {index:number;location?:number[]} | undefined;
            for (let offset=0;offset<packageIndexes.length && !occluded;offset+=8) {
              const group=packageIndexes.slice(offset,offset+8);
              const observed=await inspect([
                `逐图只观察字段 ${JSON.stringify(metadata.target_field)}，依序从 1 编号。`,
                '若有一张图的目标字段名可见，但其值被物体、遮挡块或覆盖条挡住，填该图序号。字段仍可读或只是没有读到值时不要填序号。',
                '只输出 JSON 对象，键为 occluded_image_index 和 bbox_2d。前者为序号或 null，后者为实际遮挡区域左上右下 0..1000 坐标或 null。不要核对补图身份。',
              ].join('\n'),await readImages(group)) as {occluded_image_index?:number;bbox_2d?:unknown}|undefined;
              const ordinal=observed?.occluded_image_index;
              const sourceIndex=Number.isInteger(ordinal)?group[ordinal!-1]:undefined;
              if (sourceIndex!==undefined) occluded={index:sourceIndex,location:nativeBox(observed?.bbox_2d)};
            }
            if (occluded) {
              const {index:sourceIndex,location}=occluded;
              const material = task.materials[sourceIndex];
              if (executorVersion >= 17 && packageIndexes.length === 1 && location) {
                verdict = { label:'reject',applicability:'applicable',reason_code:'supplement_missing',
                  reason:'主图目标字段确有遮挡，提交材料中没有其他包装照片。',evidence:[{
                    material_id:material.material_id,page_index:material.page_index,bbox:location,
                    fact:'包装照片上可见目标字段值所在区域被遮挡。',rule_quote:policy.rule.rule_text,
                  }] };
              } else verdict = checkSupplementIdentity(checked, sourceIndex + 1, task, ocrHints, policy.rule.rule_text, true, true);
            }
          }
        }
        if (packaging && policy.sop) {
          const { confirmed_other_violation, ...checked } = verdict as Verdict & { confirmed_other_violation?: unknown };
          verdict = reviewB001(policy.sop, metadata.package_longest_edge_mm, packaging, checked,
            precise || checked.label !== 'pass' ? confirmed_other_violation : undefined);
          if (executorVersion >= 14 && verdict.label === 'pass' && packaging.model === 'absent' && packaging.modelBox) {
            verdict = {label:'reject', applicability:'applicable', reason_code:'package_model_missing',
              reason:'包装标签完整可见，未找到型号字段。',
              evidence:[{material_id:packaging.material.material_id,page_index:packaging.material.page_index,bbox:packaging.modelBox,
                fact:'所示包装标签的可读范围完整，未出现型号字段。',rule_quote:policy.sop.source_quotes[6]}]};
          }
        }
      }
      if (executorVersion >= 15 && verdict.evidence?.length) {
        const evidence = verdict.evidence;
        const transcribedPages = executorVersion >= 16 && modelCfg.model.ocrTask==='advanced_recognition'
          ? task.materials.map(material=>evidence.filter(item=>
            item.material_id===material.material_id && item.page_index===material.page_index &&
            /(?:主型号|覆盖型号|型号|材料编号|签发日|有效起始日|有效截止日)\s*[:：]/u.test(item.fact))) : [];
        const unlocated = transcribedPages.flatMap((items,index)=>items.some(item=>!item.bbox)?[index]:[]);
        const toCheck = current ? transcribedPages.flatMap((items,index)=>items.length && items.every(item=>item.bbox)?[index]:[]) : [];
        const additional=await readPages(unlocated);
        const verifiedBoxes=await readPages(toCheck).catch(()=>[]);
        const available=[...new Map([...ocrHints,...additional,...verifiedBoxes].map(line=>[JSON.stringify(line),line])).values()];
        if (available.length) verdict.evidence=anchorTranscriptions(verdict.evidence,available,current && Boolean(policy.sop));
      }
      if (policy.sop && verdict.applicability !== 'applicable') {
        throw new AuditError('applicability_mismatch', 'B001 的模型适用性与申报字段核验不一致');
      }
    }
    if (signal?.aborted) throw new AuditError('cancelled', '审核已取消');
    if (!verdict) throw new AuditError('model_json_invalid','审核执行器未返回结论。');
    prediction = { ...verdict, ...base(), execution_status: 'completed' };
    checkCompletedPrediction(cfg,task,prediction,visualRequired);
  } catch (error) {
    const failure = error instanceof AuditError ? error : new AuditError('audit_runtime_error', '审核材料读取或执行失败');
    prediction = { ...base(), execution_status: 'error', label: null, applicability: null,
      evidence: [], reason_code: 'execution_error', reason: failure.message, error_code: failure.code };
  }
  const trace = { trace_id: traceId, audit_unit_id: task.audit_unit_id, rule_id: task.rule_id,
    rule_version: task.rule_version, artifact_version: artifactVersion, artifact_sha256: artifactSha,
    model_id: modelId, session_id: sessionId, policy_checks: policyChecks, verification, events,
    ...(subagent.grounding && {grounding:subagent.grounding}),
    ...(subagent.plan===undefined ? {} : {audit_plan:subagent.plan}),
    ...(subagent.findings?.length && {check_results:subagent.findings}),
    ...(subagent.checks.size && {verified_checks:[...subagent.checks.keys()],verified_items:[...new Set(subagent.checks.values())]}) };
  return { prediction, trace };
}

export async function mapConcurrent<T, R>(items: T[], concurrency: number, work: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await work(items[index]);
    }
  }));
  return results;
}
