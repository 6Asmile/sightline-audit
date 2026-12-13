import {AuditError} from '../config.ts';
import {sha256} from '../protocol.ts';
import type {Intent,TaskContext} from './task-context.ts';

export type DeliveryFormat='verbatim'|'value'|'fields'|'explanation'|'summary'|'comparison'|'structured'|'receipt'|'missing';
export type Portion={ref:string;quote?:string;start?:number;end?:number};
export type OutputRequest={format:DeliveryFormat;parts?:Portion[];separator?:string};
export type OutputContract=OutputRequest&{issue:string;revision:number;request:string;intent?:Intent};
export type TextSource={text?:string;kind:'document'|'ocr'|'image'|'message';page?:number;crop?:unknown;file?:string;id?:string;next?:string};

const formats:DeliveryFormat[]=['verbatim','value','fields','explanation','summary','comparison','structured','receipt','missing'];
const exact=new Set<DeliveryFormat>(['verbatim','value','fields']);
export const strictOutput=(c?:OutputRequest)=>!!c&&exact.has(c.format);
const reject=():never=>{throw new AuditError('output_mismatch','摘录与可用原文不符，请核对来源与范围。');};
export const outputSchema={type:'object',additionalProperties:false,required:['format'],
  properties:{format:{type:'string',enum:formats},separator:{type:'string',enum:['','\n','\n\n',' ','\t']},
    parts:{type:'array',minItems:1,maxItems:24,items:{type:'object',additionalProperties:false,required:['ref'],
      properties:{ref:{type:'string',minLength:1,maxLength:180},quote:{type:'string',minLength:1,maxLength:4000},
        start:{type:'integer',minimum:0},end:{type:'integer',minimum:1}}}}},
  description:'按用户要求交付。value 仅值，fields 带名称，verbatim 原文。parts 按顺序引用已读来源或观察，指定 quote 或起止位置，结束位置不含。'};
export const readOutputSchema={type:'string',enum:formats,description:'交付格式。整段原文选 verbatim，只摘指定值选 value，保留名称选 fields。精确摘录只答所需原文。'};
export function requestOutput(task:TaskContext,request:OutputRequest,issue:string,intent?:Intent):OutputContract {
  if(!formats.includes(request.format)||!task.issues.some(i=>i.id===issue)||request.parts&&!strictOutput(request)) return reject();
  const out={...structuredClone(request),issue,intent,revision:task.version,request:task.messageRef};
  if(request.parts) for(const p of request.parts) sliceSource(task,p);
  return out;
}
function sliceSource(task:TaskContext,p:Portion) {
  const source=task.textSource(p.ref);
  if(!source) return reject();
  const {text}=source;
  if(text===undefined){
    if(p.quote||p.start!==undefined||p.end!==undefined||source.kind!=='image') return reject();
    return {source};
  }
  const from=p.start??(p.quote!==undefined?text.indexOf(p.quote):0);
  const to=p.end??(p.quote!==undefined?from+p.quote.length:text.length);
  const selected=text.slice(from,to);
  if(!(Number.isSafeInteger(from)&&Number.isSafeInteger(to)&&0<=from&&from<to&&to<=text.length)||
    p.quote!==undefined&&selected!==p.quote) return reject();
  return {source,selected};
}

export function bindDelivery(task:TaskContext,issue:string,ref:string,format?:DeliveryFormat){
  const previous=task.outputs.get(issue);
  const id=task.textSource(ref)?.id??ref;
  const continuation=previous?.parts?.some(p=>task.textSource(p.ref)?.next===id);
  if(!format&&(!previous||previous.parts?.length&&!continuation||!strictOutput(previous))) return;
  const request={format:format??previous!.format};
  const explicit=strictOutput(request);
  const parts=explicit?[...previous?.format===request.format?previous.parts?.filter(p=>p.ref!==ref)??[]:[],{ref}]:undefined;
  if(parts&&parts.length>24) return reject();
  const pending=task.stage({output:{...request,parts}},issue);
  pending.apply();
  return pending.state.outputs.get(issue);
}
export function hasExactOutput(task:TaskContext){return [...task.outputs.values()].some(strictOutput);}
// Mixed requests can finish on the receipt only when every other issue has
// an independently deliverable excerpt. A visual transcription or free-text
// answer still needs an actual model response.
export function readyExcerpt(task:TaskContext,issue:string){
  const output=task.outputs.get(issue);
  if(!output||!strictOutput(output)) return false;
  try {return exactAnswer(task,output,'').source_matched;}
  catch {return false;}
}
export function deliveries(task:TaskContext,answer:string){
  const exact=task.issues.flatMap(i=>{
    const output=task.outputs.get(i.id);
    return output&&strictOutput(output)?[output]:[];
  });
  if(!exact.length) return [];
  const implicit=exact.filter(c=>c.parts?.some(p=>task.textSource(p.ref)?.kind==='image'||
    c.format!=='verbatim'&&p.start===undefined&&!p.quote));
  const split=implicit.length>1?answer.split('\n\n'):[answer];
  if(implicit.length>1&&split.length!==implicit.length) return reject();
  return exact.map(c=>exactAnswer(task,c,split[implicit.indexOf(c)]??answer));
}

export function exactAnswer(task:TaskContext,contract:OutputContract,answer:string) {
  if(!strictOutput(contract)||contract.revision!==task.version||contract.request!==task.messageRef||!contract.parts?.length) return reject();
  const parts=contract.parts.map(p=>({...sliceSource(task,p),part:p}));
  const visual=parts.some(p=>p.source.kind==='image');
  // The reader chooses the segment. Never remove a presumed field name or punctuation.
  // Visual-only answers are observations, not verified transcripts.
  const implicit=parts.some(({part})=>!part.quote&&part.start===undefined&&part.end===undefined);
  let text='';
  for(const [i,p] of parts.entries()){
    const previous=i?parts[i-1].source:undefined;
    if(contract.format==='verbatim'&&!p.part.quote&&p.part.start===undefined&&p.part.end===undefined&&
       p.source.next&&p.source.next!==parts[i+1]?.source.id) return reject();
    const adjacent=!!previous?.next&&previous.next===p.source.id;
    text+=(i&&!adjacent?contract.separator??'\n':'')+(p.selected??'');
  }
  if(visual||implicit&&contract.format!=='verbatim'){
    if(!visual&&!text.includes(answer)&&!parts.some(p=>p.selected?.includes(answer))) return reject();
    text=answer;
  }
  if(!text.trim()||text.length>32000||/\u0000/.test(text)) return reject();
  return {text,kind:visual?'visual_observation':'matched_text',source_matched:!visual,sources:parts.map(p=>p.part.ref),
    format:contract.format,issue:contract.issue,digest:sha256(text),length:text.length};
}
