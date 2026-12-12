import { sha256 } from '../protocol.ts';
import type { ToolArgs } from '../react-tool-registry.ts';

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
function outputs(body:string):Row[] {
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
  private readonly pending=new Map<string,string>();
  private readonly emit:Emit;
  constructor(emit:Emit){this.emit=emit;}
  expect(d:Draft){
    if(d.review&&!this.received.has(d.draft_id)) this.awaiting.set(d.draft_id,
      {issue:d.issue,revision:d.revision,digest:sha256(JSON.stringify(d.review))});
  }
  sent(body:string) {
    if(!this.awaiting.size) return;
    for(const row of outputs(body)) {
      const id=String(row.draft_id);
      const d=this.awaiting.get(id);
      if(!d||d.revision!==row.revision||sha256(JSON.stringify(row.review))!==d.digest) continue;
      this.received.add(id);
      this.awaiting.delete(id);
      this.pending.set(d.issue,id);
      this.emit('draft_feedback_delivered',undefined,{...d,draft:id});
    }
  }
  decision(tool:string,args:ToolArgs){
    const action=actions.get(tool);
    if(!action||this.pending.size>1&&!args.issue&&!args.draft_id) return;
    for(const [issue,draft] of this.pending){
      if(args.issue&&args.issue!==issue||args.draft_id&&args.draft_id!==draft) continue;
      this.emit('draft_decision',tool,{draft,issue,action,basis:args.basis,supporting:args.supporting,
        proposed:args.ref,question:args.open_question});
      this.pending.delete(issue);
    }
  }
  clear(){this.pending.clear();this.awaiting.clear();}
}
