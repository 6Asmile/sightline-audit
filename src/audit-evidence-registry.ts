import { nativeBox } from './annotation-box.ts';
import { AuditError } from './config.ts';
import type { Evidence, Material, Task } from './protocol.ts';
import type { sourceText } from './ocr-verification.ts';

export type ObservationState = 'readable' | 'occluded' | 'absent' | 'unreadable';
export type EvidenceRef = { source_id: string; quote_id?: string };
export type ImageSource = Evidence & {id:string; kind:'ocr'|'vision'; state:ObservationState; role:string; observed_region?:number[]; check_id?:string; assessment?:'satisfied'|'violated'|'unknown'; table_complete?:boolean; carrier?:'outer'|'attached_tag'; void_mark?:boolean};
const observationStates = new Set<unknown>(['readable','occluded','absent','unreadable']);

export class AuditEvidenceRegistry {
  private readonly images = new Map<string,ImageSource>();
  private readonly seen = new Map<string,ImageSource>();
  private readonly quotes = new Map<string,string>();
  private readonly metadata = new Map<string,{field:string;value:unknown}>();
  private nextOcr = 0;
  private nextVision = 0;

  constructor(task:Task, documents:string[], additionalQuotes:string[] = []) {
    for (const text of new Set([...documents.flatMap(text=>text.split(/(?<=[。！？；\n])/u)
      .map(clause=>clause.trim()).filter(Boolean)), ...additionalQuotes])) {
      this.quotes.set('Q'+(this.quotes.size+1),text);
    }
    for (const [field,value] of Object.entries(task.metadata)) this.metadata.set('M'+(this.metadata.size+1),{field,value});
  }

  context() {
    return {quotes:Object.fromEntries(this.quotes),metadata:Object.fromEntries(this.metadata)};
  }

  index() { return [...this.images.values()].map(source => structuredClone(source)); }

  private add(source:Omit<ImageSource,'id'>) {
    const key=JSON.stringify(source);
    const existing=this.seen.get(key);
    if (existing) return existing;
    const id=source.kind==='ocr' ? 'O'+(++this.nextOcr) : 'V'+(++this.nextVision);
    const item={...source,id};
    this.images.set(id,item);
    this.seen.set(key,item);
    return item;
  }

  addOcr(lines:ReturnType<typeof sourceText>, role:string) {
    return lines.map(({text,bbox,material_id,page_index})=>this.add({
      fact:text,bbox,material_id,page_index,role,kind:'ocr',state:'readable',
    }));
  }

  addVision(raw:unknown, material:Material, checkId?:string, observedRegion?:number[]) {
    const observation=raw as {facts?:unknown;assessment?:unknown}|null;
    const facts=observation?.facts;
    if (!Array.isArray(facts)) throw new AuditError('evidence_invalid','局部观察必须返回 facts 列表。');
    return facts.slice(0,24).flatMap(row=>{
      if (!row || typeof row.fact!=='string' || !row.fact.trim() || row.fact.length>1500 || !observationStates.has(row.state)) return [];
      const bbox=nativeBox(row.bbox_2d);
      if (row.bbox_2d!==undefined && !bbox) return [];
      const emittedAssessment=row.assessment ?? (facts.length===1?observation?.assessment:undefined);
      const assessment=emittedAssessment==='satisfied' || emittedAssessment==='violated' || emittedAssessment==='unknown' ?
        emittedAssessment : undefined;
      return [this.add({fact:row.fact,state:row.state,kind:'vision',role:material.role,
        ...(observedRegion&&{observed_region:[...observedRegion]}),
        ...(checkId && assessment && {check_id:checkId,assessment}),...(row.table_complete===true && {table_complete:true}),
        ...(row.carrier==='outer' || row.carrier==='attached_tag' ? {carrier:row.carrier} : {}),
        ...(typeof row.void_mark==='boolean' && {void_mark:row.void_mark}),
        material_id:material.material_id,page_index:material.page_index,...(bbox && {bbox})})];
    });
  }

  addProgramEvidence(proof:Evidence, task:Task):EvidenceRef {
    const material=task.materials.find(item=>item.material_id===proof.material_id && item.page_index===proof.page_index);
    if (!material) throw new AuditError('evidence_invalid','结构化核验引用了当前任务之外的页。');
    const normalized=(value:string)=>value.normalize('NFKC').replace(/\s+/gu,'');
    const exact=[...this.images.values()].find(item=>item.kind==='ocr' && item.material_id===proof.material_id &&
      item.page_index===proof.page_index && JSON.stringify(item.bbox)===JSON.stringify(proof.bbox) &&
      normalized(item.fact)===normalized(proof.fact));
    const {material_id,page_index,bbox,fact}=proof;
    const source=exact ?? this.add({material_id,page_index,role:material.role,fact,bbox,kind:'vision',state:'readable'});
    const quote=proof.rule_quote;
    const quoteId=quote===undefined ? undefined : [...this.quotes].find(([,text])=>text===quote)?.[0];
    if (quote!==undefined && !quoteId) {
      const quote_id='Q'+(this.quotes.size+1);
      this.quotes.set(quote_id,quote);
      return {source_id:source.id,quote_id};
    }
    return {source_id:source.id,...(quoteId && {quote_id:quoteId})};
  }

  image(sourceId:string) {
    const source=this.images.get(sourceId);
    if (!source) throw new AuditError('evidence_invalid','原图证据只能引用本单 OCR 或图像观察的来源 ID。');
    return source;
  }

  resolve(ref:EvidenceRef) {
    const source=this.image(ref.source_id);
    const quote=ref.quote_id===undefined ? undefined : this.quotes.get(ref.quote_id);
    if (ref.quote_id!==undefined && quote===undefined)
      throw new AuditError('evidence_invalid','请选择冻结规则的引文 ID。');
    const {material_id,page_index,bbox,fact}=source;
    return {source,evidence:{material_id,page_index,fact,...(bbox && {bbox}),...(quote && {rule_quote:quote})}};
  }

  reference(proof:Evidence):EvidenceRef {
    const source=[...this.images.values()].find(row=>row.material_id===proof.material_id &&
      row.page_index===proof.page_index && row.fact===proof.fact);
    if (!source) throw new AuditError('evidence_invalid','文本提交的证据必须与已登记的源页事实一致。');
    const quote=proof.rule_quote;
    const quoteId=quote===undefined ? undefined : [...this.quotes].find(([,text])=>text===quote)?.[0];
    if (quote!==undefined && !quoteId) throw new AuditError('evidence_invalid','请选择冻结规则的引文 ID。');
    return {source_id:source.id,...(quoteId && {quote_id:quoteId})};
  }
}
