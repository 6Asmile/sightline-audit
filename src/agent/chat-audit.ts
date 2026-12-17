import {incompleteReview,type IncompleteReview} from './specialist-summary.ts';
import {decisionText} from './decision-trace.ts';
import {protectReview} from './budget-policy.ts';
import {refreshScope} from './incremental-verification.ts';
import {AuditDependencyGraph,buildDependencies,pageRef} from './audit-dependencies.ts';
import {invalid,problem,ValidationError} from './tool-problems.ts';
import {availability,versionWindow,type VersionWindow} from './rule-versions.ts';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {auditUnit} from '../audit.ts';
import {AuditError, type Config} from '../config.ts';
import {type Material, type Task, sha256} from '../protocol.ts';
import {searchRules} from '../rule-directory.ts';
import {materialRevision,validateMaterialDeclarations,type Selection} from '../chat-materials.ts';
import type {PgRuns, SavedAuditTask} from '../store.ts';
import type {loadArtifacts} from '../artifacts.ts';
import type {RunEvent} from '../runtime.ts';
import type {ImageContent} from '@earendil-works/pi-ai';
import {assertActionBudget} from './budget.ts';
import type {AuditDraft, AuditScope} from './audit-draft.ts';
import type {MaterialCache} from './material-cache.ts';
import {forSpecialist,handoffKey,recordedFacts,type TaskHandoff,type AuditHandoff} from './audit-handoff.ts';
import {validateSupplement} from './draft-supplement.ts';
import {buildReview,measures,carryForward,checkProgress,revisionDigest} from './draft-review.ts';

type Snapshot=ReturnType<typeof loadArtifacts>;
export type DraftInput = {
  handoff?:TaskHandoff;
  promptDigest?:string;
  verify?:{parent:string;refs:string[]};
  scope:AuditScope; context:string; date?:string; metadata:Task['metadata']; retryOf?:string;
  target:{unit:string}|{rule:string;version:string;artifact:string;ref:string;files:Selection[]};
};
type Dependencies = {
  enabled:(owner:string)=>Promise<boolean>;
  store:PgRuns; active:()=>Promise<Snapshot|undefined|null>;
  catalog:(owner:string,unit:string)=>Promise<Pick<SavedAuditTask,'task'|'visual'|'product'|'material_revision'>>;
  materials:(owner:string,selections:Selection[])=>Promise<Material[]>;
  image:(owner:string,m:Material)=>Promise<ImageContent>;
  progress:(id:string,event:RunEvent)=>void;
};
export function mergeDeclarations(base:Task['metadata'],patch:Task['metadata']):Task['metadata'] {
  const copy=structuredClone(base);
  for(const [key,value] of Object.entries(patch)){
    if(Object.hasOwn(Object.prototype,key)||key==='prototype') throw new AuditError('task_fact_invalid','申报字段无效。');
    const old=copy[key];
    copy[key]=value&&typeof value==='object'&&!Array.isArray(value)&&old&&typeof old==='object'&&!Array.isArray(old)
      ?mergeDeclarations(old as Task['metadata'],value as Task['metadata']):structuredClone(value);
  }
  return copy;
}
function stale():never {throw new AuditError('revision_conflict','规则、材料或申报已更新，请核对后再提交。');}

