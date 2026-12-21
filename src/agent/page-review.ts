import {AuditError} from '../config.ts';
import {sha256} from '../protocol.ts';
import {confirmPageEvidence} from '../audit-grounding.ts';
import type {AuditEvidenceRegistry} from '../audit-evidence-registry.ts';
import type {ReactToolDependencies,ReactToolState} from '../react-tools.ts';
import type {ToolArgs,ToolResult} from '../react-tool-registry.ts';
import type {RunEvent} from '../runtime.ts';
import type {VerdictRepair} from './verdict-repair.ts';
import {localClaimView,type VerifiedClaim} from './evidence-scope.ts';
import type {incrementalVerification} from './incremental-verification.ts';
import {diagnostic,supportIdentity,diagnosticFailure,type Diagnostic,type EvidenceVerificationResult} from './evidence-diagnostics.ts';
import {finishCapacity} from './action-cost.ts';
import {currentBudget} from './budget.ts';

type Row=ReturnType<AuditEvidenceRegistry['resolve']>;
type Reuse=ReturnType<typeof incrementalVerification>;

// Each independent page reviewer receives only the raw page, a statement,
// its location and the required coverage. No verdicts or cross-page judgments.
export async function reviewPages(deps:ReactToolDependencies,state:ReactToolState,repair:VerdictRepair,reuse:Reuse,
  pages:Map<string,Row[]>,verified:VerifiedClaim[],cited:Set<string>,args:ToolArgs,signal:AbortSignal):Promise<ToolResult|undefined>{
  const all:EvidenceVerificationResult[]=[];
  const event=(type:RunEvent['type'],output:unknown,ok?:boolean)=>deps.onEvent?.({time:new Date().toISOString(),type,
    tool:'submit_verdict',subagent:'audit_react',ok,output});
  let failure:string|undefined;
  const jobs:{run:()=>Promise<void>;fail:(code:string)=>void}[]=[];
  const budget=currentBudget();
  let retainedBytes=0;
  for(const rows of pages.values()){
    signal.throwIfAborted();
    const unique=[...new Map(rows.map(r=>[r.source.id,r])).values()];
    const first=unique[0].source;
    const material=deps.task.materials.find(m=>m.material_id===first.material_id&&m.page_index===first.page_index);
    if(!material) throw new AuditError('evidence_invalid','请核对材料与页码。');
    // Keep the original relationship for trace, repair and persisted dependency
    // digests. Only this page's proposition goes to the verifier and its cache.
    const views=new Map(unique.map(({source})=>{
      const original=localClaimView(source,verified);
      const scopes=original.scopes.map(s=>s.comparison_extent
        ? {kind:'observed' as const,extent:'page' as const,subject:source.fact,bbox:s.bbox}:s);
      return [source.id,{original,local:{...original,scopes}}];
    }));
    const view=(r:Row)=>views.get(r.source.id)!.original;
    const local=(r:Row)=>views.get(r.source.id)!.local;
    const pending: {row:Row;key:string;token:string}[]=[];
    const record=(item:EvidenceVerificationResult)=>{
      all.push(item);
      if(item.supported!==null) state.grounding.push({source_id:item.source_id,supported:item.supported});
      event('evidence_diagnosed',item,item.supported??undefined);
    };
    if(failure){
      for(const r of unique) record(diagnostic(r.source,view(r),null,{code:'verification_incomplete'}));
      continue;
    }
    try {
      let image:Awaited<ReturnType<typeof deps.image>>|undefined=await deps.image(material);
      signal.throwIfAborted();
      const imageHash=sha256(image.data);
      for(const row of unique){
        const s=row.source;
        const clauses=rows.filter(r=>r.source.id===s.id).map(r=>r.evidence.rule_quote??'').sort();
        const key=reuse.store.identity('support',[reuse.scope,imageHash,image.mimeType,reuse.source(s),local(row),clauses]);
        const hit=reuse.store.get<Diagnostic>(key,'support',reuse.refreshSupport(key,s));
        if(hit) {
          record(diagnostic(s,view(row),true,hit,true));
          if(!deps.materialCache) event('verification_reused',{layer:'support',source_id:s.id,digest:key},true);
          continue;
        }
        try {
          const token=repair.checkable(s,verified,sha256(imageHash+'|'+(deps.handoff?.issue.id??'')));
          pending.push({row,key,token});
        } catch(error) {
          if(!(error instanceof AuditError)||error.code!=='evidence_not_supported') throw error;
          // This was a refusal to repeat a completed check, not another
          // negative observation. Preserve the previous dispute and its count.
          record({...diagnostic(s,view(row),null,{code:'verification_incomplete',uncertain:error.message}),
            blocked:'repeat_limit',action:'inspect_source',needs_observation:true});
        }
      }
      if(!pending.length) continue;
      // Avoid holding an entire long document in memory while planning a batch.
      const mime=image.mimeType;
      if(retainedBytes+image.data.length>12*1024*1024) image=undefined;
      else retainedBytes+=image.data.length;
      jobs.push({fail:code=>{
        for(const {row} of pending) record(diagnostic(row.source,view(row),null,{code:code==='verification_incomplete'?code:diagnosticFailure(code)}));
      },run:async()=>{
        if(!image){
          image=await deps.image(material);
          signal.throwIfAborted();
          if(image.mimeType!==mime||sha256(image.data)!==imageHash) throw new AuditError('material_changed','原始材料已更新。');
        }
        let details:Diagnostic[]=[];
        const results=await (deps.confirm??confirmPageEvidence)(deps.cfg,image,pending.map(({row})=>row.evidence),
          signal,deps.onEvent,true,pending.map(({row})=>local(row)),items=>{details=items;});
        image=undefined;
        signal.throwIfAborted();
        if(results.length!==pending.length||results.some(v=>typeof v!=='boolean'))
          throw new AuditError('evidence_invalid','请核对原图复核返回的条目。');
        results.forEach((supported,i)=>{
          const {row,token,key}=pending[i],s=row.source;
          repair.reviewed(token,s.id,supported,args,cited);
          if(supported) reuse.store.put(key,details[i]??{});
          else event('evidence_disputed',{source_id:s.id,code:details[i]?.code??'unknown',page:s.page_index,
            digest:supportIdentity(s,view(row))},false);
          record(diagnostic(s,view(row),supported,details[i]));
        });
      }});
    } catch(error) {
      if(signal.aborted) throw error;
      failure=error instanceof AuditError?error.code:'verification_failed';
      for(const r of unique) if(!all.some(d=>d.source_id===r.source.id))
        record(diagnostic(r.source,view(r),null,{code:diagnosticFailure(failure)}));
    }
  }
  // Only misses need a model request. No paid partial pass if the entire
  // selection cannot fit. Protect subsequent groups against transport retries.
  for(const [i,job] of jobs.entries()){
    signal.throwIfAborted();
    const remaining=jobs.length-i;
    if(!failure&&budget&&finishCapacity(budget.snapshot(),remaining,0).shortfall) failure='agent_request_budget';
    if(failure){job.fail('verification_incomplete');continue;}
    const release=budget?.meter.protect(budget.meter.retained+remaining-1);
    try {await job.run();}
    catch(error){
      if(signal.aborted) throw error;
      failure=error instanceof AuditError?error.code:'verification_failed';
      job.fail(failure);
    } finally {release?.();}
  }
  repair.diagnose(all);
  const issues=all.filter(r=>r.supported!==true);
  if(!issues.length) return;
  const blocked=issues.some(r=>r.blocked==='repeat_limit');
  return {ok:false,error_code:failure??'evidence_not_supported',
    message:failure?.startsWith('agent_')?'本次核验已中断，仍有原图未经确认。':failure?'部分原图尚未核验，请核对服务状态。':blocked?'相同观察已被两次否定，本次未重复核验。请补查新依据或修订原陈述。':
      '原图与陈述存在分歧，请核对位置、内容与范围。',
    diagnostics:issues,verified:all.filter(i=>i.supported).map(i=>i.source_id)};
}
