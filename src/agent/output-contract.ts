import {AuditError} from '../config.ts';
import {isDeepStrictEqual} from 'node:util';
import {bboxOk,sha256} from '../protocol.ts';
import type {Intent,TaskContext} from './task-context.ts';

export type DeliveryFormat='verbatim'|'value'|'fields'|'explanation'|'summary'|'comparison'|'structured'|'receipt'|'missing';
export type Portion={ref:string;scope?:DeliveryRequirement;quote?:string;start?:number;end?:number};
export type ExcerptSelection='whole'|'excerpt';
export type DeliveryRequirement={source:string;quote:string;selection?:ExcerptSelection;lines?:number;items?:number;
  file?:string;page?:number;region?:number[];fields?:string[];max_chars?:number;order?:'source'|'requested'};
export type OutputRequest={format:DeliveryFormat;items?:string[];requirement?:DeliveryRequirement;selection?:ExcerptSelection;parts?:Portion[];separator?:string};
export type OutputContract=OutputRequest&{issue:string;revision:number;request:string;intent?:Intent};
export type TextSource={text?:string;boxes?:number[][];kind:'document'|'ocr'|'image'|'message';page?:number;crop?:unknown;file?:string;id?:string;next?:string};

const formats:DeliveryFormat[]=['verbatim','value','fields','explanation','summary','comparison','structured','receipt','missing'];
const exact=new Set<DeliveryFormat>(['verbatim','value','fields']);
export const strictOutput=(c?:OutputRequest)=>!!c&&exact.has(c.format);
const reject=(detail='摘录与可用原文不符，请核对来源与范围。'):never=>{throw new AuditError('output_mismatch',detail);};
export const excerptSelectionSchema={type:'string',enum:['whole','excerpt'],description:'whole 返回已读全文，excerpt 仅交付指定片段。摘录时用原文作答，重复片段用 parts 明确起止位置。'};
export const deliveryRequirementSchema={type:'object',additionalProperties:false,required:['source','quote'],properties:{
  source:{type:'string',minLength:1,maxLength:180},quote:{type:'string',minLength:1,maxLength:800},
  selection:excerptSelectionSchema,lines:{type:'integer',minimum:1,maximum:32000},items:{type:'integer',minimum:1,maximum:24},
  region:{type:'array',minItems:4,maxItems:4,items:{type:'number',minimum:0,maximum:1},description:'限定原页归一化矩形内的完整文字行。'},
  fields:{type:'array',minItems:1,maxItems:24,items:{type:'string',minLength:1,maxLength:120},description:'用户点名的原文字段，按要求交付的顺序填写。每项对应一个片段。'},
  max_chars:{type:'integer',minimum:1,maximum:32000},
  file:{type:'string',minLength:1,maxLength:120},page:{type:'integer',minimum:1},order:{type:'string',enum:['source','requested']}},
  description:'用 message 和用户原话限定选区。'};
export const outputSchema={type:'object',additionalProperties:false,required:['format'],
  properties:{requirement:deliveryRequirementSchema,format:{type:'string',enum:formats},selection:excerptSelectionSchema,separator:{type:'string',maxLength:32},
    items:{type:'array',minItems:1,maxItems:24,uniqueItems:true,items:{type:'string',maxLength:240},description:'按交付顺序选取已读行引用。与 parts 二选一。'},
    parts:{type:'array',minItems:1,maxItems:24,items:{type:'object',additionalProperties:false,required:['ref'],
      properties:{ref:{type:'string',minLength:1,maxLength:180},quote:{type:'string',minLength:1,maxLength:4000},
        start:{type:'integer',minimum:0},end:{type:'integer',minimum:1}}}}},
  description:'按用户要求交付。value 仅值，fields 带名称，verbatim 原文。parts 按顺序引用已读来源或观察，指定 quote 或起止位置，结束位置不含。'};
