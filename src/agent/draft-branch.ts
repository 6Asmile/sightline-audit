import {AuditError} from '../config.ts';
import {difference,impact,type Assessment} from './change-impact.ts';
import type {DependencyRecord} from './audit-dependencies.ts';
import type {Amendment,TaskContext} from './task-context.ts';
import {identity,taskContract,type TaskContract} from './task-contract.ts';

type Reason={question:string;effect:'evidence'|'applicability'|'conclusion'|'uncertain'|'background';refs:string[];gain:string};
export type Proposal={draft:string;issue:string;revision:number;patch:Amendment;earlier?:Amendment[];assessment:Assessment;
  blocking:boolean;reason?:Reason;last_error?:string};
type Emit=(kind:string,data:Record<string,unknown>)=>void;
type Constraints=TaskContract['user_constraints'];
const temporary=['goal','requested_scope','interpretations','withdraw_readings','hypotheses'] as const;
const stale=():never=>{throw new AuditError('revision_conflict','请检查最新用户要求与草稿依据。');};
export const reasonSchema={type:'object',additionalProperties:false,required:['question','refs','effect','gain'],
  properties:{question:{type:'string',minLength:1,maxLength:200},refs:{type:'array',items:{type:'string',maxLength:120},minItems:1,maxItems:16},
    effect:{type:'string',enum:['evidence','applicability','conclusion','uncertain','background']},
    gain:{type:'string',minLength:1,maxLength:200}},
  description:'追加核验可注明疑点、依据引用、可能影响与新信息。'};
// Draft-local observations and checks never acquire declaration authority.
export const draftFact=(draft:string,id:string)=>'F'+identity([draft,id]).slice(0,24);
export function draftReferences(task:TaskContext,issue:string,graph?:DependencyRecord){
  const draft=task.drafts.get(issue);
  return new Map((draft?.current===false?[]:graph?.nodes??[]).filter(n=>['observation','calculation','clause','claim'].includes(n.kind))
    .map(n=>[draftFact(String(draft?.id),n.id),n.id]));
}
export function reviewReason(task:TaskContext,issue:string,value:unknown,graph?:DependencyRecord){
  if(!value) return;
  const reason=value as Reason;
  const local=task.forIssue(issue);
  const references=draftReferences(task,issue,graph);
  local.resolveRefs(reason.refs.filter(r=>!references.has(r)),false,'investigate.refs');
  return {...reason,refs:reason.refs.map(r=>references.get(r)??r)};
}
export function proposalView(p?:Proposal) {
  if(!p) return;
  const a=p.assessment;
  return {draft:p.draft,issue:p.issue,impact:a.kind,blocked:p.blocking,changed:a.invalid.slice(0,10),
    unresolved:a.unresolved.slice(0,8),recheck:a.recheck.slice(0,8),valid:a.reusable.length,
    concern:p.reason?.question,last_error:p.last_error};
}
export function stageReview(task:TaskContext,issue:string,raw:Amendment&{investigate?:Reason;retain?:string},
  limits:Constraints,record:DependencyRecord|undefined,emit:Emit) {
  const old=task.explorations.get(issue),stable=task.drafts.get(issue);
  if(raw.retain) {
    if(!old||old.draft!==stable?.id||old.revision!==task.version||old.blocking||stable?.disputed||!raw.retain.trim()||
        temporary.some(k=>raw[k]!==undefined)||raw.investigate||raw.declarations||raw.remove||raw.retire_files) return stale();
    const keep=task.stage(raw,issue);
    keep.state.explorations.delete(issue);
    keep.apply();
    emit('exploration_abandoned',{issue,draft:old.draft,reason:raw.retain});
    emit('stable_draft_preserved',{issue,draft:old.draft});
    return;
  }
  const reason=reviewReason(task,issue,raw.investigate,record);
  const local=task.forIssue(issue);
  const objective=local.objective;
  if(stable&&record){
    raw={...raw};
    for(const field of ['goal','requested_scope'] as const){
      const submitted=raw[field];
      if(typeof submitted==='string'&&submitted.trim()===objective[field].trim()) delete raw[field];
    }
  }
  // Echoing an unchanged scope while updating progress is not a new hypothesis.
  // Never use an echo to discard an existing investigation.
  const exploring=!!reason||temporary.some(k=>{
    if(raw[k]===undefined) return false;
    if(!old&&(k==='goal'||k==='requested_scope')) return raw[k]!==objective[k];
    return true;
  });
  const previous=taskContract(local,issue,limits);
  const authoritative=!!(Object.keys(raw.declarations??{}).length||raw.retire_files?.length||raw.remove?.length||raw.review_date!==undefined||raw.use_default_date);
  if(!exploring||authoritative||!record||!stable||stable.current===false||task.committed.has(issue)){
    const pending=task.stage(raw,issue);
    const after=taskContract(pending.state,issue,limits);
    const changes=difference(previous,after);
    if(record&&Object.keys(changes).length) {
      const analysis=impact(record,changes);
      emit('change_detected',{issue,changes});
      emit('impact_assessed',{issue,kind:analysis.kind,invalid:analysis.invalid});
    }
    if(authoritative&&(changes.declaration||changes.source||changes.material)) pending.state.explorations.delete(issue);
    pending.apply();
    return;
  }
  // An unverified proposal is not the committed task. Store the patch, not a second set of
  // permissions, files, stable facts or database pointers. Revalidate it on every attempt.
  const base={...raw},patch:Amendment={};
  // Keep the original edits in order. A later clarification may replace one
  // grounded interpretation while leaving the other pending ones intact.
  const earlier=old?[...old.earlier??[],old.patch].filter(row=>Object.keys(row).length):[];
  for(const k of temporary) if(raw[k]!==undefined){
    Object.assign(patch,{[k]:raw[k]});
    delete base[k];
  }
  if(old&&old.revision===task.version&&old.draft===stable.id&&identity(old.patch)===identity(patch)&&
     (!reason||identity(reason)===identity(old.reason))){
    // Keep a true pending concern without appending identical amendments.
    const pending=task.stage(base,issue);
    pending.apply();
    return task.explorations.get(issue);
  }
  // A second edit can repeat a withdrawal already applied inside this very
  // branch. Validate against the original, never resurrect a retired reading.
  if(patch.withdraw_readings?.length&&earlier.length&&old?.revision===task.version&&old.draft===stable.id) {
    const staged=task.stage({},issue,earlier).state;
    patch.withdraw_readings=patch.withdraw_readings.filter(ref=>
      !local.readings.some(r=>r.ref===ref)||staged.readings.some(r=>r.ref===ref));
  }
  const proposal=task.stage({...base,...patch},issue,earlier).state;
  const changes=difference(previous,taskContract(proposal,issue,limits));
  const conflicts=proposal.hypotheses.filter(h=>h.status==='conflict').flatMap(h=>h.refs.length?h.refs:['unresolved']);
  // Re-explaining the same interpretation changes no source or dependency.
  if(!old&&!reason&&!conflicts.length&&!Object.keys(changes).length) {
    task.stage(base,issue).apply();
    return;
  }
  const assessment=impact(record,changes,conflicts);
  const critical=reason&&['evidence','applicability','conclusion'].includes(reason.effect)&&
    reason.refs.some(r=>record.nodes.some(n=>n.id===r));
  const blocking=!!(old?.blocking||conflicts.length||assessment.decisive||critical);
  const pending=task.stage(base,issue);
  const next={draft:String(stable.id),issue,revision:task.version,patch,earlier,assessment,blocking,reason:reason??old?.reason};
  pending.state.explorations.set(issue,next);
  pending.apply();
  emit('change_detected',{issue,changes});
  emit('impact_assessed',{...proposalView(next),decisive:assessment.decisive});
  emit('exploration_started',{issue,draft:next.draft,reason});
  return next;
}

