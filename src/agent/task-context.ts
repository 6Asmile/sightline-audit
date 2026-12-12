import { isDeepStrictEqual } from 'node:util';
import { ValidationError, invalid, issuesOf, problem, type Problem } from './tool-problems.ts';
import { AuditError } from '../config.ts';
import { sha256 } from '../protocol.ts';
import { decimal } from '../verification.ts';
import { catalogRequirement } from '../chat-materials.ts';
import type { ChatFile } from '../chat-store.ts';

type Data = Record<string,unknown>;
export type Citation = { source:string; quote:string };
export type Span = Citation & {offset:number};
export type FactSource = Citation & {fragments?:Citation[]};
export type Inquiry = {topic:string; refs:string[]; status:'open'|'supported'|'conflict'|'discarded'; question?:string};
export type Interpretation = {
  key:string; meaning:string; citations?:Citation[]; rationale:string;
  observation_refs?:string[]; related_files?:string[]; uncertain?:boolean;
  file?:string; page?:number; role?:string;
};
export type Gap = {missing:string; impact:string; checked?:string[]; can_investigate?:boolean; user_required?:boolean};
export type Intent = 'audit'|'preview'|'consult';
export type Amendment = {
  goal?:string; requested_scope?:string; unresolved?:string[]; plan?:string[];
  use_default_date?:boolean; declarations?:Data; sources?:Record<string,FactSource>; review_date?:string; remove?:string[];
  interpretations?:Interpretation[]; hypotheses?:Inquiry[]; intent?:Intent; clarification?:string;
  retire_files?:string[]; gap?:Gap;
};
export type Declaration = Span & {
  ref:string; spans:Span[]; replaces?:string; original_unit?:string;
  key:string; raw:unknown; value:unknown; at:string; active:boolean; unit?:string;
};
export type Reading = Omit<Interpretation,'citations'> & {ref:string; spans:Span[]};
export type Issue = {id:string; title:string};
const fail=(message:string):never=>{throw new AuditError('task_fact_invalid',message);};
const calendar = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
const normalize=(s:string)=>s.normalize('NFKC').trim();
const secret=/(?:\bsk-[\w-]{12,}|\bbearer\s+[\w.~-]{8,}|(?:password|api[_-]?key|cookie|authorization)\s*[:=]\s*\S+)/i;
const digest=(parts:unknown[])=>sha256(JSON.stringify(parts)).slice(0,16);
const boolText=new Map([['true',true],['false',false],['是',true],['否',false],['有',true],['无',false],['没有',false],['不是',false],['未有',false],['并非',false],['不含',false],['不具备',false],['含有',true],['具备',true]]);
const units=new Map<string,[string,number]>([
  ['g',['mass',1]],['grams',['mass',1]],['克',['mass',1]],['kg',['mass',1000]],['千克',['mass',1000]],
  ['mm',['length',1]],['毫米',['length',1]],['cm',['length',10]],['厘米',['length',10]],
  ['m',['length',1000]],['米',['length',1000]],['ml',['capacity',1]],['毫升',['capacity',1]],
  ['l',['capacity',1000]],['升',['capacity',1000]],
]);
const dates=/\b(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?!\d)/gu;

export function calendarDay(raw:string) {
  const m=Array.from(normalize(raw).matchAll(dates));
  if(m.length!==1 || m[0][0]!==normalize(raw)) return invalid('invalid_calendar','请明确一个完整的年月日。');
  const [,year,month,day]=m[0];
  const iso=[year,month.padStart(2,'0'),day.padStart(2,'0')].join('-');
  const time=Date.parse(iso);
  if(!Number.isFinite(time)||new Date(time).toISOString().slice(0,10)!==iso) return invalid('invalid_calendar','日期不存在，请核对年月日。');
  return iso;
}