export const readOutputSchema={type:'string',enum:formats,description:'摘录原文用 verbatim，取值用 value，可指定字段与顺序。'};
// Locators are derived from the delivered source. Rebuild offsets on use instead
// of keeping a second copy of the text or trusting positions from the model.
function lines(ref:string,text:string){
  const digest='L'+sha256(JSON.stringify([ref,text])).slice(0,14);
  return Array.from(text.matchAll(/[^\r\n]+/gu),({0:line,index})=>{
    const field=/^([^:：=\t]{1,120})[:：=\t][ \t]*(.+)$/u.exec(line);
    return {ref:digest+index!.toString(36),start:index!,end:index!+line.length,field:field?.[1],value:field?.[2]};
  });
}
// Use already delivered OCR only. Never infer a rule, rewrite text or authorize a read.
export function readingHints(task:TaskContext,withLines=task.intent==='consult') {
  const labels=new Set<string>();
  const locators:{file:string;page?:number;field:string;ref:string}[]=[];
  const groups=new Map<string,Map<string,string>>();
  for(const ref of [...task.observations.keys()].slice(-12)){
    const src=task.textSource(ref);
    if(src?.kind!=='ocr'||!src.text||src.crop||!src.file) continue;
    const page=JSON.stringify([src.file,src.page]);
    for(const row of lines(ref,src.text).slice(0,100)){
      const field=row.field?.trim();
      if(!field||!row.value||field.length>40) continue;
      labels.add(field);
      locators.push({file:src.file,page:src.page,field,ref:row.ref});
      const key=JSON.stringify([field,row.value.trim()]);
      const seen=groups.get(key)??new Map<string,string>();
      seen.set(page,row.ref);
      groups.set(key,seen);
    }
  }
  return {fields:[...labels].slice(-16),...(withLines&&{locators:locators.slice(-12)}),repeated:[...groups.values()].filter(g=>g.size>1)
    .slice(0,6).map(g=>[...g.values()])};
}
export function excerpts(ref:string,text:string,offset=0){
  const rows=lines(ref,text);
  return {items:rows.slice(offset,offset+24).map(({ref,start,end,field})=>({ref,field,text:text.slice(start,end)})),
    next_item:rows.length>offset+24?offset+24:undefined};
}
// Resolve a line only against the current page. Its identity cannot confer declaration rights.
export function selectedLine(task:TaskContext,id:string){
  // A handle is a locator, never a grant. Resolve it against live, visible sources only.
  const compact=/^L[0-9a-f]{14}[0-9a-z]+$/.test(id);
  const [prior,digest,offset]=id.split('~');
  const refs=compact?[...task.lineSources()]
    .filter(key=>{
      const src=task.textSource(key);
      return src?.text&&src.kind!=='message'&&id.startsWith('L'+sha256(JSON.stringify([key,src.text])).slice(0,14));
    }):[prior];
  if(refs.length!==1) return;
  const ref=refs[0],source=task.textSource(ref);
  if(!source?.text||source.kind==='message') return;
  if(!compact&&(digest!==sha256(source.text).slice(0,16)||id!==ref+'~'+digest+'~'+offset)) return;
  const row=lines(ref,source.text).find(r=>compact?r.ref===id:String(r.start)===offset);
  if(row) return {...row,source:ref,text:source.text.slice(row.start,row.end)};
}
// Resolve before requesting access, then bind the same row again after approval.
export function rereadTarget(task:TaskContext,id:string){
  const row=selectedLine(task,id);
  const source=row&&task.textSource(row.source);
  if(!row||source?.kind!=='ocr'||source.crop||!source.file||!source.page)
    return reject('请选择当前文件原页中的文字行。');
  return {row,source,file:source.file,page:source.page};
}
export function lineDifferences(first:string,second:string){
  const a=Array.from(first),b=Array.from(second);
  let i=0,j=0;
  while(i<a.length&&a[i]===b[i]) i++;
  if(i===a.length&&i===b.length) return;
  while(j<Math.min(a.length,b.length)-i&&a[a.length-j-1]===b[b.length-j-1]) j++;
  return {at:i+1,first:a.slice(i,a.length-j).join(''),second:b.slice(i,b.length-j).join('')};
}
// Keep the first observation intact. A second reading has its own page-bound reference.
export function lineRegion(task:TaskContext,id:string,file:string,page:number,size?:number[]){
  const {row,source}=rereadTarget(task,id);
  if(source.file!==file||source.page!==page||!size?.every(n=>n>0))
    return reject('请选择当前文件原页中的文字行。');
  const index=source.text!.slice(0,row.start).split('\n').length-1;
  const box=source.boxes?.[index];
  if(!box||!bboxOk(box)) return reject('该行缺少位置，请查看原页。');
  const pad=(box[3]-box[1])*.25;
  const crop=box.map((v,i)=>{
    const n=size[i%2], edge=(v+(i<2?-pad:pad))*n;
    return Math.max(0,Math.min(1,(i<2?Math.floor(edge):Math.ceil(edge))/n));
  });
  return {crop,original:row.text,ref:id};
}
export function originalBox(crop:number[],box:number[]){
  if(!bboxOk(crop)||!bboxOk(box)) return reject();
  return box.map((v,i)=>crop[i%2]+v*(crop[i%2+2]-crop[i%2]));
}
function fromItems(task:TaskContext,request:OutputRequest):OutputRequest{
  const {items,...rest}=request;
  if(rest.parts||!items?.length||items.length>24||!strictOutput(rest)) return reject();
  const parts=items.map((id,i)=>{
    const row=selectedLine(task,id);
    if(!row) return reject('第 '+(i+1)+' 项未找到有效原文，请从已读行中选择。');
    const {start,end,value,source:ref}=row;
    return {ref,start:request.format==='value'&&value?end-value.length:start,end};
  });
  const out={...rest,parts};
  checkSelection(task,out,{source:'',quote:''});
  return out;
}
export function requestOutput(task:TaskContext,request:OutputRequest,issue:string,intent?:Intent):OutputContract {
  if(request.items) request=fromItems(task,request);
  if(!formats.includes(request.format)||!task.issues.some(i=>i.id===issue)||request.parts&&!strictOutput(request)) return reject();
  if(request.selection&&(!strictOutput(request)||!['whole','excerpt'].includes(request.selection))) return reject();
  if(request.selection==='whole'&&request.parts?.some(p=>p.quote!==undefined||p.start!==undefined||p.end!==undefined)) return reject();
  const existing=task.outputs.get(issue);
  if(strictOutput(existing)&&!strictOutput(request)) return reject('请保留原文交付。');
  const split=!!existing?.requirement&&!!request.parts?.some(p=>p.scope)&&!request.requirement;
  const prior=split?[existing.requirement!]:existing?.parts?.flatMap(p=>p.scope?[p.scope]:[])??[];
  const scoped=request.parts?.filter(p=>p.scope)??[];
  if(prior.length&&request.parts?.length===prior.length&&!scoped.length&&request.parts.every(bounded)){
    request={...request,parts:request.parts.map((p,i)=>({...p,scope:prior[i]}))};
    scoped.push(...request.parts!);
  }
  if(scoped.length||prior.length){
    if(scoped.length!==request.parts?.length||scoped.some(bounded)&&!scoped.every(bounded)||
      prior.some((scope,i)=>!isDeepStrictEqual(scope,scoped[i]?.scope))) return reject('请保留各段要求并逐段指定原文。');
    for(const {scope,...part} of scoped){
      const one={format:request.format,parts:[part],requirement:scope};
      const contract=validateRange(task,one,issue,intent);
      if(bounded(part)) exactAnswer(task,contract,'');
    }
    if(scoped.every(bounded)) checkSelection(task,request,{source:'',quote:''});
  }
  return validateRange(task,request,issue,intent,split?undefined:existing?.requirement);
}
function validateRange(task:TaskContext,request:OutputRequest,issue:string,intent?:Intent,previous?:DeliveryRequirement) {
  const supplied=request.requirement;
  const requirement=supplied&&supplied.source===task.messageRef?{...supplied,source:'message'}:supplied??previous;
  if(requirement){
    const {source,quote,lines,items,file,selection,page}=requirement;
    const original=task.messages.at(-1)!;
    if(!strictOutput(request)||!['message',task.messageRef].includes(source)||!quote.trim()||
       !original.includes(quote)||original.indexOf(quote)!==original.lastIndexOf(quote))
      return reject('交付范围需要引用本次用户要求中的一段原话。');
    if(previous&&request.requirement&&Object.entries(previous).some(([k,v])=>!isDeepStrictEqual(requirement[k as keyof DeliveryRequirement],v)))
      return reject('新的选区须保留用户已指定的交付范围。');
    if(selection&&request.selection&&request.selection!==selection) return reject('读取范围与要求交付的范围不同，请核对选区。');
    if(lines!==undefined&&(!Number.isSafeInteger(lines)||lines<1)||items!==undefined&&(!Number.isSafeInteger(items)||items<1))
      return reject('请核对条目数和行数。');
    if(selection==='whole'&&request.parts?.some(bounded)) return reject('全文不能同时指定局部。');
    if(requirement.region&&!bboxOk(requirement.region)||requirement.max_chars!==undefined&&
        (!Number.isSafeInteger(requirement.max_chars)||requirement.max_chars<1)||
        requirement.fields?.some(field=>!field.trim()||!quote.includes(field)))
      return reject('请按用户原话核对字段、长度或原图范围。');
    if(request.parts?.length){
      if(items&&request.parts.every(bounded)&&request.parts.length!==items) return reject('需要按要求选取 '+items+' 个片段。');
      if(request.parts.every(bounded)) checkSelection(task,request,requirement);
      let prior:ReturnType<typeof sliceSource>|undefined,offset=0;
      for(const p of request.parts) {
        const part=sliceSource(task,p),s=part.source;
        if(s.kind==='message'||file&&task.file(file).id!==s.file||page&&page!==s.page)
          return reject('所选片段与指定的材料或页码不一致。');
        if(requirement.order==='source'&&s.file===prior?.source.file&&prior){
          const same=s.id&&s.id===prior.source.id||s.page&&s.page===prior.source.page;
          if((s.page??0)<(prior.source.page??0)||same&&part.from<offset||
            s.kind==='document'&&s.id&&prior.source.id&&Number(s.id.split(':')[1])<Number(prior.source.id.split(':')[1]))
            return reject('片段需按原文顺序选取，范围不能重叠。');
        }
        prior=part;offset=part.to;
      }
    }
  }
  const out={...structuredClone(request),...(requirement&&{requirement:structuredClone(requirement),
    selection:requirement.selection??request.selection}),issue,intent,revision:task.version,request:task.messageRef};
  if(request.parts) {
    const parts=request.parts.map(p=>sliceSource(task,p));
    if(out.selection==='excerpt'&&request.parts.some(bounded)&&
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
    return {source,from:0,to:0};
  }
  const from=p.start??(p.quote!==undefined?text.indexOf(p.quote):0);
  if(p.quote!==undefined&&p.start===undefined&&p.end===undefined&&text.lastIndexOf(p.quote)!==from) return reject();
  const to=p.end??(p.quote!==undefined?from+p.quote.length:text.length);
  const selected=text.slice(from,to);
  if(!(Number.isSafeInteger(from)&&Number.isSafeInteger(to)&&0<=from&&from<to&&to<=text.length)||
    p.quote!==undefined&&selected!==p.quote) return reject();
  return {source,selected,from,to};
}

// Fields are compared to literal labels chosen by Pi and anchored in the
// user's request. Never infer a label or the wanted order from a test rule.
function checkSelection(task:TaskContext,request:OutputRequest,limit:DeliveryRequirement){
  if(limit.fields&&limit.fields.length!==request.parts?.length) return reject('请逐项核对用户点名的字段。');
  const spans=new Map<string,[number,number][]>();
  for(const [index,p] of request.parts!.entries()){
    const {source,from,to,selected}=sliceSource(task,p);
    if(source.text===undefined||selected===undefined) return reject();
    const key=source.id??p.ref;
    const prior=spans.get(key)??[];
    if(prior.some(([a,b])=>a<to&&from<b)) return reject('同一片段被重复选取。');
    prior.push([from,to]);spans.set(key,prior);
    const left=source.text.slice(0,from);
    const first=left.split('\n').length-1;
    if(limit.region){
      const [x,y,right,bottom]=limit.region;
      for(let i=first;i<first+selected.split('\n').length;i++){
        const box=source.boxes?.[i];
        if(!box||!bboxOk(box)||box[0]<x||box[1]<y||box[2]>right||box[3]>bottom)
          return reject('片段不在指定区域的完整文字行内。');
      }
    }
    const field=limit.fields?.[index];
    if(field){
      const start=Math.max(left.lastIndexOf('\n'),left.lastIndexOf('\t'),left.lastIndexOf('|'))+1;
      const cell=source.text.slice(start).split(/[\r\n\t|]/u,1)[0];
      const part=cell.trim();
      const rest=part.slice(field.length);
      if(!part.startsWith(field)||!/^(\s|[:：=])/u.test(rest)) return reject('第 '+(index+1)+' 项的原文字段不符。');
      const wanted=request.format==='value'?rest.replace(/^\s*[:：=]?\s*/u,''):part;
      if(!wanted||selected!==wanted||to!==start+cell.trimEnd().length)
        return reject('请核对第 '+(index+1)+' 项的完整原值、单位和字段名。');
    }
  }
}

export function recordRead(task:TaskContext,issue:string,ref:string,intent?:Intent,format?:DeliveryFormat,
  selection?:ExcerptSelection,requirement?:DeliveryRequirement) {
  const previous=task.outputs.get(issue);
  const current=task.forIssue(issue).intent;
  // A temporary display format is not a request to change the final output.
  if(format&&intent!=='consult') return bindDelivery(task,issue,ref,undefined,selection);
  if(current&&current!=='consult') return;
  intent=task.initialIntent(issue,intent);
  if(current!=='consult'&&intent!=='consult') format=undefined;
  if(requirement&&format&&previous?.parts?.length&&previous.format===format&&
    (previous.requirement||previous.parts.every(p=>p.scope))&&!previous.parts.some(bounded)){
    const parts=previous.parts.map(p=>({...p,scope:p.scope??previous.requirement}));
    if(!parts.some(p=>p.ref===ref&&isDeepStrictEqual(p.scope,requirement))){
      if(parts.length>=24) return reject();
      parts.push({ref,scope:requirement});
      task.stage({intent,output:{format,parts,selection:'excerpt'}},issue).apply();
      return task.outputs.get(issue);
    }
    return previous;
  }
  if(intent||format) task.stage({intent,...(format&&(!previous||requirement)&&
    {output:{format,selection,requirement}})},issue).apply();
  return bindDelivery(task,issue,ref,format,selection);
}

export function bindDelivery(task:TaskContext,issue:string,ref:string,format?:DeliveryFormat,selection?:ExcerptSelection){
  const previous=task.outputs.get(issue);
  const source=task.textSource(ref);
  const scope=previous?.requirement;
  // Deferred page delivery may complete after a new selection. Do not bind
  // an exploratory read to a different document or to a later user request.
  if(!source||scope&&(scope.file&&task.file(scope.file).id!==source.file||scope.page&&scope.page!==source.page||
      (scope.fields||scope.region)&&source.kind==='image')) return;
  const id=source.id??ref;
  const continuation=previous?.parts?.some(p=>task.textSource(p.ref)?.next===id);
  if(!format&&(!previous||previous.parts?.length&&!continuation||!strictOutput(previous))) return;
  // Reading a page never upgrades a previously requested passage to a full copy.
  const request={format:format??previous!.format,selection:previous?.requirement?.selection??selection??(!format||format===previous?.format?previous?.selection:undefined)};
  if(!request.selection) delete request.selection;
  // A repeated read must not widen or reorder an explicit selection.
  // Replacing the selected passages requires a new output contract.
  if(previous?.parts?.some(p=>p.scope)||previous?.format===request.format&&previous.parts?.some(bounded)) return previous;
  const explicit=strictOutput(request);
  if(scope&&previous?.parts?.some(p=>p.ref===ref)) return previous;
  if(scope&&previous?.parts?.length&&!continuation&&scope.order==='source') return previous;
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
// Surface only line references from the current, already delivered material.
export function excerptOptions(task:TaskContext) {
  return [...task.outputs.values()].filter(c=>strictOutput(c)&&c.request===task.messageRef&&c.revision===task.version)
    .flatMap(c=>(c.parts??[]).flatMap(p=>{
      const source=task.textSource(p.ref);
      if(!source?.text||source.kind!=='ocr'||source.crop||bounded(p)) return [];
      const fields=(p.scope??c.requirement)?.fields;
      return lines(p.ref,source.text).filter(row=>!fields?.length||row.field&&fields.includes(row.field))
        .map(row=>({line:row.ref,field:row.field,page:source.page}));
    })).slice(0,12);
}
export function needsExcerptSelection(task:TaskContext,answer:string) {
  const eligible=[...task.outputs.values()].some(c=>strictOutput(c)&&(!!c.requirement||c.parts?.some(p=>p.scope)||c.parts?.some(p=>!bounded(p)&&
    (c.selection==='excerpt'||task.textSource(p.ref)?.kind==='ocr'&&c.selection!=='whole'))));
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
  if(contract.parts.some(p=>p.scope&&!bounded(p))) return reject('请按交付顺序为每段原文指定选区。');
  const visual=parts.some(p=>p.source.kind==='image');
  // The reader chooses the segment. Never remove a presumed field name or punctuation.
  // Visual-only answers are observations, not verified transcripts.
  const implicit=parts.every(({part})=>!bounded(part));
  let text='';
  let sources=parts.map(p=>p.part.ref);
  let spans=parts.map(p=>({ref:p.part.ref,start:p.from,end:p.to}));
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
      spans=spans.flatMap((p,i)=>{
        const range=ranges[i];
        const from=Math.max(range.start,selected.start),to=Math.min(range.end,selected.end);
        return to>from?[{ref:p.ref,start:p.start+from-range.start,end:p.start+to-range.start}]:[];
      });
      sources=ranges.filter(r=>r.start<selected.end&&selected.start<r.end).map(r=>r.ref);
      text=text.slice(selected.start,selected.end);
    } else if(contract.format!=='verbatim'||parts.some(p=>p.source.kind!=='document')) return reject();
  }
  if(!text.trim()||text.length>32000||/\u0000/.test(text)) return reject();
  const limit=contract.requirement;
  if(limit){
    if(limit.max_chars&&Array.from(text).length>limit.max_chars) return reject('摘录内容超过用户指定长度。');
    if(limit.region||limit.fields) {
      if(visual||!contract.parts.every(bounded)) return reject('需要指定每一项原文的准确位置。');
      checkSelection(task,contract,limit);
    }
    const lines=text.split(/\r\n?|\n/).length;
    if(limit.lines&&limit.lines!==lines) return reject('已选 '+lines+' 行，需要 '+limit.lines+' 行。');
    if(limit.items&&(limit.items!==parts.length||parts.some(p=>!bounded(p.part))))
      return reject('请为要求的 '+limit.items+' 个片段逐一提供出处和起止位置。');
    if(limit.selection==='excerpt'&&visual) return reject('精确选区需要可逐字核对的文字来源。');
  }
  return {text,spans:visual?[]:spans,scope_checked:!!(limit||contract.parts.every(p=>p.scope))&&!visual,kind:visual?'visual_observation':'matched_text',source_matched:!visual,sources,
    format:contract.format,issue:contract.issue,digest:sha256(text),length:text.length};
}
