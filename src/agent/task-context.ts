import { selectedLine,requestOutput,strictOutput,type OutputContract,type OutputRequest,type TextSource } from './output-contract.ts';
import { isDeepStrictEqual } from 'node:util';
import { ValidationError, invalid, issuesOf, problem, type Problem } from './tool-problems.ts';
import { AuditError } from '../config.ts';
import { bboxOk, sha256 } from '../protocol.ts';
import {fieldUnit, getUnit, measurement, unitPattern, readDeclaration, type QuantityFact} from './quantity.ts';
import { catalogRequirement, fieldNames, type Selection } from '../chat-materials.ts';
import { userLimits } from '../chat-intent.ts';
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
type IntentOrigin={message:string;previous?:Intent;revision:number;reason:string;offset:number;length:number};
export type Amendment = {
  intent_basis?:Citation & {reason:string};
  /** Server-resolved fact ids. Not a public tool parameter. */
  boundFrom?:Record<string,string>;
  goal?:string; requested_scope?:string; unresolved?:string[]; plan?:string[];
  use_default_date?:boolean; declarations?:Data; sources?:Record<string,FactSource>; review_date?:string; remove?:string[];
  interpretations?:Interpretation[]; hypotheses?:Inquiry[]; intent?:Intent; clarification?:string;
  retire_files?:string[]; gap?:Gap; output?:OutputRequest; withdraw_readings?:string[];
};
export type Declaration = Span & {
  ref:string; spans:Span[]; replaces?:string; original_unit?:string; quantity?:QuantityFact;
  key:string; raw:unknown; value:unknown; at:string; active:boolean; unit?:string;
};
export type Reading = Omit<Interpretation,'citations'> & {ref:string; spans:Span[]; observed_text?:Span[];
  comparison?:{observation:string;file:string;page:number}[]};
