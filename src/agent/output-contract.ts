import {AuditError} from '../config.ts';
import {sha256} from '../protocol.ts';
import type {Intent,TaskContext} from './task-context.ts';

export type DeliveryFormat='verbatim'|'value'|'fields'|'explanation'|'summary'|'comparison'|'structured'|'receipt'|'missing';
export type Portion={ref:string;quote?:string;start?:number;end?:number};
export type ExcerptSelection='whole'|'excerpt';
export type OutputRequest={format:DeliveryFormat;selection?:ExcerptSelection;parts?:Portion[];separator?:string};
export type OutputContract=OutputRequest&{issue:string;revision:number;request:string;intent?:Intent};
export type TextSource={text?:string;kind:'document'|'ocr'|'image'|'message';page?:number;crop?:unknown;file?:string;id?:string;next?:string};

const formats:DeliveryFormat[]=['verbatim','value','fields','explanation','summary','comparison','structured','receipt','missing'];
const exact=new Set<DeliveryFormat>(['verbatim','value','fields']);
export const strictOutput=(c?:OutputRequest)=>!!c&&exact.has(c.format);
const reject=():never=>{throw new AuditError('output_mismatch','摘录与可用原文不符，请核对来源与范围。');};
export const excerptSelectionSchema={type:'string',enum:['whole','excerpt'],description:'whole 返回已读全文，excerpt 仅交付指定片段。摘录时用原文作答，重复片段用 parts 明确起止位置。'};
export const outputSchema={type:'object',additionalProperties:false,required:['format'],
  properties:{format:{type:'string',enum:formats},selection:excerptSelectionSchema,separator:{type:'string',enum:['','\n','\n\n',' ','\t']},
    parts:{type:'array',minItems:1,maxItems:24,items:{type:'object',additionalProperties:false,required:['ref'],
      properties:{ref:{type:'string',minLength:1,maxLength:180},quote:{type:'string',minLength:1,maxLength:4000},
        start:{type:'integer',minimum:0},end:{type:'integer',minimum:1}}}}},
  description:'按用户要求交付。value 仅值，fields 带名称，verbatim 原文。parts 按顺序引用已读来源或观察，指定 quote 或起止位置，结束位置不含。'};
export const readOutputSchema={type:'string',enum:formats,description:'交付格式。原样摘录用 verbatim，只摘值用 value，保留名称用 fields。用 selection 区分全文与片段。'};
export function requestOutput(task:TaskContext,request:OutputRequest,issue:string,intent?:Intent):OutputContract {
  if(!formats.includes(request.format)||!task.issues.some(i=>i.id===issue)||request.parts&&!strictOutput(request)) return reject();
  if(request.selection&&(!strictOutput(request)||!['whole','excerpt'].includes(request.selection))) return reject();
  if(request.selection==='whole'&&request.parts?.some(p=>p.quote!==undefined||p.start!==undefined||p.end!==undefined)) return reject();
  const out={...structuredClone(request),issue,intent,revision:task.version,request:task.messageRef};
  if(request.parts) {
    const parts=request.parts.map(p=>sliceSource(task,p));
    if(request.selection==='excerpt'&&request.parts.some(bounded)&&
      (!request.parts.every(bounded)||parts.every(p=>p.selected===p.source.text))) return reject();
  }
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
  if(p.quote!==undefined&&p.start===undefined&&p.end===undefined&&text.lastIndexOf(p.quote)!==from) return reject();
  const to=p.end??(p.quote!==undefined?from+p.quote.length:text.length);
  const selected=text.slice(from,to);
  if(!(Number.isSafeInteger(from)&&Number.isSafeInteger(to)&&0<=from&&from<to&&to<=text.length)||
    p.quote!==undefined&&selected!==p.quote) return reject();
  return {source,selected};
}

