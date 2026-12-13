import {AuditError,type Config} from '../config.ts';
import type {ChatTurn} from '../chat-store.ts';
import {sha256} from '../protocol.ts';
import type {RunBudget,PreviousUsage} from './budget.ts';
import type {TaskContext} from './task-context.ts';
import type {DraftInput} from './chat-audit.ts';
import type {AuditScope} from './audit-draft.ts';
import {revisionDigest} from './draft-review.ts';

type Meter=ReturnType<RunBudget['snapshot']>;
type Checkpoint={
  version:1;
  task:ReturnType<TaskContext['checkpoint']>;
  attempts:[string,DraftInput][];
  versions:[string,string][];
  limits:Config['chatBudget'];
  usage?:PreviousUsage;
  rejections?:[string,number][];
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
  meter:Meter,isCurrent:(input?:DraftInput)=>boolean,rejections?:ReadonlyMap<string,number>) {
  if(!task.drafts.size||task.committed.size||owner.turn.mode==='dialogue') return;
  const latest:[string,DraftInput][]=[];
  for(const draft of task.drafts.values()){
    const id=String(draft.id),input=attempts.get(id);
    if(!input||!isCurrent(input)||!input.handoff||input.promptDigest!==sha256(owner.turn.prompt)) return;
    latest.push([id,input]);
  }
  const limits={turns:meter.remaining_turns??0,calls:meter.remaining_calls??0,tokens:meter.remaining_tokens??0,timeout:meter.remaining_ms};
  if(!Object.values(limits).every(n=>Number.isSafeInteger(n)&&n>0)||meter.requests.remaining===0) return;
  const {sent,unknown_usage,blocked}=meter.requests;
  const checkpoint:Checkpoint={version:1,usage:{task:meter.task,requests:{sent,unknown_usage,blocked}},task:task.checkpoint(),attempts:latest,versions:[...versions],limits,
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
  for(const [id,input] of data.attempts) {
    const {scope}=input;
    if(!input.handoff||scope.owner!==owner.scope.owner||scope.conversation!==owner.scope.conversation||
       scope.turn!==owner.turn.id||input.context!==task.forIssue(scope.issue).fingerprint()||input.handoff.revision!==task.version||
       !scope.issue||task.drafts.get(scope.issue)?.id!==id||input.promptDigest!==sha256(owner.turn.prompt)) return invalid();
    // Preserve the shape of the optional page property when rebuilding the material identity.
    if('files' in input.target) input.target.files=input.target.files.map(f=>({...f,page:f.page}));
  }
  for(const key of Object.keys(data.limits) as (keyof typeof budget)[]) {
    if(!Number.isSafeInteger(data.limits[key])||data.limits[key]<=0)
      throw new AuditError('agent_request_budget','原任务剩余用量不足，草稿已保留。');
    data.limits[key]=Math.min(data.limits[key],budget[key]);
  }
  return data;
}