function fields(data:Data,prefix=''): [string,unknown][] {
  if (!data || typeof data!=='object'||Array.isArray(data) || prefix.split('.').length>6) return fail('请核对申报字段的层级。');
  return Object.entries(data).flatMap(([k,v]):[string,unknown][]=>{
    const key=prefix+k;
    if (key.length>160||key.split('.').some(part=>!part||Object.hasOwn(Object.prototype,part)||part==='prototype'))
      return fail('申报字段名无效。');
    return v && typeof v==='object'&&!Array.isArray(v) ? fields(v as Data,key+'.') : [[key,v]];
  });
}
function valueFor(key:string,raw:unknown,quote:string,sourceText:string,offset:number,sourceUnit?:(unit:string)=>void) {
  const spec=catalogRequirement(key.replace(/^material_context\.[^.]+\./,'material_context.'));
  const unit=key.split('_').at(-1)!;
  const text=normalize(quote);
  const value=typeof raw==='string'?normalize(raw):raw;
  const invalid=(cause='type_mismatch')=>{throw new ValidationError('请核对「'+spec.label+'」的类型、单位和原文出处。',[problem(cause,'')]);};
  const choice=spec.choices?.find(([code,label])=>code===value&&text===label);
  if(choice) return choice[0];
  if(spec.type==='date'){
    const day=calendarDay(String(value));
    if(![...text.matchAll(dates)].some(m=>calendarDay(m[0])===day)) return invalid();
    return day;
  }
  if(spec.type==='boolean'||typeof value==='boolean'){
    const b=boolText.get(String(value));
    const tokens=[...sourceText.matchAll(/\btrue\b|\bfalse\b|没有|不是|未有|并非|不含|不具备|含有|具备|是|否|有|无/gu)]
      .filter(m=>m.index>=offset&&m.index+m[0].length<=offset+text.length);
    if (b===undefined||!tokens.length||tokens.some(m=>boolText.get(m[0])!==b)) return invalid();
    return b;
  }
  if(spec.type==='number'||typeof value==='number'){
    const m=/^([+-]?\d+(?:\.\d+)?)\s*([A-Za-z]+|毫米|厘米|千克|毫升|米|升|克)?$/u.exec(String(value));
    if(!m) return invalid();
    const proposed=decimal(m[1]);
    if(!proposed) return invalid();
    const from=units.get(m[2]?.toLowerCase()??unit),to=units.get(unit);
    if(m[2]&&(!from||!to||from[0]!==to[0])) return invalid('unit_mismatch');
    const n=proposed.n*BigInt(from?.[1]??1);
    const d=proposed.d*BigInt(to?.[1]??1);
    const found=Array.from(sourceText.matchAll(/(?<![\d.+-])([+-]?\d+(?:\.\d+)?)\s*([A-Za-z]+|毫米|厘米|千克|毫升|米|升|克)?/gu))
      .find(match=>{
        const [,num,suffix]=match;
        if(match.index<offset||match.index+num.length>offset+text.length) return false;
        const literal=decimal(num),actual=units.get(suffix?.toLowerCase());
        if(!literal||(m[2]&&!actual)||(to&&suffix&&!actual)||(actual&&to&&actual[0]!==to[0])) return false;
        // A converted value needs the original unit inside the citation. Including only the
        // digits cannot make the same number valid under an arbitrary new unit.
        if(to&&actual&&actual[1]!==to[1]&&match.index+match[0].length>offset+text.length) return false;
        return literal.n*BigInt(to&&actual?actual[1]:to?.[1]??1)*proposed.d===n*literal.d;
      });
    if(!found) return invalid(to?'unit_mismatch':'type_mismatch');
    const number=Number(n)/Number(d);
    const roundTrip=decimal(String(number));
    if(!roundTrip||roundTrip.n*d!==n*roundTrip.d||(/_(?:count|quantity)$/.test(key)&&!Number.isSafeInteger(number))) return invalid();
    if(to&&found[2]) sourceUnit?.(found[2]);
    return number;
  }
  if(spec.type==='list'&&!Array.isArray(value)) return invalid();
  const values=Array.isArray(value)?value:[value];
  if(!values.length||!values.every(v=>['string','number'].includes(typeof v)&&normalize(String(v))&&text.includes(normalize(String(v))))) return invalid();
  return value;
}

export function attachmentRef(id:string) {return 'f'+sha256(id).slice(0,12);}

