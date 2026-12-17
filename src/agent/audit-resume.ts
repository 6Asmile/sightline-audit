import {AuditError,type Config} from '../config.ts';
import type {ChatTurn} from '../chat-store.ts';
import {sha256} from '../protocol.ts';
import type {RunBudget,PreviousUsage} from './budget.ts';
import type {TaskContext} from './task-context.ts';
import type {DraftInput} from './chat-audit.ts';
import type {AuditScope} from './audit-draft.ts';
import {canReviewSupplement,type PendingSupplement} from './draft-supplement.ts';
import {userLimits} from '../chat-intent.ts';
import {revisionDigest} from './draft-review.ts';

type Meter=ReturnType<RunBudget['snapshot']>;
type Checkpoint={
  version:1;
  task:ReturnType<TaskContext['checkpoint']>;
  attempts:[string,DraftInput][];
  versions:[string,string][];
  receipts?:[string,string][];
  limits:Config['chatBudget'];
  usage?:PreviousUsage;
  rejections?:[string,number][];
  pending?:Omit<PendingSupplement,'input'>[];
  used:number;
  batch:number;
  left:number|null;
};
type Owner={scope:AuditScope;turn:ChatTurn;prior:ChatTurn[];product?:string};
const identity=({scope,turn,prior,product}:Owner)=>revisionDigest([scope.owner,scope.conversation,scope.turn,
  turn.id,turn.mode,turn.model,turn.prompt,turn.files,product,prior.map(t=>[t.id,t.prompt,t.files])]);
const invalid=():never=>{throw new AuditError('revision_conflict','任务或材料已更新，请核对后再继续。');};

/** Private server data. No Pi transcript, image bytes, provider settings, approvals or model-supplied restore payload. */
export function saveResume(owner:Owner,task:TaskContext,attempts:Map<string,DraftInput>,versions:Map<string,string>,
  meter:Meter,isCurrent:(input?:DraftInput)=>boolean,rejections?:ReadonlyMap<string,number>,updates?:ReadonlyMap<string,PendingSupplement>) {
  if(!task.drafts.size||task.committed.size>=task.drafts.size||owner.turn.mode==='dialogue') return;
  for(const [issue,id] of task.committed) if(task.drafts.get(issue)?.id!==id) return;
  const latest:[string,DraftInput][]=[];
  const pending:NonNullable<Checkpoint['pending']>=[];
  for(const draft of task.drafts.values()){
    const id=String(draft.id),input=attempts.get(id);
    if(!input?.handoff) return;
    const item=updates?.get(String(draft.issue));
    if(task.committed.has(String(draft.issue))){
      if(item) return;
    } else if(item) {
      if(item.id!==id||item.input!==input||!canReviewSupplement(task,item,userLimits(owner.turn.prompt))) return;
      const {input:prior,...info}=item;
      pending.push(info);
    } else if(!isCurrent(input)||input.promptDigest!==sha256(owner.turn.prompt)) return;
    latest.push([id,input]);
  }
  const limits={turns:meter.remaining_turns??0,calls:meter.remaining_calls??0,tokens:meter.remaining_tokens??0,timeout:meter.remaining_ms};
  if(!Object.values(limits).every(n=>Number.isSafeInteger(n)&&n>0)||meter.requests.remaining===0) return;
  const {sent,unknown_usage,blocked}=meter.requests;
  const checkpoint:Checkpoint={version:1,usage:{task:meter.task,requests:{sent,unknown_usage,blocked}},task:task.checkpoint(),attempts:latest,versions:[...versions],limits,
    ...(pending.length&&{pending}),...(task.committed.size&&{receipts:[...task.committed]}),
    ...(rejections?.size&&{rejections:[...rejections]}),
    used:meter.requests.task_used,batch:meter.requests.batch_used,left:meter.requests.remaining};
  const body=JSON.stringify(checkpoint);
  if(Buffer.byteLength(body)>1024*1024) return;
  return sha256(identity(owner)+body)+body;
}

export function readResume(owner:Owner,text:string,task:TaskContext,budget:Config['chatBudget']) {
  const body=text.slice(64);
  if(sha256(identity(owner)+body)!==text.slice(0,64)) return invalid();
  const data=JSON.parse(body) as Checkpoint;
  if(data.version!==1||!data.attempts.length||data.attempts.length!==data.task.drafts.length) return invalid();
  if(data.rejections) {
    const seen=new Set<string>();
    for(const [digest,count] of data.rejections){
      if(!/^[a-f0-9]{24}$/.test(digest)||seen.has(digest)||!Number.isSafeInteger(count)||count<1) return invalid();
      seen.add(digest);
    }
  }
  task.restore(data.task);
  const awaiting=new Map((data.pending??[]).map(item=>[item.id,item]));
  if(awaiting.size!==(data.pending??[]).length) return invalid();
  const accepted=new Map(data.receipts);
  if(accepted.size!==(data.receipts??[]).length||accepted.size>=data.attempts.length||
    new Set(data.attempts.map(([id])=>id)).size!==data.attempts.length) return invalid();
  for(const [issue,id] of accepted) if(task.drafts.get(issue)?.id!==id||awaiting.has(id)) return invalid();
  for(const [id,input] of data.attempts) {
    const {scope}=input;
    if(!input.handoff||scope.owner!==owner.scope.owner||scope.conversation!==owner.scope.conversation||
       scope.turn!==owner.scope.turn||!scope.issue||task.drafts.get(scope.issue)?.id!==id) return invalid();
    if(accepted.has(scope.issue)) continue;
    const item=awaiting.get(id);
    if(item) {
      if(item.issue!==scope.issue||item.summary.id!==id||input.promptDigest!==sha256(input.handoff.requests.join('\n\n'))||
        !canReviewSupplement(task,{...item,input},userLimits(owner.turn.prompt))) return invalid();
      awaiting.delete(id);
    } else if(input.context!==task.forIssue(scope.issue).fingerprint()||input.handoff.revision!==task.version||
       input.promptDigest!==sha256(owner.turn.prompt)) return invalid();
    // Preserve the shape of the optional page property when rebuilding the material identity.
    if('files' in input.target) input.target.files=input.target.files.map(f=>({...f,page:f.page}));
  }
  if(awaiting.size) return invalid();
  for(const key of Object.keys(data.limits) as (keyof typeof budget)[]) {
    if(!Number.isSafeInteger(data.limits[key])||data.limits[key]<=0)
      throw new AuditError('agent_request_budget','原任务剩余用量不足，草稿已保留。');
    data.limits[key]=Math.min(data.limits[key],budget[key]);
  }
  return data;
}
