import {declarationConflicts,competingMeasures} from './agent/declaration-conflicts.ts';
import {imageSize,textLines} from './annotation-box.ts';
import {revisionImpact} from './agent/change-impact.ts';
import {AuditDependencyGraph,type DependencyRecord} from './agent/audit-dependencies.ts';
import {branchReady,narrationOnly,stageReview,stageRevision,draftFact,draftReferences,reviewReason,reasonSchema,proposalView} from './agent/draft-branch.ts';
import {referenceIndex} from './agent/reference-index.ts';
import {taskContract} from './agent/task-contract.ts';
import {canDraft,deliveryView,submissionState,restrictEffect} from './agent/review-decision.ts';
import {protectReview} from './agent/budget-policy.ts';
import {strictOutput,readingHints,rereadTarget,lineDifferences,lineRegion,originalBox,excerpts,deliveryRequirementSchema,type DeliveryRequirement,outputSchema,readOutputSchema,excerptSelectionSchema,hasExactOutput,recordRead,deliveries,needsExcerptSelection,readyExcerpt,type ExcerptSelection,type DeliveryFormat} from './agent/output-contract.ts';
import {bindDeclarations,bindingSchema,type FieldBinding} from './agent/field-binding.ts';
import { TaskContext, attachmentRef, type Amendment } from './agent/task-context.ts';
import {captureHandoff,recordedFacts,type Choice} from './agent/audit-handoff.ts';
import {reviewForModel,revisionDigest} from './agent/draft-review.ts';
import {explorationContext,explorationProperties,type Exploration} from './agent/exploration-context.ts';
import {ReadingRepair} from './agent/reading-repair.ts';
import {pendingSupplement,canReviewSupplement,stageSupplement,reviewWindow,type PendingSupplement} from './agent/draft-supplement.ts';
import {DraftFeedback} from './agent/draft-feedback.ts';
import {RepairTracker} from './agent/repair-tracker.ts';
import {ValidationError,problem as toolProblem} from './agent/tool-problems.ts';
import {taskBrief,progressState,reviewOpportunity,type CompletionState} from './agent/task-progress.ts';
import {deliveredText,factTrail,traceJson,invocationRef} from './agent/decision-trace.ts';
import {factEntries,normalizeEdit,gap,inquiries, intent,intentBasis, issueRef, interpretations, choiceProperties, sourceSchema, factRefs} from './agent/decision-tools.ts';
import { MaterialCache } from './agent/material-cache.ts';
import {saveResume,readResume} from './agent/audit-resume.ts';
import {RequestPool} from './agent/request-meter.ts';
import { currentBudget, isBudgetLimit } from './agent/budget.ts';
import type { chatAudits, DraftInput } from './agent/chat-audit.ts';
import type { AuditDraft } from './agent/audit-draft.ts';
import { actionId } from './action-id.ts';
import { capabilities, accessDecision, userLimits, toolShelf, toolGroups, toolRequirements, directory } from './chat-intent.ts';
import { rulePage, RuleBindings, type RuleHit, type RuleQuery } from './rule-directory.ts';
import { ToolRegistry } from './react-tool-registry.ts';
import { createCompactor } from './context/compactor.ts';
import { bboxOk, sha256 } from './protocol.ts';
import { cropChatImage, readCatalogTable, readDeclaration, receiveFiles, renderChatPage, textMedia } from './chat-intake.ts';
import { catalogRequirement, fieldNames, materialRoles, pdfPageCount, type Selection } from './chat-materials.ts';
import type { OperatorSupplierCase, SupplierCase } from './chat-store.ts';
import type { SupplierBrief } from './supplier.ts';
import type { PoolConfig } from 'pg';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { ChatStore, type ApprovalPreview, type ChatApproval, type ChatFile, type ChatMode, type ChatStep, type ChatSubmission, type ChatTurn } from './chat-store.ts';
import { AuditError, type Config } from './config.ts';
import { configuredKey, recognizeImage } from './models.ts';
import { modelOptions, resolveChatModel } from './model-profiles.ts';
import type { Prediction } from './protocol.ts';
import { runAgent, type RunEvent } from './runtime.ts';
import { auditProgressText } from './audit-progress.ts';
import { buildEmployeeAssistantSystem, buildOperatorAssistantSystem } from './prompts/index.ts';
import type { Telemetry } from './telemetry.ts';

const supplierStates = { to_send: '待发出', waiting: '待供应商回件', review: '待复核', closed: '已结单', cancelled: '已取消' };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
type Body = Record<string, unknown>;
type Pending = ChatApproval & { rememberable: boolean; settle: (allow: boolean,remember?:boolean) => Promise<boolean> };
type Active = {
  resume?:string;
  receiptIds?:readonly string[];
  steer?: (text:string,ids:string[])=>Promise<void>;
  changes?:Map<string,Promise<void>>;
  product?: string; displayName: string; owner: string; id: string; turn: ChatTurn; abort: AbortController; pending: Map<string, Pending>; grants: Set<string>; subscribers: Set<ServerResponse>; operator?: OperatorTools; done?: Promise<void> };

function writeChatEvent(response: ServerResponse, event: string, value: unknown) {
  if (response.destroyed || response.writableEnded) return;
  if (response.writableLength > 256 * 1024) { response.destroy(); return; }
  response.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
}

function approvalsFor(run: Active) {
  return [...run.pending.values()].map(({ id, tool, detail, preview, rememberable }) => ({ id, tool, detail, preview, rememberable }));
}

function publish(run: Active, event: string, value: Body) {
  const frame = { turn_id: run.turn.id, ...value };
  for (const response of run.subscribers) writeChatEvent(response, event, frame);
}
type UnitSummary = { audit_unit_id: string; rule_id: string; rule_version: string; product_name?: string; sku?: string };
type Progress = (event:RunEvent)=>void;
type AuditResult = Prediction & { run_id: string; artifact_sha256?: string; verified_items?:string[]; materials?: {material_id:string;page_index:number;role:string;name?:string}[] };
type CatalogProduct = {
  product_id?: string; sku: string; product_name: string; rule: string; version: string;
  review_date: string; metadata: Body; files: Selection[];
};
type BatchView = { id: string; items: { audit_unit_id: string; run_id: string; state: string; prediction?: Prediction }[] };
export type OperatorTools = {
  displayName: string;
  analyzeRule: (prompt: string, signal?: AbortSignal) => Promise<{ text: string }>;
  searchRuns: (filters: { state?: string; label?: string; employee?: string; rule?: string; query?: string; recent?: boolean }) => Promise<unknown>;
  readRun: (runId: string) => Promise<unknown>;
  submitManualReview: (runId: string, payload: Body) => Promise<{ review: unknown; manual_reviews: unknown[]; supplier_case_id: string | null }>;
  listFeedback: (filters: { status?: string; query?: string }) => Promise<unknown>;
  handleFeedback: (id: string, action: 'accept' | 'resolved' | 'ignored', note?: string) => Promise<unknown>;
  listReleases: () => Promise<unknown>;
  proposeCorrection: (body: Body, progress?:Progress, signal?:AbortSignal) => Promise<unknown>;
};
type FeedbackRule = { rule_id:string; rule_version:string; artifact_version:string; title:string };
type CatalogPlan = { target:string; current_state:string; rows:{id:string;key:string;source:Record<string,string>}[] };
type AuditTools = {
  feedbackRule: (rule:string, version:string) => Promise<FeedbackRule>;
  submitFeedback: (owner:string, author:string, id:string, target:FeedbackRule, note:string) => Promise<unknown>;
  employeeFeedback: (owner:string, status?:string) => Promise<unknown>;
  summary: (owner:string) => Promise<unknown>;
  planCatalogImport: (owner:string, rows:Record<string,string>[]) => Promise<CatalogPlan>;
  importCatalog: (owner:string, plan:CatalogPlan) => Promise<{total:number;items:{
    id:string; product_name?:string; sku?:string; audit_ref:string|null;
  }[]}>;
  retryTarget: (owner:string, runId:string) => Promise<string>;
  retryRun: (cfg:Config, owner:string, runId:string, signal?:AbortSignal, progress?:Progress) => Promise<AuditResult>;
  createBatch: (owner: string, units: string[], requestId?: string) => Promise<BatchView>;
  readBatch: (owner: string, batchId?: string) => Promise<BatchView>;
  manageBatch: (owner: string, batchId: string, action: 'cancel' | 'retry', requestId?: string) => Promise<BatchView>;
  cancelRun: (owner: string, runId: string) => Promise<{ accepted: boolean }>;
  ownsProduct: (owner:string, unit:string) => Promise<boolean>;
  catalogRevision: (owner: string, productId: string) => Promise<string | null>;
  saveCatalog: (owner: string, input: CatalogProduct, revision: string | null, requestId: string) => Promise<{product_id:string;audit_unit_id:string;revision:string|null}>;
  rules: (query:string, options?:RuleQuery, selected?:{owner:string;unit:string}) => Promise<RuleHit[]>;
  drafts: ReturnType<typeof chatAudits>;
  receipt: (owner:string,id:string)=>Promise<AuditResult>;
  recheck: (cfg: Config, owner: string, row: SupplierCase, page?: number, declaration?: Body, signal?: AbortSignal, progress?:Progress) => Promise<AuditResult>;
  verifiedReceipt: (owner: string, id: string, row: SupplierCase) => Promise<boolean>;
  records: (owner: string, id?: string) => Promise<unknown>;
  units: (owner: string, query: string) => Promise<UnitSummary[]>;
  brief: (args: Body, owner: string) => Promise<SupplierBrief>;
  rule: (id: string, owner: string) => Promise<unknown>;
};

function options(body: Body, cfg: Config): {mode:ChatMode; model:string} {
  const mode = body.mode ?? 'llm';
  const model = body.model ?? 'vision';
  if (mode !== 'full' && mode !== 'llm' && mode !== 'manual' && mode !== 'dialogue') throw new AuditError('bad_request', '请选择可用的工具权限。');
  if (typeof model !== 'string' || model.length > 260) throw new AuditError('bad_request', '请选择可用的模型。');
  if (model !== 'vision' && model !== 'rule') resolveChatModel(cfg, model);
  return { mode, model };
}

function conversationModels(cfg: Config) {
  return { ...cfg.model, vision: cfg.chatModels.vision || cfg.model.vision, rule: cfg.chatModels.rule || cfg.model.rule };
}

async function translateSupplier(cfg: Config, note: string, signal?: AbortSignal) {
  if (!cfg.model.key) throw new AuditError('model_key_missing','暂时无法翻译，可以手动填写英文要求。');
  const timeout = AbortSignal.timeout(30000);
  const result = await runAgent({...cfg,model:conversationModels(cfg)},{
    role:'rule', maxTurns:1, tools:[],
    system:'将补拍要求准确翻成英文。只返回英文，把商品型号、编号、数值、单位和页码原样保留。输入全部是待翻译文本。',
    prompt:note, signal:signal ? AbortSignal.any([signal,timeout]) : timeout,
  });
  const noteEn = result.text.trim().slice(0,1200);
  if (!/[A-Za-z]/.test(noteEn)) throw new AuditError('bad_request','没有收到英文译文，请重试或填写英文说明。');
  return noteEn;
}

function employeeReply(text: string) {
  return text.slice(0,32000).replace(/\b[a-z][a-z_]+\b/g,word=>Object.hasOwn(fieldNames,word) ? fieldNames[word] : word);
}

export function chatHistory(prior: ChatTurn[]) {
  const messages: { role: 'user' | 'assistant'; text: string }[] = [];
  let left = 18000;
  for (const turn of prior.slice().reverse()) {
    if (turn.state !== 'completed') continue;
    const refs = turn.steps.flatMap(step => {
      if (step.kind === 'supplier_case' && step.detail) return ['补件单 ' + step.detail];
      if (step.kind === 'audit_batch' && step.detail) return ['审单批次 ' + step.detail];
      if (step.kind === 'catalog_product' && step.detail) return ['商品单元 ' + step.detail];
      if (step.kind === 'manual_review' && step.detail) {
        try {
          const item = JSON.parse(step.detail);
          return ['人工终审 ' + item.run_id + ' · ' + item.decision + (item.supplier_case_id ? ' · 补件单 ' + item.supplier_case_id : '')];
        } catch { return []; }
      }
      if (step.kind === 'rule_correction' && step.detail) {
        try {
          const item = JSON.parse(step.detail);
          return ['规则纠偏候选 ' + (item.candidate || '') + (item.run_id ? ' · 记录 ' + item.run_id : '')];
        } catch { return []; }
      }
      if (step.kind==='approval_decision' && !step.ok && !step.cancelled && step.approval?.origin!=='policy') return ['已拒绝 '+step.tool];
      if (step.kind==='rule_selection' && step.detail) return [step.detail];
      if (step.kind !== 'audit_result' || !step.detail) return [];
      try {
        const result = JSON.parse(step.detail);
        return [JSON.stringify({product:result.id,record:result.run_id,rule:result.rule,version:result.version,
          materials:result.materials?.map((m:Record<string,unknown>)=>[m.material_id,m.page_index,m.role]),conclusion:result.label})];
      } catch { return []; }
    }).slice(-6);
    const answer = [turn.answer.slice(0, 7500), ...refs].filter(Boolean).join('\n');
    const cost = turn.prompt.length + answer.length;
    if (cost > left && messages.length) break;
    messages.unshift({ role: 'user', text: [turn.prompt.slice(0,6500),turn.files.length ? '本条附件引用 '+turn.files.map(f=>f.id).join(',') : ''].filter(Boolean).join('\n') }, { role: 'assistant', text: answer });
    left -= cost;
    if (left <= 0) break;
  }
  return messages;
}

const toolResult = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} });
const visualReceipt = (row: SupplierCase) => Boolean(row.receipt &&
  (row.receipt.media_type.startsWith('image/') || row.receipt.media_type === 'application/pdf'));
const selectionSchema = {type:'array',minItems:1,maxItems:12,items:{type:'object',properties:{id:{type:'string'},role:{type:'string',enum:materialRoles},page:{type:'integer',minimum:1}},required:['id','role'],additionalProperties:false}};
const unitParameters = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false };

export class EmployeeChat {
  private readonly store = new ChatStore();
  private readonly telemetry?:Telemetry;
  constructor(telemetry?:Telemetry){this.telemetry=telemetry;}
  recoverLocal() { return this.store.recoverLocal(); }
  pruneUploads() { return this.store.pruneUploads(); }
  get busy() {return this.active.size>0 || this.preparing>0 || this.receiptJobs.size>0;}
  prepareDatabase(settings:PoolConfig) {return this.store.prepareDatabase(settings);}
  reconfigure(next:ChatStore) {this.store.reconfigure(next);}
  supplierCases(owner: string) { return this.store.supplierCases(owner); }
  allSupplierCases(options?: { state?: string; employee?: string; query?: string }) { return this.store.allSupplierCases(options); }
  supplierCaseSummary() { return this.store.supplierCaseSummary(); }
  openSupplierCaseForOwner(...args:Parameters<ChatStore['openSupplierCase']>) {return this.store.openSupplierCase(...args);}
  translateNote(cfg: Config, note: string, signal?: AbortSignal) { return translateSupplier(cfg, note, signal); }
  async operatorSupplierCase(id: string): Promise<OperatorSupplierCase & { rechecking: boolean }> {
    const row = await this.store.supplierCaseById(id);
    const job = this.receiptJobs.get(row.id);
    const rechecking = row.recheck_pending || job?.owner === row.owner && job.revision === row.revision;
    return { ...row, rechecking };
  }
  async operatorRecheckCase(sources: AuditTools, cfg: Config, id: string, revision: number, page?: number) {
    const row = await this.store.supplierCaseById(id);
    if (row.revision !== revision) throw new AuditError('revision_conflict', '补拍记录已更新，请刷新。');
    if (row.state !== 'review' || !visualReceipt(row)) throw new AuditError('bad_request', '请等待员工上传供应商的图片或 PDF 回件。');
    const selectedPage = page ?? row.recheck_page ?? undefined;
    if (selectedPage !== undefined && (!Number.isSafeInteger(selectedPage) || Number(selectedPage) < 1))
      throw new AuditError('bad_request', '请选择有效的回件页码。');
    if (!await this.queueReceipt(sources, cfg, row.owner, row, selectedPage))
      throw new AuditError('busy', '当前正在处理其他复核，请稍后再试。');
    return { ...row, rechecking: true };
  }
  supplierTodos(owner: string) { return this.store.supplierTodos(owner); }

  async operatorReviewCase(sources: AuditTools, cfg: Config, id: string, revision: number, operatorName: string,
    input: { accept: boolean; note: string; noteEn?: string; noteSource?: string; runId?: unknown }) {
    const row = await this.store.supplierCaseById(id);
    const note = input.note.trim();
    if (!note || note.length > 500) throw new AuditError('bad_request', '请填写 1 至 500 字的复核依据。');
    let noteEn = input.noteEn?.trim() || undefined;
    if (!input.accept && row.brief.language === 'bilingual') {
      if (!noteEn || input.noteSource !== note) noteEn = await translateSupplier(cfg, note);
      if (noteEn.length > 1200) throw new AuditError('bad_request', '英文补拍要求最多 1200 字。');
    }
    const taggedNote = `【运营复核 · ${operatorName}】${note}`.slice(0, 500);
    if (row.revision !== revision) {
      const previous = await this.store.priorSupplierChange(row.owner, row.id, revision, { accept: input.accept, note: taggedNote, noteEn });
      if (previous) return { ...previous, owner: row.owner, employee: row.employee, rechecking: false };
      throw new AuditError('revision_conflict', '补拍记录已更新，请刷新。');
    }
    const updated = await this.reviewReceipt(sources, row.owner, row, input.accept, taggedNote, input.runId, undefined, noteEn);
    return { ...updated, owner: row.owner, employee: row.employee, rechecking: false };
  }
  async operatorCancelCase(id: string, revision: number) {
    const row = await this.store.supplierCaseById(id);
    const updated = await this.store.changeSupplierCase(row.owner, id, revision, { action: 'cancel' });
    return { ...updated, owner: row.owner, employee: row.employee, rechecking: false };
  }
  operatorRemindCase(id: string, revision: number, operatorName: string, note: string) {
    const trimmed = note.trim();
    if (!trimmed || trimmed.length > 400) throw new AuditError('bad_request', '请填写 1 至 400 字的督办说明。');
    return this.store.remindSupplierCase(id, revision, operatorName, trimmed);
  }
  fileNames(owner: string, ids: string[]) { return this.store.fileNames(owner,ids); }
  file(owner: string, id: string) { return this.store.file(owner, id); }
  productFile(owner: string, product: string, id: string) { return this.store.productFile(owner,product,id); }
  uploadProductFiles(owner: string, product: string, files: Parameters<ChatStore['uploadProductFiles']>[2]) {
    return this.store.uploadProductFiles(owner,product,files);
  }
  private readonly active = new Map<string, Active>();
  stopOwner(owner:string) {
    for(const active of this.active.values()) if(active.owner===owner) active.abort.abort();
    for(const job of this.receiptJobs.values()) if(job.owner===owner) job.controller.abort();
  }
  private preparing = 0;
  private readonly receiptJobs = new Map<string,{owner:string;revision:number;controller:AbortController;done:Promise<void>}>();

  private async queueReceipt(sources: AuditTools,cfg: Config,owner: string,row: SupplierCase,page?: number) {
    if (this.receiptJobs.has(row.id)) return true;
    if (this.receiptJobs.size >= cfg.modelConcurrency) return false;
    const controller = new AbortController();
    const done = Promise.resolve().then(async()=>{
      const acquired = await this.store.startReceiptReview(owner,row.id,row.revision,210000+cfg.modelTimeout*12,page);
      if (!acquired) return;
      const result = await this.recheckReceipt(sources,cfg,owner,row,page,undefined,controller.signal);
      if (result.execution_status==='error' && controller.signal.aborted)
        await this.store.noteRecheckError(owner,row.id,row.revision,'上次复核已中断。材料已保存，可以继续复核。');
    })
      .catch(async error=>{
        await this.store.noteRecheckError(owner,row.id,row.revision,
          error instanceof AuditError ? error.message : '本次复核未完成，可以用已上传的材料重试。');
      }).catch(()=>{}).finally(()=>{this.receiptJobs.delete(row.id);});
    this.receiptJobs.set(row.id,{owner,revision:row.revision,controller,done});
    return true;
  }

  private step(run: Active, kind: string, tool?: string, ok?: boolean, detail?: string, cancelled?: true, approval?:ChatStep['approval']) {
    const index = run.turn.steps.length;
    if (index >= 320 && ['audit_progress','context_budget','model_start','registry_dispatch'].includes(kind)) return;
    const step = { kind, tool, ok, detail, cancelled, ...(approval&&{approval}), at: new Date().toISOString() };
    run.turn.steps.push(step);
    publish(run, 'step', { index, step });
  }

  private answer(run: Active, answer: string) {
    const previous = run.turn.answer;
    if (previous === answer) return;
    run.turn.answer = answer;
    publish(run, 'delta', answer.startsWith(previous) ? { delta: answer.slice(previous.length) } : { answer });
  }

