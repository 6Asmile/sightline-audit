import { sha256 } from '../protocol.ts';
import type { ToolArgs,ToolResult } from '../react-tool-registry.ts';

type Draft={draft_id:string;issue:string;revision:number;review?:unknown};
type Emit=(name:string,tool:string|undefined,detail:object)=>void;
type Row=Record<string,unknown>;
const actions=new Map([
  ['commit_audit','commit'],['find_audit_rules','lookup'],['read_chat_attachment','material'],
  ['update_audit_task','amend'],['inspect_audit_draft','inspect'],['audit_uploaded_product','propose'],
  ['run_product_audit','propose'],
]);

// Inspect only actual tool-output envelopes at the provider boundary. Never retain the body,
// treat a preview or the user quoting an ID as delivery, or collect hidden reasoning.
function outputs(body:string,user?:(parts:Row[])=>void):Row[] {
  const parsed=(data:string)=>{try{return JSON.parse(data);}catch{return undefined;}};
  const document=parsed(body);
  const result:Row[]=[];
  function visit(data:unknown,depth=0) {
    if(!data||depth>6) return;
    if(typeof data==='string') return visit(parsed(data),depth+1);
    if(Array.isArray(data)) {for(const x of data) visit(x,depth+1);return;}
    if(typeof data!=='object') return;
    const record=data as Row;
    if(record.draft_id&&record.review) result.push(record);
    else for(const key of ['text','content','output','response','result']) visit(record[key],depth+1);
  }
  for(const item of [document?.input,document?.messages,document?.contents]){
    if(!Array.isArray(item)) continue;
    for(const message of item){
      if(message?.type==='function_call_output'||message?.role==='tool') visit(message);
      else if(user&&message?.role==='user') {
        const parts=message.content??message.parts;
        if(Array.isArray(parts)) user(parts);
      }
      for(const part of [message?.content,message?.parts]) if(Array.isArray(part))
        for(const block of part) {
          if(block?.type==='tool_result') visit(block);
          if(block?.functionResponse) visit(block.functionResponse);
        }
    }
  }
  return result;
}

export class DraftFeedback {
  private readonly awaiting=new Map<string,{issue:string;revision:number;digest:string}>();
  private readonly received=new Set<string>();
  private readonly pending=new Map<string,{id:string;actions:number}>();
  private readonly emit:Emit;
  private readonly onQueued?: (row:object)=>void;
  constructor(emit:Emit,onQueued?:(row:object)=>void){this.emit=emit;this.onQueued=onQueued;}
  delivered(id:string) {return this.received.has(id);}
  expectedDigest(id:string){return this.awaiting.get(id)?.digest;}
  expect(d:Draft){
    if(!d.review||this.received.has(d.draft_id)) return;
    // A different revision of the same issue supersedes undelivered feedback.
    const digest=sha256(JSON.stringify(d.review));
    const prior=this.awaiting.get(d.draft_id);
    if(prior?.issue===d.issue&&prior.revision===d.revision&&prior.digest===digest) return;
    for(const [id,entry] of this.awaiting) if(entry.issue===d.issue) this.awaiting.delete(id);
    this.pending.delete(d.issue);
    this.awaiting.set(d.draft_id,{issue:d.issue,revision:d.revision,digest});
    this.onQueued?.({draft:d.draft_id,issue:d.issue,revision:d.revision,digest});
  }
  private update?:{revision:number;ref:string;digest:string};
  expectUpdate(revision:number,ref:string,text:string){
    this.update={revision,ref,digest:sha256(text)};
  }
  sent(body:string) {
    if(!this.awaiting.size&&!this.update) return;
    // Only acknowledge a provider-accepted request with both the original
    // user text and this revision's live projection. Never log the raw text.
    const check=this.update?(parts:Row[])=>{
      const expected=this.update;
      if(!expected||!parts.some(p=>typeof p?.text==='string'&&sha256(p.text)===expected.digest)) return;
      const projection=parts.at(-1)?.text;
      if(typeof projection!=='string') return;
      let state;
      try { state=JSON.parse(projection)?.task_state; } catch { return; }
      if(state?.revision!==expected.revision||state.current_message!==expected.ref) return;
      this.update=undefined;
      this.emit('user_update_delivered',undefined,expected);
    }:undefined;
    for(const row of outputs(body,check)) {
      const id=String(row.draft_id);
      const d=this.awaiting.get(id);
      if(!d||d.issue!==row.issue||d.revision!==row.revision||sha256(JSON.stringify(row.review))!==d.digest) continue;
      this.received.add(id);
      this.awaiting.delete(id);
      this.pending.set(d.issue,{id,actions:0});
      this.emit('draft_feedback_delivered',undefined,{...d,draft:id});
    }
  }
  decision(tool:string,args:ToolArgs){
    const action=tool==='find_audit_rules'&&Array.isArray(args.compare)?'compare':actions.get(tool);
    if(!action||this.pending.size>1&&!args.issue&&!args.draft_id) return;
    for(const [issue,state] of this.pending){
      const draft=state.id;
      if(args.issue&&args.issue!==issue||args.draft_id&&args.draft_id!==draft) continue;
      const step=++state.actions;
      if(step===1) this.emit('draft_decision',tool,{draft,issue,action,basis:args.basis,supporting:args.supporting,
        proposed:args.ref,question:args.open_question});
      // Bind the outcome to the draft the model actually saw, even if this
      // action replaces it with another draft before the tool returns.
      return (result:ToolResult)=>{
        this.emit('draft_followup',tool,{draft,issue,action,step,ok:result.ok,code:result.error_code});
        if(action==='commit'&&result.ok&&this.pending.get(issue)===state) this.pending.delete(issue);
      };
    }
  }
  supplement(ids:ReadonlySet<string>){
    for(const [issue,item] of this.pending) if(!ids.has(item.id)) this.pending.delete(issue);
    for(const id of this.awaiting.keys()) if(!ids.has(id)) this.awaiting.delete(id);
    for(const id of this.received) if(!ids.has(id)) this.received.delete(id);
  }
  clear(){this.update=undefined;this.pending.clear();this.awaiting.clear();this.received.clear();}
}