export function stageRevision(task:TaskContext,issue:string,delta:Amendment) {
  const next=task.explorations.get(issue);
  if(next&&(next.revision!==task.version||next.draft!==task.drafts.get(issue)?.id)) return stale();
  const pending=task.stage(delta,issue,next?[...next.earlier??[],next.patch]:[]);
  pending.state.explorations.delete(issue);
  return pending;
}
// A new model summary is not a new input. Permit a fresh run for changed
// sources, selection, grounded interpretations, or a requested local recheck.
export function narrationOnly(before:import('./chat-audit.ts').DraftInput,after:import('./chat-audit.ts').DraftInput) {
  if(!before.handoff||!after.handoff||after.verify) return false;
  const key=(input:typeof before)=>{
    const h=input.handoff!;
    const target='files' in input.target?{...input.target,files:input.target.files.map(identity).sort()}:input.target;
    return identity([target,input.promptDigest,input.date,input.metadata,input.scope,input.retryOf,h.constraints,h.revision,
      h.declarations.map(f=>f.ref).sort(),h.observations.map(o=>o.observation).sort(),h.retired,
      h.interpretations.map(r=>identity([r.key,r.meaning,r.file,r.page,r.role,r.spans,r.observed_text,r.observation_refs,r.related_files,r.uncertain])).sort()]);
  };
  return key(before)===key(after);
}
export function branchBlockers(task:TaskContext,issue:string,local=task.forIssue(issue)) {
  const pending=task.explorations.get(issue);
  return [
    ...(task.drafts.get(issue)?.disputed?['disputed']:[]),
    ...(pending?[pending.blocking?'evidence_conflict':'review_open']:[]),
    ...(local.hypotheses.some(h=>h.status==='conflict')?['conflict']:[]),
  ];
}
export function branchReady(task:TaskContext,issue:string) {
  return !branchBlockers(task,issue).length;
}
