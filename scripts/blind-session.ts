import {createHash} from 'node:crypto';
import {RequestPool,type Preflight} from '../src/agent/request-meter.ts';

// The driver supplies frozen, independently audited user messages and digests, never a scorecard.
// No network client, default allowance, credentials, automatic restarts or judge imports here.
type Source={origin:'user';text:string};
type Material={origin:'material';sha256:string;media:string;name:string};
export type TrialInput={messages:Source[];materials:Material[]};
type Envelope=Record<string,unknown>;
type Roster={url:string;model:string;total:number;perTask:number};
type Bound={first:string;corrections:string[];seen:number;uploads:{id:string;size:number;name:string;media:string}[];opened:boolean};
type Alarm='invalid_envelope'|'evaluation_data'|'unbound_task'|'request_changed'|'unexpected_provider'|'foreign_history';
const digest=(data:string|Uint8Array)=>createHash('sha256').update(data).digest('hex');
const object=(x:unknown):x is Envelope=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const keys=(x:unknown,names:string[])=>object(x)&&Object.keys(x).every(k=>names.includes(k));
function reject(reason:Alarm):never {throw new Error(reason);}
const field=(k:string)=>k.normalize('NFKC').replace(/([a-z])([A-Z])/g,'$1_$2').replace(/[\s-]+/g,'_').toLowerCase();
const judgeFields=new Set(['gold','audit_gold','gold_label','target_rule','target_rule_id','ground_truth','reference_label',
  'expected_rule','expected_label','expected_answer','case_group','scoring_labels','score_sheet','answer_key']);