  private async permission(run: Active, id: string, tool: string, detail: string, external: boolean, signal?: AbortSignal, force = false, preview?: ApprovalPreview, pause=false) {
    const runSignal = signal ? AbortSignal.any([signal, run.abort.signal]) : run.abort.signal;
    if (runSignal.aborted) throw new AuditError('cancelled', '运行已停止。');
    const revision=run.turn.prompt;
    const rememberable = !force && !external && run.turn.mode === 'manual';
    if (!force && (run.turn.mode === 'full' || (run.turn.mode === 'llm' && !external) ||
        (rememberable && run.grants.has(tool)))) return true;
    const call_ref=sha256(id);
    const proposal=run.turn.steps.findLast(s=>s.kind==='tool_proposed'&&s.tool===tool&&s.detail?.includes(call_ref));
    const {issue,task_revision,arg_digest,invocation_ref}=JSON.parse(proposal?.detail??'{}');
    const binding={origin:pause?'pause' as const:'operation' as const,call_ref,
      issue,revision:task_revision,arg_digest,invocation_ref,
      binding:revisionDigest([run.owner,run.id,run.turn.id,revision,tool,id,detail,preview,arg_digest,issue])};
    this.step(run, 'approval_wait', tool, undefined, detail,undefined,binding);
    await this.store.waitApproval(run.turn.id,{id,tool,detail,preview},rememberable);
    await this.store.checkpoint(run.turn.id,run.turn.steps);
    if (runSignal.aborted||run.turn.prompt!==revision) {
      this.step(run,'approval_decision',tool,false,detail,true,{...binding,outcome:'expired'});
      await this.store.decideApproval(run.turn.id,id,'expired');
      return false;
    }
    return new Promise<boolean>((resolve,reject) => {
      const timeout = setTimeout(() => run.abort.abort(new Error('等待确认已超时，请重新发送。')),120000);
      timeout.unref();
      const stop = () => { void settle(false); };
      const settle = async (allow:boolean,remember=false) => {
        if(run.pending.get(id)?.settle!==settle) return false;
        clearTimeout(timeout);
        runSignal.removeEventListener('abort', stop);
        run.pending.delete(id);
        publish(run, 'approval', { approvals: approvalsFor(run) });
        try {
          const stale=()=>run.turn.prompt!==revision||runSignal.aborted;
          const decision=stale()?'expired':allow?'allowed':'skipped';
          // AbortSignal can finish the Pi turn before the database round trip.
          if(decision==='expired') this.step(run,'approval_decision',tool,false,detail,true,{...binding,outcome:'expired'});
          const accepted=await this.store.decideApproval(run.turn.id,id,decision,revision,remember&&rememberable);
          const expired=!accepted||stale();
          if(decision!=='expired') this.step(run,'approval_decision',tool,!expired&&allow,detail,expired||undefined,
            {...binding,outcome:expired?'expired':decision});
          await this.store.checkpoint(run.turn.id,run.turn.steps);
          if(accepted&&!stale()&&allow&&remember&&rememberable) run.grants.add(tool);
          resolve(accepted&&!stale()&&allow);
          return accepted;
        } catch(error) {reject(error);return false;}
      };
      run.pending.set(id, { id, tool, detail, preview, rememberable, settle });
      runSignal.addEventListener('abort', stop, { once: true });
      publish(run, 'approval', { approvals: approvalsFor(run) });
    });
  }

  private async recheckReceipt(sources: AuditTools,cfg: Config,owner: string,row: SupplierCase,page?: number,metadata?: Body,signal?: AbortSignal,progress?:Progress) {
    const result=await sources.recheck(cfg,owner,row,page,metadata,signal,progress);
    await this.store.linkRecheck(owner,row.id,row.revision,result.run_id,result.reason,result.execution_status==='error');
    return result;
  }

  private async reviewReceipt(sources: AuditTools,owner: string,row: SupplierCase,accept: boolean,note: string,requested?: unknown,turn?: string, noteEn?: string) {
    let runId: string|undefined;
    if (accept && visualReceipt(row)) {
      runId=row.recheck_run_id ?? undefined;
      if (!runId || requested!==undefined && requested!==runId || !await sources.verifiedReceipt(owner,runId,row))
        throw new AuditError('revision_conflict','请先核验新图。能从回件确认商品结论后，即可结束补拍。');
    }
    return this.store.changeSupplierCase(owner,row.id,row.revision,{accept,note,noteEn,verifiedRun:runId},turn);
  }

