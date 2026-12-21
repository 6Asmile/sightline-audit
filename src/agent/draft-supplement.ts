import {AuditError} from '../config.ts';
import {sha256} from '../protocol.ts';
import {captureHandoff,type TaskHandoff} from './audit-handoff.ts';
import {strictOutput} from './output-contract.ts';
import {problem,ValidationError} from './tool-problems.ts';
import {competingMeasures,declarationConflicts} from './declaration-conflicts.ts';
import {branchReady} from './draft-branch.ts';
import {identity} from './task-contract.ts';
import type {DraftInput} from './chat-audit.ts';
import type {TaskContext} from './task-context.ts';

// Compare the same JSON projection on both sides of a checkpoint. Optional
// keys disappear on persistence, while null remains an explicit value.
const wireIdentity=(value:unknown)=>identity(JSON.parse(JSON.stringify(value)));
type Limits=TaskHandoff['constraints'];
type Note=Record<string,unknown>;
export type PendingSupplement={
  input:DraftInput;summary:Note;selection?:Note;issue:string;id:string;
};
const reject=():never=>{throw new AuditError('revision_conflict','资料或要求有变化，请核对当前事项后再决定是否保留。');};

// A turn may change while a tool is running. A pending reference is a way to
// inspect and reassess the previous result, never an authorization to write.
export function pendingSupplement(task:TaskContext,issue:string,input:DraftInput){
  const t=task.forIssue(issue),summary=task.drafts.get(issue);
  if(!input.handoff||!summary||summary.current===false||!branchReady(task,issue)||task.committed.has(issue)||
    strictOutput(task.outputs.get(issue))||!['preview','audit'].includes(t.intent??'')||t.gap||t.clarification||
    t.unresolved.length||t.hypotheses.length||input.context!==t.fingerprint()) return;
  return {input,issue,id:String(summary.id),summary:structuredClone(summary),selection:structuredClone(task.selections.get(issue))};
}

export function canReviewSupplement(task:TaskContext,candidate:PendingSupplement,limits:Limits) {
  const {issue,id,input}=candidate,prev=input.handoff;
  if(!prev||prev.revision>=task.version||prev.requests.length!==prev.revision||
     identity(task.messages.slice(0,prev.revision))!==identity(prev.requests)||
     identity(task.requestRefs.slice(0,prev.revision))!==identity(prev.request_refs)||task.drafts.get(issue)?.id!==id||task.committed.has(issue)||
     !branchReady(task,issue)||limits.noFiles||limits.noTrial||
     (prev.intent!=='preview'&&(limits.noChanges||limits.previewOnly))||
     wireIdentity(prev.constraints)!==wireIdentity(limits)||strictOutput(task.outputs.get(issue))) return false;
  const local=task.forIssue(issue),now=local.snapshot();
  return !declarationConflicts(local).length&&!competingMeasures(local,prev.revision).length&&
    !!now.review_date&&now.review_date===prev.effective_date&&(!local.intent||local.intent===prev.intent)&&
    !local.gap&&!local.clarification&&!local.hypotheses.length&&!local.unresolved.length&&
    wireIdentity([local.metadata,now.attachments,now.retired_files])===wireIdentity([input.metadata,prev.available,prev.retired])&&
    identity(now.declarations.map(f=>f.ref))===identity(prev.declarations.map(f=>f.ref))&&
    identity(now.interpretations.map(r=>r.ref))===identity(prev.interpretations.map(r=>r.ref))&&
    local.objective.goal===prev.goal&&local.objective.requested_scope===prev.requested_scope&&
    prev.observations.every(o=>identity(task.observations.get(String(o.observation))??null)===identity(o));
}

// This locator is a checksum of the outstanding review, never a permission.
// Recompute it from authoritative state on every request, including retries.
export function reviewWindow(task:TaskContext,candidate:PendingSupplement){
  const {issue,id,input,summary}=candidate;
  const checked_revision=input.handoff!.revision;
  const pending_messages=task.requestRefs.slice(checked_revision);
  const review_ref='S'+identity([task.turn,issue,id,summary.revision,input.context,task.version,
    pending_messages,task.messages.slice(checked_revision)]).slice(0,24);
  return {review_ref,checked_revision,pending_messages,supplement:task.messageRef};
}

export function stageSupplement(task:TaskContext,candidate:PendingSupplement,limits:Limits,prompt:string,
  reason:unknown,reviewRef:unknown) {
  if(!canReviewSupplement(task,candidate,limits)||typeof reason!=='string'||!reason.trim()||reason.length>240)
    return reject();
  const {issue,id,input,selection,summary}=candidate,prev=input.handoff!;
  const {review_ref,pending_messages:outstanding}=reviewWindow(task,candidate);
  if(reviewRef!==review_ref) throw new ValidationError('补充范围与当前草稿不符，请重看待核内容。',[
    problem('supplement_reference','review_ref',undefined,[review_ref,...outstanding])],'revision_conflict');
  const ref=task.messageRef;
  const staged=task.stage({intent:prev.intent},issue);
  if(selection) staged.state.selections.set(issue,structuredClone(selection));
  const h=captureHandoff(staged.state,issue,prev.selection,limits);
  // Keep the exact observations used by the draft. A newly opened view is
  // not evidence for that earlier execution.
  h.observations=structuredClone(prev.observations);
  const next:DraftInput={...input,handoff:h,context:staged.state.fingerprint(),promptDigest:sha256(prompt),verify:undefined};
  validateSupplement(input,next);
  return {next,reason,ref,current:staged.current,apply(){
    staged.apply();
    task.drafts.set(issue,{...summary,id,current:true,reviewedRef:review_ref});
  }};
}

// Recheck the change at the service boundary. Moving a message into history
// changes its alias, not the cited text, offsets or accepted declaration.
export function validateSupplement(before:DraftInput,after:DraftInput) {
  const a=before.handoff,b=after.handoff;
  if(!a||!b||!a.requests.length||a.requests.length!==a.revision||b.requests.length!==b.revision||
    a.revision>=b.revision||b.requests.slice(a.revision).some(text=>!text.trim())||
    a.request_refs.length!==a.revision||b.request_refs.length!==b.revision||new Set(b.request_refs).size!==b.revision||
    identity(b.requests.slice(0,a.revision))!==identity(a.requests)||identity(b.request_refs.slice(0,a.revision))!==identity(a.request_refs)||
    before.promptDigest!==sha256(a.requests.join('\n\n'))||after.promptDigest!==sha256(b.requests.join('\n\n'))) return reject();
  // A new request clears the presentation format of a previous answer.
  // Never carry an exact extraction into an audit or accept a new output
  // contract with its own source requirements. Presentation may change.
  if((a.output_format&&strictOutput({format:a.output_format}))||
    (b.output_format&&strictOutput({format:b.output_format}))) return reject();
  const signature=(input:DraftInput,h:TaskHandoff)=>wireIdentity([input.scope,input.target,input.metadata,input.date,input.retryOf,
    h.issue,h.constraints,h.available,h.retired,h.effective_date,h.goal,h.requested_scope,h.selection,
    h.declarations.map(d=>[d.ref,d.key,d.value,d.unit,d.quantity]),h.interpretations.map(r=>r.ref),h.observations]);
  if(signature(before,a)!==signature(after,b)||b.intent!==a.intent||!['audit','preview'].includes(b.intent??'')||b.questions.length||b.hypotheses.length) return reject();
  return a.requests.join('\n\n');
}