export function bindDelivery(task:TaskContext,issue:string,ref:string,format?:DeliveryFormat,selection?:ExcerptSelection){
  const previous=task.outputs.get(issue);
  const id=task.textSource(ref)?.id??ref;
  const continuation=previous?.parts?.some(p=>task.textSource(p.ref)?.next===id);
  if(!format&&(!previous||previous.parts?.length&&!continuation||!strictOutput(previous))) return;
  const request={format:format??previous!.format,selection:selection??(!format||format===previous?.format?previous?.selection:undefined)};
  if(!request.selection) delete request.selection;
  // A repeated read must not widen or reorder an explicit selection.
  // Replacing the selected passages requires a new output contract.
  if(previous?.format===request.format&&previous.parts?.some(bounded)) return previous;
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
export function needsExcerptSelection(task:TaskContext,answer:string) {
  const eligible=[...task.outputs.values()].some(c=>c.format==='verbatim'&&c.selection!=='whole'&&
    c.parts?.some(p=>!bounded(p)&&(c.selection==='excerpt'||task.textSource(p.ref)?.kind==='ocr')));
  if(!eligible) return false;
  try {deliveries(task,answer);return false;}
  catch(error) {
    if(error instanceof AuditError&&error.code==='output_mismatch') return true;
    throw error;
  }
}
export function deliveries(task:TaskContext,answer:string){
  const exact=task.issues.flatMap(i=>{
    const output=task.outputs.get(i.id);
    return output&&strictOutput(output)?[output]:[];
  });
  if(!exact.length) return [];
  const implicit=exact.filter(c=>c.parts?.some(p=>task.textSource(p.ref)?.kind==='image'||
    c.selection!=='whole'&&!bounded(p)));
  const split=implicit.length>1?answer.split('\n\n'):[answer];
  if(implicit.length>1&&split.length!==implicit.length) return reject();
  return exact.map(c=>exactAnswer(task,c,split[implicit.indexOf(c)]??answer));
}

function bounded(p:Portion){return p.quote!==undefined||p.start!==undefined||p.end!==undefined;}

// Match a model-selected span in the delivered source, preserving the source's
// line endings. Never guess boundaries from headings or words in the request.
function selectSpan(source:string,answer:string){
  const needle=answer.replace(/\r\n/g,'\n');
  if(!needle.trim()) return;
  const plain=source.replace(/\r\n/g,'\n');
  const start=plain.indexOf(needle);
  if(start<0) return;
  if(start!==plain.lastIndexOf(needle)) return reject();
  if(plain===source) return {start,end:start+needle.length};
  const original=(n:number)=>{
    let i=0;
    while(n-->0) i+=source.startsWith('\r\n',i)?2:1;
    return i;
  };
  return {start:original(start),end:original(start+needle.length)};
}

export function exactAnswer(task:TaskContext,contract:OutputContract,answer:string) {
  if(!strictOutput(contract)||contract.revision!==task.version||contract.request!==task.messageRef||!contract.parts?.length) return reject();
  const parts=contract.parts.map(p=>({...sliceSource(task,p),part:p}));
  const visual=parts.some(p=>p.source.kind==='image');
  // The reader chooses the segment. Never remove a presumed field name or punctuation.
  // Visual-only answers are observations, not verified transcripts.
  const implicit=parts.every(({part})=>!bounded(part));
  let text='';
  let sources=parts.map(p=>p.part.ref);
  const ranges:{ref:string;start:number;end:number}[]=[];
  for(const [i,p] of parts.entries()){
    const previous=i?parts[i-1].source:undefined;
    if(contract.format==='verbatim'&&!p.part.quote&&p.part.start===undefined&&p.part.end===undefined&&
       p.source.next&&p.source.next!==parts[i+1]?.source.id) return reject();
    const adjacent=!!previous?.next&&previous.next===p.source.id;
    if(i&&!adjacent) text+=contract.separator??'\n';
    const start=text.length;
    text+=p.selected??'';
    ranges.push({ref:p.part.ref,start,end:text.length});
  }
  if(visual) text=answer;
  else if(implicit&&contract.selection!=='whole'){
    const selected=selectSpan(text,answer);
    if(contract.selection==='excerpt'&&(!selected||selected.end-selected.start===text.length)) return reject();
    // Older full-document reads can end with an acknowledgement. An OCR
    // page is a collection of lines and cannot be expanded on a failed match.
    if(selected){
      sources=ranges.filter(r=>r.start<selected.end&&selected.start<r.end).map(r=>r.ref);
      text=text.slice(selected.start,selected.end);
    } else if(contract.format!=='verbatim'||parts.some(p=>p.source.kind!=='document')) return reject();
  }
  if(!text.trim()||text.length>32000||/\u0000/.test(text)) return reject();
  return {text,kind:visual?'visual_observation':'matched_text',source_matched:!visual,sources,
    format:contract.format,issue:contract.issue,digest:sha256(text),length:text.length};
}