  private async execute(cfg: Config, run: Active, prior: ChatTurn[], sources: AuditTools) {
    const { turn } = run;
    const started=performance.now();
    this.telemetry?.record({level:'info',action:'chat.start',message:'会话开始',trace_id:turn.id});
    const files = new Map<string, ChatFile>();
    for (const message of [...prior, turn]) for (const file of message.files) files.set(file.id, file);
    const conversationFiles = new Set(files.keys());
    const role = run.operator ? 'operator':'employee';
    let limits = userLimits(turn.prompt);
    // The portal's permission mode applies even if the message says nothing about consent.
    const approvalMode=()=>turn.mode==='manual'||limits.confirm;

    const bindings = new RuleBindings();
    const requestedVersions=new Map<string,string>();
    const versionKey=(issue:string,rule:string)=>issue==='single'?rule:issue+':'+rule;
    this.step(run,'task_input',undefined,true,JSON.stringify({prompt_digest:sha256(turn.prompt),materials:turn.files.map(file=>({
      ref:attachmentRef(file.id),size:file.size,type:file.media_type,pages:file.pages}))}));
    const task=new TaskContext(turn.id,turn.prompt,[...files.values()]);
    const dependencies=new Map<string,DependencyRecord>();
    const logDecision=(kind:string,data:Record<string,unknown>)=>this.step(run,kind,undefined,true,traceJson(data));
    const initialGoal=(issue:string,requested?:Amendment['intent'])=>{
      const initial=task.initialIntent(issue,requested);
      if(initial) task.stage({intent:initial},issue).apply();
    };
    const amend=(patch:Amendment,tool:string,issue:string)=>{
      try {
        if(!canDraft(task,issue)||patch.intent==='consult') throw new AuditError('permission_denied','当前事项仅允许查阅。');
        return stageRevision(task,issue,patch);
      }
      catch(error) {
        this.step(run,'task_rejected',tool,false,traceJson({
          keys:Object.keys(patch.declarations??{}),date:patch.review_date!==undefined,
          issues:error instanceof ValidationError?error.issues:undefined,
          code:error instanceof AuditError?error.code:'task_update_failed',
          reason:error instanceof AuditError?error.message:undefined,
        }));
        throw error;
      }
    };
    const cache=new MaterialCache(run.owner,turn.id,event=>logDecision(event.invalidated?'verification_invalidated':
      event.hit?'verification_reused':'verification_lookup',{...event}));
    const scope={owner:run.owner,conversation:run.id,turn:turn.id};
    const attempts=new Map<string,DraftInput>();
    const activeTargets=new Map<string,string>();
    const supplements=new Map<string,PendingSupplement>();
    const readingRepair=new ReadingRepair();
    const isCurrent=(input:DraftInput|undefined)=>!!input&&!!task.snapshot().review_date&&input.context===task.forIssue(input.scope.issue).fingerprint()&&
      activeTargets.get(input.scope.issue??'single')===revisionDigest(input.target)&&
      input.handoff?.observations.every(o=>task.observations.has(String(o.observation)))!==false;
    const recovery={scope,turn,prior,product:run.product};
    const resumed=new Set<string>();
    const receipts=new Map<string,AuditResult>();
    const explore=(action:string,detail:object)=>{
      const drafts=[...task.drafts.entries()].filter(([key,d])=>!task.committed.has(key)&&
        feedback.delivered(String(d.id))).map(([,d])=>d.id);
      if(drafts.length) this.step(run,'draft_exploration',undefined,true,
        traceJson({drafts:drafts.length===1?drafts:[],active_count:drafts.length,action,...detail}));
    };
    const previousRecords=new Set<string>();
    const history=prior.filter(p=>p.state==='completed').slice(-12);
    for(const p of history) task.addSource('turn:'+p.id,p.prompt);
    let changing=false;
    let drafting=false;
    let receiptReady=false;
    let failureCode:string|undefined;
    const knownUnits=new Set<string>(run.product?[run.product]:[]);
    for (const previous of prior) for (const step of previous.steps) {
      if (step.kind==='catalog_product' && step.detail) knownUnits.add(step.detail);
      if (step.kind==='audit_result' && step.detail) {
        const hit=JSON.parse(step.detail);
        if (hit.id) knownUnits.add(hit.id);
        if(hit.run_id) previousRecords.add(hit.run_id);
      }
    }
    const tracker=new RepairTracker(()=>progressState(task,bindings,run.grants),(kind,name,detail)=>{
      if(kind==='task_validation_failed'&&isBudgetLimit(detail.code))
        this.step(run,'budget_exhausted',name,false,traceJson({reason:detail.code,turn:detail.turn}));
      this.step(run,kind,name,kind==='task_validation_failed'?false:undefined,traceJson(detail));
    });
    let extracted:ReturnType<typeof deliveries>=[];
    const dispatchEvent=(event:RunEvent)=>{
      if(event.type!=='registry_dispatch') return;
      const decision=event.call_ref&&turn.steps.findLast(s=>s.kind==='approval_decision'&&s.approval?.call_ref===event.call_ref)?.approval;
      this.step(run,'tool_dispatch',event.tool,event.ok,traceJson({turn:event.turn,run:event.run_id,kind:event.subagent,
        ...(decision&&{approval_origin:decision.origin,decision:decision.outcome}),
        call_ref:event.call_ref,invocation_ref:event.call_ref&&event.turn!==undefined?invocationRef(event.run_id,event.turn,event.call_ref):undefined,
        issue:event.issue,arg_digest:event.arg_digest,arg_fields:event.arg_fields,
        executed:decision&&decision.outcome!=='allowed'||event.code==='denied'?false:event.executed,cached:event.cached,
        condition:event.condition,code:event.code}));
    };
    const registry=new ToolRegistry(event=>{
      dispatchEvent(event);
      this.telemetry?.runtime('chat.registry',event,turn.id);
    },run.operator?undefined:tracker);
    const feedback=new DraftFeedback(
      (kind,tool,row)=>this.step(run,kind,tool,!('ok' in row)||row.ok!==false,traceJson(row)),
      row=>this.step(run,'draft_feedback_queued',undefined,true,traceJson(row)));
    registry.issueOf=args=>attempts.get(String(args.draft_id))?.scope.issue??
      (args.issue===undefined?'single':task.issues.find(i=>i.id===args.issue)?.id);
    registry.onAttempt=(name,args)=>feedback.decision(name,args);
    const refused = new Set<string>();
    const deniedEffects = new Set<string>();
    const concreteDecision=(issue:string)=>turn.steps.some(s=>s.kind==='approval_decision'&&s.ok&&!s.cancelled&&
      s.approval?.origin==='operation'&&s.approval.revision===task.version&&(s.approval.issue??'single')===issue);
    // A file still in the conversation cannot reopen a restricted discussion.
    const needsOperation=(issue:string)=>approvalMode()&&!limits.noFiles&&!!(turn.files.length||run.product)&&
      (!limits.noTrial||limits.confirm||task.outputs.has(issue))&&!concreteDecision(issue);
    const draftState=(key:string,issue:string)=>{
      const input=attempts.get(key);
      const current=task.drafts.get(issue)?.id===key&&isCurrent(input);
      const missing=!!tracker.missingValues(undefined,undefined,issue).length||!!declarationConflicts(task.forIssue(issue)).length;
      const binding=bindingIssue(input);
      const supplement=supplements.has(issue);
      return {current,missing,binding,supplement,ready:current&&!missing&&!binding&&!supplement};
    };
    const delivery=(final=false)=>deliveryView(task,{
      current:(id,issue)=>draftState(id,issue).ready,
      receipt:id=>receipts.has(id),
      excerpt:id=>final?extracted.some(item=>item.issue===id):receiptReady&&readyExcerpt(task,id),
      answered:issue=>final&&!!turn.answer.trim()&&!tracker.missingValues(undefined,undefined,issue).length&&
        !run.pending.size&&!refused.size&&!needsOperation(issue)
    });
    const completion=(answer?:string):CompletionState=>{
      const view=delivery();
      const missingPreview=!limits.noTrial&&!limits.noFiles&&view.pending.some(i=>
        i.intent==='preview'&&!i.blocked&&canDraft(task,i.id));
      return {
      readyToDecide:view.pending.every(i=>i.current),
      waiting:!!run.pending.size,missingPreview,planned:task.plan.length>0,
      // A read does not settle the requested delivery. Reconsider once
      // without changing intent, permissions or the chosen rule.
      reviewGoal:answer!==undefined&&!limits.noTrial&&!limits.noFiles&&
        view.pending.some(i=>!i.blocked&&i.intent==='consult'&&!task.outputs.has(i.id)&&
          !task.forIssue(i.id).objective.goal&&!task.drafts.has(i.id)&&
          (limits.previewOnly||approvalMode()&&concreteDecision(i.id)&&task.observations.size>0)),
      approvalMissing:answer!==undefined&&approvalMode()&&!limits.noFiles&&
        (missingPreview||view.pending.some(i=>!i.blocked&&(i.intent==='audit'?!limits.noTrial&&!limits.noChanges:
          i.intent!=='preview'&&needsOperation(i.id)))),
      excerptMismatch:answer!==undefined&&task.intent==='consult'&&!receipts.size&&!limits.noFiles&&
        needsExcerptSelection(task,answer),
      intent:task.intent,clarification:task.clarification,refused:!!(refused.size||deniedEffects.size),
      restricted:limits.noChanges||limits.noFiles||turn.mode==='dialogue',changing,
      completed:view.completed,remainingWork:view.pending.map(i=>i.status),
      finishRequested:task.issues.every(({id})=>{
        const local=task.forIssue(id);
        return !local.unresolved.length&&!local.clarification&&!local.gap&&
          (!local.outputs.has(id)||local.outputs.get(id)?.format==='receipt'||readyExcerpt(task,id));
      }),receiptReady:receiptReady&&!run.pending.size&&view.completed,
      stalled:tracker.stalled,
      checkpointable:tracker.stalled&&!resumed.size&&receipts.size===task.committed.size&&
        task.drafts.size>task.committed.size&&!run.pending.size&&!tracker.missingValues().length&&
        [...task.drafts.values()].every(d=>task.committed.get(String(d.issue))===d.id||
          feedback.delivered(String(d.id))&&isCurrent(attempts.get(String(d.id)))),
      progress:JSON.stringify([task.version,task.committed.size,task.selections.size,
        // A newly authorized lookup can yield no matches. Count each scope once, never a retry ID.
        answer!==undefined&&[...new Set(turn.steps.filter(s=>s.kind==='approval_decision'&&s.ok)
          .map(s=>sha256(JSON.stringify([s.tool,s.detail]))))],
        [...task.drafts.values()].map(d=>[d.id,d.current,d.reviewedRef]),[...task.observations.keys()],task.declared.length,bindings.references().map(r=>r.ref)]),
      draft:task.drafts.size>0,material:!!(task.snapshot().attachments.length||run.product),
      candidates:!!task.candidates.size,issue:!!(task.unresolved.length||task.hypotheses.some(h=>h.status==='conflict')),
      reconsider:!!task.gap?.can_investigate&&!task.gap.user_required&&
        (!!task.snapshot().attachments.length||task.hypotheses.some(h=>h.status==='conflict')),
      error:tracker.lastCode,repairKey:tracker.repairKey,
      };
    };
    const approve = async (id: string, tool: string, detail: string, external: boolean, signal?: AbortSignal, accepts?: boolean, force = false, preview?: ApprovalPreview) => {
      const cap=capabilities.get(tool);
      const proposal=accessDecision(cap,role,turn.mode,limits,'propose',undefined,accepts);
      if (!cap || proposal==='denied' || refused.has(tool)
          || deniedEffects.has(cap.effect) || (cap.files && deniedEffects.has('attachment'))) {
        this.step(run, 'approval_decision', tool, false, '本轮未授权这项操作。',undefined,{origin:'policy',call_ref:sha256(id),outcome:'blocked'});
        await this.store.checkpoint(turn.id, turn.steps);
        return false;
      }
      const allowed = await this.permission(run,id,tool,detail,external,signal,force || proposal==='confirm',preview);
      if (!allowed && !changing && !signal?.aborted) {
        refused.add(tool);
        registry.invalidateContext();
        if (cap.effect!=='read') deniedEffects.add(cap.effect);
        if (cap.effect==='attachment') task.restrictViews(true);
        approvedReads.clear();
      }
      if (allowed && cap.effect!=='read') await this.store.checkpoint(turn.id, turn.steps);
      return allowed && !signal?.aborted && !run.abort.signal.aborted &&
        accessDecision(cap,role,turn.mode,limits,'execute',allowed,accepts)!=='denied';
    };
    const approveChange = (id:string, tool:string, preview:ApprovalPreview, signal?:AbortSignal, accepts?:boolean) =>
      approve(id,tool,preview.target,true,signal,accepts,true,preview);
    const recordCard = async (kind:string, tool:string, payload:unknown, modelResult=payload) => {
      this.step(run,kind,tool,true,JSON.stringify(payload));
      await this.store.checkpoint(turn.id,turn.steps);
      return toolResult(modelResult);
    };
    const denied = () => ({...toolResult({state:'denied',message:'按你的要求，本次操作已跳过。'}),details:{ok:false,code:'denied'}});
    const subagentProgress:Progress = event => {
      if (!event.subagent || run.abort.signal.aborted&&!['tool_preflight','tool_end','tool_proposed'].includes(event.type)) return;
      dispatchEvent(event);
      if(['verdict_repair','tool_proposed','tool_preflight','tool_feedback','check_revision','repair_progress'].includes(event.type)||event.type==='loop_guard_triggered'||event.type.startsWith('evidence_')||event.type==='verification_reused') this.step(run,event.type,event.tool,event.ok,
        traceJson({...event.output as object,code:event.code??(event.output as {code?:string}|undefined)?.code,problem:(event.output as {code?:string}|undefined)?.code,
          kind:event.subagent,turn:event.turn,run:event.run_id}));
      if(event.type==='tool_end') this.step(run,'specialist_tool',event.tool,event.ok,traceJson({
        turn:event.turn,run:event.run_id,kind:event.subagent,call_ref:event.call_ref,condition:event.condition,code:event.code,cached:event.cached,duration_ms:event.duration_ms,tool_tokens:event.tool_tokens}));
      if(event.type==='budget_exhausted') this.step(run,event.type,event.tool,false,traceJson({
        ...event.output as object,turn:event.turn,kind:event.subagent,code:event.code}));
      const message=auditProgressText(event);
      if (!message) return;
      this.step(run,'audit_progress',undefined,event.ok,message);
      if (event.type==='tool_end') void this.store.checkpoint(turn.id,turn.steps).catch(()=>{});
    };
    const recordAudit = async (result: AuditResult) => {
      const fresh=!receipts.has(result.run_id);
      if(result.execution_status==='completed') receipts.set(result.run_id,result);
      if(fresh) this.step(run, 'audit_result', '执行商品审核', result.execution_status === 'completed',
        JSON.stringify({ id: result.audit_unit_id, run_id: result.run_id, label: result.label, error: result.error_code,
          rule:result.rule_id, version:result.rule_version, artifact_version:result.artifact_version,
          applicability:result.applicability, reason:employeeReply(result.reason), materials:result.materials, verified_items:result.verified_items, artifact_sha256:result.artifact_sha256,
          evidence: result.evidence.slice(0,8).map(proof=>{
            const source=result.materials?.find(material=>material.material_id===proof.material_id && material.page_index===proof.page_index);
            return {...proof,role:source?.role,name:source?.name};
          }) }));
      await this.store.checkpoint(turn.id, turn.steps);
      return toolResult({
        state:result.execution_status, error:result.error_code, run_id:result.run_id, product_reference:result.audit_unit_id,
        conclusion:result.label, applicability:result.applicability, summary:employeeReply(result.reason), verified_items:result.verified_items ?? [],
        evidence:result.evidence.map(proof=>{
          const source=result.materials?.find(material=>material.material_id===proof.material_id && material.page_index===proof.page_index);
          return {fact:proof.fact,page:proof.page_index,material:[fieldNames[source?.role ?? ''],source?.name].filter(Boolean).join(' · ')};
        }),
      });
    };
    // A miss is local to the catalog queried. Other visible resources keep
    // their real references and permissions, even when the catalog is empty.
    const offeredAccess=(name:string)=>{
      const cap=capabilities.get(name);
      const access=accessDecision(cap,role,turn.mode,limits,'propose');
      if(!cap||access==='denied'||refused.has(name)||deniedEffects.has(cap.effect)||
        (cap.files&&deniedEffects.has('attachment'))) return 'denied';
      return approvalMode()?'confirm':access;
    };
    const emptyLookup=(target:'supplier_case'|'product',filtered:boolean)=>{
      const materials=task.snapshot().attachments.length;
      const names=materials?[...capabilities].flatMap(([name,cap])=>
        cap.target==='attachment'&&cap.preview&&offeredAccess(name)!=='denied'&&
        task.issues.some(i=>!restrictEffect(task,cap.effect,i.id,cap.draftOnly))?[name]:[]):[];
      return {target,scope:filtered?'filtered':'owner',state:'empty',materials,read_rules:bindings.references().length,
        other_targets:toolRequirements(names,{attachment:'available'},offeredAccess)};
    };
    // Empty filtered results do not establish that the owner has no cases.
    let caseInventory:'available'|'empty'|'unknown'='unknown';
    const ownCases=(rows:unknown[],filtered=false)=>{
      if(rows.length) caseInventory='available';
      else if(!filtered) caseInventory='empty';
      return toolResult(rows.length?rows:{items:[],...emptyLookup('supplier_case',filtered)});
    };
    const recordCase = async (tool:string,id:string) => {
      caseInventory='available';
      this.step(run,'supplier_case',tool,true,id);
      await this.store.checkpoint(turn.id,turn.steps);
    };
    const caseRow = (value: unknown) => {
      const target = String(value ?? run.id);
      if (!uuid.test(target)) throw new ValidationError('请核对已有补拍单的编号。',[toolProblem('case_unavailable','case_id')],'bad_request');
      return this.store.supplierCase(run.owner, target).catch(error=>{
        if(error instanceof AuditError&&error.code==='chat_missing') throw new ValidationError(
          '当前没有可用的补拍单。请核对目标和现有材料。',[toolProblem('case_unavailable','case_id')],'chat_missing');
        throw error;
      });
    };
    const supplierTarget = (row:SupplierCase) => '补拍单 ' + row.id + ' · ' + row.brief.rule + '@' + row.brief.version + ' · 第 ' + row.brief.page + ' 页';
    const approvedReads = new Set<string>();
    const checkedUUID = (value: unknown, label: string) => {
      if (typeof value !== 'string' || !uuid.test(value)) throw new AuditError('bad_request',label + '无效。');
      return value;
    };
    const batchResult = async (tool: string, batch: BatchView, event = true) => {
      if (event) {
        this.step(run,'audit_batch',tool,true,batch.id);
        await this.store.checkpoint(turn.id,turn.steps);
      }
      const total = batch.items.length;
      const completed = batch.items.filter(item=>item.state==='completed').length;
      const failed = batch.items.filter(item=>item.state==='error').length;
      const cancelled = batch.items.filter(item=>item.state==='cancelled').length;
      return toolResult({batch_id:batch.id,total,completed,failed,cancelled,
        state:completed+failed+cancelled===total ? 'finished' : 'running',
        items:batch.items.map(({audit_unit_id,run_id,state,prediction})=>({audit_unit_id,run_id,state,conclusion:prediction?.label,error:prediction?.error_code}))});
    };
    const readAttachmentTool = defineTool({
      name: 'read_chat_attachment', label: '读取会话附件', description: '页码从1起。info 查页数，image 看图，ocr 取原文行和位置。逐字摘录选 output，复读可传 recheck_line。文本按 next_offset 续读。',
      parameters: { type: 'object', properties: { id: { type: 'string' }, intent,issue:issueRef,recheck_line:{type:'string',minLength:1},item_offset:{type:'integer',minimum:0},output:readOutputSchema,selection:excerptSelectionSchema,requirement:deliveryRequirementSchema,refresh:{type:'boolean'},view:{type:'string',enum:['image','ocr','info']},crop:{type:'array',description:'原页左、上、右、下边界。默认放大看图，view=ocr 局部识字。',minItems:4,maxItems:4,items:{type:'number',minimum:0,maximum:1}},offset: {type:'integer',minimum:0}, page: { type: 'integer', minimum: 1, maximum: 2000 } },
        additionalProperties: false },
      execute: async (id, args, signal) => {
        const target=args.recheck_line?rereadTarget(task,String(args.recheck_line)):undefined;
        const file = task.file(String(args.id??target?.file??''));
        if (!file) throw new AuditError('chat_file_missing', '该附件不在当前会话。');
        const page = typeof args.page === 'number' && Number.isInteger(args.page) && args.page >= 1 && args.page <= 2000 ? args.page : target?.page??1;
        if(target&&(file.id!==target.file||page!==target.page))
          throw new AuditError('output_mismatch','行引用与文件或页码不一致。');
        if (deniedEffects.has('attachment') || limits.noFiles || (limits.page && page!==limits.page)) return denied();
        const issue=String(args.issue??'single');
        const requirement=args.requirement as DeliveryRequirement|undefined;
        const selection=requirement?.selection??(args.selection==='whole'?undefined:args.selection as ExcerptSelection|undefined);
        const output=args.output as DeliveryFormat|undefined;
        const intentUpdate=args.intent as Amendment['intent'];
        if(requirement&&!output) throw new AuditError('output_mismatch','请同时指定交付形式。');
        const delivery=(ref:string)=>{
          if(run.operator) return;
          const info=recordRead(task,issue,ref,intentUpdate,output,selection,requirement);
          if(info) logDecision('output_contract_updated',{issue,format:info.format,intent:info.intent,refs:info.parts?.map(p=>p.ref)});
        };
        const isText = textMedia.has(file.media_type);
        if(target&&(isText||args.crop||args.view==='info'||args.offset!==undefined))
          throw new AuditError('output_mismatch','请单独指定原页文字行。');
        if(args.crop&&!bboxOk(args.crop)) throw new ValidationError('请按左、上、右、下填写原页比例，右边应大于左边，下边应大于上边。',
          [toolProblem('argument_invalid','crop')],'invalid_bbox');
        const key = isText ? file.id : file.id+':'+page;
        const provided = turn.files.some(upload=>upload.id===file.id);
        // Offsets are pages of the same text read unless the user requests per-call approval.
        if (turn.mode==='manual'||limits.each||limits.confirm&&!isText||!approvedReads.has(key)) {
          if (!await approve(id,'read_chat_attachment',file.name+(file.media_type==='application/pdf'?' · 第 '+page+' 页':''),
            !provided || approvalMode(),signal,undefined,approvalMode())) return denied();
          approvedReads.add(key);
        }
        const data = await this.store.file(run.owner, file.id);
        if(args.view==='info') {
          const count=isText?undefined:file.media_type==='application/pdf'?await pdfPageCount(data.bytes):1;
          return toolResult({id:attachmentRef(file.id),name:file.name,pages:count,bytes:data.bytes.length,digest:sha256(data.bytes)});
        }
        if(isText) {
          const offset=Number(args.offset??0);
          const part=await readDeclaration(file.name,data.bytes,offset);
          const ref=file.id+':'+offset;
          const text=part.text??JSON.stringify(part.rows??[]);
          const result=toolResult({...part,source:ref,...excerpts(ref,text,Number(args.item_offset??0))});
          const delivered=()=>{
            if(signal?.aborted||run.abort.signal.aborted||changing) return;
            task.addSource(ref,text,part.next_offset);
            delivery(ref);
            this.step(run,'material_view',undefined,true,traceJson({file:attachmentRef(file.id),view:'declaration',
              offset,source:ref,digest:sha256(text)}));
            explore('declaration',{source:ref});
          };
          const budget=currentBudget();
          if(budget) budget.pages.track(result.content[0],delivered);
          else delivered();
          return result;
        }
        const count=file.pages??(file.media_type==='application/pdf'?await pdfPageCount(data.bytes):1);
        if(page>count) throw new AuditError('invalid_page','请使用 '+attachmentRef(file.id)+' 的有效页码，共 '+count+' 页。');
        const source=await cache.render(file.id,sha256(data.bytes),file.media_type,page,()=>renderChatPage(data.bytes,file.media_type,page));
        const check=args.recheck_line?lineRegion(task,String(args.recheck_line),file.id,page,imageSize(source)):undefined;
        const crop=check?.crop??args.crop as number[]|undefined;
        const view=check?'ocr':args.view??(crop?'image':'ocr');
        const scope=sha256(JSON.stringify([turn.id,file.id,page,crop,view])).slice(0,16);
        const observed={file:file.id,page,view,crop,observation:sha256(scope+sha256(source.data)).slice(0,16)};
        const record=(text?:string,boxes?:number[][])=>{
          if(signal?.aborted||run.abort.signal.aborted||changing) return;
          const {observation}=observed;
          const reused=task.observations.has(observation);
          task.observe(observation,{...observed,scope,summary:text?.slice(0,220)},text,boxes);
          delivery(observation);
          this.step(run,'material_view',undefined,true,JSON.stringify({...observed,file:attachmentRef(file.id),reused}));
          explore('material',{observation,reused});
        };
        const image = crop ? await cropChatImage(source.data,crop) : source;
        if (view==='image') {
          if (resolveChatModel(cfg,turn.model).role!=='vision')
            throw new AuditError('image_model_required','当前是文字模型，请读取文字或选择视觉模型。');
          const budget=currentBudget();
          if(budget) budget.pages.trackImage(image,record);
          else record();
          return {content:[...toolResult({name:file.name,...observed,ref:attachmentRef(file.id)}).content,image],details:{ok:true}};
        }
        this.step(run, 'tool_start', 'OCR', undefined, file.name);
        const ocrStart=performance.now();
        let cached=false;
        let recognition:Awaited<ReturnType<typeof recognizeImage>>|ReturnType<typeof cache.ocr>;
        try {
          const model=resolveChatModel(cfg,turn.model);
          const runtime=model.cfg;
          const key=cache.key(runtime,image,page,'ocr',file.id);
          const hit=cache.ocr(key,args.refresh===true);
          cached=!!hit;
          recognition=hit??await protectReview('ocr',{pages:1,uncovered:1,cached:0,review:0,stable:task.drafts.has(issue)},
            logDecision,()=>recognizeImage(runtime,image,signal??run.abort.signal));
          const usage=recognition.usage;
          if(!hit&&typeof usage?.input==='number'&&typeof usage.output==='number')
            currentBudget()?.add(recognition.model,{...usage,input:usage.input,output:usage.output});
          const raw=textLines(image,recognition.content);
          const lines=crop?raw.map(row=>({...row,bbox:originalBox(crop,row.bbox)})):raw;
          if(crop&&!lines.length) throw new AuditError('ocr_no_coordinates','未能复读这行文字，请核对原图。');
          if(!hit&&!signal?.aborted&&lines.length) cache.put(key,recognition);
          observed.observation=sha256(observed.observation+JSON.stringify(recognition.content)).slice(0,16);
          const summary=lines.map(line=>line.text).join('\n'),boxes=lines.map(line=>line.bbox);
          const declaration_source=task.declarationSource(observed.observation,observed,summary,boxes);
          const exactRead=intentUpdate==='consult'&&output&&strictOutput({format:output});
          const result=toolResult({name:file.name,...observed,ref:attachmentRef(file.id),ocr:crop?[{lines}]:recognition.content,
            ...(check?{comparison:{...check,independent:!hit,identical:summary===check.original,difference:lineDifferences(check.original,summary)}}:
              {reading:'精确值请对照原图。复读只传 recheck_line，值取 items 中的 ref。'}),...excerpts(observed.observation,summary,Number(args.item_offset??0)),declaration_source,reused:!!hit});
          const receive=()=>record(summary,boxes);
          const budget=currentBudget();
          if(budget) budget.pages.track(result.content[0],receive);
          else receive();
          // Show the requested crop alongside the second reading, without
          // substituting a new transcript or widening the approved page.
          if(model.role==='vision'&&(check||exactRead&&!args.item_offset&&image.data.length<=1024*1024))
            return {...result,content:[...result.content,image]};
          return result;
        } finally {
          this.step(run,'tool_end','OCR',Boolean(recognition),file.name);
          this.telemetry?.runtime('chat',{type:'tool_end',time:new Date().toISOString(),tool:'OCR',ok:Boolean(recognition),
            duration_ms:performance.now()-ocrStart,model_id:recognition?.model,cached,usage:cached?undefined:recognition?.usage},turn.id);
        }
      },
    });
    const ruleTool=defineTool({
      name:'find_audit_rules',label:'查阅合规规则',
      description:'按目标检索或留空浏览。fact_refs 选用消息、申报、观察或解释，use 可选择信息类别。用返回的 key 查原文或传给 compare 查看差异。完整阅读取得 ref。shared 附总则，cursor 翻页，quote_start 指定起句。',
      parameters:{type:'object',properties:{query:{type:'string',maxLength:500},fact_refs:factRefs,...explorationProperties,intent,issue:issueRef,full:{type:'boolean'},shared:{type:'boolean'},
        cursor:{type:'string',maxLength:128},quote_start:{type:'integer',minimum:1},quote_limit:{type:'integer',minimum:1,maximum:64},
        fields:{type:'array',items:{type:'string'},maxItems:64},roles:{type:'array',items:{type:'string'},maxItems:32},
        compare:{type:'array',description:'可传候选的 key 或已读版本的 ref。对照原文差异、现有申报和未核实项。',items:{type:'string'},minItems:2,maxItems:5},
        requested:{type:'object',description:'只有用户原话明确指定规则编号和版本时才填。自行选择查看的版本用 query 或 compare。',properties:{
          rule:{type:'string',minLength:1},version:{type:'string',minLength:1},quote:{type:'string',minLength:1,maxLength:500}
        },required:['rule','version','quote'],additionalProperties:false},
        limit:{type:'integer',minimum:1,maximum:100},offset:{type:'integer',minimum:0}},required:['query'],additionalProperties:false},
      execute:async(id,args,signal)=>{
        const query=String(args.query).trim();
        if (!await approve(id,'find_audit_rules',query||'当前规则目录',false,signal)) return denied();
        const {requested,fact_refs,intent:purpose,issue='single',use,full_text,...options}=args as RuleQuery & Exploration & {issue?:string;requested?:{quote:string;rule:string;version:string};fact_refs?:string[];intent?:Amendment['intent']};
        if(options.compare) options.compare=bindings.comparisonKeys(options.compare);
        const subject=task.forIssue(issue);
        const {fact_text,fields,roles}=explorationContext(subject,{...options,fact_refs,use,full_text},
          !limits.noFiles&&!deniedEffects.has('attachment'),ref=>bindings.knows(ref));
        const observedFields=!op&&!limits.noFiles&&!deniedEffects.has('attachment')&&
          query&&!requested&&!options.compare&&use===undefined&&fact_refs===undefined
          ?readingHints(subject).fields:[];
        const context=[fact_text,...observedFields].filter(Boolean).join('\n');
        // Version provenance annotates search results. Only a verified quote can
        // contribute an explicit preference. It never supplies the read proof.
        const tokens=new Set(requested?.quote.normalize('NFKC').match(/[a-zA-Z0-9]+(?:[._-][a-zA-Z0-9]+)*/gu));
        const cited=requested&&task.messages.some(message=>message.includes(requested.quote))&&tokens.has(requested.rule)&&tokens.has(requested.version)
          ?requested:undefined;
        const provenance=requested?{version_hint:cited?'verified':'ignored'}:{};
        const day=task.snapshot();
        const selected=run.product&&!op?{owner:run.owner,unit:run.product}:undefined;
        const preferences=new Map<string,string>();
        for(const [key,value] of requestedVersions) {
          if(issue==='single'?!key.includes(':'):key.startsWith(issue+':'))
            preferences.set(issue==='single'?key:key.slice(issue.length+1),value);
        }
        if(cited) preferences.set(cited.rule,cited.version);
        const rows=await sources.rules(query,{...options,fields,roles,fact_text:context,
          review_date:selected&&day.date_source==='平台日期'?undefined:day.review_date??undefined,
          version_context:preferences.size?{requested:Object.fromEntries(preferences)}:undefined} as RuleQuery,selected);
        const candidates=rows.map(row=>row.rule+'@'+row.version);
        const observations=subject.observationRoles();
        const page=rulePage(rows,subject.metadata,{facts:subject.declared,observedRoles:[...new Set(observations.map(o=>o.role).filter(Boolean))],
          observations,questions:subject.unresolved});
        const requirements=Object.fromEntries(rows.flatMap(r=>r.required_metadata??[]).map(key=>[key,catalogRequirement(key)]));
        // Common documents can be much longer than all rule texts combined.
        // Page them independently. The normal receipt still requires the
        // complete rule payload and every requested clause, not a preview.
        const budget=currentBudget();
        const document=(text?:string)=>text&&budget&&text.length>1200?
          budget.pages.fold({type:'text',text}).text:text;
        const matches=options.shared?rows.map(r=>({...r,general:document(r.general),
          supplement:document(r.supplement)})):rows;
        const result=toolResult({...page,matches,requirements,...provenance,...(!rows.length&&{hint:'可换用其他描述或浏览目录。'})});
        const delivered=()=>{
          if(signal?.aborted||run.abort.signal.aborted||changing) return;
          bindings.remember(rows);
          if(!op) initialGoal(issue,purpose);
          if(cited) requestedVersions.set(versionKey(issue,cited.rule),cited.version);
          const read=rows.filter(row=>row.ref&&bindings.hasRead(row.ref)).map(row=>row.rule+'@'+row.version);
          for(const key of candidates) task.candidates.add(key);
          this.step(run,'rule_lookup','find_audit_rules',true,traceJson({candidates,read,
            query:query.slice(0,200),fields,roles,delivered:deliveredText(rows),issue,intent:task.forIssue(issue).intent,
            partial:rows.filter(row=>row.partial).map(row=>[row.rule,row.version,row.quote_start,row.next_quote]),
            snapshot:page.snapshot,total:page.total,versions:page.versions,...provenance,query_digest:sha256(JSON.stringify([query,context])),parameters:Object.keys(args),
            fact_refs,use,full_text,local_characters:fact_text.length,compared:options.compare,differences:page.comparison?.map(r=>[r.rule,r.version,r.different_clauses])}));
          if(options.compare) this.step(run,'rule_comparison','find_audit_rules',true,
            traceJson({keys:options.compare,compact:!!options.compact,revision:task.version,differences:page.comparison}));
          explore(options.compare?'compare':'lookup',{candidates,read});
        };
        if(budget) budget.pages.track(result.content[0],delivered);
        else delivered();
        return result;
      },
    });
    const strings={type:'array',maxItems:32,items:{type:'string',minLength:1,maxLength:400}};
    const factProperties={
      review_date:{type:'string',description:'仅引用用户指定的审核基准日期。'},
      use_default_date:{type:'boolean',description:'消息中出现日期，但均与审核基准无关时确认沿用商品或平台日期。'},
      sources:sourceSchema,field_bindings:bindingSchema,
    };
    const draftOptions={investigate:reasonSchema,verify:{type:'array',minItems:1,maxItems:12,uniqueItems:true,items:{type:'string'},
      description:'用草稿证据或计算引用重查，注明 investigate。'},issue:issueRef,retry_of:{type:'string',description:'仅限已经正式登记的历史记录 run_id。修订当前草稿或改选规则请省略。'}};

    const retentionSchema={type:'string',minLength:1,maxLength:240,
      description:'依据未变时说明保留理由。用户补充后同时给 review_ref。'};
    const reviewRefSchema={type:'string',minLength:1,maxLength:64,description:'覆盖全部已核对补充的草稿引用。'};
    const retention={retain:retentionSchema,review_ref:reviewRefSchema};

    const bindingIssue=(input?:DraftInput)=>{
      if(!input) return 'unavailable';
      const target=input.target;
      if('unit' in target) return;
      if(limits.noFiles||deniedEffects.has('attachment')) return 'materials_restricted';
      if(!bindings.hasRead(target.ref)) return 'rule_unread';
      try {
        bindings.assertCommittable(target.ref,task.date);
        const preferred=requestedVersions.get(versionKey(input.scope.issue??'single',target.rule));
        if(preferred&&preferred!==target.version) return 'requested_version';
        if(bindings.resolve(target.ref,task.date).artifact!==target.artifact) return 'rule_updated';
      } catch(error){
        if(error instanceof AuditError) return error.code;
        throw error;
      }
    };
    const submission=(key:string,issue:string,signal?:AbortSignal,view=delivery())=>{
      const status=draftState(key,issue),candidate=supplements.get(issue);
      const access=accessDecision(capabilities.get('commit_audit'),role,turn.mode,limits,'propose');
      const active=task.drafts.get(issue)?.id===key;
      const canRetain=active&&(candidate?candidate.id===key&&canReviewSupplement(task,candidate,limits):
        !!task.explorations.has(issue)&&!task.explorations.get(issue)!.blocking);
      const review=submissionState(task,issue,dependencies.get(issue),status.current,{
        denied:deniedEffects.has('audit')||limits.noFiles||limits.noTrial||deniedEffects.has('attachment')||
          (task.forIssue(issue).intent!=='preview'&&(access==='denied'||refused.has('commit_audit')||deniedEffects.has('write')||limits.noChanges)),
        missing:status.missing,pending:!!run.pending.size,
        changing:!!(run.abort.signal.aborted||signal?.aborted||changing),binding:status.binding,
        supplement:status.supplement,canRetain,confirmation:access==='confirm'||turn.mode!=='full',delivered:feedback.delivered(key),
      },view,currentBudget()?.snapshot());
      return {...review,
        ...(candidate&&review.can_retain&&reviewWindow(task,candidate))};
    };
    const retainSupplement=async(issue:string,key:string,args:Body,signal?:AbortSignal)=>{
      const item=supplements.get(issue);
      if(!item||item.id!==key||!feedback.delivered(key))
        throw new AuditError('revision_conflict','先查看待核草稿，核对补充内容后再作决定。');
      const staged=stageSupplement(task,item,limits,turn.prompt,args.retain,args.review_ref);
      const valid=()=>staged.current()&&supplements.get(issue)===item&&submission(key,issue,signal).can_retain;
      const bound=await sources.drafts.retain(item.input,staged.next,key,staged.reason,valid,signal);
      if(!valid()) throw new AuditError('revision_conflict','请核对最新补充。');
      staged.apply();
      attempts.set(key,staged.next);
      dependencies.set(issue,bound.saved.review!.dependencies!);
      supplements.delete(issue);
      const link=bound.saved.retained!.at(-1)!;
      logDecision('draft_revalidated',{issue,draft:key,revision:bound.revision,request_revision:task.version,
        supplement:link.message,reason:staged.reason,previous:link.from,request:link.to,digest:bound.saved.review!.dependencies!.digest});
      logDecision('stable_draft_preserved',{issue,draft:key,revision:bound.revision});
      return bound;
    };
    const updateTool=defineTool({
      name:'update_audit_task',label:'整理核验事项',
      description:'只提交变化项。保留原稿仅传 retain 与 review_ref。已启用逐项审批时直接提出实际操作。',
      parameters:{type:'object',properties:{...factProperties,facts:factEntries,
        sources:{...sourceSchema,deprecated:true},review_date:{...factProperties.review_date,deprecated:true},intent,intent_basis:intentBasis,interpretations,hypotheses:inquiries,gap,
        confirm_each:{type:'boolean',enum:[true],description:'用户要求逐次确认时收紧本次权限。'},
        references:{type:'boolean',description:'需要核对本事项的引用类型、来源位置、版本与可用参数时展开清单。'},
        binding_rule:{type:'string',description:'用 field_bindings 关联已有申报时填写已读规则的 ref。'},
        reuse_readings:{type:'string',maxLength:64,description:'仅引用上一次校验返回的可复用组，修正条目另放 interpretations。'},
        issue:draftOptions.issue,investigate:reasonSchema,output:outputSchema,...retention,withdraw_readings:{...strings,description:'只传当前事项仍有效的材料解释引用。'},
        clarification:{type:'string',maxLength:300,description:'只有用户能补充且影响结果的问题，空串表示已解决。'},
        goal:{type:'string',maxLength:600},requested_scope:{type:'string',maxLength:400},
        declarations:{type:'object',additionalProperties:true,deprecated:true},plan:strings,unresolved:strings,remove:strings,retire_files:strings,
        wait_for_user:{type:'boolean',description:'仅按用户要求暂停。授权直接发起操作。'},
        add_issue:{type:'string',minLength:1,maxLength:120,description:'另建独立事项，须获批准。其余字段只更新当前事项。'}},additionalProperties:false},
      execute:async(id,args,signal)=>{
        // An explicit restriction survives unrelated invalid edits.
        if(args.confirm_each===true){
          const already=turn.mode==='manual'||limits.each;
          limits.each=limits.confirm=true;
          if(already&&Object.keys(args).every(k=>k==='issue'||k==='confirm_each'))
            return toolResult({state:'unchanged',remaining:delivery().pending.map(p=>[p.id,p.status]),
              next:'逐项确认已开启。选择尚未完成的业务操作，工作台会请求批准。'});
        }
        const currentMatter=task.forIssue(String(args.issue??'single'));
        const pending=supplements.get(String(args.issue??'single'));
        // A pending audited draft can echo its existing intent. This does not
        // set intent; stageSupplement still verifies the exact review token.
        const checked=pending&&args.review_ref&&canReviewSupplement(task,pending,limits)?pending:undefined;
        args=normalizeEdit(args,currentMatter.intent??checked?.input.handoff?.intent,
          checked?reviewWindow(task,checked).review_ref:undefined);
        // Clarification supplies a missing fact. A pending request for
        // permission belongs to the actual operation, not an unanswered gap.
        const missing=args.gap as {user_required?:boolean;can_investigate?:boolean}|undefined;
        if(approvalMode()&&turn.files.length&&!concreteDecision(String(args.issue??'single'))&&!refused.size&&
          typeof args.clarification==='string'&&args.clarification.trim()&&
          (!missing?.user_required||missing.can_investigate)&&!args.wait_for_user)
          throw new ValidationError('请用实际操作申请授权。缺少用户资料时注明具体缺口。',[
            toolProblem('approval_required','clarification')],'permission_denied');
        const resumedFromWait=args.wait_for_user===true;
        if(args.wait_for_user){
          if(!await this.permission(run,id,'update_audit_task','本次核验已暂停，确认后继续。',false,signal,true,undefined,true)){
            if(!signal?.aborted&&!run.abort.signal.aborted) run.abort.abort();
            return denied();
          }
          if(changing||signal?.aborted||run.abort.signal.aborted) throw new AuditError('revision_conflict','请按最新要求核对。');
          // Resume the original update, never grant permission to its next operation.
          args={...args};
          delete args.wait_for_user;
          if(!Object.keys(args).some(k=>!['issue','confirm_each'].includes(k)))
            return toolResult({state:'resumed',next:'继续原任务。需要审批的操作直接调用工具，由工作台逐项询问。'});
        }
        const title=String(args.add_issue??'').trim();
        const extra=title&&title!==task.forIssue(String(args.issue??'single')).objective.goal&&!task.issues.some(i=>i.title===title);
        if(extra&&(limits.noChanges||!await approve(id,'update_audit_task','另行核验「'+title+'」',true,signal,undefined,true))) return denied();
        if(changing||signal?.aborted) throw new AuditError('revision_conflict','请按最新要求核对。');
        const issue=String(args.issue??'single');
        const retained=task.drafts.get(issue);
        const repeat=retained?.reviewedRef&&retained.reviewedRef===args.review_ref&&!supplements.has(issue);
        if(args.retain&&supplements.has(issue)){
          const bound=await retainSupplement(issue,String(task.drafts.get(issue)?.id),args,signal);
          await this.store.checkpoint(turn.id,turn.steps);
          return toolResult({...viewDraft(bound),current:true,retained:true,decision:submission(bound.id,issue,signal)});
        }
        if(args.review_ref&&!repeat)
          throw new AuditError('revision_conflict','请使用当前待核引用与保留理由，已保留的草稿无需再次复核。');
        if(args.retain||repeat){
          const key=String(task.drafts.get(issue)?.id),input=attempts.get(key);
          if(!input||!feedback.delivered(key)||!isCurrent(input)||limits.noFiles||deniedEffects.has('attachment'))
            throw new AuditError('revision_conflict','请先核对当前有效草稿。');
          const existing=await sources.drafts.current(input,key,signal);
          if(changing||signal?.aborted||!isCurrent(input)) throw new AuditError('revision_conflict','请核对更新后的要求。');
          if(args.review_ref){
            if(!repeat||Object.keys(args).some(k=>!['issue','retain','review_ref'].includes(k)))
              throw new AuditError('revision_conflict','请使用当前草稿的待核引用。');
            return toolResult({...viewDraft(existing),current:true,retained:true,decision:submission(key,issue,signal)});
          }
        }
        const tentative=readingRepair.stage(task,issue,args,patch=>stageReview(task,issue,
          bindDeclarations(task.forIssue(issue),patch,args.field_bindings as FieldBinding[]|undefined,
            args.binding_rule?bindings.requireRead(String(args.binding_rule)):undefined),limits,dependencies.get(issue),logDecision));
        for(const [name,candidate] of supplements) if(!canReviewSupplement(task,candidate,limits)){
          supplements.delete(name);
          const draft=task.drafts.get(name);
          if(draft) delete draft.supplement;
        }
        // Publish the independent matter only after the accompanying edit succeeds.
        if(extra) task.issues.push({id:'item-'+(task.issues.length+1),title});
        const local=task.forIssue(issue);
        const contract=taskContract(local,issue,limits,{mode:turn.mode,denied:[...deniedEffects],approved:[...run.grants]});
        if(args.intent_basis&&local.intentOrigin) logDecision('intent_reconsidered',{issue,from:local.intentOrigin.previous,
          to:local.intent,message:local.intentOrigin.message,revision:task.version,offset:local.intentOrigin.offset,length:local.intentOrigin.length});
        logDecision('task_contract_updated',{issue,revision:task.version,intent:local.intent,digests:contract.digests,
          requests:contract.requested_scope,inferred:contract.inferred_scope.interpretations});
        if(args.output) logDecision('output_contract_updated',{issue,format:contract.output_contract?.format,intent:local.intent});
        if(args.retire_files?.length) {
          feedback.clear();
          registry.invalidateContext();
          approvedReads.clear();
          for(const key of [...conversationFiles]) if(args.retire_files.includes(key)||args.retire_files.includes(attachmentRef(key))) conversationFiles.delete(key);
        }
        const snapshot=local.snapshot();
        this.step(run,'task_update','update_audit_task',true,traceJson({...factTrail(local),issue}));
        if(args.clarification!==undefined) this.step(run,'clarification',undefined,true,
          traceJson({issue,question:local.clarification,gap:local.gap,open:!!local.clarification,revision:snapshot.revision}));
        await this.store.checkpoint(turn.id,turn.steps);
        // The original result holds the amended sources. The transient task
        // view supplies progress and current drafts on the next decision.
        const {drafts,candidate_rules,selected_rules,...amended}=snapshot;
        const result=Object.fromEntries(Object.entries(amended).filter(([key,value])=>
          !Array.isArray(value)||value.length||['declarations','interpretations','observations','issues'].includes(key)));
        return toolResult({...result,...(resumedFromWait&&{state:'resumed',next:'继续原任务。直接提出下一项实际操作，工作台会单独请求授权。'}),...(args.references===true&&{references:referenceIndex(local,contract,bindings)}),proposal:proposalView(tentative),history_sources:snapshot.sources.filter(s=>s.kind==='message'&&!s.current)});
      },
    });
    const viewDraft=(d:AuditDraft)=>({
      issue:d.issue,draft_id:d.id,revision:d.revision,state:d.committed?'committed':'draft',
      rule:d.saved.task.rule_id,version:d.saved.task.rule_version,review_date:d.saved.task.review_date,
      date_source:d.saved.review?.date_source,
      metadata:d.saved.task.metadata,conclusion:d.result.prediction.label,applicability:d.result.prediction.applicability,
      reason:employeeReply(d.result.prediction.reason),evidence:d.result.prediction.evidence,
      evidence_index:d.result.trace.evidence_index.map(e=>draftFact(d.id,e.id)),
      facts:d.result.trace.evidence_index.map(({id,material_id,page_index,bbox,role,fact,state})=>
        ({ref:draftFact(d.id,id),material:material_id,page:page_index,bbox,role,fact,state})),
      fallback:d.result.trace.fallback_used,
      ...(d.saved.review&&{review:reviewForModel(d.saved.review,id=>draftFact(d.id,id))}),
    });
    const requireValues=(args?:Body,matter?:string)=>{
      const missing=tracker.missingValues(args,'audit_uploaded_product',matter??String(args?.issue??'single'));
      if(missing.length) throw new ValidationError('申报值尚未补齐，请核对更正的内容。',missing);
    };
    const prepare=async(target:DraftInput['target'],args:Body,pending:ReturnType<typeof amend>,signal?:AbortSignal)=>{
      const proposal=pending.state;
      const issue=String(args.issue??'single');
      task.forIssue(issue);
      const parent=args.retry_of===undefined?undefined:String(args.retry_of);
      if(parent&&!previousRecords.has(parent)) throw new AuditError('invalid_scope',
        task.drafts.get(issue)?.id===parent?'这是草稿，修改当前事项请省略 retry_of。':'请从已登记记录中选择 run_id，修订当前事项请省略 retry_of。');
      if(changing||signal?.aborted) throw new AuditError('revision_conflict','本次要求已变化。');
      const {basis,supporting,alternatives,open_question,clauses}=args as Choice;
      const inconsistent=declarationConflicts(proposal.forIssue(issue));
      if(inconsistent.length) throw new ValidationError('补充消息中的字段已变化，请核对后更新申报。',
        inconsistent.map(f=>toolProblem('declaration_missing',f.field,f.previous,[f.message])));
      const handoff=captureHandoff(proposal,issue,{basis,supporting,alternatives,open_question,clauses},limits);
      const input:DraftInput={scope:{...scope,issue},target,context:proposal.fingerprint(),metadata:proposal.metadata,
        retryOf:parent,handoff,promptDigest:sha256(turn.prompt),
        date:'unit' in target&&handoff.date_source==='平台日期'?undefined:proposal.date};
      const choice=proposal.selections.get(issue);
      const live=()=>{
        if(!pending.current()||changing||signal?.aborted||run.abort.signal.aborted||handoff.revision!==task.version)
          throw new AuditError('revision_conflict','请按最新要求核对。');
      };
      const exploration=task.explorations.get(issue);
      const thought=reviewReason(task,issue,args.investigate,dependencies.get(issue));
      if(Array.isArray(args.verify)){
        const parent=String(task.drafts.get(issue)?.id??'');
        if(!parent) throw new ValidationError('尚无草稿。请省略 verify，使用当前材料和规则继续核验。',
          [toolProblem('stale_draft','verify')],'revision_conflict');
        if(!thought||!feedback.delivered(parent)||!isCurrent(attempts.get(parent))) throw new AuditError('revision_conflict','请根据当前草稿指明需要重新核验的原因。');
        const refs=draftReferences(task,issue,dependencies.get(issue));
        input.verify={parent,refs:args.verify.map(id=>{
          const ref=refs.get(String(id));
          if(!ref) throw new AuditError('revision_conflict','请引用当前草稿的观察或核算结果。');
          return ref;
        })};
      }
      if(thought) logDecision('review_decision',{issue,action:'investigate',reason:thought});
      const existing=exploration&&attempts.get(exploration.draft);
      if(existing&&isCurrent(existing)&&narrationOnly(existing,input)) {
        logDecision('review_decision',{issue,draft:exploration.draft,action:'unchanged_sources'});
        throw new AuditError('draft_unchanged','原始依据没有变化。可说明保留草稿的理由，或指定需要核验的证据。');
      }
      const draft=await sources.drafts.prepare(cfg,input,cache,event=>{
        const code=(event.output as {digest?:string}|undefined)?.digest;
        const graph=dependencies.get(issue),stable=task.drafts.get(issue);
        if(event.type==='evidence_disputed'&&code&&stable&&graph&&pending.current()&&
            AuditDependencyGraph.read(graph,graph.scope).supports(code)){
          stable.disputed=true;
          logDecision('verification_invalidated',{issue,draft:stable.id,layer:'support',digest:code,cause:'disputed'});
        }
        subagentProgress(event);
      },signal,(phase,detail)=>{
        live();
        if(phase==='before_publish') return;
        if(phase==='specialist_started'&&detail.parent) logDecision('incremental_check_started',{issue,...detail,refs:input.verify?.refs});
        if(phase!=='validated') return this.step(run,phase,undefined,phase!=='action_budget_rejected',traceJson({issue,...detail}));
        if(choice) this.step(run,'rule_selection','audit_uploaded_product',true,traceJson({...choice,issue}));
        this.step(run,'audit_handoff',undefined,true,traceJson({issue,...detail,
          intent:proposal.intent,constraints:handoff.constraints,selection:'files' in target?
            target.files.map(f=>[attachmentRef(f.id),f.page,f.role]):undefined,
          facts:handoff.declarations.map(f=>[f.ref,f.key]),
          measures:handoff.declarations.filter(f=>f.quantity).map(f=>[f.ref,f.key,f.unit,f.original_unit,f.quantity?.dimension]),
          budget:currentBudget()?.snapshot(),goal:sha256(handoff.goal),
          scope:sha256(handoff.requested_scope),request_refs:handoff.request_refs,requests:handoff.requests.map(t=>sha256(t))}));
      }).catch(error=>{
        const code=error instanceof AuditError?error.code:'specialist_failed';
        const stable=task.drafts.get(issue);
        if(stable&&pending.current()){
          if(exploration) exploration.last_error=code;
          logDecision('exploration_abandoned',{issue,draft:stable.id,code,retained:isCurrent(attempts.get(String(stable.id)))});
        }
        throw error;
      });
      live();
      const reused=attempts.has(draft.id);
      if(reused&&(exploration||task.drafts.get(issue)?.disputed)) throw new AuditError('draft_unchanged','核验依据没有变化。请核对草稿，保留时说明依据，或补充新证据。');
      // One publication point. A failed validation or late return never changes the active draft.
      const changed=!task.snapshot().review_date||task.forIssue(issue).fingerprint()!==input.context;
      pending.apply();
      if(changed) this.step(run,'task_update','unit' in target?'run_product_audit':'audit_uploaded_product',true,traceJson({...factTrail(proposal),issue}));
      drafting=true;
      supplements.delete(issue);
      if(!reused) attempts.set(draft.id,input);
      activeTargets.set(issue,revisionDigest(attempts.get(draft.id)!.target));
      const summary=viewDraft(draft);
      feedback.expect(summary);
      const review=summary.review;
      task.drafts.set(issue,{issue,id:draft.id,revision:draft.revision,conclusion:summary.conclusion,reason:summary.reason,applicability:summary.applicability,evidence:summary.evidence_index,
        rule:summary.rule,version:summary.version,review_date:summary.review_date,date_source:summary.date_source,
        examined:review?.examined,unused:review?.facts.unused,changes:review?.changes,calculations:review?.calculations,
        questions:review?.questions,conflicts:review?.conflicts,missing:review?.facts.missing_fields,
        uncovered:review?.coverage,unselected:review?.unselected,role_differences:review?.role_differences,
        previous:review?.previous&&[review.previous.rule,review.previous.version]});
      const graph=draft.saved.review?.dependencies;
      if(graph) {
        const prior=dependencies.get(issue);
        if(!reused&&prior){
          const changes=revisionImpact(prior,graph);
          logDecision('impact_assessed',{issue,draft:draft.id,kind:changes.kind,added:changes.added,
            changed:changes.changed,valid:changes.valid,recheck:changes.recheck});
        }
        dependencies.set(issue,graph);
        if(!reused) logDecision('dependency_recorded',{issue,draft:draft.id,decision:graph.decision,digest:graph.digest,nodes:graph.nodes.length});
      }
      const last=review?.previous;
      if(exploration) logDecision('exploration_completed',{issue,draft:draft.id,parent:exploration.draft});
      if(!reused&&last) logDecision('incremental_check_completed',{issue,draft:draft.id,parent:last.id,changes:review?.changes});
      if(!reused&&last) logDecision('draft_superseded',{issue,previous:last.id,draft:draft.id});
      logDecision(reused?'stable_draft_preserved':'draft_promoted',{issue,draft:draft.id,revision:draft.revision});
      this.step(run,'draft_review',undefined,true,traceJson({issue,draft:draft.id,revision:draft.revision,reused,
        previous:last?.id,changes:reused?undefined:review?.changes,
        rule_changed:!reused&&!!last&&last.rule!==summary.rule,version_changed:!reused&&!!last&&last.version!==summary.version,
        facts:review?.facts,questions:review?.questions.length,conflicts:review?.conflicts.length,
        retired:task.facts.filter(f=>!f.active).map(f=>f.ref)}));
      if(!reused&&last&&(last.rule!==summary.rule||last.version!==summary.version)){
        const before=attempts.get(last.id)?.handoff;
        const previous=last.rule+'@'+last.version,current=summary.rule+'@'+summary.version;
        const changedFacts=before&&revisionDigest([before.declarations.map(r=>r.ref),before.effective_date])!==
          revisionDigest([handoff.declarations.map(r=>r.ref),handoff.effective_date]);
        const trigger=!before?'unclassified':last.rule===summary.rule?'version':
          before.revision!==handoff.revision?'request_updated':changedFacts?'facts_updated':'same_request';
        this.step(run,'rule_change',undefined,true,traceJson({issue,from:[last.rule,last.version,last.id],
          to:[summary.rule,summary.version,draft.id],basis,supporting,clauses,open_question,trigger,
          compared:bindings.comparedPair(previous,current),changed_facts:!!changedFacts,
          previous_request:before?.revision,request_revision:handoff.revision}));
      }
      this.step(run,'audit_draft','inspect_audit_draft',true,traceJson({...summary,facts:task.forIssue(issue).declared,cache_hits:cache.hits}));
      await this.store.checkpoint(turn.id,turn.steps);
      const remaining=currentBudget()?.snapshot();
      const decision=submission(draft.id,issue,signal);
      return toolResult({...summary,reused,remaining_calls:remaining?.remaining_calls,
        ...(decision&&{decision:{authorization:decision.authorization,blockers:decision.blockers,estimated_requests:decision.estimated_requests,remaining:decision.remaining}}),
        ...('ref' in target&&{version_basis:bindings.versionBasis(target.ref,input.date)})});
    };
    const hasDraft=()=>task.drafts.size>0||attempts.size>0;
    const inspectDraft=defineTool({
      name:'inspect_audit_draft',label:'核对审核草稿',description:'查看当前任务各事项的最新核验范围、遗漏、疑点和提交状态。可用 revision 回顾同一事项早期草稿，旧版仅供对照。',
      parameters:{type:'object',properties:{issue:draftOptions.issue,dependencies:{type:'boolean',description:'展开已核验引用与依赖关系。'},revision:{type:'integer',minimum:1,maximum:2147483647}},additionalProperties:false},
      execute:async(id,args,signal)=>{
        if(!hasDraft()) throw new AuditError('draft_missing','本次尚无草稿可查看。');
        if(!await approve(id,'inspect_audit_draft','当前审核草稿',false,signal)) return denied();
        const rows=args.revision===undefined?await sources.drafts.list(scope):
          [await sources.drafts.revision({...scope,issue:String(args.issue??'single')},Number(args.revision))];
        for(const draft of rows) {
          if(!draft||args.issue&&draft.issue!==args.issue) continue;
          const candidate=supplements.get(draft.issue);
          if(candidate?.id===draft.id&&canReviewSupplement(task,candidate,limits)&&!deniedEffects.has('attachment')){
            const verified=await sources.drafts.current(candidate.input,draft.id,signal);
            if(changing||signal?.aborted||supplements.get(draft.issue)!==candidate) throw new AuditError('revision_conflict','请查看最新补充。');
            feedback.expect(viewDraft(verified));
            continue;
          }
          if(!resumed.has(draft.id)) continue;
          const input=attempts.get(draft.id);
          if(!input||!isCurrent(input)||deniedEffects.has('attachment')||limits.noFiles) continue;
          const verified=await sources.drafts.current(input,draft.id,signal);
          if(changing||signal?.aborted||!isCurrent(input)) throw new AuditError('revision_conflict','请重新核对当前草稿。');
          feedback.expect(viewDraft(verified));
        }
        return toolResult(rows.flatMap<Body>(d=>{
          if(!d||(args.issue&&d.issue!==args.issue)) return [];
          const input=attempts.get(d.id);
          const candidate=supplements.get(d.issue);
          if(candidate?.id===d.id&&canReviewSupplement(task,candidate,limits)&&!deniedEffects.has('attachment'))
            return [{...viewDraft(d),current:false,state:'pending_update',...reviewWindow(task,candidate),decision:submission(d.id,d.issue,signal)}];
          const scopeChanged=!input||!task.snapshot().review_date||input.context!==task.forIssue(d.issue).fingerprint()||
            limits.noFiles||deniedEffects.has('attachment');
          if(scopeChanged){
            const visible=input?.handoff&&!limits.noFiles&&!deniedEffects.has('attachment')&&!deniedEffects.has('audit')&&
              !run.abort.signal.aborted&&!signal?.aborted&&!changing&&task.drafts.get(d.issue)?.id===d.id&&
              input.handoff.revision<task.version&&d.saved.task.materials.every(m=>
                task.snapshot().attachments.some(f=>f.ref===attachmentRef(m.material_id))&&
                (!limits.page||limits.page===m.page_index));
            return [{draft_id:d.id,issue:d.issue,revision:d.revision,current:false,state:'unavailable',
              ...(visible&&{rule:d.saved.task.rule_id,version:d.saved.task.rule_version,metadata:d.saved.task.metadata,
                conclusion:d.result.prediction.label,reason:employeeReply(d.result.prediction.reason),
                evidence:d.result.prediction.evidence,latest:task.messageRef,history_only:true,
                next:'上版仅供对照。按最新要求核对变化，可修订事实或重新选择规则。'})}];
          }
          const latest=task.drafts.get(d.issue)?.id===d.id;
          const current=!!d.committed||!!latest&&isCurrent(input);
          return [{...viewDraft(d),current,...(!current&&{state:'superseded'}),
            decision:submission(d.id,d.issue,signal),
            ...(args.dependencies===true&&{dependencies:d.saved.review?.dependencies?.nodes.map(n=>[n.id,n.kind,n.parents])})}];
        }));
      },
    });
    const commitTool=defineTool({
      name:'commit_audit',label:'正式提交审核',description:'员工要求正式办理且依据充分时登记最终草稿，返回回执。',
      parameters:{type:'object',properties:{draft_id:{type:'string'}},required:['draft_id'],additionalProperties:false},
      execute:async(id,args,signal)=>{
        const key=checkedUUID(args.draft_id,'草稿编号');
        const input=attempts.get(key);
        const draft=(await sources.drafts.list(scope)).find(d=>d.id===key);
        if(!input||!draft) throw new AuditError('revision_conflict','请核对当前事项最新的草稿。');
        if(draft.committed) {
          const recorded=await recordAudit(await sources.receipt(run.owner,key));
          if(receipts.has(key)) {
            task.committed.set(draft.issue,key);
            receiptReady=true;
          }
          return recorded;
        }
        requireValues(undefined,draft.issue);
        if((resumed.has(key)||draft.saved.review)&&!feedback.delivered(key))
          throw new AuditError('revision_conflict','请先查看当前草稿及其依据。');
        const issue=draft.issue;
        if('files' in input.target) bindings.assertCommittable(input.target.ref,task.date);
        const ready=()=>submission(key,issue,signal).eligible_for_submit_check;
        const decision=submission(key,issue,signal);
        logDecision('submission_requested',{issue,draft:key,revision:draft.revision,blockers:decision.blockers});
        if(decision.blockers.includes('clarification')) throw new ValidationError(
          '当前事项还有待核问题。核实后更新未决项，缺少资料时向用户询问。',[
            toolProblem('open_question',task.forIssue(issue).unresolved.length?'unresolved':'clarification')],'revision_conflict');
        if(!decision.eligible_for_submit_check) throw new AuditError('revision_conflict',task.explorations.has(issue)?'仍有待判断的修订。请核对其影响，补查依据或说明保留原稿的理由。':'要求或材料已变化，请重新核验。');
        if(!await approve(id,'commit_audit',draft.saved.task.rule_id+' · '+employeeReply(draft.result.prediction.reason).slice(0,160),true,signal)) return denied();
        const usage=currentBudget()?.snapshot();
        logDecision('action_cost_estimated',{issue,draft:key,cost:{action:'commit',requests:0,tools:1}});
        const pending=delivery().pending.map(i=>i.id).filter(i=>i!==issue&&!readyExcerpt(task,i));
        await sources.drafts.commit(input,key,ready,signal,pending);
        task.committed.set(issue,key);
        const record=dependencies.get(issue);
        if(record){
          const audited=AuditDependencyGraph.read(record,record.scope);
          audited.add('receipt','receipt',key,['draft']);
          logDecision('receipt_bound',{issue,draft:key,run:key,digest:audited.snapshot().digest});
        }
        this.step(run,'draft_committed',undefined,true,traceJson({draft:key,issue,revision:draft.revision,
          rule:draft.saved.task.rule_id,version:draft.saved.task.rule_version,basis:draft.result.prediction.reason,selection:input.handoff?.selection,
          actual_requests:usage&&currentBudget()!.snapshot().requests.sent-usage.requests.sent,
          written:recordedFacts(input.handoff,draft.saved.task),fields:Object.keys(draft.saved.task.metadata)}));
        const receipt=await recordAudit(await sources.receipt(run.owner,key));
        receiptReady=receipts.has(key);
        return receipt;
      },
    });
    const tools = [
      ...(['mark_supplier_case_sent','cancel_supplier_case'] as const).map(name => defineTool({
        name, label:name==='cancel_supplier_case' ? '取消补拍' : '标记已发给供应商',
        description:name==='cancel_supplier_case' ? '取消本人未结单的补拍，保留已有材料和记录。' : '在员工确认已自行发给供应商后，将待发出的补拍单移入待回件。工具不会实际发送消息。',
        parameters:{type:'object',properties:{case_id:{type:'string'}},required:['case_id'],additionalProperties:false},
        execute:async(id,args,signal) => {
          const row=await caseRow(checkedUUID(args.case_id,'补拍单编号'));
          const cancel=name==='cancel_supplier_case';
          if (cancel ? row.state==='closed' || row.state==='cancelled' : row.state!=='to_send')
            throw new AuditError('revision_conflict','当前补拍状态不能执行这项操作。');
          if (!await approveChange(id,name,{target:supplierTarget(row),current_state:supplierStates[row.state],
            after_state:cancel ? '已取消，停止跟进回件' : '待供应商回件',
            risk:cancel ? '这张补拍单将不能继续登记或复核回件。' : '仅登记进度，系统不会发送消息。'},signal)) return denied();
          const updated=await this.store.changeSupplierCase(run.owner,row.id,row.revision,{action:cancel ? 'cancel' : 'sent'},turn.id);
          await recordCase(name,updated.id);
          return toolResult({ id:updated.id,state:updated.state });
        },
      })),
      defineTool({
        name:'submit_rule_feedback',label:'提交规则反馈',description:'按指定的生效规则编号、版本和员工确认的正文提交反馈。先用规则查询取得版本。',
        parameters:{type:'object',properties:{rule_id:{type:'string'},rule_version:{type:'string'},note:{type:'string',maxLength:1200}},
          required:['rule_id','rule_version','note'],additionalProperties:false},
        execute:async(id,args,signal) => {
          const note=typeof args.note==='string' ? args.note.trim() : '';
          if (!note || note.length>1200) throw new AuditError('bad_request','请填写规则问题，最多 1200 字。');
          const target=await sources.feedbackRule(String(args.rule_id),String(args.rule_version));
          if (!await approveChange(id,'submit_rule_feedback',{target:target.rule_id+'@'+target.rule_version+' · '+target.title,
            current_state:'这条反馈尚未提交',after_state:'待运营处理 · '+note,risk:'运营人员将看到反馈正文。'},signal)) return denied();
          return recordCard('rule_feedback','submit_rule_feedback',await sources.submitFeedback(run.owner,run.displayName,
            actionId('chat feedback',turn.id,target,note),target,note));
        },
      }),
      defineTool({
        name:'list_my_rule_feedback',label:'查看我的规则反馈',description:'查看当前员工的规则反馈正文、状态及运营回复。',
        parameters:{type:'object',properties:{status:{type:'string',enum:['pending','accepted','resolved','ignored']}},additionalProperties:false},
        execute:async(id,args,signal) => {
          const status=typeof args.status==='string' ? args.status : undefined;
          if (status && !['pending','accepted','resolved','ignored'].includes(status)) throw new AuditError('bad_request','请选择反馈状态。');
          if (!await approve(id,'list_my_rule_feedback','我的规则反馈',false,signal)) return denied();
          return recordCard('rule_feedback','list_my_rule_feedback',await sources.employeeFeedback(run.owner,status));
        },
      }),
      defineTool({
        name:'retry_audit_run',label:'重试中断审单',description:'按审单记录编号继续本人的失败或中断记录，用当时的材料和冻结规则，不用于供应商回件。',
        parameters:{type:'object',properties:{run_id:{type:'string'}},required:['run_id'],additionalProperties:false},
        execute:async(id,args,signal) => {
          const runId=checkedUUID(args.run_id,'审核记录编号');
          const target=await sources.retryTarget(run.owner,runId);
          if (!await approveChange(id,'retry_audit_run',{target,current_state:'审核失败或中断',after_state:'使用原材料和当时的规则重新审核',
            risk:'将再次调用模型，原记录会保留。'},signal)) return denied();
          return recordAudit(await sources.retryRun(cfg,run.owner,runId,signal,subagentProgress));
        },
      }),
      defineTool({
        name:'get_my_workbench_summary',label:'查看我的待办与今日审单',description:'读取本人的待发出、待回件、待复核补拍、运营人工终审通知和今日审单统计。',
        parameters:{type:'object',properties:{},additionalProperties:false},
        execute:async(id,_args,signal) => {
          if (!await approve(id,'get_my_workbench_summary','我的待办',false,signal)) return denied();
          return recordCard('workbench_summary','get_my_workbench_summary',await sources.summary(run.owner));
        },
      }),
      defineTool({
        name:'import_catalog_products',label:'从附件导入商品清单',description:'解析本会话中员工上传的 CSV/XLSX 清单（XLSX 第一张表），最多 500 行。需包含 audit_unit_id 或 SKU。',
        parameters:{type:'object',properties:{file_id:{type:'string'}},required:['file_id'],additionalProperties:false},
        execute:async(id,args,signal) => {
          const fileId=checkedUUID(args.file_id,'附件编号');
          if (!conversationFiles.has(fileId)) throw new AuditError('chat_file_missing','请选择本会话已上传的商品清单。');
          if (limits.noFiles || limits.page || deniedEffects.has('attachment') || deniedEffects.has('write')) return denied();
          const file=await this.store.file(run.owner,fileId);
          const plan=await sources.planCatalogImport(run.owner,await readCatalogTable(file.name,file.bytes));
          if (!await approveChange(id,'import_catalog_products',{target:file.name+' · '+plan.target,current_state:plan.current_state,
            after_state:'将 '+plan.rows.length+' 件商品导入本人的清单',risk:'同一编号和规则的现有清单字段将更新，已上传材料会保留。'},signal)) return denied();
          const result=await sources.importCatalog(run.owner,plan);
          return recordCard('catalog_import','import_catalog_products',result,{
            total:result.total,ready:result.items.filter(item=>item.audit_ref).length,items:result.items.slice(0,12),
          });
        },
      }),
      defineTool({
        name:'list_supplier_cases',label:'查看我的补证单',description:'按待回件、待复核或已结单筛选员工自己的补证单。',
        parameters:{type:'object',properties:{state:{type:'string',enum:['waiting','review','closed']}},additionalProperties:false},
        execute:async(id,args,signal) => {
          const state = args.state;
          if (state!==undefined && state!=='waiting' && state!=='review' && state!=='closed') throw new AuditError('bad_request','请选择补证状态。');
          const labels={waiting:'待回件',review:'待复核',closed:'已结单'};
          if (!await approve(id,'list_supplier_cases',state ? labels[state] : '全部补证单',false,signal)) return denied();
          const rows=await this.store.supplierCases(run.owner,state,true);
          for (const row of rows.slice(0,5)) this.step(run,'supplier_case','list_supplier_cases',true,row.id);
          if (rows.length) await this.store.checkpoint(turn.id,turn.steps);
          return ownCases(rows,!!state);
        },
      }),
      defineTool({
        name:'create_audit_batch',label:'发起批量审单',description:'按已经查到的审核单元编号创建 1 至 50 个商品的批次。',
        parameters:{type:'object',properties:{unit_ids:{type:'array',minItems:1,maxItems:50,items:{type:'string',minLength:1,maxLength:256}}},required:['unit_ids'],additionalProperties:false},
        execute:async(id,args,signal) => {
          const units=args.unit_ids;
          if (!Array.isArray(units) || !units.length || units.length>50 || units.some(unit=>typeof unit!=='string' || !unit.trim() || unit.length>256))
            throw new AuditError('bad_request','请选择 1 至 50 个商品。');
          const selected=[...new Set(units as string[])];
          const products=await sources.units(run.owner,'');
          const detail=selected.map(unit=>{
            const product=products.find(row=>row.audit_unit_id===unit);
            return product?.product_name || product?.sku || unit;
          });
          if (!await approveChange(id,'create_audit_batch',{target:selected.length+' 件商品 · '+detail.join('、'),
            current_state:'本次批次尚未创建',after_state:'创建批次，逐件开始审核',risk:'将调用模型，结果计入审单记录。'},signal)) return denied();
          return batchResult('create_audit_batch',await sources.createBatch(run.owner,selected,actionId('chat batch',turn.id,selected)));
        },
      }),
      defineTool({
        name:'read_audit_batch',label:'查看批量审单进度',description:'读取员工自己的批次。省略编号时查看最近一批。',
        parameters:{type:'object',properties:{batch_id:{type:'string'}},additionalProperties:false},
        execute:async(id,args,signal) => {
          const batchId=args.batch_id===undefined ? undefined : checkedUUID(args.batch_id,'批次编号');
          if (!await approve(id,'read_audit_batch',batchId ?? '最近一批',false,signal)) return denied();
          return batchResult('read_audit_batch',await sources.readBatch(run.owner,batchId));
        },
      }),
      defineTool({
        name:'manage_audit_batch',label:'取消或重试审单批次',description:'取消员工自己的指定批次，或仅将失败和取消的项目建为新批次。先查看批次编号。',
        parameters:{type:'object',properties:{batch_id:{type:'string'},action:{type:'string',enum:['cancel','retry']}},required:['batch_id','action'],additionalProperties:false},
        execute:async(id,args,signal) => {
          const batchId=checkedUUID(args.batch_id,'批次编号');
          const action=args.action;
          if (action!=='cancel' && action!=='retry') throw new AuditError('bad_request','请选择取消批次或重试失败项。');
          const batch = await sources.readBatch(run.owner,batchId);
          const running = batch.items.filter(item=>item.state==='queued' || item.state==='running').length;
          const retryable = batch.items.filter(item=>item.state==='error' || item.state==='cancelled').length;
          if (!await approveChange(id,'manage_audit_batch',{target:'批次 '+batchId,
            current_state:batch.items.length+' 件商品 · '+running+' 件处理中 · '+retryable+' 件可重试',
            after_state:action==='cancel' ? '停止未完成项，保留已完成结果' : '为失败或取消的商品创建新批次',
            risk:action==='cancel' ? '已发出的模型请求可能已产生费用。' : '将再次调用模型。'},signal,action==='retry')) return denied();
          return batchResult('manage_audit_batch',await sources.manageBatch(run.owner,batchId,action,actionId('chat retry batch',turn.id,batchId)));
        },
      }),
      defineTool({
        name:'cancel_audit_run',label:'取消正在运行的审单',description:'仅取消员工本人尚在运行的记录。需要明确的 run_id。',
        parameters:{type:'object',properties:{run_id:{type:'string'}},required:['run_id'],additionalProperties:false},
        execute:async(id,args,signal) => {
          const runId=checkedUUID(args.run_id,'审核记录编号');
          if (!await approve(id,'cancel_audit_run','取消审单 '+runId,true,signal,undefined,true)) return denied();
          return toolResult(await sources.cancelRun(run.owner,runId));
        },
      }),
      defineTool({
        name:'save_catalog_product',label:'保存到商品清单',description:'使用本会话上传的原件及员工明确提供的申报信息，新建清单商品，或按本人商品编号更新。保存后用返回的审核单元编号审单。',
        parameters:{type:'object',properties:{product_id:{type:'string'},sku:{type:'string',minLength:1,maxLength:240},
          product_name:{type:'string',minLength:1,maxLength:240},rule:{type:'string'},version:{type:'string'},review_date:{type:'string'},
          metadata:{type:'object',additionalProperties:true},files:selectionSchema},
          required:['sku','product_name','rule','version','review_date','metadata','files'],additionalProperties:false},
        execute:async(id,args,signal) => {
          const selected=args.files as unknown as Selection[];
          if (!Array.isArray(selected) || selected.length<1 || selected.length>12 || selected.some(file=>!file || !conversationFiles.has(file.id)))
            throw new AuditError('chat_file_missing','请选择本会话已上传的材料。');
          const productId=args.product_id===undefined ? undefined : checkedUUID(args.product_id,'商品编号');
          const {sku,product_name,rule,version,review_date,metadata}=args;
          if (typeof sku!=='string' || !sku.trim() || sku.length>240 || typeof product_name!=='string' || !product_name.trim() || product_name.length>240 ||
            typeof rule!=='string' || typeof version!=='string' || typeof review_date!=='string' || !metadata || typeof metadata!=='object' || Array.isArray(metadata))
            throw new AuditError('bad_request','请填写商品名称、SKU、规则和审核日期。');
          const revision=productId ? await sources.catalogRevision(run.owner,productId) : null;
          const input={product_id:productId,sku:sku.trim(),product_name:product_name.trim(),rule,version,review_date,metadata:metadata as Body,files:selected};
          if (!await approveChange(id,'save_catalog_product',{target:input.product_name+' · '+input.sku+' · '+rule+'@'+version,
            current_state:productId ? revision ? '已有在用原件' : '已有商品，待补材料' : '待新建商品',
            after_state:(productId ? '更新商品，保存 ' : '入库并保存 ')+selected.length+' 份材料',
            risk:revision ? '新审单会使用本次保存的原件。' : undefined},signal)) return denied();
          const result=await sources.saveCatalog(run.owner,input,revision,actionId('chat catalog product',turn.id,input));
          this.step(run,'catalog_product','save_catalog_product',true,result.audit_unit_id);
          await this.store.checkpoint(turn.id,turn.steps);
          return toolResult(result);
        },
      }),
      ruleTool,updateTool,inspectDraft,commitTool,
      defineTool({
        name: 'audit_uploaded_product', label: '审核上传商品', description: '生成或修订草稿。首次传 files 和已读条文 ref，basis 说明选规依据。PDF 默认全页。材料解释在 update_audit_task 更新。正式登记用 commit_audit。',
        parameters: { type: 'object', properties: { ...factProperties,...draftOptions,...choiceProperties,intent,ref:{type:'string',description:'已读条文引用，自动绑定生效版本。'}, basis:{type:'string',maxLength:400},
          rule:{type:'string'}, version:{type:'string'}, artifact:{type:'string',deprecated:true},
          metadata:{type:'object',description:'仅填用户申报或文本附件明确提供的商品字段，可为空。',additionalProperties:true},
          files:{...selectionSchema,description:'首次必填。id 用附件编号或已读观察编号，观察仅选该页。role 选用途。沿用原稿材料可省略。'}
        }, additionalProperties:false },
        execute: async (id,args,signal) => {
          const issue=String(args.issue??'single');
          const previous=attempts.get(String(task.drafts.get(issue)?.id))?.target;
          const inherited=previous&&'files' in previous?previous.files:[];
          const selected=task.auditPages((args.files as Selection[]|undefined)??inherited);
          if (selected.some(f => !files.has(f.id))) throw new AuditError('chat_file_missing','应从当前会话已发送的附件中选择。');
          if (limits.page && selected.some(f=>(f.page ?? (files.get(f.id)?.media_type==='application/pdf' ? null : 1))!==limits.page)) return denied();
          const prior=previous&&'ref' in previous?previous.ref:undefined;
          const pair=args.rule!==undefined&&args.version!==undefined;
          const requested=String(args.ref??(pair?bindings.exactReference(String(args.rule),String(args.version)):prior)??'');
          this.step(run,'rule_proposed','audit_uploaded_product',undefined,traceJson({issue,ref:requested,basis:args.basis,
            supporting:args.supporting,alternatives:args.alternatives,clauses:args.clauses,revision:task.version}));
          const ref=bindings.readReference(requested,args.ref===undefined&&pair?'rule':'ref');
          const bound=bindings.select(ref,args);
          const detail = selected.map(f => {
            const file = files.get(f.id)!;
            return file.name + (f.page ? ' · 第 ' + f.page + ' 页' : file.media_type === 'application/pdf' ? ' · 全部页' : '');
          }).join('、');
          if(args.alternatives) args={...args,alternatives:bindings.verifyAlternatives(ref,(args as Choice).alternatives!)};
          bindings.verifyClauses(ref,(args as Choice).clauses??[]);
          const patch=bindDeclarations(task.forIssue(issue),{declarations:args.metadata,review_date:args.review_date,
            use_default_date:args.use_default_date,sources:args.sources,intent:args.intent} as Amendment,
            args.field_bindings as FieldBinding[]|undefined,bound);
          const pending=amend(patch,'audit_uploaded_product',issue);
          const proposal=pending.state;
          proposal.resolveRefs((args as Choice).supporting??[],false,'supporting',ref=>bindings.knows(ref),!limits.noFiles&&!deniedEffects.has('attachment'));
          const chosen=bindings.resolve(ref,proposal.date);
          const choice={...chosen,ref,basis:args.basis,alternatives:args.alternatives,supporting:args.supporting,
            open_question:args.open_question,clauses:args.clauses,version_basis:bindings.versionBasis(ref,proposal.date)};
          proposal.selections.set(issue,choice);
          requireValues(args);
          if (!await approve(id, 'audit_uploaded_product',bound.rule + '@' + bound.version + ' · ' + detail,true,signal)) return denied();
          return prepare({...chosen,ref,files:selected},args,pending,signal);
        },
      }),
      defineTool({
        name:'read_audit_records',label:'回查审核记录',description:'读取本员工最近审核记录，或按 run_id 查看正式结论和引用证据。',
        parameters:{type:'object',properties:{run_id:{type:'string'}},additionalProperties:false},
        execute:async(id,args,signal) => {
          const key = args.run_id as string | undefined;
          if (key && !uuid.test(key)) throw new AuditError('bad_request','审核记录编号无效。');
          if (!await approve(id, 'read_audit_records',key || '最近记录',false,signal)) return denied();
          return toolResult(await sources.records(run.owner,key));
        },
      }),
      defineTool({
        name:'register_supplier_receipt',label:'登记供应商回件',description:'将当前会话指定附件登记至补证单。须为员工明确提交的回件。关联补证会话中可省略 case_id。',
        parameters:{type:'object',properties:{case_id:{type:'string'},file:{type:'string'}},required:['file'],additionalProperties:false},
        execute:async(id,args,signal) => {
          const row = await caseRow(args.case_id);
          const selected = files.get(String(args.file));
          if (!selected) throw new AuditError('chat_file_missing','请选择本会话的回件。');
          if (!await approve(id, 'register_supplier_receipt',row.brief.rule + ' · ' + selected.name,true,signal)) return denied();
          const data = await this.store.file(run.owner,selected.id);
          const updated=await this.store.changeSupplierCase(run.owner,row.id,row.revision,{name:data.name,type:data.media_type,bytes:data.bytes},turn.id);
          await recordCase('register_supplier_receipt',updated.id);
          return toolResult(updated);
        },
      }),
      defineTool({
        name:'recheck_supplier_receipt',label:'用回件重审',description:'以回件替换该单指定原页，保留其他原材料并用冻结规则运行正式审核。返回新记录，不改原结论。',
        parameters:{type:'object',properties:{case_id:{type:'string'},page:{type:'integer',minimum:1},metadata:{type:'object',additionalProperties:true,description:'员工明确补充的申报字段。'}},additionalProperties:false},
        execute:async(id,args,signal) => {
          const row = await caseRow(args.case_id);
          const changes = Object.keys(args.metadata ?? {}).join('、');
          const source = row.receipt?.name || '待上传新图';
          const pages = args.page ? ' · 第 ' + args.page + ' 页' : row.receipt?.media_type === 'application/pdf' ? ' · 全部页' : '';
          if (!await approve(id, 'recheck_supplier_receipt',row.brief.rule + ' · ' + source + pages + (changes ? ' · 补充字段：' + changes : ''),true,signal)) return denied();
          const result = await this.recheckReceipt(sources,cfg,run.owner,row,args.page as number | undefined ?? row.recheck_page ?? undefined,args.metadata as Body | undefined,signal,subagentProgress);
          await recordCase('recheck_supplier_receipt',row.id);
          return recordAudit(result);
        },
      }),
      defineTool({
        name:'review_supplier_receipt',label:'提交补件复核',description:'员工明确要求结单或重补时执行。结单需要当前回件有明确通过或驳回结论并有回件证据的 run_id。说明理由。',
        parameters:{type:'object',properties:{case_id:{type:'string'},accept:{type:'boolean'},note:{type:'string',minLength:1,maxLength:500},run_id:{type:'string'}},required:['accept','note'],additionalProperties:false},
        execute:async(id,args,signal) => {
          const row = await caseRow(args.case_id);
          const key = args.run_id;
          const note = String(args.note).trim();
          if (!note || note.length > 500) throw new AuditError('bad_request','请填写复核依据。');
          if (row.state !== 'review' || !row.receipt) throw new AuditError('revision_conflict','请先登记待复核的回件。');
          if (!await approveChange(id,'review_supplier_receipt',{target:supplierTarget(row),current_state:supplierStates[row.state],
            after_state:(args.accept ? '结单' : '退回并等待重补')+' · '+note,
            risk:args.accept ? '结束补拍。核验通过的回件将作为后续审核材料。' : '将按本次意见要求供应商再次提供材料。'},signal,args.accept===true)) return denied();
          const noteEn = !args.accept && row.brief.language==='bilingual' ? await translateSupplier(cfg,note,signal) : undefined;
          const updated=await this.reviewReceipt(sources,run.owner,row,args.accept===true,note,key,turn.id,noteEn);
          await recordCase('review_supplier_receipt',updated.id);
          return toolResult(updated);
        },
      }),
      defineTool({
        name: 'find_audit_units', label: '查找审核单元', description: '在当前员工的商品清单里按商品名称、SKU、规则或编号查找商品。',
        parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
        async execute(id, args, signal) {
          const query = String(args.query ?? '').trim().toLowerCase();
          if (!await approve(id, 'find_audit_units', query.slice(0, 100) || '查看可审核的商品', false, signal)) return denied();
          const matches = await sources.units(run.owner,query);
          for (const row of matches.slice(0,35)) knownUnits.add(row.audit_unit_id);
          return toolResult({count:matches.length,units:matches.slice(0,35),...(!matches.length&&emptyLookup('product',!!query))});
        },
      }),
      defineTool({
        name: 'read_audit_rule', label: '读取指定规则', description: '按已知审核单元 ID 读取冻结规则。先查找单元再读取规则。',
        parameters: unitParameters,
        async execute(id, args, signal) {
          const unit = String(args.id ?? '');
          if (!await approve(id, 'read_audit_rule', unit.slice(0, 100), false, signal)) return denied();
          const result=await sources.rule(unit,run.owner);
          knownUnits.add(unit);
          return toolResult(result);
        },
      }),
      defineTool({
        name: 'read_supplier_case', label: '读取补证档案',
        description: '读取员工自己的补证单，返回建单时的冻结规则、原页、当前回件和人工复核意见。关联会话可省略 id。若需识别回件内容再读取附件。',
        parameters: { type:'object', properties:{ id:{type:'string'},list:{type:'boolean',description:'查找本人已有补件单'} }, additionalProperties:false },
        execute: async (id,args,signal) => {
          if (args.list === true) {
            if (!await approve(id, 'read_supplier_case','查看我的补件单',false,signal)) return denied();
            return ownCases((await this.store.supplierCases(run.owner)).slice(0,50));
          }
          const target = String(args.id ?? run.id);
          if (!uuid.test(target)) throw new ValidationError('请选择已有补拍单。',[toolProblem('case_unavailable','id')],'bad_request');
          if (!await approve(id, 'read_supplier_case',target,false,signal)) return denied();
          const row = await caseRow(target);
          if (row.receipt) {files.set(row.receipt.id,row.receipt);task.include(row.receipt);}
          await recordCase('read_supplier_case',row.id);
          return toolResult(row);
        },
      }),
      defineTool({
        name: 'open_supplier_case', label: '建立供应商补证单',
        description: '按员工明确指定的材料页和待核字段，建立中英补件单及专用会话。先用 read_audit_rule 查到材料编号和页码。只在用户要求建立工单时调用。',
        parameters: { type: 'object', properties: { unit: {type:'string'}, artifact_version: {type:'string'}, material: {type:'string'}, page: {type:'integer',minimum:0},
          issue: {type:'string',enum:['blurred','cropped','mismatch','conflict','missing']}, note: {type:'string'}, note_en: {type:'string',description:'与中文说明对应的英文译文，保留编号、型号和数值。'} },
          required:['unit','artifact_version','material','page','issue','note'], additionalProperties:false },
        execute: async (id, args, signal) => {
          const brief = await sources.brief(args, run.owner);
          if (!await approve(id, 'open_supplier_case',brief.rule + ' · 第 ' + brief.page + ' 页 · ' + brief.note,true,signal)) return denied();
          const created = await this.store.openSupplierCase(run.owner,actionId('supplier case',turn.id,brief.product ?? brief.unit,brief.material,brief.page),brief);
          await recordCase('open_supplier_case',created.id);
          return toolResult({ id:created.id, state:created.state, letter:created.brief.letter });
        },
      }),
      defineTool({
        name: 'run_product_audit', label: '执行商品审核', description: '根据所选商品的绑定规则和申报生成审核草稿。正式办理由 commit_audit 提交。新上传的商品必须使用 audit_uploaded_product，供应商回件用 recheck_supplier_receipt。',
        parameters:{...unitParameters,properties:{...unitParameters.properties,...draftOptions,intent}},
        execute: async (id, args, signal) => {
          const unit = String(args.id ?? '');
          if (!knownUnits.has(unit) && !await sources.ownsProduct(run.owner,unit)) {
            this.step(run,'approval_decision','run_product_audit',false,'请先核对商品。',undefined,
              {origin:'policy',call_ref:sha256(id),outcome:'blocked'});
            return {...toolResult({message:'请从可用商品或历史记录中确认目标。'}),details:{ok:false,code:'unknown_product'}};
          }
          if (run.product && run.product!==unit) throw new AuditError('product_scope','请核对当前选中的商品。');
          requireValues(undefined,String(args.issue??'single'));
          if (!await approve(id, 'run_product_audit', unit.slice(0,100), run.product!==unit, signal)) return denied();
          const pending=amend({intent:args.intent as Amendment['intent']},'run_product_audit',String(args.issue??'single'));
          pending.state.selections.delete(String(args.issue??'single'));
          return prepare({unit},args,pending,signal);
        },
      }),
      readAttachmentTool,
    ];
    const op = run.operator;
    const operatorTools = op ? [
      ruleTool,
      defineTool({
        name: 'analyze_rule_text', label: '深度分析规则条款', description: '调用规则分析专家引擎对规则条款、边界条件、适用性判定逻辑与证据要求进行深度拆解。',
        parameters: { type: 'object', properties: { prompt: { type: 'string', minLength: 1, maxLength: 6000 } }, required: ['prompt'], additionalProperties: false },
        execute: async (id, args, signal) => {
          const question = String(args.prompt ?? '').trim();
          if (!question) throw new AuditError('bad_request', '请提供需要分析的规则问题。');
          if (!await approve(id, 'analyze_rule_text', question.slice(0, 100), false, signal)) return denied();
          return toolResult(await op.analyzeRule(question, signal ?? run.abort.signal));
        },
      }),
      defineTool({
        name: 'list_all_supplier_cases', label: '查询全员补拍记录', description: '按状态（to_send/waiting/review/closed/cancelled）、员工账号或关键词检索全员供应商补拍/补正记录及各状态统计。',
        parameters: { type: 'object', properties: {
          state: { type: 'string', enum: ['to_send', 'waiting', 'review', 'closed', 'cancelled'] },
          employee: { type: 'string', maxLength: 100 },
          query: { type: 'string', maxLength: 200 },
        }, additionalProperties: false },
        execute: async (id, args, signal) => {
          const state = typeof args.state === 'string' ? args.state : undefined;
          const employee = typeof args.employee === 'string' ? args.employee.trim() || undefined : undefined;
          const query = typeof args.query === 'string' ? args.query.trim() || undefined : undefined;
          if (!await approve(id, 'list_all_supplier_cases', [state, employee, query].filter(Boolean).join(' · ') || '全员补拍记录', false, signal)) return denied();
          const result = await this.store.allSupplierCases({ state, employee, query });
          for (const row of result.items.slice(0, 5)) this.step(run, 'supplier_case', 'list_all_supplier_cases', true, row.id);
          if (result.items.length) await this.store.checkpoint(turn.id, turn.steps);
          return toolResult({ counts: result.counts, total: result.items.length, items: result.items.slice(0, 20).map(({ owner: _o, ...item }) => item) });
        },
      }),
      defineTool({
        name: 'read_supplier_case', label: '查看补拍单详情', description: '按补证单 UUID 查看完整补拍要求、当前状态、回件信息、督办记录和重审状态。',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        execute: async (id, args, signal) => {
          const caseId = checkedUUID(args.id, '补证单编号');
          if (!await approve(id, 'read_supplier_case', caseId, false, signal)) return denied();
          const { owner: _o, ...row } = await this.operatorSupplierCase(caseId);
          await recordCase('read_supplier_case', row.id);
          return toolResult(row);
        },
      }),
      defineTool({
        name: 'operator_recheck_supplier_case', label: '运营发起回件重审', description: '对待复核状态且已上传图片或 PDF 回件的补证单触发后台重审。PDF 可选指定页码。',
        parameters: { type: 'object', properties: { id: { type: 'string' }, page: { type: 'integer', minimum: 1, maximum: 2000 } }, required: ['id'], additionalProperties: false },
        execute: async (id, args, signal) => {
          const caseId = checkedUUID(args.id, '补证单编号');
          const row = await this.operatorSupplierCase(caseId);
          if (!await approve(id, 'operator_recheck_supplier_case', `${row.employee || '员工'} · ${row.brief.rule} · 第 ${row.brief.page} 页`, true, signal, undefined, true)) return denied();
          const pageNum = typeof args.page === 'number' ? args.page : undefined;
          const { owner: _o, ...queued } = await this.operatorRecheckCase(sources, cfg, caseId, row.revision, pageNum);
          await recordCase('operator_recheck_supplier_case', queued.id);
          return toolResult({ id: queued.id, state: queued.state, rechecking: true });
        },
      }),
      defineTool({
        name: 'operator_review_supplier_case', label: '运营复核补拍回件', description: '运营代复核待复核补证单：accept=true 确认结单（需先有有效回件重审结果），accept=false 退回重拍（双语工单自动翻译英文）。',
        parameters: { type: 'object', properties: {
          id: { type: 'string' }, accept: { type: 'boolean' }, note: { type: 'string', minLength: 1, maxLength: 500 },
        }, required: ['id', 'accept', 'note'], additionalProperties: false },
        execute: async (id, args, signal) => {
          const caseId = checkedUUID(args.id, '补证单编号');
          const accept = args.accept === true;
          const note = String(args.note ?? '').trim();
          if (!note) throw new AuditError('bad_request', '请填写复核依据。');
          const row = await this.operatorSupplierCase(caseId);
          if (!await approve(id, 'operator_review_supplier_case', `${accept ? '确认结单' : '退回重拍'} · ${row.brief.rule} · ${note.slice(0, 80)}`, true, signal, accept, true)) return denied();
          const { owner: _o, ...updated } = await this.operatorReviewCase(sources, cfg, caseId, row.revision, op.displayName, {
            accept, note, runId: accept ? row.recheck_run_id ?? undefined : undefined,
          });
          await recordCase('operator_review_supplier_case', updated.id);
          return toolResult({ id: updated.id, state: updated.state, review_note: updated.review_note, review_note_en: updated.review_note_en });
        },
      }),
      defineTool({
        name: 'operator_remind_supplier_case', label: '发送补证督办提醒', description: '向待发送、待回件或待复核补证单追加一条运营督办记录。',
        parameters: { type: 'object', properties: { id: { type: 'string' }, note: { type: 'string', minLength: 1, maxLength: 400 } }, required: ['id', 'note'], additionalProperties: false },
        execute: async (id, args, signal) => {
          const caseId = checkedUUID(args.id, '补证单编号');
          const note = String(args.note ?? '').trim();
          const row = await this.operatorSupplierCase(caseId);
          if (!await approve(id, 'operator_remind_supplier_case', `督办 ${row.employee || ''} · ${note.slice(0, 80)}`, true, signal, undefined, true)) return denied();
          const { owner: _o, ...updated } = await this.operatorRemindCase(caseId, row.revision, op.displayName, note);
          await recordCase('operator_remind_supplier_case', updated.id);
          return toolResult({ id: updated.id, state: updated.state, review_note: updated.review_note });
        },
      }),
      defineTool({
        name: 'search_audit_runs', label: '检索全员审单台账', description: '按运行状态、初审结论、员工账号、规则编号、关键词或最近 24 小时检索审单记录。',
        parameters: { type: 'object', properties: {
          state: { type: 'string', enum: ['running', 'completed', 'error'] },
          label: { type: 'string', enum: ['pass', 'reject', 'ambiguous'] },
          employee: { type: 'string', maxLength: 100 },
          rule: { type: 'string', maxLength: 100 },
          query: { type: 'string', maxLength: 200 },
          recent_24h: { type: 'boolean' },
        }, additionalProperties: false },
        execute: async (id, args, signal) => {
          const filters = {
            state: typeof args.state === 'string' ? args.state : undefined,
            label: typeof args.label === 'string' ? args.label : undefined,
            employee: typeof args.employee === 'string' ? args.employee.trim() || undefined : undefined,
            rule: typeof args.rule === 'string' ? args.rule.trim() || undefined : undefined,
            query: typeof args.query === 'string' ? args.query.trim() || undefined : undefined,
            recent: args.recent_24h === true,
          };
          if (!await approve(id, 'search_audit_runs', [filters.label, filters.state, filters.employee, filters.rule, filters.query].filter(Boolean).join(' · ') || '全员审单台账', false, signal)) return denied();
          return toolResult(await op.searchRuns(filters));
        },
      }),
      defineTool({
        name: 'read_audit_run', label: '查看审单记录详情', description: '按 run_id 读取审单记录的初审结论、证据链、原页材料列表与人工终审记录。',
        parameters: { type: 'object', properties: { run_id: { type: 'string' } }, required: ['run_id'], additionalProperties: false },
        execute: async (id, args, signal) => {
          const runId = checkedUUID(args.run_id, '审单记录编号');
          if (!await approve(id, 'read_audit_run', runId, false, signal)) return denied();
          return toolResult(await op.readRun(runId));
        },
      }),
      defineTool({
        name: 'operator_submit_manual_review', label: '提交运营人工终审', description: '对已结束审单记录提交运营人工终审（pass/reject/ambiguous/return_for_supplement）。选择 return_for_supplement 会自动在提交员工名下创建供应商补拍单。',
        parameters: { type: 'object', properties: {
          run_id: { type: 'string' },
          decision: { type: 'string', enum: ['pass', 'reject', 'ambiguous', 'return_for_supplement'] },
          note: { type: 'string', minLength: 1, maxLength: 1000 },
          issue: { type: 'string', enum: ['conflict', 'missing', 'blurred', 'cropped', 'mismatch'] },
          language: { type: 'string', enum: ['bilingual', 'zh'] },
        }, required: ['run_id', 'decision', 'note'], additionalProperties: false },
        execute: async (id, args, signal) => {
          const runId = checkedUUID(args.run_id, '审单记录编号');
          const decision = String(args.decision ?? '');
          const note = String(args.note ?? '').trim();
          const decisionNames: Record<string, string> = { pass: '人工终审通过', reject: '人工终审驳回', ambiguous: '标记待确认', return_for_supplement: '退回补正并建单' };
          if (!await approve(id, 'operator_submit_manual_review', `${decisionNames[decision] || decision} · ${runId.slice(0, 8)} · ${note.slice(0, 80)}`, true, signal, undefined, true)) return denied();
          const result = await op.submitManualReview(runId, args);
          this.step(run, 'manual_review', 'operator_submit_manual_review', true, JSON.stringify({
            run_id: runId, decision, note: note.slice(0, 240), supplier_case_id: result.supplier_case_id,
          }));
          if (result.supplier_case_id) this.step(run, 'supplier_case', 'operator_submit_manual_review', true, result.supplier_case_id);
          await this.store.checkpoint(turn.id, turn.steps);
          return toolResult(result);
        },
      }),
      defineTool({
        name: 'list_rule_feedback', label: '查询员工规则反馈', description: '按状态（pending/accepted/resolved/ignored）或关键词查询员工提交的规则问题反馈。',
        parameters: { type: 'object', properties: {
          status: { type: 'string', enum: ['pending', 'accepted', 'resolved', 'ignored'] },
          query: { type: 'string', maxLength: 200 },
        }, additionalProperties: false },
        execute: async (id, args, signal) => {
          const status = typeof args.status === 'string' ? args.status : undefined;
          const query = typeof args.query === 'string' ? args.query.trim() || undefined : undefined;
          if (!await approve(id, 'list_rule_feedback', [status, query].filter(Boolean).join(' · ') || '全部规则反馈', false, signal)) return denied();
          return toolResult(await op.listFeedback({ status, query }));
        },
      }),
      defineTool({
        name: 'operator_handle_rule_feedback', label: '处理员工规则反馈', description: '将待处理反馈转为规则草稿（accept）、标记已处理（resolved）或忽略（ignored）。',
        parameters: { type: 'object', properties: {
          id: { type: 'string' },
          action: { type: 'string', enum: ['accept', 'resolved', 'ignored'] },
          note: { type: 'string', maxLength: 1200 },
        }, required: ['id', 'action'], additionalProperties: false },
        execute: async (id, args, signal) => {
          const feedbackId = checkedUUID(args.id, '反馈编号');
          const rawAction = String(args.action ?? '');
          if (rawAction !== 'accept' && rawAction !== 'resolved' && rawAction !== 'ignored')
            throw new AuditError('bad_request', '请选择有效的处理动作。');
          const action: 'accept' | 'resolved' | 'ignored' = rawAction;
          const note = typeof args.note === 'string' ? args.note.trim() : '';
          const actionNames = { accept: '采纳并转规则草稿', resolved: '标记已处理', ignored: '忽略反馈' };
          if (!await approve(id, 'operator_handle_rule_feedback', `${actionNames[action]} · ${feedbackId.slice(0, 8)}`, true, signal, undefined, true)) return denied();
          return toolResult(await op.handleFeedback(feedbackId, action, note));
        },
      }),
      defineTool({
        name: 'list_releases', label: '查看规则版本与发布状态', description: '查看当前生效版本与所有候选版本及验证结果。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: async (id, _args, signal) => {
          if (!await approve(id, 'list_releases', '当前规则版本与候选列表', false, signal)) return denied();
          return toolResult(await op.listReleases());
        },
      }),
      defineTool({
        name: 'operator_propose_rule_correction', label: '发起规则纠偏候选', description: '基于真实审单记录（run_id）或样本单元（unit）和问题说明发起规则纠偏，生成新候选版本供验证发布。',
        parameters: { type: 'object', properties: {
          run_id: { type: 'string' },
          unit: { type: 'string', maxLength: 240 },
          description: { type: 'string', minLength: 1, maxLength: 1000 },
        }, required: ['description'], additionalProperties: false },
        execute: async (id, args, signal) => {
          const runId = typeof args.run_id === 'string' && args.run_id ? checkedUUID(args.run_id, '审单记录编号') : undefined;
          const unit = typeof args.unit === 'string' && args.unit.trim() ? args.unit.trim() : undefined;
          const description = String(args.description ?? '').trim();
          if (!runId && !unit) throw new AuditError('bad_request', '请提供审单记录编号（run_id）或样本商品编号（unit）。');
          if (!await approve(id, 'operator_propose_rule_correction', `${runId ? '记录 ' + runId.slice(0, 8) : unit} · ${description.slice(0, 80)}`, true, signal, undefined, true)) return denied();
          const result = await op.proposeCorrection({ ...(runId && { run_id: runId }), ...(unit && { unit }), description, author: op.displayName },subagentProgress,signal) as Record<string, unknown>;
          const candidate = typeof result?.version === 'string' ? result.version : typeof result?.candidate === 'string' ? result.candidate : '';
          this.step(run, 'rule_correction', 'operator_propose_rule_correction', true, JSON.stringify({
            candidate, run_id: runId, unit, description: description.slice(0, 240),
          }));
          await this.store.checkpoint(turn.id, turn.steps);
          return toolResult(result);
        },
      }),
      readAttachmentTool,
    ] : [];
    let state: ChatTurn['state'] = 'completed';
    let problem: string | null = null;
    let checkpoint:string|undefined;
    let meter:RunEvent['budget'];
    const initialTurns=cfg.chatInitialTurns;
    let budget=cfg.chatBudget;
    if((op||turn.mode==='dialogue')&&initialTurns) budget={...budget,turns:Math.min(initialTurns,budget.turns)};
    let previousUsage:ReturnType<typeof readResume>['usage'];
    const requestPool=cfg.requestPool??new RequestPool();
    try {
      if(run.resume) {
        if(op||limits.noFiles||turn.mode==='dialogue') throw new AuditError('revision_conflict','核验范围已改变。');
        const restored=readResume(recovery,run.resume,task,budget);
        const stored=await sources.drafts.list(scope);
        const written=new Map(restored.receipts);
        const confirmed=new Set(run.receiptIds);
        if(stored.length!==restored.attempts.length||written.size!==confirmed.size||
          stored.some(d=>d.committed!==(written.get(d.issue)===d.id)||d.committed!==confirmed.has(d.id)))
          throw new AuditError('revision_conflict','请先查看已登记的审核记录。');
        for(const [id,input] of restored.attempts) {
          const issue=input.scope.issue!;
          if(!stored.some(d=>d.id===id&&d.issue===issue&&d.revision===task.drafts.get(issue)?.revision))
            throw new AuditError('revision_conflict','草稿已更新，请查看最新内容。');
          const dependency=stored.find(d=>d.id===id)?.saved.review?.dependencies;
          if(dependency) dependencies.set(issue,dependency);
          attempts.set(id,input);
          const pending=restored.pending?.find(item=>item.id===id);
          if(pending) supplements.set(issue,{...pending,input});
          activeTargets.set(issue,revisionDigest(input.target));
          if(written.has(issue)){
            const receipt=await sources.receipt(run.owner,id);
            if(receipt.execution_status!=='completed'||receipt.run_id!==id) throw new AuditError('revision_conflict','无法核对原登记回执。');
            task.committed.set(issue,id);
            receipts.set(id,receipt);
          } else resumed.add(id);
        }
        for(const [rule,version] of restored.versions) requestedVersions.set(rule,version);
        for(const ref of task.snapshot().retired_files)
          for(const key of conversationFiles) if(attachmentRef(key)===ref) conversationFiles.delete(key);
        requestPool.restore(turn.id,restored.used,restored.left,restored.batch);
        budget=restored.limits;
        previousUsage=restored.usage;
        // Only failure counters survive a restart. Never restore images, approvals or positive cache entries.
        for(const [digest,count] of restored.rejections??[]) cache.rejected.set(digest,count);
        drafting=true;
        tracker.changed();
        this.step(run,'draft_resumed',undefined,true,traceJson({drafts:[...resumed],revision:task.version,
          task_used:requestPool.used(turn.id),remaining:requestPool.left(turn.id)}));
      }
      const shelf=toolShelf(name=>offeredAccess(name)!=='denied');
      const discover=defineTool({
        name:'discover_tools',label:'查找更多操作',
        description:'查看能力目录，按需传 group 展开操作：'+directory,
        parameters:{type:'object',properties:{group:{type:'string',enum:[...toolGroups.keys()]}},additionalProperties:false},
        execute:async(_id,args)=>{
          if(!args.group) return toolResult({groups:shelf.catalog()});
          const available=shelf.reveal(String(args.group));
          return toolResult({available,requirements:toolRequirements(available,{
            supplier_case:caseInventory,attachment:task.snapshot().attachments.length?'available':'empty',
            draft:hasDraft()?'available':'empty',run:receipts.size?'available':'unknown'
          },offeredAccess)});
        },
      });
      const taskFields=new Map<string,()=>boolean>([
        ['reuse_readings',()=>readingRepair.available],
        ['withdraw_readings',()=>task.issues.some(({id})=>task.forIssue(id).readings.length>0)],
        ['review_ref',()=>supplements.size>0],['retain',hasDraft],
        ['intent_basis',()=>task.issues.some(({id})=>!!task.forIssue(id).intent)],
        ['binding_rule',()=>bindings.references().length>0],['field_bindings',()=>bindings.references().length>0],
        ['remove',()=>task.issues.some(({id})=>task.forIssue(id).declared.length>0)],
        ['retire_files',()=>files.size>0],['confirm_each',()=>!approvalMode()],
      ]);
      const available=turn.mode==='dialogue' ? [] : (op ? operatorTools : [...tools,discover]);
      for (const tool of available) {
        const cap=capabilities.get(tool.name);
        if (!cap?.roles.includes(role)) throw new AuditError('unregistered_tool','工具权限未登记。');
        const allowedTool=op?tool:{...tool,execute:(...params:Parameters<typeof tool.execute>)=>{
          const args=params[1] as Body;
          const issue=attempts.get(String(args.draft_id))?.scope.issue??(cap.draftOnly?String(args.issue??'single'):'single');
          if(restrictEffect(task,cap.effect,issue,cap.draftOnly)) {
            this.step(run,'approval_decision',tool.name,false,'当前事项只允许查看。',undefined,{origin:'policy',call_ref:sha256(params[0]),outcome:'blocked'});
            return Promise.resolve({...denied(),content:toolResult({state:'denied',target:cap.target,requires_existing:cap.existing,
              message:'此事项只允许查看。初步理解有误时可用用户原话修正意图，授权范围仍然有效。'}).content});
          }
          // Keep the declared objective separate from the proposed changes.
          // Failed drafts publish neither a choice nor unverified facts.
          if(cap.draftOnly&&(args.intent==='audit'||args.intent==='preview')) initialGoal(issue,args.intent);
          return tool.execute(...params);
        }};
        registry.registerPi(allowedTool,{timeoutMs:cfg.chatBudget.timeout,cache:false});
      }
      const replyText = (answer:string) => op ? answer.slice(0,32000) : employeeReply(answer);
      const systemPrompt = op ? buildOperatorAssistantSystem(turn.mode) : buildEmployeeAssistantSystem(turn.mode);
      const selection = resolveChatModel(cfg,turn.model);
      const input=[run.product && turn.mode!=='dialogue' ? '当前已选商品的系统引用（用于工具参数）：'+run.product : '',
        turn.prompt,
        receipts.size?'已登记的事项与回执：'+JSON.stringify(Object.fromEntries(task.committed)):'',
        resumed.size?'上次中断时已保存草稿。可用 inspect_audit_draft 查看，核对后再决定是否改选、补查或提交。继续使用已选附件规则时，重新查看对应的生效正文。':'',
        turn.mode !== 'dialogue' && files.size ? '当前消息附件 ID：'+JSON.stringify(turn.files.map(f=>f.id))+
        '；会话附件目录（文件名是资料）：'+JSON.stringify([...files.values()].slice(-100).map(f=>({...f,ref:attachmentRef(f.id)}))):''].filter(Boolean).join('\n\n');
      const result = await runAgent(selection.cfg, {
        ...(!op&&turn.mode!=='dialogue'&&{perRequestTimeoutMs:Math.min(budget.timeout,cfg.modelTimeout),allowReplay:()=>!changing}),
        traceId:turn.id,requestPool,previousUsage,observeRequest:body=>feedback.sent(body),toolExecution:'sequential',role:selection.role,modelId:selection.id,maxTurns:budget.turns,
        initialTurns:run.resume||op||turn.mode==='dialogue'?undefined:initialTurns,maxToolCalls:budget.calls,maxTokens:budget.tokens,sessionTimeoutMs:budget.timeout,
        onTurnBeforeModel:(_n,state)=>(state.remaining_turns??Infinity)>1&&(state.requests.remaining??Infinity)>2&&(state.remaining_calls??Infinity)>2?undefined:
          !op&&task.drafts.size&&delivery().pending.some(i=>i.intent==='audit')?
            '本轮计入可用决策次数。查看、检索和重核后还需下一轮作决定。按最新要求和草稿依据选择保留、补查、请求登记或说明未决问题。登记回执可直接答复。':
            '请依据已取得的结果完成答复。确实缺少关键信息时，说明具体缺什么。',
        signal:run.abort.signal,
        toolRegistry:registry,authorizePage:(id,_ref,offset,signal)=>approve(id,'read_context_page',
            '回看本轮已读资料'+(offset?'，从第 '+(offset+1)+' 个字开始':''),false,signal,undefined,approvalMode()),
        visibleField:(name,key)=>name!=='update_audit_task'||(taskFields.get(key)?.()??true),
        visibleTool:op?undefined:name=>shelf.visible(name)&&
          (name!=='inspect_audit_draft'||hasDraft()),history:chatHistory(prior),system:systemPrompt,prompt:input,
        promptCacheKey:'chat-'+sha256(systemPrompt).slice(0,16),
        contextCompactor:createCompactor(cfg.contextCompactor),
        completionCheck:op||turn.mode==='dialogue'?undefined:completion,
        pinned:()=>({
          system:systemPrompt,documents:[input,turn.prompt],plan:task.plan,evidence:[...task.observations.values()],
          task:{...task.snapshot(),active_facts:task.declared,explorations:[...task.explorations.values()],
            other_issues:task.issues.slice(1).map(i=>{const s=task.forIssue(i.id);return {issue:i.id,intent:s.intent,facts:s.declared,readings:s.readings};}),read:bindings.references(),approvals:[...run.grants],
            denied:[...deniedEffects],receipts:[...receipts.keys()]},
          ...(!op&&turn.mode!=='dialogue'&&{live:{...(approvalMode()&&{
            approvals:{waiting:run.pending.size,
              decisions:turn.steps.filter(s=>s.kind==='approval_decision').slice(-5).map(s=>[s.tool,s.approval?.origin,s.approval?.outcome]),
              completed:turn.steps.filter(s=>s.kind==='tool_end'&&s.ok&&s.tool&&capabilities.has(s.tool)).slice(-5).map(s=>s.tool)}}),
            ...taskBrief(task,bindings,{...limits,confirm:approvalMode()},refused,tracker,delivery(),(id,issue,view)=>{
              const decision=submission(id,issue,undefined,view);
              const {delivered,blockers,approval,review_ref,checked_revision,can_retain,authorization,intent}=decision;
              return {delivered,blockers,approval,review_ref,checked_revision,can_retain,authorization,intent,
                awaiting_digest:feedback.expectedDigest(id),incremental_cost:decision.estimated_requests?.incremental};
            })}}),
          quotes:{scope:JSON.stringify({product:run.product,attachments:[...files.keys()],limits,
            refused:[...refused],selections:turn.steps.filter(s=>s.kind==='rule_selection').map(s=>s.detail)})},
        }),
        onSession: session => {
          run.steer = session && (async (text,ids) => {
            if (changing || run.abort.signal.aborted) throw new AuditError('chat_busy','正在更新这条消息，请稍后再试。');
            changing=true;
            try {
              const next=await this.store.supplement(run.owner,run.id,turn,text,ids.filter(id=>!files.has(id)));
              if (!run.steer || run.abort.signal.aborted) throw new AuditError('revision_conflict','本次回复已结束，请重新发送。');
              turn.prompt=next.prompt;
              turn.files=next.files;
              for (const f of next.added) { files.set(f.id,f); conversationFiles.add(f.id); }
              const eligible:PendingSupplement[]=[];
              if(!next.added.length&&!deniedEffects.has('attachment')) for(const [issue,draft] of task.drafts){
                const outstanding=supplements.get(issue);
                if(outstanding&&canReviewSupplement(task,outstanding,limits)){
                  eligible.push(outstanding);
                  continue;
                }
                const previous=attempts.get(String(draft.id));
                if(!previous||!isCurrent(previous)||!dependencies.has(issue)) continue;
                const candidate=pendingSupplement(task,issue,previous);
                if(candidate) eligible.push(candidate);
              }
              const previousLimits=limits;
              limits=userLimits(next.prompt);
              limits.confirm ||= previousLimits.confirm;
              if(previousLimits.each) limits.each=true;
              registry.invalidateContext();
              task.addMessage(text,next.added);
              if(turn.answer) this.answer(run,'');
              supplements.clear();
              readingRepair.clear();
              task.restrictViews(limits.noFiles,limits.page);
              run.grants.clear();
              approvedReads.clear();
              for(const item of eligible){
                if(!canReviewSupplement(task,item,limits)){
                  const local=task.forIssue(item.issue);
                  const competing=competingMeasures(local,item.input.handoff!.revision);
                  logDecision('draft_reassessment_required',{issue:item.issue,draft:item.id,competing,
                    fields:declarationConflicts(local).map(r=>r.field),revision:task.version});
                  continue;
                }
                supplements.set(item.issue,item);
                const draft=task.drafts.get(item.issue)!;
                Object.assign(draft,item.summary,{current:false});
                draft.supplement=task.messageRef;
                draft.pending_messages=task.requestRefs.slice(item.input.handoff!.revision);
                logDecision('draft_update_pending',{draft:item.id,issue:item.issue,supplement:task.messageRef,revision:task.version});
              }
              // Read proofs can be rechecked, but grants do not survive a message.
              caseInventory='unknown';
              if(!supplements.size){bindings.clear();requestedVersions.clear();}
              for(const issue of dependencies.keys()) if(!supplements.has(issue)) dependencies.delete(issue);
              receiptReady=false;
              feedback.supplement(new Set([...supplements.values()].map(x=>x.id)));
              tracker.changed();
              this.step(run,'user_update',undefined,true,traceJson({revision:task.snapshot().revision,
                request:sha256(text),added:next.added.map(f=>attachmentRef(f.id)),limits,facts:factTrail(task)}));
              const input=['用户补充',text,next.added.length ? '本次新增附件：'+JSON.stringify(next.added):''].filter(Boolean).join('\n');
              feedback.expectUpdate(task.version,task.messageRef,input);
              await session.steer(input);
              registry.interrupt();
            } finally { changing=false; }
          });
        },
        onEvent: event => {
          if (event.type==='model_start') {receiptReady=false;registry.resume();}
          if(event.type==='failure') meter=event.budget;
          if(event.type==='tool_end'&&event.tool_tokens&&event.tool_tokens.original!==event.tool_tokens.delivered)
            this.step(run,'tool_result_folded',event.tool,undefined,traceJson({turn:event.turn,...event.tool_tokens}));
          this.step(run,event.type,event.tool,event.ok,['request_meter','budget_exhausted','decision_budget','tool_preflight','tool_proposed','tool_feedback'].includes(event.type)?
            traceJson({turn:event.turn,run:event.run_id,...(event.type==='tool_proposed'&&{task_revision:task.version}),...event.output as object}):event.code);
          if(event.type==='model_end'||event.type==='finish') this.step(run,'usage',event.tool,event.ok,
            JSON.stringify({...event.budget,tokens:event.usage,reasoning_tokens:event.reasoning_tokens,turn:event.turn,duration_ms:event.duration_ms}));
          this.telemetry?.runtime('chat.agent',event,turn.id);
        },
        preserveText:()=>hasExactOutput(task),
        onText: answer => {if(!changing&&!hasExactOutput(task)&&task.intent!=='audit'&&!drafting&&!receipts.size&&!reviewOpportunity(completion())) this.answer(run,replyText(answer));},
      });
      if(hasExactOutput(task)) {
        try {
          const items=deliveries(task,result.text);
          for(const {text,...meta} of items) logDecision('output_validated',meta);
          extracted=items;
        } catch(error) {
          this.step(run,'output_mismatch','read_chat_attachment',false,traceJson({revision:task.version}));
          throw error;
        }
      }
      if(!receipts.size&&!extracted.length) {
        if(!drafting&&task.intent==='audit'&&task.clarification) this.answer(run,task.clarification);
        else if(!drafting&&task.intent!=='audit'&&task.intent!=='preview') this.answer(run,replyText(result.text));
      }
    } catch (error) {
      state = run.abort.signal.aborted ? 'cancelled' : 'error';
      failureCode=state==='cancelled'?'cancelled':error instanceof AuditError?error.code:'agent_error';
      if(state==='error'&&meter&&!op&&!changing&&receipts.size===task.committed.size&&!run.pending.size&&!refused.size&&
          !deniedEffects.size&&!tracker.missingValues().length&&error instanceof AuditError&&
          ['model_failed','model_connection_failed','model_timeout','agent_incomplete','model_rate_limited','agent_review_paused'].includes(error.code)) {
        try {
          checkpoint=saveResume(recovery,task,attempts,requestedVersions,meter,isCurrent,cache.rejected,supplements);
        } catch {
          // A stale checkpoint must not strand a failed turn in the running state.
          this.step(run,'draft_checkpoint_failed',undefined,false,'revision_conflict');
        }
        if(checkpoint) this.step(run,'draft_checkpoint',undefined,true,traceJson({
          revision:task.version,drafts:[...task.drafts.values()].map(d=>[d.id,d.revision]),code:error.code,
          remaining_turns:meter.remaining_turns,requests_left:meter.requests.remaining}));
      }
      problem = state === 'cancelled' ? (run.abort.signal.reason?.message === '等待确认已超时，请重新发送。' ? run.abort.signal.reason.message : '已停止本次回复。') : error instanceof AuditError ? error.message : 'Agent 回复失败，可以再试一次。';
    }
    if(!checkpoint&&state==='error'&&isBudgetLimit(failureCode)){
      const saved=[...task.drafts.values()].filter(d=>!task.committed.has(String(d.issue))&&
        branchReady(task,String(d.issue))&&draftState(String(d.id),String(d.issue)).ready);
      if(saved.length){
        problem='已保留'+(saved.length>1?saved.length+'份':'')+'草稿，尚未提交。'+problem;
        logDecision('draft_unsubmitted',{cause:failureCode,drafts:saved.map(d=>d.id)});
      }
    }
    if(checkpoint) problem=failureCode==='agent_review_paused'?'草稿已保存，尚未提交。点重试可继续核对。':
      '本次回复中断，草稿已保存。点重试可继续核对。';
    const final=delivery(state==='completed');
    const saved=final.items.filter(i=>i.status==='draft_saved').map(i=>i.id);
    const labels=new Map([['pass','通过'],['reject','驳回'],['ambiguous','待确认']]);
    if(state==='completed'||receipts.size) {
      const answers=[...extracted.map(i=>i.text),...[...receipts.values()].map(p=>[p.rule_id+' · '+(p.applicability==='not_applicable'?'无需核验':labels.get(p.label!)),
        employeeReply(p.reason)].join('\n'))];
      const previews=final.items.flatMap(i=>{
        if(!['draft_saved','needs_commit','draft_available'].includes(i.status)) return [];
        const draft=task.drafts.get(i.id);
        const verdict=draft?.applicability==='not_applicable'?'无需核验':labels.get(String(draft?.conclusion));
        return verdict?[verdict]:[];
      });
      if(previews.length) answers.push('草稿结论为'+previews.join('、')+'。');
      if(!answers.length&&task.intent==='preview'&&!refused.size)
        answers.push(task.clarification||task.unresolved[0]||(task.drafts.size?'已保留原草稿，最新修改尚未核验完成。':'草稿尚未生成，请核对当前材料和规则。'));
      if(!answers.length&&(drafting||task.intent==='audit')&&!turn.answer)
        answers.push(task.explorations.size?'草稿仍有待核实的内容，尚未提交。':'审核尚未提交。');
      if(answers.length&&final.pending.length){
        const open=final.pending.flatMap(({id})=>{
          const local=task.forIssue(id);
          return [local.clarification,...local.unresolved];
        });
        answers.push(...new Set(open.filter((s):s is string=>!!s&&!answers.includes(s))));
      }
      if(answers.length) this.answer(run,answers.join('\n\n'));
    }
    try {
      const published=turn.steps.length;
      const finished = await this.store.finish(turn.id, state, turn.answer, turn.steps, problem,checkpoint,{
        pending_issues:final.pending.filter(i=>drafting||i.intent==='audit'||i.intent==='preview'||i.status==='needs_excerpt'||needsOperation(i.id)).map(i=>i.id),
        ...(saved.length&&{saved_drafts:saved}),
        delivery:final.items.map(({id,intent,status})=>({id,intent,status})),
        intent:task.intent,clarification:!!task.clarification,refused:[...refused],elapsed_ms:Math.round(performance.now()-started),
        failure_code:failureCode});
      if(finished) {
        for(let index=published;index<finished.steps.length;index++)
          publish(run,'step',{index,step:finished.steps[index]});
        if(finished.answer!==turn.answer) this.answer(run,finished.answer);
        Object.assign(turn,finished);
      }
      const complete=finished?.state==='completed';
      this.telemetry?.record({level:complete?'info':'error',action:'chat.finish',message:complete?'会话回复完成':'会话回复结束',
        state:complete?'completed':'error',trace_id:turn.id,duration_ms:performance.now()-started});
      if (finished) publish(run, 'done', { turn: finished });
      else for (const response of run.subscribers) response.destroy();
    } catch (error) {
      for (const response of run.subscribers) response.destroy();
      throw error;
    }
    finally {
      for (const response of run.subscribers) response.end();
      run.subscribers.clear();
      run.abort.abort();
      if(this.active.get(run.id)===run) this.active.delete(run.id);
    }
  }

  async request(request: IncomingMessage, response: ServerResponse, address: URL, cfg: Config, owner: string, sources: AuditTools,
    body: () => Promise<Body>, send: (status: number, value: unknown) => void, operatorTools?: OperatorTools, displayName=owner) {
    const path = address.pathname.startsWith('/api/admin/') ? '/api/' + address.pathname.slice('/api/admin/'.length) : address.pathname;
    const method = request.method;
    if (operatorTools && (path === '/api/chat/supplier' || path.startsWith('/api/chat/supplier/'))) {
      return send(403, { code: 'operator_use_supplier_cases', message: '运营端请通过补正管理或运营助手处理补证单。' });
    }
    if (path === '/api/chat/supplier/translate' && method==='POST') {
      const {note} = await body();
      if (typeof note!=='string' || !note.trim() || note.length>500) throw new AuditError('bad_request','请先填写中文补拍要求。');
      return send(200,{note_en:await translateSupplier(cfg,note.trim()),note_source:note.trim()});
    }
    if (path === '/api/chat/supplier') {
      if (method === 'GET') return send(200,await this.store.supplierCases(owner));
      if (method === 'POST') {
        const args = await body();
        if (typeof args.request_id !== 'string' || !uuid.test(args.request_id)) throw new AuditError('bad_request','补证请求标识无效。');
        const session = args.conversation_id;
        const turn = args.turn_id;
        if (session!==undefined || turn!==undefined) {
          if (typeof session!=='string' || !uuid.test(session) || typeof turn!=='string' || !uuid.test(turn))
            throw new AuditError('bad_request','会话记录编号无效。');
          await this.store.checkReferenceTurn(owner,session,turn);
        }
        const created=await this.store.openSupplierCase(owner,args.request_id,await sources.brief(args, owner));
        if (typeof session==='string' && typeof turn==='string')
          await this.store.linkReference(owner,session,turn,'supplier_case','open_supplier_case',created.id);
        return send(201,created);
      }
    }
    const supplierDetail = /^\/api\/chat\/supplier\/([0-9a-f-]+)$/.exec(path);
    if (supplierDetail && uuid.test(supplierDetail[1]) && method === 'GET') {
      const row = await this.store.supplierCase(owner,supplierDetail[1]);
      const job = this.receiptJobs.get(row.id);
      const rechecking = row.recheck_pending || job?.owner===owner && job.revision===row.revision;
      return send(200,{...row,rechecking});
    }
    const supplier = /^\/api\/chat\/supplier\/([0-9a-f-]+)\/(receipt|review|recheck|sent|cancel)$/.exec(path);
    if (supplier && uuid.test(supplier[1]) && method === 'POST') {
      const revision = Number(address.searchParams.get('revision'));
      if (!Number.isSafeInteger(revision) || revision < 1) throw new AuditError('bad_request','请重新打开补证单。');
      if (supplier[2] === 'sent' || supplier[2] === 'cancel')
        return send(200,await this.store.changeSupplierCase(owner,supplier[1],revision,{action:supplier[2]}));
      if (supplier[2] === 'receipt') {
        const { files: [file] } = await receiveFiles(request,address.searchParams.get('name'),false);
        const pages = file.type==='application/pdf' ? await pdfPageCount(file.bytes).catch(()=>undefined) : undefined;
        const uploaded=await this.store.changeSupplierCase(owner,supplier[1],revision,{...file,pages});
        if (address.searchParams.get('recheck')!=='1' || !visualReceipt(uploaded) || file.type==='application/pdf') return send(200,uploaded);
        const current = await this.store.supplierCase(owner,uploaded.id);
        if (current.revision!==uploaded.revision || current.recheck_run_id) return send(200,current);
        const rechecking = await this.queueReceipt(sources,cfg,owner,current);
        return send(200,{...uploaded,rechecking,...(!rechecking && {recheck_error:'材料已保存。当前正在处理其他复核，可稍后点「用新图重新审单」。'})});
      }
      const args = await body();
      const row = await this.store.supplierCase(owner, supplier[1]);
      if (supplier[2] === 'recheck') {
        if (row.revision !== revision) throw new AuditError('revision_conflict', '补拍记录已更新，请刷新。');
        const page = args.page ?? row.recheck_page ?? undefined;
        if (page !== undefined && (!Number.isSafeInteger(page) || Number(page) < 1))
          throw new AuditError('bad_request', '请选择有效的回件页码。');
        if (address.searchParams.get('background') === '1') {
          if (row.state!=='review' || !visualReceipt(row)) throw new AuditError('bad_request','请先上传供应商的图片或 PDF。');
          if (!await this.queueReceipt(sources,cfg,owner,row,page as number | undefined))
            throw new AuditError('busy','当前正在处理其他复核，请稍后再试。');
          return send(202,{...row,rechecking:true});
        }
        if (this.receiptJobs.has(row.id) || row.recheck_pending) throw new AuditError('busy','这份回件正在复核。');
        const result = await this.recheckReceipt(sources,cfg,owner,row,page as number | undefined);
        return send(200, result);
      }
      if (typeof args.accept !== 'boolean' || typeof args.note !== 'string' || !args.note.trim() || args.note.trim().length > 500)
        throw new AuditError('bad_request','请填写 1 至 500 字的复核依据。');
      const note = args.note.trim();
      const noteEn = typeof args.note_en==='string' ? args.note_en.trim() : undefined;
      if (!args.accept && row.brief.language==='bilingual' && (!noteEn || noteEn.length>1200 || args.note_source!==note))
        throw new AuditError('bad_request','请为本次补拍说明生成对应英文。');
      if (row.revision !== revision) {
        const previous = await this.store.priorSupplierChange(owner,row.id,revision,{accept:args.accept,note,noteEn});
        if (previous) return send(200,previous);
        throw new AuditError('revision_conflict', '补拍记录已更新，请刷新。');
      }
      return send(200,await this.reviewReceipt(sources,owner,row,args.accept,note,args.run_id,undefined,noteEn));
    }
    if (path === '/api/chat/models' && method === 'GET') {
      const {choices,defaults} = modelOptions(cfg);
      const visible = ({id,modelId,label,role,provider,profile}:typeof choices[number]) => ({id,modelId,label,role,provider,profileId:profile?.id,kind:role==='vision'?'视觉':'文本'});
      return send(200,{configured:Boolean(cfg.model.key) || choices.length > 0,
        defaults:defaults.map(visible), models:choices.map(visible)});
    }
    if (path === '/api/chat' && method === 'GET') return send(200, await this.store.list(owner));
    if (path === '/api/chat' && method === 'POST') {
      const { mode, model } = options(await body(), cfg);
      return send(201, await this.store.create(owner, '新会话', mode, model));
    }
    const download = /^\/api\/chat\/files\/([0-9a-f-]+)$/.exec(path);
    if (download && uuid.test(download[1]) && method === 'GET') {
      const file = await this.store.file(owner, download[1]);
      const filename = encodeURIComponent(file.name).replace(/['()*]/g, (char) => '%' + char.charCodeAt(0).toString(16));
      const wantsPreview=address.searchParams.get('preview')==='1';
      if (wantsPreview && file.media_type==='application/pdf') {
        const page=Number(address.searchParams.get('page') ?? 1);
        if (!Number.isSafeInteger(page) || page<1 || page>2000) throw new AuditError('bad_request','请选择有效的回件页码。');
        const image=await renderChatPage(file.bytes,file.media_type,page);
        const bytes=Buffer.from(image.data,'base64');
        response.writeHead(200,{'content-type':image.mimeType,'content-length':bytes.length,
          'cache-control':'private, no-store','x-content-type-options':'nosniff'});
        return response.end(bytes);
      }
      const preview = wantsPreview && ['image/png','image/jpeg','image/webp','image/bmp'].includes(file.media_type);
      response.writeHead(200, { 'content-disposition': `${preview ? 'inline' : 'attachment'}; filename*=UTF-8''${filename}`,
        'content-type': preview ? file.media_type : 'application/octet-stream', 'content-length': file.size,
        'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
      return response.end(file.bytes);
    }
    const route = /^\/api\/chat\/([0-9a-f-]+)(?:\/(branch|send|steer|cancel|approval|upload|organize|stream))?$/.exec(path);
    if (!route || !uuid.test(route[1])) throw new AuditError('chat_missing', '找不到该会话入口。');
    const [, id, operation] = route;
    if (method === 'GET' && (!operation || operation === 'stream')) {
      let detail = await this.store.detail(owner, id);
      if (operation && !this.active.has(id) && detail.turns.some(turn => turn.state === 'running')) {
        // The turn may have committed while the snapshot was being read.
        detail = await this.store.detail(owner, id);
      }
      const active = this.active.get(id);
      const live = active?.owner === owner && detail.turns.some(turn => turn.id === active.turn.id && turn.state === 'running') ? active : undefined;
      const snapshot = { ...detail,
        turns: live ? detail.turns.map(turn => turn.id === live.turn.id ? live.turn : turn) : detail.turns,
        approvals: live ? approvalsFor(live) : [],
        ...(!live && { waiting_for_reconnect: detail.pending.length > 0 }),
      };
      if (!operation) return send(200, snapshot);
      if (response.destroyed) return;
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'private, no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      if (live) {
        live.subscribers.add(response);
        const heartbeat = setInterval(() => {
          if (response.writableLength > 256 * 1024) response.destroy();
          else if (!response.destroyed && !response.writableEnded) response.write(': keepalive\n\n');
        }, 15_000).unref();
        response.once('close', () => {
          clearInterval(heartbeat);
          live.subscribers.delete(response);
        });
      }
      writeChatEvent(response, 'snapshot', { ...snapshot, turn: live?.turn ?? snapshot.turns.at(-1), live: Boolean(live) });
      if (!live) response.end();
      return;
    }
    const active = this.active.get(id);
    if (!operation && method === 'PATCH') {
      const { title } = await body();
      if (typeof title !== 'string' || !title.trim() || title.length > 80) throw new AuditError('bad_request', '请输入 1 至 80 字的会话标题。');
      return send(200, await this.store.rename(owner, id, title.trim()));
    }
    if (!operation && method === 'DELETE') return send(200, await this.store.removeArchived(owner,id));
    if (operation === 'organize' && method === 'PATCH') {
      const { pinned, archived } = await body();
      if ((pinned === undefined && archived === undefined) || (pinned !== undefined && typeof pinned !== 'boolean')
          || (archived !== undefined && typeof archived !== 'boolean')) throw new AuditError('bad_request', '请选择有效的会话整理操作。');
      return send(200, await this.store.organize(owner, id, { pinned, archived }));
    }
    if (operation === 'upload' && method === 'POST') {
      await this.store.assertSession(owner, id);
      const { files, skipped } = await receiveFiles(request, address.searchParams.get('name'), true);
      const capacity = Number(address.searchParams.get('capacity') ?? 24);
      if (!Number.isInteger(capacity) || capacity < files.length || capacity > 24)
        throw new AuditError('bad_request', '本条消息剩余空间不足，请拆分材料包或分两条发送。');
      const saved = await this.store.uploadBatch(owner, id, files);
      return send(201, { ...saved[0], members: saved, skipped });
    }
    if (operation === 'branch' && method === 'POST') {
      const { through, before } = await body();
      if (through !== undefined && (typeof through !== 'string' || !uuid.test(through))) throw new AuditError('bad_request', '所选消息无效。');
      return send(201, await this.store.branch(owner, id, through, before === true));
    }
    if (operation==='steer' && method==='POST') {
      const {target,prompt,files,turn_id:key}=await body();
      if (!active || active.owner!==owner || target!==active.turn.id || !active.steer)
        throw new AuditError('chat_missing','这条回复已结束，请重新发送。');
      if (typeof key!=='string' || !uuid.test(key) || typeof prompt!=='string' || !Array.isArray(files)
        || !files.every(id=>typeof id==='string' && uuid.test(id)) || files.length>24
        || (!prompt.trim() && !files.length) || (active.turn.mode==='dialogue' && files.length))
        throw new AuditError('bad_request','请核对补充的消息和附件。');
      const updates=active.changes ??= new Map();
      if (!updates.has(key)) {
        if (updates.size>=12) throw new AuditError('chat_busy','请等待本次回复结束。');
        updates.set(key,active.steer(prompt.trim(),[...new Set<string>(files)]));
      }
      try { await updates.get(key); } catch (error) { updates.delete(key); throw error; }
      return send(202,active.turn);
    }
    if (operation === 'send' && method === 'POST') {
      const data = await body();
      const { prompt: text, files: ids, turn_id: turnId, replace_turn_id: replace } = data;
      if (typeof text !== 'string' || text.length > 12000 || typeof turnId !== 'string' || !uuid.test(turnId))
        throw new AuditError('bad_request', '消息内容无效。');
      const prompt = text.trim();
      let submission: ChatSubmission;
      if (replace !== undefined) {
        if (typeof replace !== 'string' || !uuid.test(replace) || replace === turnId)
          throw new AuditError('bad_request', '所选消息无效。');
        submission = { kind:'replace', target:replace, prompt };
      } else {
        const { mode, model } = options(data, cfg);
        if (!Array.isArray(ids) || ids.length > 24 || (!prompt && !ids.length) || !ids.every(file => typeof file === 'string' && uuid.test(file)))
          throw new AuditError('bad_request', '消息或附件数量无效。');
        if (mode === 'dialogue' && !prompt) throw new AuditError('bad_request', '「只讨论，不审单」需要一条文字消息。');
        submission = { kind:'append', prompt, mode, model, files:[...new Set<string>(ids)],
          product:typeof data.product === 'string' ? data.product : undefined };
      }
      if (submission.kind === 'append') configuredKey(resolveChatModel(cfg,submission.model).cfg);
      else if (!cfg.model.key && !modelOptions(cfg).choices.length)
        throw new AuditError('model_key_missing','请联系管理员配置模型。');
      if (this.active.size + this.preparing >= cfg.modelConcurrency) throw new AuditError('busy', 'Agent 正在处理其他会话，请稍后重试。');
      this.preparing += 1;
      const started = await (async () => {
        if (submission.kind === 'append' && submission.product) await sources.rule(submission.product,owner);
        return this.store.start(owner, id, turnId, submission, cfg.chatBudget.timeout + 60000);
      })().finally(() => { this.preparing -= 1; });
      if (started.prior) {
        const runtime = started.turn.mode === 'full' ? cfg : { ...cfg, modelTimeout: Math.max(cfg.modelTimeout, 180000) };
        const run: Active = { product:started.product, resume:started.resume, receiptIds:started.receiptIds, owner, displayName, id, turn: started.turn, abort: new AbortController(),
          pending: new Map(), grants: new Set(started.grants), subscribers: new Set(), operator: operatorTools };
        this.active.set(id, run);
        run.done = this.execute(runtime, run, started.prior, sources).catch(() => undefined);
      }
      return send(202, started.turn);
    }
    if ((operation === 'cancel' || operation === 'approval') && method === 'POST') {
      if ((!active || active.owner!==owner) && operation==='cancel') {
        const detail=await this.store.detail(owner,id);
        const orphan=detail.turns.findLast(turn=>turn.state==='running');
        if (orphan) {
          if (await this.store.cancelInterrupted(orphan.id)) return send(200,{accepted:true});
          throw new AuditError('revision_conflict','这条回复由另一个窗口处理，请在那里停止。');
        }
      }
      if (!active || active.owner !== owner) throw new AuditError('chat_missing', '此回复已结束。');
      if (operation === 'cancel') active.abort.abort();
      else {
        const decision = await body();
        const prompt = typeof decision.id === 'string' ? active.pending.get(decision.id) : undefined;
        if (!prompt || typeof decision.allow !== 'boolean') throw new AuditError('chat_missing', '该权限请求已失效。');
        if (decision.remember===true&&(!decision.allow||!prompt.rememberable))
          throw new AuditError('bad_request','本次操作只能逐次授权。');
        if(!await prompt.settle(decision.allow,decision.remember===true)) throw new AuditError('chat_missing','该权限请求已失效。');
      }
      return send(200, { accepted: true });
    }
    throw new AuditError('chat_missing', '找不到该会话入口。');
  }

  async close() {
    const running = [...this.active.values()];
    for (const run of running) run.abort.abort();
    await Promise.allSettled(running.map((run) => run.done));
    const reviews = [...this.receiptJobs.values()];
    for (const review of reviews) review.controller.abort();
    await Promise.allSettled(reviews.map(review=>review.done));
    await this.store.close();
  }
}