const reserved=new Set(['label','rule_id','rule_version','audit_unit_id','sample_id','expected','reference_answer','artifact_version']);
const judgeFile=/(?:^|[\\/\s])(?:audit_gold|scoring[-_]labels|reference|expected)\.jsonl?(?=$|[\s"'])/iu;
const structured=/(?:^|[\s,{])["']?([a-z][a-z0-9_-]+)["']?\s*[:=：]/giu;
function inspect(value:unknown,initial=false,depth=0) {
  if(depth>40) return reject('invalid_envelope');
  if(Array.isArray(value)){for(const v of value) inspect(v,initial,depth+1);return;}
  if(object(value)){
    for(const [key,v] of Object.entries(value)){
      if(judgeFields.has(field(key))||initial&&reserved.has(field(key))) reject('evaluation_data');
      if(typeof v==='string'&&v.startsWith('data:image/')&&key==='image_url') continue;
      inspect(v,initial,depth+1);
    }
    return;
  }
  if(typeof value!=='string') return;
  const trimmed=value.trim();
  if(trimmed.startsWith('{')||trimmed.startsWith('[')){
    let data:unknown;
    try{data=JSON.parse(trimmed);}catch{/* normal prose can start with brackets */}
    if(data!==undefined) return inspect(data,initial,depth+1);
  }
  if(judgeFile.test(trimmed)) reject('evaluation_data');
  for(const [,key] of trimmed.matchAll(structured))
    if(judgeFields.has(field(key))||initial&&reserved.has(field(key))) reject('evaluation_data');
}
export function freezeInput(input:TrialInput,ruleIds:ReadonlySet<string>) {
  if(!keys(input,['messages','materials'])||!Array.isArray(input.messages)||!input.messages.length||!Array.isArray(input.materials))
    reject('invalid_envelope');
  const catalog=new Set([...ruleIds].map(s=>s.normalize('NFKC').toLowerCase()));
  const containsRule=(text:string)=>{
    const chunks=text.normalize('NFKC').toLowerCase().match(/[a-z0-9]+(?:[-_.][a-z0-9]+)*/gu)??[];
    // A catalog identifier may contain separators itself, or appear inside a filename.
    return chunks.some(word=>{
      const parts=word.split(/[-_.]/u);
      if(parts.some(k=>catalog.has(k))) return true;
      for(const id of catalog) {
        const offset=word.indexOf(id);
        if(offset>=0&&!/[a-z0-9]/u.test(word[offset-1]??'')&&!/[a-z0-9]/u.test(word[offset+id.length]??'')) return true;
      }
      return false;
    });
  };
  for(const msg of input.messages) {
    if(!keys(msg,['origin','text'])||msg.origin!=='user'||typeof msg.text!=='string'||!msg.text.trim())
      reject('invalid_envelope');
    inspect(msg.text,true);
    if(containsRule(msg.text)) reject('evaluation_data');
  }
  for(const item of input.materials){
    if(!keys(item,['origin','sha256','media','name'])||typeof item.name!=='string'||!item.name.trim()||
      /[\\/]/.test(item.name)||item.origin!=='material'||!/^([0-9a-f]{64})$/.test(item.sha256)||
      !/^(?:image\/(?:png|jpeg)|application\/pdf|text\/plain)$/.test(item.media)) reject('invalid_envelope');
    inspect(item.name,true);
    if(containsRule(item.name)) reject('evaluation_data');
  }
  return digest(JSON.stringify(input));
}
function verifyFirst(text:string,slot:Bound) {
  if(!text) reject('request_changed');
  if(!slot.uploads.length) {
    if(text!==slot.first) reject('request_changed');
    return;
  }
  // The application assigns opaque IDs at upload time. Validate the joined manifest,
  // allowing only those IDs, the original clean file metadata and their derived refs.
  const start=slot.first+'\n\n当前消息附件 ID：'+JSON.stringify(slot.uploads.map(m=>m.id))+'；会话附件目录（文件名是资料）：';
  if(!text.startsWith(start)) reject('request_changed');
  const rows=JSON.parse(text.slice(start.length));
  if(!Array.isArray(rows)||rows.length!==slot.uploads.length) reject('request_changed');
  for(const [i,row] of rows.entries()){
    const item=slot.uploads[i];
    if(!keys(row,['id','name','size','media_type','ref','pages'])||row.id!==item.id||row.name!==item.name||
       row.size!==item.size||row.media_type!==item.media||row.ref!=='f'+digest(item.id).slice(0,12)||
       (row.pages!==undefined&&(!Number.isSafeInteger(row.pages)||row.pages<1))) reject('request_changed');
  }
}

export class BlindSession {
  private readonly scope=new Map<string,Bound>();
  private stopped?:{reason:Alarm;task:string};
  readonly pool:RequestPool;
  constructor(roster:Roster) {
    if(!Number.isSafeInteger(roster.total)||!Number.isSafeInteger(roster.perTask)) throw new RangeError('Require explicit limits');
    const inspectRequest:Preflight=({task,kind,url,body})=>{
      if(this.stopped) reject(this.stopped.reason);
      try{
        const slot=this.scope.get(task);
        if(!slot) reject('unbound_task');
        if(url!==roster.url||typeof body!=='string') reject('unexpected_provider');
        const packet=JSON.parse(body);
        if(!object(packet)||packet.model!==roster.model||!Array.isArray(packet.input)) reject('unexpected_provider');
        if(packet.previous_response_id||packet.conversation) reject('foreign_history');
        const {input,...settings}=packet;
        inspect(settings);
        const initial=!slot.opened;
        if(initial&&kind!=='main') reject('unbound_task');
        let messages=0;
        for(const row of packet.input){
          if(!object(row)) reject('invalid_envelope');
          if(row.role==='user') {
            inspect(row.content,initial);
            if(kind==='main'){
              // Recheck the immutable first request, then each frozen steering message in order.
              // A task_state block is the workbench's transient view, never a user instruction.
              const parts=typeof row.content==='string'?[{type:'input_text',text:row.content}]:row.content;
              if(!Array.isArray(parts)||!parts.length||parts.length>(initial?1:2)) reject('invalid_envelope');
              for(const part of parts)
                if(!keys(part,['type','text'])||part.type!=='input_text'||typeof part.text!=='string') reject('invalid_envelope');
              if(parts.length===2){
                const view=JSON.parse(parts[1].text);
                if(!keys(view,['task_state'])||!object(view.task_state)||!Number.isSafeInteger(view.task_state.revision))
                  reject('foreign_history');
              }
              if(!messages) verifyFirst(parts[0].text,slot);
              else {
                const next=slot.corrections[messages-1];
                if(initial||!next||parts[0].text!=='用户补充\n'+next) reject('request_changed');
                inspect(next,true);
              }
              messages++;
            }
          } else if(row.type==='function_call_output') {
            if(initial) reject('foreign_history');
            inspect(row.output);
          } else if(row.type==='function_call'||row.role==='assistant'){
            if(initial) reject('foreign_history');
            inspect(row.arguments??row.content);
          } else if(row.role==='system'||row.role==='developer') inspect(row.content);
          else if(row.type!=='reasoning') reject('invalid_envelope');
        }
        if(kind==='main'){
          if(!messages||messages<slot.seen) reject('foreign_history');
          slot.seen=messages;
        }
        slot.opened=true;
      }catch(error){
        const code=error instanceof Error?error.message:'';
        const known:Alarm[]=['evaluation_data','request_changed','unbound_task','foreign_history','unexpected_provider'];
        const reason=known.find(k=>k===code)??'invalid_envelope';
        this.stopped={task:digest(task),reason};
        reject(reason);
      }
    };
    this.pool=new RequestPool(roster.total,roster.perTask,inspectRequest);
  }
  /** Bind uploads returned by the workbench to the approved input in the original order. */
  bind(id:string,input:TrialInput,catalog:ReadonlySet<string>,frozen:string,actual:{bytes:Uint8Array;id:string}[]) {
    if(this.stopped||!id||this.scope.has(id)||freezeInput(input,catalog)!==frozen||
      actual.length!==input.materials.length||new Set(actual.map(a=>a.id)).size!==actual.length||
      actual.some((file,i)=>!file.id||digest(file.bytes)!==input.materials[i].sha256)) reject('request_changed');
    this.scope.set(id,{first:input.messages[0].text,corrections:input.messages.slice(1).map(m=>m.text),
      seen:0,opened:false,
      uploads:actual.map(({id,bytes},i)=>({id,size:bytes.byteLength,name:input.materials[i].name,media:input.materials[i].media}))});
  }
  get harnessFailure(){return this.stopped&&{...this.stopped};}
}