export function chatAudits(deps:Dependencies) {
  const {store}=deps;
  // A cache belongs to exactly one live turn. Do not carry a blocked attempt
  // across users, turns, changed evidence or a genuinely different selection.
  type Stop={description:string;summary:IncompleteReview};
  const paused=new WeakMap<MaterialCache,Map<string,Stop>>();
  const stopped=(stop:Stop)=>new ValidationError('本次核验仍有未解决的问题，请核对已取得的依据。',[
    {...problem('specialist_stalled',stop.description),specialist:stop.summary},
  ],'agent_no_progress');
  async function resolve(input:DraftInput,id:string,signal?:AbortSignal,cache?:MaterialCache) {
    const {target,scope:{owner}}=input;
    if(!await deps.enabled(owner)) throw new AuditError('access_denied','当前账号已停用。');
    const snapshot=await deps.active();
    if(!snapshot) throw new AuditError('rule_missing','请先发布审核规则。');
    let task:Task;
    let product:string|undefined,material_revision:string|null|undefined,visual:boolean|undefined=true;
    if('unit' in target){
      const base=await deps.catalog(owner,target.unit);
      ({product,material_revision,visual}=base);
      if(input.date&&base.task.review_date&&input.date!==base.task.review_date)
        return invalid('date_role_conflict','指定日期与所选商品记录不同，请先核对商品审核日期。','review_date');
      task={...base.task,metadata:mergeDeclarations(base.task.metadata,input.metadata),...(product&&{audit_unit_id:'chat-'+id}),review_date:input.date??base.task.review_date};
    } else {
      if(input.handoff&&input.handoff.effective_date!==input.date)
        throw new AuditError('handoff_inconsistent','审核日期与当前任务不一致。');
      const hit=searchRules(snapshot,target.rule+'@'+target.version,{full:true,review_date:input.date})
        .find(row=>row.ref===target.ref&&row.artifact===target.artifact&&row.rule===target.rule&&row.version===target.version);
      if(!hit||!input.date) stale();
      const materials=await deps.materials(owner,target.files);
      task={audit_unit_id:'chat-'+id,sample_id:id,rule_id:target.rule,rule_version:target.version,
        review_date:input.date,metadata:input.metadata,materials};
    }
    validateMaterialDeclarations(task.metadata,task.materials);
    const {entry,policy}=snapshot.resolve(task.rule_id,task.rule_version);
    const effective:typeof policy.rule & VersionWindow=policy.rule;
    if(availability(versionWindow(effective),task.review_date)==='outside')
      throw new AuditError('rule_version_inactive','该版本在本次审核日期不可用，请核对适用版本。');
    const pages=new Map<string,ImageContent>();
    const hashes=[];
    for(const m of task.materials) {
      signal?.throwIfAborted();
      const revision=materialRevision(m);
      const load=()=>deps.image(owner,m);
      const image=cache&&revision?await cache.render(m.material_id,revision,m.media_type,m.page_index,load):await load();
      hashes.push([m.material_id,m.page_index,m.role,revision,sha256(image.data)]);
      pages.set(JSON.stringify([m.material_id,m.page_index]),image);
    }
    // Only the order of selected files is immaterial. Metadata lists retain their order.
    const ordered=<T>(rows:T[])=>rows.slice().sort((a,b)=>revisionDigest(a).localeCompare(revisionDigest(b)));
    const identity='files' in target?{...target,files:ordered(target.files)}:target;
    const contextDigest=revisionDigest([input.context,identity,input.retryOf,
      {...task,audit_unit_id:undefined,sample_id:undefined,materials:ordered(task.materials)},
      ordered(hashes),entry.sha256,material_revision,handoffKey(input.handoff,task.materials)]);
    signal?.throwIfAborted();
    const saved:SavedAuditTask={task,product,artifact:entry.artifact_version,visual,material_revision,contextDigest,requestHash:input.promptDigest,retry_of:input.retryOf};
    const retryKey=revisionDigest([input.scope,input.handoff?.requests,identity,entry.sha256,task.metadata,
      task.review_date,ordered(hashes),material_revision,handoffKey(input.handoff,task.materials)]);
    const pageHashes=new Map(hashes.map(([m,p,,,digest])=>[pageRef(String(m),Number(p)),String(digest)]));
    const dependencies=(handoff:AuditHandoff,result:AuditDraft['result'],previous?:string)=>
      buildDependencies(revisionDigest([input.scope,saved.contextDigest]),task,handoff,result,
        [policy.rule.rule_text,policy.general,policy.supplement],pageHashes,previous);
    return {saved,snapshot,pages,retryKey,dependencies};
  }
  async function validateRule(draft:AuditDraft,target:DraftInput['target']) {
    const active=await deps.active();
    const {task}=draft.saved;
    const current=active?.resolve(task.rule_id,task.rule_version);
    if(!current||current.entry.artifact_version!==draft.saved.artifact||current.entry.sha256!==draft.result.trace.artifact_sha256) stale();
    if('ref' in target&&!searchRules(active!,target.rule+'@'+target.version,{full:true}).some(r=>r.ref===target.ref)) stale();
    const {rule,general,supplement}=current.policy;
    for(const e of draft.result.prediction.evidence) {
      if(!e.rule_quote||![rule.rule_text,general,supplement].some(doc=>doc.includes(e.rule_quote!)))
        throw new AuditError('evidence_invalid','引用内容与生效规则不一致，请核对原文。');
    }
  }
  async function current(input:DraftInput,id:string,signal?:AbortSignal) {
    const draft=await store.auditDraft(input.scope);
    if(!draft||draft.id!==id||draft.committed) stale();
    const current=await resolve(input,id,signal);
    if(current.saved.contextDigest!==draft.saved.contextDigest||current.saved.requestHash!==draft.saved.requestHash||
       !isDeepStrictEqual(JSON.parse(JSON.stringify(current.saved.task)),draft.saved.task)) stale();
    const graph=draft.saved.review?.dependencies;
    if(graph) {
      if(!input.handoff) return stale();
      const h=forSpecialist(input.handoff,current.saved.task,'unit' in input.target);
      const review=draft.saved.review!;
      if(review.measurements&&!isDeepStrictEqual(review.measurements,
        JSON.parse(JSON.stringify(measures(h))))) stale();
      const rebuilt=current.dependencies(h,draft.result,review.previous?.id);
      AuditDependencyGraph.read(graph,rebuilt.scope);
      if(rebuilt.digest!==graph.digest) stale();
    }
    await validateRule(draft,input.target);
    return draft;
  }
  return {
    current,
    async retain(before:DraftInput,next:DraftInput,id:string,reason:string,valid:()=>boolean,signal?:AbortSignal) {
      const priorPrompt=validateSupplement(before,next);
      if(!valid()||!reason.trim()||reason.length>240) return stale();
      const original=await current(before,id,signal);
      const old=original.saved,prior=old.review?.dependencies;
      if(!prior||!old.contextDigest||!old.requestHash||!old.review||!next.handoff||!next.promptDigest||original.result.trace.fallback_used)
        return stale();
      const {saved,dependencies}=await resolve(next,id,signal);
      if(!valid()||!isDeepStrictEqual(JSON.parse(JSON.stringify(saved.task)),old.task)||
        saved.artifact!==old.artifact||saved.material_revision!==old.material_revision) return stale();
      const h=forSpecialist(next.handoff,saved.task,'unit' in next.target);
      const graph=dependencies(h,original.result,old.review.previous?.id);
      const anchors=(g:typeof graph)=>g.nodes.filter(n=>n.kind==='page'||n.kind==='material'||n.kind==='rule');
      if(!isDeepStrictEqual(anchors(prior),anchors(graph))) return stale();
      const retained=[...old.retained??[],{from:old.requestHash,to:next.promptDigest,
        parent_graph:prior.digest,parent_context:old.contextDigest,message:h.request_refs.at(-1)!,messages:h.request_refs.slice(before.handoff!.revision),reason:decisionText(reason)}];
      return store.rebindAuditDraft(next.scope,original,priorPrompt,
        {requestHash:saved.requestHash,contextDigest:saved.contextDigest,review:{...old.review,measurements:measures(h),dependencies:graph},retained},
        async locked=>{
          await validateRule(locked,next.target);
          if(!await deps.enabled(next.scope.owner)||!valid()) stale();
        },signal);
    },
    async prepare(cfg:Config,input:DraftInput,cache:MaterialCache,progress:(e:RunEvent)=>void,signal?:AbortSignal,
      lifecycle?:(phase:'validated'|'specialist_started'|'specialist_returned'|'budget_reserved'|'budget_released'|'action_cost_estimated'|'action_budget_rejected'|'before_publish',detail:Record<string,unknown>)=>void) {
      const {scope}=input;
      const previous=await store.auditDraft(scope);
      if(previous?.committed) throw new AuditError('already_committed','此事项已提交，请查看正式记录。');
      const id=previous?.id??randomUUID();
      const {saved,snapshot,pages,retryKey,dependencies}=await resolve(input,id,signal,cache);
      const {task}=saved;
      const handoff=input.handoff&&forSpecialist(input.handoff,task,'unit' in input.target);
      if(handoff) handoff.prior=carryForward(previous,handoff);
      lifecycle?.('validated',{date:task.review_date,date_source:handoff?.date_source,
        rule:task.rule_id,version:task.rule_version,artifact:saved.artifact,materials:handoff?.materials,
        fields:Object.keys(task.metadata),revision:handoff?.revision,context:saved.contextDigest,
        observations:handoff?.observations.map(o=>o.observation),interpretations:handoff?.interpretations.map(r=>r.ref),
        source_refs:handoff?.source_refs,received:recordedFacts(handoff,task),reuse:!input.verify&&previous?.saved.contextDigest===saved.contextDigest});
      if(!input.verify&&previous&&previous.saved.contextDigest===saved.contextDigest) return previous;
      if(input.verify&&input.verify.parent!==previous?.id) stale();
      const refresh=refreshScope(previous,input.verify?.refs);
      if(refresh&&handoff){
        const required=new Set(refresh.pages);
        const pagesToCheck=task.materials.filter(m=>required.delete(pageRef(m.material_id,m.page_index)));
        if(required.size||!previous||previous.result.trace.artifact_sha256!==snapshot.resolve(task.rule_id,task.rule_version).entry.sha256)
          return stale();
        handoff.recheck={pages:pagesToCheck.map(m=>[m.material_id,m.page_index]),operations:refresh.checks,regions:refresh.regions};
      }
      checkProgress(previous,saved.contextDigest);
      const priorStop=paused.get(cache)?.get(retryKey);
      if(priorStop) throw stopped(priorStop);
      const traceId=previous ? randomUUID() : id;
      if(traceId!==id&&saved.task.audit_unit_id==='chat-'+id) {
        saved.task.audit_unit_id='chat-'+traceId;
        if(saved.task.sample_id===id) saved.task.sample_id=traceId;
      }
      signal?.throwIfAborted();
      // Seeing a page in a previous draft is not a cache hit. Project only
      // usable entries for this turn, provider and exact version of the page.
      const cached=task.materials.filter(m=>{
        if(refresh?.pages.includes(pageRef(m.material_id,m.page_index))) return false;
        const image=pages.get(JSON.stringify([m.material_id,m.page_index]));
        return image&&cache.has(cache.key(cfg,image,m.page_index,'ocr',m.material_id));
      }).length;
      const uncovered=task.materials.length-cached;
      const work={pages:task.materials.length,uncovered,cached,
        review:(saved.visual??true)?Math.max(1,uncovered):0,stable:!!previous,repair:!!handoff?.prior?.questions.length,
        approval:handoff?.constraints.confirm};
      const result=await protectReview(previous?'incremental':'audit',work,
        (phase,detail)=>lifecycle?.(phase,{traceId,...detail}),async()=>{
        lifecycle?.('specialist_started',{traceId,revision:handoff?.revision,parent:previous?.id});
        return auditUnit(cfg,task,saved.visual??true,'',snapshot,signal,{
        traceId,image:async m=>pages.get(JSON.stringify([m.material_id,m.page_index]))??stale(),
        react:{handoff,refresh,materialCache:cache,memoryScope:{mode:'workbench',tenant:scope.owner,session_id:scope.turn,
          rule_id:task.rule_id,rule_version:task.rule_version}},
        onEvent:event=>{deps.progress(traceId,event);progress(event);},
        });
      });
      signal?.throwIfAborted();
      lifecycle?.('specialist_returned',{traceId,revision:handoff?.revision,execution:result.prediction.execution_status,
        ...(result.prediction.error_code&&{code:result.prediction.error_code})});
      if(result.prediction.error_code==='agent_no_progress') {
        const cause=result.trace.events.findLast(e=>e.type==='loop_guard_triggered'&&e.code==='agent_no_progress');
        const detail='specialist.'+(cause?.tool??'review')+'.'+String((cause?.output as {code?:string})?.code??'unresolved');
        const stops=paused.get(cache)??new Map<string,Stop>();
        const report={description:detail,summary:incompleteReview(result)};
        stops.set(retryKey,report);
        paused.set(cache,stops);
        throw stopped(report);
      }
      if(handoff) {
        saved.review=buildReview(handoff,task,snapshot.resolve(task.rule_id,task.rule_version).policy.rule.title,result,previous);
        if(result.prediction.execution_status==='completed') saved.review.dependencies=dependencies(handoff,result,previous?.id);
      }
      lifecycle?.('before_publish',{traceId});
      return store.saveAuditDraft(scope,saved,result,previous?.id,signal);
    },
    list:(scope:AuditScope)=>store.auditDrafts(scope.owner,scope.conversation,scope.turn),
    revision:(scope:AuditScope,n:number)=>store.auditDraft(scope,n),
    async commit(input:DraftInput,id:string,authorize:()=>boolean,signal?:AbortSignal,remainingIssues?:readonly string[]) {
      const {scope}=input;
      const draft=await store.auditDraft(scope);
      if(!draft||draft.id!==id||!authorize()) stale();
      if(!draft.committed){
        assertActionBudget('commit');
        const verified=await current(input,id,signal);
        await store.commitAuditDraft({...scope,remainingIssues},id,async locked=>{
          await validateRule(locked,input.target);
          if(!await deps.enabled(scope.owner)||!authorize()||locked.saved.contextDigest!==verified.saved.contextDigest) stale();
        },signal);
      }
      const row=await store.get(id,scope.owner);
      if(!row?.prediction) throw new AuditError('run_missing','请重新查看这次提交的记录。');
      return row;
    }
  };
}