type IssueFrame={
  facts:Declaration[];readings:Reading[];hypotheses:Inquiry[];intent?:Intent;intentOrigin?:IntentOrigin;clarification?:string;gap?:Gap;
  goal:string;requestedScope:string;plan:string[];unresolved:string[];
};
export type Issue = {id:string; title:string};
const fail=(message:string):never=>{throw new AuditError('task_fact_invalid',message);};
const calendar = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
const normalize=(s:string)=>s.normalize('NFKC').trim();
const secret=/(?:\bsk-[\w-]{12,}|\bbearer\s+[\w.~-]{8,}|(?:password|api[_-]?key|cookie|authorization)\s*[:=]\s*\S+)/i;
const digest=(parts:unknown[])=>sha256(JSON.stringify(parts)).slice(0,16);
const boolText=new Map([['true',true],['false',false],['是',true],['否',false],['有',true],['无',false],['没有',false],['不是',false],['未有',false],['并非',false],['不含',false],['不具备',false],['含有',true],['具备',true]]);
const dates=/(?<![\dA-Za-z])(\d{4})[ \t]*[-/.年][ \t]*(\d{1,2})[ \t]*[-/.月][ \t]*(\d{1,2})(?:[ \t]*日)?(?!\d)/gu;
const labelledDate=new RegExp(String.raw`(?:审[核单查]|核验|评审)(?:基准)?日期\s*[:为是]?\s*(`+dates.source+')','gu');
const documentDate=/(?:生产日期|出厂日期|有效期至|作废日期|签发日期|到期日|失效日期|撤回日期)\s*[:为是]?\s*$/u;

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
function valueFor(key:string,raw:unknown,quote:string,sourceText:string,offset:number,record?:(q:QuantityFact)=>void,detached?:string) {
  const spec=catalogRequirement(key.replace(/^material_context\.[^.]+\./,'material_context.'));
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
  const quantity=typeof value==='string'&&spec.type==='text'&&!Object.hasOwn(fieldNames,key)&&
    !/(?:^|[_.])(?:id|sku|code|model|serial|version|number)$/iu.test(key)&&measurement(value)?.unit;
  if(spec.type==='number'||typeof value==='number'||quantity||fieldUnit(key)){
    try {
      const result=readDeclaration(key,value,sourceText,offset,text.length,detached);
      if(result.quantity) record?.(result.quantity);
      return result.value;
    } catch(e) {
      if(e instanceof AuditError) return invalid(e.code);
      throw e;
    }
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
  private readonly lineBoxes=new Map<string,number[][]>();
  private readonly searchText=new Map<string,string>();
  readonly issues:Issue[]=[{id:'single',title:'当前事项'}];
  readonly candidates=new Set<string>();
  readonly selections=new Map<string,Data>();
  readonly drafts=new Map<string,Data>();
  readonly committed=new Map<string,string>();
  readonly outputs=new Map<string,OutputContract>();
  private readonly partial=new Map<string,string>();
  readonly explorations=new Map<string,import('./draft-branch.ts').Proposal>();
  private readonly frames=new Map<string,IssueFrame>();
  private focus='single';
  readings:Reading[]=[];
  hypotheses:Inquiry[]=[];
  intent?:Intent;
  intentOrigin?:IntentOrigin;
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
  private retireReviews() {
    // Preserve identity for history and re-selection, not stale observations.
    for(const [issue,{id,revision,rule,version}] of this.drafts)
      this.drafts.set(issue,{id,revision,issue,rule,version,current:false});
  }
  addMessage(prompt:string,files:ChatFile[]) {
    if(this.revision) {
      // Keep preview ceilings on the relevant matter. Do not carry a
      // registration intent, an approval or a previous excerpt selection.
      const policy=userLimits([...this.requests,prompt].join('\n\n'));
      this.retireReviews();
      const ref='turn:'+this.turn+':'+this.revision;
      this.sources.set(ref,this.sources.get('message')!);
      for(const [alias,id] of this.aliases) if(id==='message') this.aliases.set(alias,ref);
      this.outputs.clear();
      this.explorations.clear();
      const reset=(issue:string,frame:IssueFrame)=>{
        for(const fact of frame.facts) if(fact.source==='message') fact.source=ref;
        for(const row of [...frame.facts,...frame.readings])
          for(const span of row.spans) if(span.source==='message') span.source=ref;
        const preview=frame.intent==='preview'&&this.drafts.has(issue)&&!policy.noTrial&&!policy.noFiles;
        return Object.assign(frame,{intent:preview?'preview' as const:undefined,intentOrigin:undefined,
          clarification:undefined,gap:undefined,plan:[],hypotheses:[],unresolved:[]});
      };
      Object.assign(this,reset(this.focus,this.frame()));
      for(const [issue,frame] of this.frames) reset(issue,frame);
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
    const explicit=Array.from(normalize(prompt).matchAll(labelledDate));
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
  addSource(ref:string,text:string,nextOffset?:number|null) {
    if(this.retired.has(ref.split(':')[0])||ref==='message'||this.aliases.has(ref)) return;
    const old=this.sources.get(ref);
    if(old!==undefined&&old!==text) return invalid('source_retired','来源内容已变化，请重新读取。','sources');
    if(typeof nextOffset==='number'&&Number.isSafeInteger(nextOffset)&&nextOffset>=0)
      this.partial.set(ref,ref.split(':')[0]+':'+nextOffset);
    this.sources.set(ref,text);
    this.epoch++;
    const kind=ref.startsWith('turn:')?'M':'D';
    this.aliases.set(kind+digest([this.turn,ref]),ref);
  }
  // Only server-created state is accepted. Keep the maps explicit so a new
  // cache, permission or service handle can never become durable accidentally.
  checkpoint() {
    return {turn:this.turn,defaultDate:this.defaultDate,revision:this.revision,
      requests:this.messages,dateCandidates:this.dateCandidates,unclassifiedDates:this.unclassifiedDates,
      dateLocked:this.dateLocked,dateProblem:this.dateProblem,goal:this.goal,requestedScope:this.requestedScope,
      intent:this.intent,intentOrigin:this.intentOrigin,clarification:this.clarification,gap:this.gap,plan:this.plan,unresolved:this.unresolved,
      facts:this.facts,issues:this.issues,readings:this.readings,hypotheses:this.hypotheses,
      sources:[...this.sources],aliases:[...this.aliases],retired:[...this.retired],addedAt:[...this.addedAt],
      observations:[...this.observations],searchText:[...this.searchText],lineBoxes:[...this.lineBoxes],candidates:[...this.candidates],
      partial:[...this.partial],
      selections:[...this.selections],drafts:[...this.drafts],frames:[...this.frames],outputs:[...this.outputs],explorations:[...this.explorations]};
  }
  restore(saved:ReturnType<TaskContext['checkpoint']>) {
    if(this.turn!==saved.turn||this.revision!==1||saved.requests.length!==saved.revision||
        saved.requests.filter(Boolean).join('\n\n')!==this.requests[0]||
        saved.addedAt.some(([id])=>!this.files.has(id))) throw new AuditError('revision_conflict','原消息或材料已更新。');
    Object.assign(this,{defaultDate:saved.defaultDate,revision:saved.revision,requests:saved.requests,
      dateCandidates:saved.dateCandidates,unclassifiedDates:saved.unclassifiedDates,dateLocked:saved.dateLocked,
      dateProblem:saved.dateProblem,goal:saved.goal,requestedScope:saved.requestedScope,intent:saved.intent,intentOrigin:saved.intentOrigin,
      clarification:saved.clarification,gap:saved.gap,plan:saved.plan,unresolved:saved.unresolved,
      facts:saved.facts,issues:saved.issues,readings:saved.readings,hypotheses:saved.hypotheses,
      sources:new Map(saved.sources),aliases:new Map(saved.aliases),retired:new Set(saved.retired),
      addedAt:new Map(saved.addedAt),observations:new Map(saved.observations),
      searchText:new Map(saved.searchText),lineBoxes:new Map(saved.lineBoxes??[]),candidates:new Set(saved.candidates),
      partial:new Map(saved.partial??[]),
      selections:new Map(saved.selections),drafts:new Map(saved.drafts),frames:new Map(saved.frames??[]),outputs:new Map(saved.outputs??[]),explorations:new Map(saved.explorations??[])});
    this.epoch++;
  }
  // Include raw file offsets as well as the public aliases. textSource
  // still checks retirement, file scope and secret filtering on every lookup.
  lineSources() {
    return new Set([...this.observations.keys(),...this.sources.keys(),...this.aliases.keys()]);
  }
  textSource(ref:string):TextSource|undefined {
    const o=this.observations.get(ref);
    if(o){
      if(!o.file||!this.files.has(String(o.file))||this.retired.has(String(o.file))) return;
      const text=this.searchText.get(ref);
      if(text!==undefined&&secret.test(text)) return;
      if(o.view==='image'||text!==undefined)
        return {kind:o.view==='image'?'image':'ocr',text,boxes:this.lineBoxes.get(ref),page:Number(o.page),file:String(o.file),crop:o.crop};
      return;
    }
    const id=this.aliases.get(ref)??ref;
    const text=this.sources.get(id);
    if(!text||secret.test(text)||this.retired.has(id.split(':')[0])) return;
    if(id==='message'||id.startsWith('turn:')) return {kind:'message',text};
    if(this.files.has(id.split(':')[0])) return {kind:'document',text,file:id.split(':')[0],id,next:this.partial.get(id)};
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
  private frame():IssueFrame {
    return {facts:this.facts,readings:this.readings,hypotheses:this.hypotheses,intent:this.intent,intentOrigin:this.intentOrigin,goal:this.goal,
      requestedScope:this.requestedScope,plan:this.plan,clarification:this.clarification,gap:this.gap,unresolved:this.unresolved};
  }
  // Independent matters share the signed requests, material directory and review clock only.
  // Local declarations and model interpretations never bleed into a sibling issue.
  forIssue(issue='single'):TaskContext {
    if(this.focus===issue) return this;
    if(this.focus!=='single'||!this.issues.some(i=>i.id===issue))
      throw new ValidationError('请从当前事项中选择编号，单项可以省略。',[
        problem('issue_missing','issue',undefined,this.issues.map(i=>i.id))],'invalid_scope');
    const view:TaskContext=Object.assign(Object.create(TaskContext.prototype),structuredClone(this));
    const frame=view.frames.get(issue)??{facts:[],readings:[],hypotheses:[],goal:'',requestedScope:'',
      plan:[],unresolved:[],intent:undefined,intentOrigin:undefined,clarification:undefined,gap:undefined};
    Object.assign(view,frame,{focus:issue,facts:[...view.facts.filter(f=>f.key==='review_date'),...frame.facts]});
    return view;
  }
  stage(patch:Amendment,issue='single',earlier:readonly Amendment[]=[]) {
    const epoch=this.epoch;
    if(issue!=='single'&&[patch,...earlier].some(p=>p.review_date!==undefined||p.use_default_date||p.retire_files?.length))
      throw new AuditError('invalid_scope','请在主事项统一更新日期和材料。');
    const state:TaskContext=issue==='single'?Object.assign(Object.create(TaskContext.prototype),structuredClone(this)):this.forIssue(issue);
    for(const amendment of earlier) state.update(amendment);
    state.update(patch);
    let applied=false;
    const current=()=>!applied&&this.epoch===epoch;
    return {state,current,apply:()=>{
      if(!current()) throw new AuditError('revision_conflict','原要求已更新。');
      applied=true;
      if(issue==='single') Object.assign(this,state);
      else {
        this.frames.set(issue,{...state.frame(),facts:state.facts.filter(f=>f.key!=='review_date')});
        Object.assign(this,{outputs:state.outputs,selections:state.selections,explorations:state.explorations});
        this.epoch++;
      }
    }};
  }
  file(id:string) {
    const rows=[...this.files.values()];
    const names=rows.filter(row=>row.name===id&&!this.retired.has(row.id));
    const f=rows.find(row=>row.id===id||attachmentRef(row.id)===id)??(names.length===1?names[0]:undefined);
    if(!f||this.retired.has(f.id)) {
      const files=[...this.files.values()].filter(row=>!this.retired.has(row.id)).slice(-12);
      throw new AuditError('chat_file_missing','请核对当前附件引用。可用资料 '+files.map(row=>
        attachmentRef(row.id)+(row.pages?' 共 '+row.pages+' 页':'')).join('、'));
    }
    return f;
  }
  // A page the model actually read can stand in for its file + page pair.
  // It cannot grant access to another page or decide a material role.
  auditPages(selection:Selection[]) {
    if(!selection.length) throw new ValidationError('请选择材料及用途。',[
      problem('material_selection','files',undefined,this.snapshot().attachments.map(f=>f.ref))
    ],'chat_file_missing');
    return selection.map(({id,role,page},i)=>{
      const view=this.observations.get(id);
      if(view){
        if(typeof view.file!=='string'||typeof view.page!=='number'||!Number.isSafeInteger(view.page)||view.page<1||
          page!==undefined&&page!==view.page)
          return invalid('observation_mismatch','请核对观察所属页码。','files.'+i+'.page',id);
        page=view.page;
        id=view.file;
      }
      return {id:this.file(id).id,role,page};
    });
  }
  include(file:ChatFile) {
    this.epoch++;
    this.files.set(file.id,file);
    if(!this.addedAt.has(file.id)) this.addedAt.set(file.id,this.revision);
  }
  // An OCR field needs an independent form heading, a unique labelled row
  // and the original line boxes. A photograph alone is not a declaration.
  declarationSource(ref:string,row:Data,text:string,boxes:number[][]) {
    const rows=text.split('\n');
    if(row.view!=='ocr'||!this.files.has(String(row.file))||!Number.isSafeInteger(row.page)||Number(row.page)<1||
      row.crop||rows.length<2||rows.length!==boxes.length||!boxes.every(bboxOk)||
      !rows.slice(0,3).some(line=>/^(?:[\p{L} ]{0,24}申报(?:单|表|书|资料|信息)|(?:[\p{L} ]+ )?declaration(?: form)?)$/iu.test(line.trim()))) return;
    return [row.file,row.page,ref].join(':');
  }
  observe(id:string,row:Data,text?:string,boxes?:number[][]) {
    if(row.file&&this.retired.has(String(row.file))) return;
    for(const [old,hit] of this.observations)
      if(old!==id&&row.scope&&hit.scope===row.scope) {
        const source=[hit.file,hit.page,old].join(':');
        if(this.sources.delete(source)) for(const f of this.facts) if(f.spans.some(s=>s.source===source)) f.active=false;
        this.observations.delete(old);this.searchText.delete(old);this.lineBoxes.delete(old);
      }
    if(text&&boxes){
      const declaration=this.declarationSource(id,row,text,boxes);
      if(declaration) this.addSource(declaration,text);
    }
    this.epoch++;
    this.observations.set(id,row);
    if(text!==undefined) this.searchText.set(id,text);
    if(boxes&&text!==undefined&&text.split('\n').length===boxes.length) this.lineBoxes.set(id,structuredClone(boxes));
    else this.lineBoxes.delete(id);
    this.readings=this.readings.filter(r=>r.observation_refs?.every(ref=>this.observations.has(ref))!==false);
    this.pruneFrames();
    this.hypotheses=this.supported(this.hypotheses);
  }
  private pruneFrames(){
    for(const [issue,frame] of this.frames) {
      for(const f of frame.facts) if(f.spans.some(s=>!this.sources.has(s.source)||this.retired.has(s.source.split(':')[0]))||
        [...this.retired].some(id=>f.key.startsWith('material_context.'+id+'.')||JSON.stringify(f.value).includes(id))) f.active=false;
      frame.readings=frame.readings.filter(r=>(!r.file||!this.retired.has(r.file))&&
        !r.related_files?.some(id=>this.retired.has(id))&&r.spans.every(s=>this.sources.has(s.source)&&!this.retired.has(s.source.split(':')[0]))&&
        !r.observation_refs?.some(ref=>!this.observations.has(ref)));
      frame.hypotheses=this.forIssue(issue).supported(frame.hypotheses);
    }
  }
  // Restrictions apply to cached views and declaration spans, not just future reads.
  restrictViews(denyFiles:boolean,page?:number) {
    if(!denyFiles&&page===undefined) return;
    this.outputs.clear();
    for(const frame of this.frames.values()){
      frame.readings=frame.readings.filter(r=>!r.file&&!r.related_files?.length&&!r.observation_refs?.length);
      for(const f of frame.facts) if(f.key.startsWith('material_context.')) f.active=false;
    }
    this.epoch++;
    const restricted=(id:string)=>this.files.has(id.split(':')[0]);
    for(const [id,observation] of this.observations) if(denyFiles||observation.page!==page){
      this.observations.delete(id);
      this.searchText.delete(id);this.lineBoxes.delete(id);
    }
    for(const id of this.sources.keys()) if(restricted(id)) this.sources.delete(id);
    this.pruneFrames();
    for(const fact of this.facts) if(fact.spans.some(s=>restricted(s.source))||
      denyFiles&&fact.key.startsWith('material_context.')) fact.active=false;
    this.readings=this.readings.filter(row=>!row.spans.some(s=>restricted(s.source))&&
      (!row.file||(!denyFiles&&row.page===page))&&row.observation_refs?.every(ref=>this.observations.has(ref))!==false);
    this.hypotheses=this.supported(this.hypotheses);
  }
  private supported(rows:Inquiry[]) {
    const refs=new Set([...this.sourceDirectory().map(s=>s.ref),...this.observations.keys(),...this.readings.map(r=>r.ref),...this.declared.map(f=>f.ref)]);
    return rows.filter(h=>h.refs.every(ref=>refs.has(ref)));
  }
  get messages() {return [...this.requests];}
  get requestRefs() {
    return this.requests.map((_,i)=>this.aliasOf(i===this.revision-1?'message':'turn:'+this.turn+':'+(i+1)));
  }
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
  private locate({source,quote}:Citation,retired:string[],numeric=false,neighbors:string[]=[]):Span {
    source=this.aliases.get(source)??source;
    if(typeof source!=='string'||typeof quote!=='string'||!quote||quote.length>1500||secret.test(quote))
      return invalid('quote_mismatch','请只引用对应的申报内容。');
    const text=this.sources.get(source);
    const ref=this.aliasOf(source);
    if(!text||retired.includes(source.split(':')[0])||this.retired.has(source.split(':')[0]))
      return invalid(text?'source_retired':'source_missing','请引用用户消息或已读取的申报资料。','',
        text?ref:undefined,this.alternatives(quote));
    if(source.split(':').length===3&&this.files.has(source.split(':')[0])){
      const lines=text.split('\n');
      if(!/^[^:：=\n\t|]+[:：=\t|]\s*\S[^\n]*$/u.test(quote)||lines.filter(l=>l.trim()===quote.trim()).length!==1)
        return invalid('quote_mismatch','请引用申报页中唯一的完整字段行。','',ref);
    }
    const literal=normalize(quote);
    // A digit inside an unrelated longer number is not an occurrence of a typed quantity.
    const original=normalize(text);
    const offsets:number[]=[];
    if(numeric&&/^[+-]?\d+(?:\.\d+)?$/.test(literal)) {
      for(const m of original.matchAll(/(?<![\d.+-])[+-]?\d+(?:\.\d+)?(?![\d.])/gu)) {
        if(m[0]===literal) offsets.push(m.index);
        if(offsets.length===8) break;
      }
    } else if(literal) {
      for(let at=original.indexOf(literal);at>=0&&offsets.length<8;at=original.indexOf(literal,at+1)) offsets.push(at);
    }
    // A structured row can identify a repeated cell by an adjacent,
    // independently supplied scalar. Never pick an arbitrary occurrence.
    if(offsets.length>1&&offsets.length<8&&neighbors.length) {
      const linked=offsets.filter(i=>{
        const left=original.slice(0,i).match(/(\S+)[\t ]+$/u)?.[1];
        const right=original.slice(i+literal.length).match(/^[\t ]+(\S+)/u)?.[1];
        return neighbors.some(s=>s===left||s===right);
      });
      if(linked.length===1) return {source,quote,offset:linked[0]};
    }
    if(offsets.length>1) throw new ValidationError('原话中有多处匹配。请连同字段名或相邻文字一起引用。',
      [{...problem('quote_ambiguous','',ref),offsets}]);
    const offset=offsets[0]??-1;
    if(!normalize(quote)||offset<0) {
      const alternatives=this.alternatives(quote);
      return invalid(alternatives.length?'wrong_message':'quote_mismatch','找不到对应原文，分散在多处的值可以分别引用。','',ref,alternatives);
    }
    return {source,quote,offset};
  }
  // Match the value to its single original spelling in the current message.
  // Explicit citations are checked separately, without guessing replacements.
  private locateDate(value:string,retired:string[]) {
    const day=calendarDay(value);
    const matches=[...normalize(this.sources.get('message')??'').matchAll(dates)]
      .filter(m=>{try{return calendarDay(m[0])===day;}catch{return false;}});
    if(matches.length>1) return invalid('date_unresolved','同一天出现多次，请在 sources.review_date 引用包含用途的原话。','review_date',this.messageRef);
    return this.locate({source:'message',quote:matches[0]?.[0]??value},retired);
  }
  /** Active ids grouped by their actual origin. Never infer the type from a
   * hash length or substitute a nearby id for a mistyped reference. */
  declarationRefs(allowFiles:boolean) {
    return this.declared.filter(d=>allowFiles||d.spans.every(s=>s.source==='message'||s.source.startsWith('turn:'))).map(d=>d.ref);
  }
  private factGroups(allowFiles:boolean) {
    const sources=this.sourceDirectory();
    return {
      // History can be registered after the active message. Always expose the
      // current request at the end of a bounded list of source options.
      messages:sources.filter(r=>r.kind==='message').sort((a,b)=>Number(a.current)-Number(b.current)).map(r=>r.ref),
      documents:allowFiles?sources.filter(r=>r.kind==='declaration').map(r=>r.ref):[],
      declarations:this.declarationRefs(allowFiles),
      observations:allowFiles?[...this.observations.keys()]:[],
      interpretations:allowFiles?this.readings.map(r=>r.ref):[],
    };
  }
  factOptions(allowFiles=true) {
    return Object.fromEntries(Object.entries(this.factGroups(allowFiles)).filter(([,ids])=>ids.length).map(([k,ids])=>[k,ids.slice(-6)]));
  }
  resolveRefs(refs:string[],fullText=false,path='fact_refs',isRule?:(ref:string)=>boolean,allowFiles=true) {
    if(!refs.length) return [];
    if(!allowFiles) {
      const allowed=new Set(Object.values(this.factGroups(false)).flat());
      if(refs.some(ref=>!allowed.has(ref))) throw new AuditError('permission_denied','请按本次允许的资料范围核对。');
    }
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
    const issues:Problem[]=[];
    let available:string[]|undefined;
    const rows=refs.flatMap((ref,i)=>{
      const row=index.get(ref);
      if(row) return [row];
      const wrong=isRule?.(ref)||this.candidates.has(ref)||[...this.files.keys()].some(id=>id===ref||attachmentRef(id)===ref);
      const retired=this.facts.some(f=>f.ref===ref&&!f.active)||this.aliases.has(ref);
      if(!available) {
        const options=Object.values(this.factOptions(allowFiles));
        available=Array.from({length:6},(_,i)=>options.flatMap(ids=>ids.at(-i-1)??[])).flat();
      }
      issues.push(problem(wrong?'reference_kind':retired?'source_retired':'source_missing',path+'.'+i,undefined,available));
      return [];
    });
    if(issues.length) throw new ValidationError('请从当前任务的有效来源中选择引用。',issues);
    return [...new Set(rows)];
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
  // Only the model's tentative reading may change here. Role, mode, user
  // constraints, revocations and approval records live outside this projection.
  // A read can introduce an initial objective. Only an explicit task edit can
  // revise an established one, and the normal evidence checks still apply.
  initialIntent(issue:string,purpose?:Intent) {
    const current=this.forIssue(issue);
    if(!purpose||current.intent||current.outputs.has(issue)||current.drafts.has(issue)||current.committed.has(issue)) return;
    if(purpose!=='consult') {
      const policy=userLimits(this.messages.join('\n\n'));
      if(policy.noTrial||policy.noFiles||purpose==='audit'&&(policy.noChanges||policy.previewOnly)) return;
    }
    return purpose;
  }
  private reviewIntent(patch:Amendment) {
    const proof=patch.intent_basis;
    const upward=patch.intent&&patch.intent!==this.intent&&(this.intent==='consult'||this.intent==='preview'&&patch.intent==='audit');
    if(!proof&&(!this.intent||!patch.intent||patch.intent===this.intent)) return;
    const request=this.requests.at(-1)!;
    const offset=proof?request.indexOf(proof.quote):-1;
    const policy=userLimits(this.messages.join('\n\n'));
    // update() retains the existing intent on an omitted field. A citation
    // cannot create a new intent or upgrade the existing permission.
    if(!patch.intent&&!this.intent)
      throw new ValidationError('首次说明操作依据时请一并指定操作。',[
        problem('argument_invalid','intent')],'permission_denied');
    if(!proof||!proof.quote.trim()||!proof.reason.trim()||
       !['message',this.messageRef].includes(proof.source)||offset<0||request.lastIndexOf(proof.quote)!==offset||
       upward&&(strictOutput(this.outputs.get(this.focus))||policy.noTrial||policy.noFiles||
          policy.noChanges&&!(patch.intent==='preview'&&policy.previewOnly)))
      throw new ValidationError('请核对用户原话和当前允许的操作。',[
        problem('intent_revision','intent_basis',undefined,[this.messageRef])],'permission_denied');
    return {previous:this.intent,message:this.messageRef,revision:this.version,offset,length:proof.quote.length,reason:proof.reason.trim()};
  }
  update(patch:Amendment) {
    const basis=this.reviewIntent(patch);
    const delivery=patch.output&&requestOutput(this,patch.output,this.focus,patch.intent??this.intent);
    const withdrawn=new Set(patch.withdraw_readings);
    for(const ref of withdrawn) if(!this.readings.some(r=>r.ref===ref)) return invalid('source_retired','该解释已失效或不属于此事项。请核对仍有效的引用。','withdraw_readings',undefined,this.readings.map(r=>r.ref));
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
    const standalone=new Set(['goal','requested_scope','plan','intent','clarification','unresolved']);
    for(const [path,citation] of Object.entries(patch.sources??{})){
      const short=path.replace(/^(?:declarations|metadata)\./,'');
      const key=belongs(path)?path:short;
      if(Object.hasOwn(refs,key)) return invalid('fact_conflict','同一字段存在多份来源说明。',key);
      refs[key]=citation;
    }
    const retired=(patch.retire_files??[]).map(f=>this.file(f).id);
    const canonical=(path:string)=>path.replace(/^material_context\.([^.]+)\./,(_,id:string)=>'material_context.'+this.file(id).id+'.');
    const removed=patch.remove?.map(canonical)??[];
    if(patch.use_default_date && (this.dateLocked||this.dateCandidates.length||this.declared.some(f=>f.key==='review_date')||updates.some(([key])=>key==='review_date')))
      return invalid('date_unresolved','请先确认用户指定的审核日期。','review_date');
    const spansFor=(s:FactSource,path:string)=>[s,...s.fragments??[]].map((c,index)=>{
      try {return this.locate(c,retired);}
      catch(error) {
        if(!index||!(error instanceof AuditError)) throw error;
        const field=path+'.fragments.'+(index-1);
        throw new ValidationError(error.message,issuesOf(error,field).map(i=>({...i,field_path:field})),error.code);
      }
    });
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
      const bound=patch.boundFrom?.[path];
      const prior=bound?this.declared.find(f=>f.ref===bound):undefined;
      if(bound&&(!prior||previous||!removed.includes(prior.key))) return invalid('fact_conflict','原始申报已发生变化。',path);
      const cited=Object.keys(refs).some(k=>k===path||k.startsWith(path+'.'));
      if(!cited&&previous&&previous.spans.some(s=>retired.includes(s.source.split(':')[0])))
        return invalid('source_retired','该申报的依据即将停用，请指定有效来源。',path);
      if(!cited&&previous&&(isDeepStrictEqual(previous.raw,raw)||isDeepStrictEqual(previous.value,raw))&&
          (key!=='review_date'||!this.dateProblem)) return previous;
      const supplied=ref?key==='review_date'&&!ref.fragments?.length&&
        (ref.source==='message'||ref.source===this.messageRef)&&ref.quote===raw
        ?[this.locateDate(ref.quote,retired)]:spansFor(ref,path):[];
      let quantity:QuantityFact|undefined;
      const spans=supplied.slice();
      if(key==='review_date'&&spans.some(s=>s.source!=='message'&&!s.source.startsWith('turn:'))) return invalid('date_role_conflict','审核日期应来自用户要求。');
      if(key==='review_date'&&spans.length>1) return invalid('date_unresolved','请引用一个明确的审核日期。');
      if(catalogRequirement(key).type==='list'&&!Array.isArray(raw)) return invalid('type_mismatch','请按清单提供多项申报。');
      const verify=(k:string,part:unknown,at:string,depth=0,neighbors?:string[]):unknown=>{
        try {return check(k,part,at,depth,neighbors);}
        catch(e) {
          if(e instanceof ValidationError) {
            const issues=issuesOf(e,at).map(i=>Object.assign({},i,{source_ref:i.source_ref??(spans[0]&&this.aliasOf(spans[0].source))}));
            throw new ValidationError(e.message,issues);
          }
          throw e;
        }
      };
      const check=(k:string,part:unknown,at:string,depth:number,neighbors?:string[]):unknown=>{
        if(depth>5) return fail('请简化申报字段层级。');
        if(Array.isArray(part)) {
          if(!part.length||part.length>250) return fail('请核对清单内容。');
          return part.map((item,i)=>verify('item',item,at+'.'+i,depth+1));
        }
        if(part&&typeof part==='object') {
          const cells=Object.entries(part);
          return Object.fromEntries(cells.map(([name,v])=>{
            if(Object.hasOwn(Object.prototype,name)||name==='prototype') return fail('请检查字段名称。');
            const adjacent=cells.flatMap(([field,value])=>field!==name&&!refs[at+'.'+field]&&
              ['string','number'].includes(typeof value)?[normalize(String(value))]:[]);
            return [name,verify(name,v,at+'.'+name,depth+1,adjacent)];
          }));
        }
        if(k==='material_id') return this.file(String(part)).id;
        const leaf=refs[at];
        if(leaf) usedSources.add(at);
        const available=leaf&&at!==path?spansFor(leaf,at):ref?supplied:
          k==='review_date'?[this.locateDate(String(part),retired)]:[this.locate({source:'message',quote:String(part)},retired,typeof part==='number'||catalogRequirement(k).type==='number',neighbors)];
        for(const s of available) {
          try {
            const verified=valueFor(k,part,s.quote,normalize(this.sources.get(s.source)!),s.offset,
              at===path?q=>{quantity=q;}:undefined,
              available.length===2&&getUnit(available[1].quote.trim())?available[1].quote.trim():undefined);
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
      if(quantity) {
        const q=quantity;
        // A narrow citation of just the digits must keep the adjacent unit.
        const at=spans.findIndex(s=>s.offset<=q.offset&&q.offset<s.offset+normalize(s.quote).length);
        if(at<0) return invalid('quote_mismatch','量值缺少对应的原始引文。',path);
        const s=spans[at],original=normalize(this.sources.get(s.source)!);
        const attached=unitPattern.exec(original.slice(q.offset+q.digits.length));
        if(attached&&q.offset+q.digits.length+attached[0].length>s.offset+normalize(s.quote).length)
          spans[at]={...s,quote:original.slice(s.offset,q.offset+q.digits.length+attached[0].length)};
      }
      if(prior&&(prior.spans.length!==spans.length||prior.spans.some((s,i)=>s.offset!==spans[i].offset||
        s.source!==spans[i].source||normalize(s.quote)!==normalize(spans[i].quote))||
        prior.quantity&&(prior.quantity.digits!==quantity?.digits||prior.quantity.original_unit!==quantity.original_unit)))
        return invalid('fact_conflict','字段转换不能更换原始出处或数值。',path);
      if(spans.some(s=>this.retired.has(s.source.split(':')[0]))||retired.some(id=>key.startsWith('material_context.'+id+'.')||JSON.stringify(value).includes(id))) return fail('请移除已停用的资料。');
      if(key==='review_date'){
        // Match the actual source span even when the proposed day is in ISO form.
        const matching=[...normalize(quote).matchAll(dates)].filter(m=>calendarDay(m[0])===value);
        if(matching.length!==1) return invalid('date_unresolved','请单独引用审核日期。');
        if(documentDate.test(normalize(text).slice(0,offset+matching[0].index)))
          return invalid('date_role_conflict','该日期属于商品或文件，请确认审核基准日期。');
      }
      if(key==='review_date'&&(this.dateLocked||
         (this.dateCandidates.length&&!this.dateCandidates.includes(String(value)))))
        return invalid('date_unresolved','该日期与明确指定的审核日期冲突，请确认。');
      const unit=quantity?.unit??fieldUnit(key)?.name;
      // A superseded span cannot be resubmitted as a fresh correction. A new
      // statement with the same value has a different stable message identity.
      if(previous&&isDeepStrictEqual(previous.value,value)&&isDeepStrictEqual(previous.quantity,quantity)&&isDeepStrictEqual(previous.spans,spans)) return previous;
      if(this.facts.some(f=>!f.active&&f.key===key&&isDeepStrictEqual(f.value,value)&&
        f.spans.some(s=>spans.some(t=>t.source===s.source&&t.offset<s.offset+s.quote.length&&s.offset<t.offset+t.quote.length))))
        return invalid('source_retired','该值已被更正或撤销，请引用有效的申报。',path,this.aliasOf(source),previous?[previous.ref]:[]);
      if(previous&&isDeepStrictEqual(previous.value,value)&&isDeepStrictEqual(previous.quantity,quantity)&&previous.source===source&&
        previous.spans.length===1&&spans.length===1&&previous.offset<offset+quote.length&&offset<previous.offset+previous.quote.length)
        return previous;
      const id='F'+digest([this.turn,this.revision,key,value,spans,this.facts.length,quantity]);
      return {ref:id,key,raw,value,source,quote:spans[0].quote,offset,spans,at:new Date().toISOString(),active:true,
        ...(prior||previous?{replaces:(prior??previous)!.ref}:{}),...(unit&&{unit}),...(quantity&&{quantity,original_unit:quantity.original_unit})};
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
      // A goal may cite the request. An unpaired field citation must never look
      // like a successful update. Do not invent a value by parsing the quote.
      try {spansFor(source,path);}
      catch(e) {collect(e,path);if(path!=='review_date'||!this.sources.has(this.aliases.get(source.source)??source.source)) continue;}
      if(['authorization','confirm_each','wait_for_user'].includes(path)) {
        errors.push(problem('control_as_fact','sources.'+path));
      } else if(belongs(path)) {
        if(!errors.some(e=>e.field_path===path)) errors.push(problem('fact_conflict',path));
      } else if(!standalone.has(path)||Object.hasOwn(patch.sources??{},'declarations.'+path)||
          Object.hasOwn(patch.sources??{},'metadata.'+path)) {
        errors.push(problem('declaration_missing',path,this.aliasOf(source.source)));
      }
    }
    for(const e of errors) if(e.field_path==='review_date'&&e.cause==='quote_mismatch')
      e.repair_options=['只引用用户指定的审核日期，出处键用 sources.review_date；日期值可用公历标准格式。'];
    if(errors.length) throw new ValidationError(first?.message??(errors.some(e=>e.cause==='declaration_missing')?'申报有出处但缺少值，请同时提供字段值和原话。':'请核对字段对应的来源。'),errors,first?.code);
    // Semantics are hypotheses grounded in literal spans, never a shortcut into declared metadata.
    const readingErrors:Problem[]=[];
    const parseReading=({key,meaning,rationale,citations,file,page,role,observation_refs,related_files,uncertain}:Interpretation,i:number):Reading=>{
      // An unscoped comparison is a derived interpretation. It cannot stand
      // in for a single page, a role assignment or an item of visual evidence.
      const unscoped=!file&&page===undefined&&!role;
      const linked:NonNullable<Reading['comparison']>=[];
      const path='interpretations.'+i+'.';
      const observed=new Set(observation_refs);
      const observedText:Span[]=[];
      const spans=(citations??[]).flatMap((c,j)=>{
        const line=selectedLine(this,c.source);
        if(line&&line.text!==c.quote) return invalid('quote_mismatch','请选择该行的完整原文。',path+'citations.'+j,c.source);
        const ref=line?.source??c.source;
        const source=this.textSource(ref);
        if(source?.kind==='ocr'&&source.text&&c.quote.trim()&&
          (line||source.text.includes(c.quote)&&source.text.indexOf(c.quote)===source.text.lastIndexOf(c.quote))){
          observed.add(ref);
          observedText.push({source:ref,quote:c.quote,offset:line?.start??source.text.indexOf(c.quote)});
          return [];
        }
        if(line) c={...c,source:ref};
        if(this.observations.has(c.source)&&!this.sources.has(c.source)&&!this.aliases.has(c.source))
          return invalid('observation_as_text','请将图片观察与文字出处分开引用。',path+'citations.'+j,c.source);
        try {return this.locate(c,retired);}
        catch(e) {throw new ValidationError('请核对材料理解的出处。',issuesOf(e,path+'citations.'+j));}
      });
      if(observed.size) observation_refs=[...observed];
      const live=[...this.files.values()].filter(f=>!this.retired.has(f.id)&&!retired.includes(f.id));
      const resolve=(id:string,field:string)=>live.find(f=>f.id===id||attachmentRef(f.id)===id)??
        invalid('material_changed','请选择当前任务中的附件。',path+field,undefined,live.map(f=>attachmentRef(f.id)));
      // A displayed name may corroborate a unique, already observed attachment.
      // It cannot create a new read or select files for an audit.
      const names=live.filter(f=>f.name===file);
      const confirmed=names.length===1&&observation_refs?.length&&
        observation_refs.every(ref=>this.observations.get(ref)?.file===names[0].id)?names[0]:undefined;
      let attachment=file?resolve(live.some(f=>f.id===file||attachmentRef(f.id)===file)?file:confirmed?.id??file,'file'):undefined;
      const related=related_files?.map((ref,j)=>resolve(ref,'related_files.'+j).id);
      const available=()=>[...this.observations].filter(([,o])=>live.some(f=>f.id===o.file)&&
        (!attachment||o.file===attachment.id)&&(page==null||o.page===page)).map(([ref])=>ref);
      if(!spans.length&&!observation_refs?.length) return invalid('observation_missing',
        '请引用原话或这页已读的观察记录。',path+'observation_refs',undefined,available());
      for(const [j,ref] of (observation_refs??[]).entries()){
        const row=this.observations.get(ref);
        const record=live.find(f=>f.id===row?.file);
        const at=path+'observation_refs.'+j;
        if(!record||!row||typeof row.page!=='number'||!Number.isSafeInteger(row.page)||row.page<1||row.page>(record.pages??Infinity))
          return invalid('observation_missing','观察记录不可用，请核对来源。',at,undefined,available());
        if(unscoped&&observation_refs!.length>1){
          linked.push({observation:ref,file:record.id,page:row.page});
          continue;
        }
        if(attachment&&record.id!==attachment.id)
          return invalid('observation_mismatch','不同附件请分开记录。',file?path+'file':at,ref,
            file?[attachmentRef(record.id)]:available());
        if(page!==undefined&&row.page!==page)
          return invalid('observation_mismatch','每条理解只能引用同一页的观察。',j===0?path+'page':at,ref,
            j===0?[String(row.page)]:available());
        attachment=record;
        page=row.page;
      }
      let comparison:Reading['comparison'];
      if(linked.length){
        const documents=new Set(linked.map(l=>l.file));
        const pages=new Set(linked.map(l=>JSON.stringify([l.file,l.page])));
        if(pages.size===1) {
          attachment=resolve(linked[0].file,'file');
          page=linked[0].page;
        }else{
          if(documents.size!==pages.size||documents.size<2)
            return invalid('observation_mismatch','同一文件不同页请分别记录。',path+'observation_refs',undefined,available());
          comparison=linked;
        }
      }
      if(page!=null&&(!attachment||!Number.isSafeInteger(page)||page<1||page>(attachment.pages??Infinity)))
        return invalid('observation_mismatch','请核对附件和页码。',path+'page',undefined,available());
      if(related?.includes(attachment?.id??'')) return invalid('observation_mismatch','关联材料请选另一份附件。',path+'related_files');
      if(!meaning.trim()||!rationale.trim()||secret.test(meaning+rationale))
        return invalid('argument_invalid','请核对材料理解和依据。',path+'meaning');
      const row={key,meaning,rationale,spans,...(observedText.length&&{observed_text:observedText}),file:attachment?.id,page,role,observation_refs,related_files:related,uncertain,
        ...(comparison&&{comparison})};
      // A different justification does not change the identity of an interpretation.
      const identity=[key,meaning,spans,attachment?.id,page,role,observation_refs?.slice().sort(),related?.slice().sort(),uncertain];
      return {...row,ref:'I'+digest([this.turn,this.revision,identity,...observedText])};
    };
    const parsed=patch.interpretations?.flatMap((r,i)=>{
      try{return [parseReading(r,i)];}
      catch(e){
        if(!(e instanceof ValidationError)) throw e;
        readingErrors.push(...e.issues);
        return [];
      }
    });
    const interpretations=parsed&&[...new Map(parsed.map(r=>[r.ref,r])).values()];
    if(readingErrors.length) throw new ValidationError('请核对标出的材料引用。',readingErrors);
    if(patch.gap?.checked) this.resolveRefs(patch.gap.checked,false,'gap.checked');
    patch.hypotheses?.forEach((item,i)=>this.resolveRefs(item.refs,false,'hypotheses.'+i+'.refs'));
    const changed=new Set([...next.filter(f=>!this.declared.includes(f)).map(f=>f.key),...removed]);
    const slot=(r:Reading)=>JSON.stringify([r.key,r.file,r.page,r.comparison?.map(c=>[c.file,c.page]).sort()]);
    const updated=new Set(interpretations?.map(slot));
    const topics=new Set(patch.hypotheses?.map(h=>h.topic));
    if((interpretations?.length===0?0:this.readings.filter(r=>!withdrawn.has(r.ref)&&!updated.has(slot(r))&&!changed.has(r.key)).length)+
        (interpretations?.length??0)>64||
      (patch.hypotheses?.length===0?0:this.hypotheses.filter(h=>!topics.has(h.topic)).length)+(patch.hypotheses?.length??0)>32)
      return invalid('argument_invalid','请先撤销过时的理解或假设。');
    const keys=[...this.facts.filter(f=>f.active&&!changed.has(f.key)),...next.filter(f=>!this.declared.includes(f))].map(f=>f.key);
    if(keys.length>128||new Set(keys).size!==keys.length||keys.some(k=>keys.some(p=>k.startsWith(p+'.'))))
      return invalid('fact_conflict','申报项重复或字段层级冲突。','declarations');
    if(next.some(f=>f.key==='review_date')||patch.use_default_date) {this.dateProblem=false;this.unclassifiedDates=[];}
    if(retired.length) this.retireReviews();
    for(const id of retired) {
      this.retired.add(id);
      for(const [k,o] of this.observations) if(o.file===id) {this.observations.delete(k);this.searchText.delete(k);this.lineBoxes.delete(k);}
    }
    for(const f of this.facts) if((changed.has(f.key)&&!next.some(n=>n.ref===f.ref))||f.spans.some(s=>this.retired.has(s.source.split(':')[0]))||retired.some(id=>f.key.startsWith('material_context.'+id+'.')||JSON.stringify(f.value).includes(id))) f.active=false;
    this.facts.push(...next.filter(n=>!this.facts.some(f=>f.ref===n.ref)));
    this.readings=[...(interpretations?.length===0?[]:this.readings.filter(r=>!updated.has(slot(r))&&!withdrawn.has(r.ref)&&
      !changed.has(r.key)&&(!r.file||!this.retired.has(r.file))&&!r.related_files?.some(id=>this.retired.has(id))&&
      !r.observation_refs?.some(ref=>!this.observations.has(ref))&&
      r.spans.every(s=>!this.retired.has(s.source.split(':')[0])))),...interpretations??[]];
    if(retired.length) this.pruneFrames();
    this.hypotheses=this.supported([...(patch.hypotheses?.length===0?[]:this.hypotheses.filter(h=>!topics.has(h.topic))),...patch.hypotheses??[]]);
    if(basis) this.intentOrigin=basis;
    if(delivery) this.outputs.set(this.focus,delivery);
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
      ...(this.outputs.size&&{deliveries:[...this.outputs.values()]}),
      sources:this.sourceDirectory(),revision:this.revision,intent:this.intent,intent_origin:this.intentOrigin,gap:this.gap,clarification:this.clarification,interpretations:this.readings,hypotheses:this.hypotheses,
      ...(this.dateProblem?{review_date:null,date_source:'需确认',date_candidates:this.unclassifiedDates.length?this.unclassifiedDates:this.dateCandidates}:{review_date:this.date,date_source:this.aliasOf(this.facts.find(f=>f.active&&f.key==='review_date')?.source??'平台日期')}),
      declarations:this.declared.map(({ref,key,value,source,unit,original_unit,replaces})=>({ref,key,value,...(unit&&{unit,original_unit}),...(replaces&&{replaces}),source:source==='message'?source:this.aliasOf(source),source_ref:this.aliasOf(source)})),issues:this.issues,
      attachments:[...this.files.values()].filter(f=>!this.retired.has(f.id)).map(f=>({ref:attachmentRef(f.id),pages:f.pages,
        added_in:this.addedAt.get(f.id)})),retired_files:[...this.retired].map(attachmentRef),
      observations:[...this.observations.values()],candidate_rules:[...this.candidates],selected_rules:[...this.selections.values()],
      drafts:[...this.drafts.values()].map(({reviewedRef,...draft})=>draft),committed:Object.fromEntries(this.committed)};
  }
}