// Facts may originate only from messages or an explicitly read declaration.
// Image observations and tool answers have separate namespaces.
export class TaskContext {
  private readonly sources=new Map<string,string>();
  private readonly aliases=new Map<string,string>();
  private readonly retired=new Set<string>();
  private readonly files=new Map<string,ChatFile>();
  private readonly addedAt=new Map<string,number>();
  readonly facts:Declaration[]=[];
  readonly observations=new Map<string,Data>();
  private readonly searchText=new Map<string,string>();
  readonly issues:Issue[]=[{id:'single',title:'当前事项'}];
  readonly candidates=new Set<string>();
  readonly selections=new Map<string,Data>();
  readonly drafts=new Map<string,Data>();
  readonly committed=new Map<string,string>();
  readings:Reading[]=[];
  hypotheses:Inquiry[]=[];
  intent?:Intent;
  clarification?:string;
  gap?:Gap;
  private readonly requests:string[]=[];
  readonly defaultDate:string;
  private revision=0;
  private epoch=0;
  private dateCandidates:string[]=[];
  private unclassifiedDates:string[]=[];
  private dateLocked=false;
  private goal='';
  private requestedScope='';
  plan:string[]=[];
  unresolved:string[]=[];
  readonly turn:string;
  constructor(turn:string,prompt:string,files:ChatFile[],now=new Date()) {
    this.turn=turn;
    this.defaultDate=calendar.format(now);
    this.addMessage(prompt,files);
  }
  addMessage(prompt:string,files:ChatFile[]) {
    if(this.revision) {
      const ref='turn:'+this.turn+':'+this.revision;
      this.sources.set(ref,this.sources.get('message')!);
      for(const [alias,id] of this.aliases) if(id==='message') this.aliases.set(alias,ref);
      for(const fact of this.facts) if(fact.source==='message') fact.source=ref;
      for(const row of [...this.facts,...this.readings]) {
        for(const span of row.spans) if(span.source==='message') span.source=ref;
      }
      this.intent=undefined;
      this.clarification=undefined;
      this.gap=undefined;
      this.hypotheses=[];
      this.unresolved=[];
      this.plan=[];
    }
    this.revision++;
    this.epoch++;
    this.sources.set('message',prompt);
    this.aliases.set('M'+digest([this.turn,this.revision]),'message');
    this.requests.push(prompt);
    for(const f of files) this.include(f);
    this.selections.clear();
    this.candidates.clear();
    // A labelled review date is a data field. Never infer one from arbitrary dates on a page.
    const explicit=Array.from(normalize(prompt).matchAll(/(?:审[核单查]|核验|评审)(?:基准)?日期\s*[:为是]?\s*(\d{1,4}[-/.年]\d{1,2}[-/.月]\d{1,4}日?)/gu));
    if(explicit.length) {
      this.dateProblem=true;
      this.dateCandidates=[];
      this.unclassifiedDates=[];
      this.dateLocked=true;
      try {
        this.dateCandidates=[...new Set(explicit.map(m=>calendarDay(m[1])))];
        if(this.dateCandidates.length===1) {
          this.dateLocked=false;
          // The same day can also appear earlier as a document date. Cite the labelled
          // occurrence so a valid review day never borrows that earlier span.
          this.update({review_date:explicit[0][1],sources:{review_date:{source:'message',quote:explicit[0][0]}}});
        }
      } catch { /* allow clarification in the same conversation */ }
    } else {
      const unassigned=[...normalize(prompt).matchAll(dates)]
        .filter(m=>!/(?:有效期至|有效期|生产日期|出厂日期|作废日期|签发日期|到期日|失效日期|撤回日期)\s*[:为是]?\s*$/u.test(normalize(prompt).slice(0,m.index)))
        .map(m=>m[0]);
      if(unassigned.length) {
        this.dateLocked=false;
        this.dateCandidates=[];
        this.unclassifiedDates=unassigned;
        this.dateProblem=true;
      }
    }
  }
  private dateProblem=false;
  addSource(ref:string,text:string) {
    if(this.retired.has(ref.split(':')[0])||ref==='message'||this.aliases.has(ref)) return;
    const old=this.sources.get(ref);
    if(old!==undefined&&old!==text) return invalid('source_retired','来源内容已变化，请重新读取。','sources');
    this.sources.set(ref,text);
    this.epoch++;
    const kind=ref.startsWith('turn:')?'M':'D';
    this.aliases.set(kind+digest([this.turn,ref]),ref);
  }
  get version(){return this.revision;}
  get messageRef(){return this.aliasOf('message');}
  aliasOf(raw:string) {return [...this.aliases].find(([,source])=>source===raw)?.[0]??raw;}
  sourceDirectory() {
    return [...this.aliases].flatMap(([ref,key])=>{
      const content=this.sources.get(key);
      if(!content||this.retired.has(key.split(':')[0])) return [];
      return [{ref,current:key==='message',kind:ref.startsWith('M')?'message':'declaration',
        excerpt:secret.test(content)?undefined:content.slice(0,128),length:content.length}];
    });
  }
  private alternatives(value?:string) {
    return [...this.aliases].filter(([,id])=>this.sources.has(id)&&!this.retired.has(id.split(':')[0])&&
      (!value||normalize(this.sources.get(id)??'').includes(normalize(value))))
      .map(([ref])=>ref).reverse();
  }
  // Work on a private snapshot. The caller publishes only after cross-tool checks succeed.
  stage(patch:Amendment) {
    const epoch=this.epoch;
    const state:TaskContext=Object.assign(Object.create(TaskContext.prototype),structuredClone(this));
    state.update(patch);
    let applied=false;
    return {state,apply:()=>{
      if(applied||this.epoch!==epoch) throw new AuditError('revision_conflict','原要求已更新。');
      applied=true;
      Object.assign(this,state);
    }};
  }
  file(id:string) {
    const f=[...this.files.values()].find(row=>row.id===id||attachmentRef(row.id)===id);
    if(!f||this.retired.has(f.id)) {
      const files=[...this.files.values()].filter(row=>!this.retired.has(row.id)).slice(-12);
      throw new AuditError('chat_file_missing','请核对当前附件引用。可用资料 '+files.map(row=>
        attachmentRef(row.id)+(row.pages?' 共 '+row.pages+' 页':'')).join('、'));
    }
    return f;
  }
  include(file:ChatFile) {
    this.epoch++;
    this.files.set(file.id,file);
    if(!this.addedAt.has(file.id)) this.addedAt.set(file.id,this.revision);
  }
  observe(id:string,row:Data,text?:string) {
    if(row.file&&this.retired.has(String(row.file))) return;
    for(const [old,hit] of this.observations)
      if(old!==id&&row.scope&&hit.scope===row.scope) {this.observations.delete(old);this.searchText.delete(old);}
    this.epoch++;
    this.observations.set(id,row);
    if(text!==undefined) this.searchText.set(id,text);
    this.readings=this.readings.filter(r=>r.observation_refs?.every(ref=>this.observations.has(ref))!==false);
    this.hypotheses=this.supported(this.hypotheses);
  }
  // Restrictions apply to cached views and declaration spans, not just future reads.
  restrictViews(denyFiles:boolean,page?:number) {
    if(!denyFiles&&page===undefined) return;
    this.epoch++;
    const restricted=(id:string)=>this.files.has(id.split(':')[0]);
    for(const [id,observation] of this.observations) if(denyFiles||observation.page!==page){
      this.observations.delete(id);
      this.searchText.delete(id);
    }
    for(const id of this.sources.keys()) if(restricted(id)) this.sources.delete(id);
    for(const fact of this.facts) if(fact.spans.some(s=>restricted(s.source))||
      denyFiles&&fact.key.startsWith('material_context.')) fact.active=false;
    this.readings=this.readings.filter(row=>!row.spans.some(s=>restricted(s.source))&&
      (!row.file||(!denyFiles&&row.page===page))&&row.observation_refs?.every(ref=>this.observations.has(ref))!==false);
    this.hypotheses=this.supported(this.hypotheses);
  }
  private supported(rows:Inquiry[]) {
    const refs=new Set([...this.observations.keys(),...this.readings.map(r=>r.ref),...this.declared.map(f=>f.ref)]);
    return rows.filter(h=>h.refs.every(ref=>refs.has(ref)));
  }
  get messages() {return [...this.requests];}
  get declared() {return this.facts.filter(f=>f.active);}
  get objective() {return {goal:this.goal,requested_scope:this.requestedScope};}
  /** Only associate a role with a view of the same attachment and page.
   * The role remains an interpretation, never a visual or declared fact. */
  observationRoles() {
    return [...this.observations].flatMap(([ref,o])=>this.readings.flatMap(row=>
      row.role&&row.file&&row.file===o.file&&(row.page===undefined||row.page===o.page)
        ? [{ref,role:row.role,interpretation:row.ref}] : []));
  }
  /** An OCR line or a tool response is never a declaration source. */
  private locate({source,quote}:Citation,retired:string[],numeric=false):Span {
    source=this.aliases.get(source)??source;
    if(typeof source!=='string'||typeof quote!=='string'||!quote||quote.length>1500||secret.test(quote))
      return invalid('quote_mismatch','请只引用对应的申报内容。');
    const text=this.sources.get(source);
    const ref=this.aliasOf(source);
    if(!text||retired.includes(source.split(':')[0])||this.retired.has(source.split(':')[0]))
      return invalid(text?'source_retired':'source_missing','请引用用户消息或已读取的申报资料。','',
        text?ref:undefined,this.alternatives(quote));
    const literal=normalize(quote);
    // A digit inside an unrelated longer number is not an occurrence of a typed quantity.
    const offset=numeric&&/^[+-]?\d+(?:\.\d+)?$/.test(literal)
      ? [...normalize(text).matchAll(/(?<![\d.+-])[+-]?\d+(?:\.\d+)?(?![\d.])/gu)].find(m=>m[0]===literal)?.index??-1
      : normalize(text).indexOf(literal);
    if(!normalize(quote)||offset<0) {
      const alternatives=this.alternatives(quote);
      return invalid(alternatives.length?'wrong_message':'quote_mismatch','找不到对应原文，分散在多处的值可以分别引用。','',ref,alternatives);
    }
    return {source,quote,offset};
  }
  resolveRefs(refs:string[],fullText=false) {
    const index=new Map<string,{key?:string; text:string; role?:string}>();
    for(const item of this.sourceDirectory()) {
      const source=this.sources.get(this.aliases.get(item.ref)!)!;
      index.set(item.ref,{text:fullText?source:source.slice(0,220)});
    }
    for(const f of this.declared) index.set(f.ref,{key:f.key,text:f.spans.map(s=>s.quote).join(' ')});
    for(const f of this.readings) index.set(f.ref,{key:f.key,text:f.meaning,role:f.role});
    const roles=this.observationRoles();
    for(const [ref,item] of this.observations) {
      const related=[...new Set(roles.filter(r=>r.ref===ref).map(r=>r.role))];
      index.set(ref,{text:String((fullText?this.searchText.get(ref):undefined)??item.summary??''),role:related.length===1?related[0]:undefined});
    }
    return [...new Set(refs)].map(ref=>index.get(ref)??invalid('source_retired','资料已更新，请使用当前任务中仍有效的引用。','fact_refs',undefined,[...index.keys()]));
  }
  get date() {
    if(this.dateProblem) return invalid('date_unresolved','审核日期不明确，请确认本次核验使用哪一天。','review_date');
    return String(this.facts.find(f=>f.active&&f.key==='review_date')?.value??this.defaultDate);
  }
  get metadata() {
    const result:Data={};
    for(const fact of this.facts.filter(f=>f.active&&f.key!=='review_date')) {
      const parts=fact.key.split('.');
      let node=result;
      for(const k of parts.slice(0,-1)) node=(node[k]??={}) as Data;
      node[parts.at(-1)!]=structuredClone(fact.value);
    }
    return result;
  }
  update(patch:Amendment) {
    if(patch.remove?.includes('review_date')) return fail('更改审核日期时请提供新的日期。');
    const updates=fields(patch.declarations??{});
    if(updates.some(([key])=>key==='review_date'))
      return invalid('date_role_conflict','请将审核日期与商品申报分开。','review_date');
    if(updates.some(([k])=>/(?:^|\.)(?:access_?token|api_?key|password|secret|cookie|authorization)(?:\.|$)/i.test(k)))
      return fail('请只提供商品申报字段。');
    // A redundant echo of the platform day is not a declaration. A supplied citation
    // must always be verified, even when the literal happens to agree with the clock.
    const platform=!this.dateProblem&&!this.dateLocked&&!this.dateCandidates.length&&
      !this.declared.some(f=>f.key==='review_date');
    const echo=platform&&patch.review_date===this.defaultDate&&
      !Object.keys(patch.sources??{}).some(k=>k.replace(/^(?:declarations|metadata)\./,'')==='review_date');
    if(patch.review_date!==undefined&&!echo) updates.push(['review_date',patch.review_date]);
    // Accept only an unambiguous tool envelope. Never infer aliases for business fields.
    const belongs=(path:string)=>updates.some(([k])=>path===k||path.startsWith(k+'.'));
    const refs:Record<string,FactSource>=Object.create(null);
    for(const [path,citation] of Object.entries(patch.sources??{})){
      const short=path.replace(/^(?:declarations|metadata)\./,'');
      const key=!belongs(path)&&belongs(short)?short:path;
      if(Object.hasOwn(refs,key)) return invalid('fact_conflict','同一字段存在多份来源说明。',key);
      refs[key]=citation;
    }
    const retired=(patch.retire_files??[]).map(f=>this.file(f).id);
    const canonical=(path:string)=>path.replace(/^material_context\.([^.]+)\./,(_,id:string)=>'material_context.'+this.file(id).id+'.');
    const removed=patch.remove?.map(canonical)??[];
    if(patch.use_default_date && (this.dateLocked||this.dateCandidates.length||this.declared.some(f=>f.key==='review_date')||updates.some(([key])=>key==='review_date')))
      return invalid('date_unresolved','请先确认用户指定的审核日期。','review_date');
    const spansFor=(s:FactSource)=>[s,...s.fragments??[]].map(c=>this.locate(c,retired));
    const errors:Problem[]=[];
    let first:AuditError|undefined;
    const collect=(err:unknown,path:string)=>{
      if(!(err instanceof AuditError)) throw err;
      first??=err;
      errors.push(...issuesOf(err,path));
    };
    const usedSources=new Set<string>();
    const validate=([path,raw]:[string,unknown]):Declaration=>{
      const key=canonical(path);
      if(removed.includes(key)) return invalid('fact_conflict','请勿同时撤销并更改同一项。');
      const ref=refs[path];
      if(ref) usedSources.add(path);
      const previous=this.declared.find(f=>f.key===key);
      const cited=Object.keys(refs).some(k=>k===path||k.startsWith(path+'.'));
      if(!cited&&previous&&previous.spans.some(s=>retired.includes(s.source.split(':')[0])))
        return invalid('source_retired','该申报的依据即将停用，请指定有效来源。',path);
      if(!cited&&previous&&(isDeepStrictEqual(previous.raw,raw)||isDeepStrictEqual(previous.value,raw))&&
          (key!=='review_date'||!this.dateProblem)) return previous;
      const supplied=ref?spansFor(ref):[];
      let originalUnit:string|undefined;
      const spans=supplied.slice();
      if(key==='review_date'&&spans.some(s=>s.source!=='message'&&!s.source.startsWith('turn:'))) return invalid('date_role_conflict','审核日期应来自用户要求。');
      if(key==='review_date'&&spans.length>1) return invalid('date_unresolved','请引用一个明确的审核日期。');
      if(catalogRequirement(key).type==='list'&&!Array.isArray(raw)) return invalid('type_mismatch','请按清单提供多项申报。');
      const verify=(k:string,part:unknown,at:string,depth=0):unknown=>{
        try {return check(k,part,at,depth);}
        catch(e) {
          if(e instanceof ValidationError) {
            const issues=issuesOf(e,at).map(i=>Object.assign({},i,{source_ref:i.source_ref??(spans[0]&&this.aliasOf(spans[0].source))}));
            throw new ValidationError(e.message,issues);
          }
          throw e;
        }
      };
      const check=(k:string,part:unknown,at:string,depth:number):unknown=>{
        if(depth>5) return fail('请简化申报字段层级。');
        if(Array.isArray(part)) {
          if(!part.length||part.length>250) return fail('请核对清单内容。');
          return part.map((item,i)=>verify('item',item,at+'.'+i,depth+1));
        }
        if(part&&typeof part==='object') {
          return Object.fromEntries(Object.entries(part).map(([name,v])=>{
            if(Object.hasOwn(Object.prototype,name)||name==='prototype') return fail('请检查字段名称。');
            return [name,verify(name,v,at+'.'+name,depth+1)];
          }));
        }
        if(k==='material_id') return this.file(String(part)).id;
        const leaf=refs[at];
        if(leaf) usedSources.add(at);
        const available=leaf&&at!==path?spansFor(leaf):ref?supplied:[this.locate({source:'message',quote:String(part)},retired,typeof part==='number'||catalogRequirement(k).type==='number')];
        for(const s of available) {
          try {
            const verified=valueFor(k,part,s.quote,normalize(this.sources.get(s.source)!),s.offset,
              at===path?unit=>{originalUnit=unit;}:undefined);
            if(!spans.some(p=>p.source===s.source&&p.offset===s.offset&&p.quote===s.quote)) spans.push(s);
            return verified;
          } catch(error) {
            if(!(error instanceof AuditError)||s===available.at(-1)) throw error;
          }
        }
        return fail('请核对申报出处。');
      };
      if(key==='review_date') calendarDay(String(raw));
      const value=verify(key,raw,path);
      if(!spans.length||spans.length>256) return fail('请引用商品申报的具体内容。');
      const {source,quote,offset}=spans[0];
      const text=this.sources.get(source)!;
      if(spans.some(s=>this.retired.has(s.source.split(':')[0]))||retired.some(id=>key.startsWith('material_context.'+id+'.')||JSON.stringify(value).includes(id))) return fail('请移除已停用的资料。');
      if(key==='review_date'&&/(?:生产日期|出厂日期|有效期至|作废日期|签发日期|到期日|失效日期|撤回日期)\s*[:为是]?\s*$/u.test(normalize(text).slice(0,offset+normalize(quote).indexOf(String(raw)))))
        return invalid('date_role_conflict','该日期属于商品或文件，请确认审核基准日期。');
      if(key==='review_date'&&(this.dateLocked||
         (this.dateCandidates.length&&!this.dateCandidates.includes(String(value)))))
        return invalid('date_unresolved','该日期与明确指定的审核日期冲突，请确认。');
      const unit=key.split('_').at(-1)!;
      // A superseded span cannot be resubmitted as a fresh correction. A new
      // statement with the same value has a different stable message identity.
      if(previous&&isDeepStrictEqual(previous.value,value)&&isDeepStrictEqual(previous.spans,spans)) return previous;
      if(this.facts.some(f=>!f.active&&f.key===key&&isDeepStrictEqual(f.value,value)&&
        f.spans.some(s=>spans.some(t=>t.source===s.source&&t.offset<s.offset+s.quote.length&&s.offset<t.offset+t.quote.length))))
        return invalid('source_retired','该值已被更正或撤销，请引用新的申报。');
      if(previous&&isDeepStrictEqual(previous.value,value)&&previous.source===source&&
        previous.spans.length===1&&spans.length===1&&previous.offset<offset+quote.length&&offset<previous.offset+previous.quote.length)
        return previous;
      const id='F'+digest([this.turn,this.revision,key,value,spans,this.facts.length]);
      return {ref:id,key,raw,value,source,quote,offset,spans,at:new Date().toISOString(),active:true,
        ...(previous&&previous.ref!==id&&{replaces:previous.ref}),...(units.has(unit)&&{unit}),
        ...(originalUnit&&{original_unit:originalUnit})};
    };
    const next:Declaration[]=[];
    for(const pair of updates) {
      try {next.push(validate(pair));}
      catch(e) {
        const start=errors.length;
        collect(e,pair[0]);
        if(pair[0]==='review_date'&&platform&&pair[1]===this.defaultDate)
          for(const issue of errors.slice(start)) if(issue.cause==='quote_mismatch')
            Object.assign(issue,problem('environment_as_fact','review_date',issue.source_ref));
      }
    }
    for(const [path,source] of Object.entries(refs)) if(!usedSources.has(path)){
      // A source-only lookup can verify a quote but never creates a declaration.
      try {
        spansFor(source);
        if(belongs(path)&&!errors.length) invalid('fact_conflict','该出处没有对应的申报内容。',path);
      }
      catch(e) {collect(e,path);}
    }
    if(errors.length) throw new ValidationError(first?.message??'请核对字段对应的来源。',errors,first?.code);
    // Semantics are hypotheses grounded in literal spans, never a shortcut into declared metadata.
    const interpretations=patch.interpretations?.map(({key,meaning,rationale,citations,file,page,role,observation_refs,related_files,uncertain})=>{
      const spans=(citations??[]).map(c=>this.locate(c,retired));
      const attachment=file?this.file(file):undefined;
      const related=related_files?.map(ref=>this.file(ref).id);
      if(observation_refs?.some(ref=>{
        const row=this.observations.get(ref);
        return !row||!attachment||row.file!==attachment.id||(page!==undefined&&row.page!==page);
      })) return fail('观察引用应来自当前指定的附件与页面。');
      if((!spans.length&&!observation_refs?.length)||!meaning.trim()||!rationale.trim()||secret.test(meaning+rationale)||
        (related?.some(id=>retired.includes(id)||id===attachment?.id))||
        (attachment&&retired.includes(attachment.id))||(page!=null&&(!attachment||page<1||page>(attachment.pages??Infinity))))
        return fail('请核对原话、对应材料和页码。');
      const row={key,meaning,rationale,spans,file:attachment?.id,page,role,observation_refs,related_files:related,uncertain};
      // A different justification does not change the identity of an interpretation.
      const identity=[key,meaning,spans,attachment?.id,page,role,observation_refs?.slice().sort(),related?.slice().sort(),uncertain];
      return {...row,ref:'I'+digest([this.turn,this.revision,identity])};
    });
    if(patch.gap?.checked) this.resolveRefs(patch.gap.checked);
    for(const item of patch.hypotheses??[]) this.resolveRefs(item.refs);
    const changed=new Set([...next.filter(f=>!this.declared.includes(f)).map(f=>f.key),...removed]);
    const keys=[...this.facts.filter(f=>f.active&&!changed.has(f.key)),...next.filter(f=>!this.declared.includes(f))].map(f=>f.key);
    if(keys.length>128||new Set(keys).size!==keys.length||keys.some(k=>keys.some(p=>k.startsWith(p+'.'))))
      return invalid('fact_conflict','申报项重复或字段层级冲突。','declarations');
    if(next.some(f=>f.key==='review_date')||patch.use_default_date) {this.dateProblem=false;this.unclassifiedDates=[];}
    for(const id of retired) {
      this.retired.add(id);
      for(const [k,o] of this.observations) if(o.file===id) {this.observations.delete(k);this.searchText.delete(k);}
    }
    for(const f of this.facts) if((changed.has(f.key)&&!next.some(n=>n.ref===f.ref))||f.spans.some(s=>this.retired.has(s.source.split(':')[0]))||retired.some(id=>f.key.startsWith('material_context.'+id+'.')||JSON.stringify(f.value).includes(id))) f.active=false;
    this.facts.push(...next.filter(n=>!this.facts.some(f=>f.ref===n.ref)));
    this.readings=interpretations??this.readings.filter(r=>!changed.has(r.key)&&(!r.file||!this.retired.has(r.file))&&
      !r.related_files?.some(id=>this.retired.has(id))&&r.spans.every(s=>!this.retired.has(s.source.split(':')[0])));
    this.hypotheses=this.supported(patch.hypotheses??this.hypotheses);
    this.intent=patch.intent??this.intent;
    this.gap=patch.gap??(patch.clarification!==undefined?undefined:this.gap);
    this.clarification=patch.clarification?.trim()??this.clarification;
    this.plan=patch.plan??this.plan;
    this.unresolved=patch.unresolved??this.unresolved;
    this.goal=patch.goal??this.goal;
    this.requestedScope=patch.requested_scope??this.requestedScope;
    this.epoch++;
  }
  fingerprint() {
    return sha256(JSON.stringify([this.turn,this.revision,this.date,[...this.retired].sort(),this.requestedScope,this.goal,
      this.declared.map(f=>f.ref).sort(),this.readings.map(r=>r.ref).sort()]));
  }
  snapshot(){
    return {task:this.turn,goal:this.goal,requested_scope:this.requestedScope,plan:this.plan,unresolved:this.unresolved,
      sources:this.sourceDirectory(),revision:this.revision,intent:this.intent,gap:this.gap,clarification:this.clarification,interpretations:this.readings,hypotheses:this.hypotheses,
      ...(this.dateProblem?{review_date:null,date_source:'需确认',date_candidates:this.unclassifiedDates.length?this.unclassifiedDates:this.dateCandidates}:{review_date:this.date,date_source:this.aliasOf(this.facts.find(f=>f.active&&f.key==='review_date')?.source??'平台日期')}),
      declarations:this.declared.map(({ref,key,value,source})=>({ref,key,value,source:source==='message'?source:this.aliasOf(source),source_ref:this.aliasOf(source)})),issues:this.issues,
      attachments:[...this.files.values()].filter(f=>!this.retired.has(f.id)).map(f=>({ref:attachmentRef(f.id),pages:f.pages,
        added_in:this.addedAt.get(f.id)})),retired_files:[...this.retired].map(attachmentRef),
      observations:[...this.observations.values()],candidate_rules:[...this.candidates],selected_rules:[...this.selections.values()],
      drafts:[...this.drafts.values()],committed:Object.fromEntries(this.committed)};
  }
}
