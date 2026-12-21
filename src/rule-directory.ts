import { AuditError } from './config.ts';
import {problem,ValidationError} from './agent/tool-problems.ts';
import {fieldHints} from './agent/field-binding.ts';
import { fieldNames } from './chat-materials.ts';
import { sha256 } from './protocol.ts';
import { type loadArtifacts, type Rule } from './artifacts.ts';
import { createRuleIndex,defaultRetrievers,describeMatches,normalize,rankRules,type Retriever } from './agent/rule-retriever.ts';
import { availability,versionOptions,versionWindow,type VersionContext,type VersionWindow } from './agent/rule-versions.ts';

type Snapshot = ReturnType<typeof loadArtifacts>;
export type RuleQuery = {
  limit?:number;offset?:number;full?:boolean;compact?:boolean;shared?:boolean;cursor?:string;
  fact_text?:string;fields?:string[];roles?:string[];compare?:string[];quote_start?:number;quote_limit?:number;
  review_date?:string;version_context?:VersionContext;
};
const strategies=defaultRetrievers();
const digest=(data:unknown)=>sha256(JSON.stringify(data));

function indexRules(snapshot:Snapshot,id:string) {
  const rows=snapshot.entries.map(entry=>{
    const {policy,plan}=snapshot.resolve(entry.rule_id,entry.rule_version);
    const source:Rule & VersionWindow=policy.rule;
    const fields=source.required_metadata?.length ? source.required_metadata : plan?.metadata_fields ?? [];
    const roles:string[]=Array.isArray(source.material_role_candidates) ? source.material_role_candidates.filter(k=>typeof k==='string') : [];
    const summary={rule:entry.rule_id,version:entry.rule_version,title:source.title};
    const shared={general:sha256(policy.general),supplement:sha256(policy.supplement)};
    const key=summary.rule+'@'+summary.version;
    const focus=policy.clarifications?.map(c=>c.quote)??[];
    // Keep punctuation, repeated clauses and whitespace, so joined pages reproduce the exact original.
    const clauses=source.rule_text.split(/(?<=[。！？；\n])/u);
    const quotes=new Map<string,string>();
    const quoteIds=clauses.map(part=>{
      const text=part.trim();
      if(!text) return null;
      if(!quotes.has(text)) quotes.set(text,'Q'+(quotes.size+1));
      return quotes.get(text)!;
    });
    const window=versionWindow(source);
    return {summary,policy,plan,fields,roles,entry,shared,key,focus,window,clauses,quoteIds};
  });
  const index=createRuleIndex(rows.map(row=>({title:row.summary.title,text:row.policy.rule.rule_text,
    fields:row.fields,roles:row.roles,focus:row.focus})));
  return {id,rows,index};
}
const indexes=new WeakMap<Snapshot,ReturnType<typeof indexRules>>();
type PageInfo={snapshot:string;total:number;next_cursor?:string;versions:ReturnType<typeof versionOptions>[];compare:boolean};
const pages=new WeakMap<object,PageInfo>();
type ReadProof={snapshot:string;ref:string;rule:string;version:string;artifact:string;fields:string[];roles:string[];clauses:string[];
  start:number;end:number;count:number;window?:VersionWindow;day?:string;versions?:ReturnType<typeof versionOptions>};
const proof=new WeakMap<object,ReadProof>();

function pageOffset({cursor,offset=0}:RuleQuery,key:string) {
  if(cursor===undefined) return offset;
  const [position,signature,...extra]=cursor.split('.');
  if(!/^\d+$/u.test(position)||!Number.isSafeInteger(+position)||signature!==key||extra.length)
    throw new AuditError('rule_cursor_invalid','查询条件或规则目录已变更，请重新搜索。');
  return +position;
}

export function searchRules(snapshot:Snapshot,query:string,options:RuleQuery={},retrievers:ReadonlyMap<string,Retriever>=strategies) {
  const id=digest(snapshot.entries.map(e=>[e.rule_id,e.rule_version,e.artifact_version,e.sha256]));
  let data=indexes.get(snapshot);
  if (data?.id!==id) { data=indexRules(snapshot,id); indexes.set(snapshot,data); }
  const {rows,index}=data;
  // Only the explicit query can address an exact entry. Referenced material is recall context.
  const addressed=normalize(query).replace(/^([a-z][a-z0-9-]*)\s*(?:@|\s+v?)\s*(\d+(?:\.\d+)*)版?$/, '$1@$2');
  const {fields,roles,compare,version_context:ctx,review_date:day}=options;
  const exact=rows.filter(row=>normalize(row.summary.rule)===addressed||normalize(row.key)===addressed);
  const q=options.fact_text?normalize([query,options.fact_text].filter(Boolean).join(' ')):addressed;
  const search=Boolean(q||fields?.length||roles?.length);
  const paged=options.quote_start!==undefined||options.quote_limit!==undefined;
  const compact=!!(compare&&options.compact&&!paged);
  const full=!compact&&Boolean(exact.length||options.full||compare||paged);
  const start=(options.quote_start??1)-1,span=options.quote_limit??64;
  if(paged&&(!Number.isSafeInteger(start)||start<0||!Number.isSafeInteger(span)||span<1||span>64))
    throw new AuditError('rule_clause_invalid','请使用有效的条款起点和条数。');
  let matches;
  if(compare) {
    const keys=new Set(compare.map(normalize));
    if(keys.size<2||keys.size>5||keys.size!==compare.length)
      throw new AuditError('rule_comparison_invalid','请选择两到五个不同的规则版本。');
    matches=Array.from(keys,key=>{
      const hit=rows.find(r=>normalize(r.key)===key);
      if(!hit) throw new AuditError('rule_not_built','未找到要比较的版本，请核对规则目录。');
      return hit;
    });
  } else matches=exact.length?exact:!search?rows:rankRules({text:addressed,context:options.fact_text&&normalize(options.fact_text),fields,roles},index,retrievers).map(i=>rows[i]);
  const snapshotId=digest([id,ctx?.windows]);
  const key=digest([snapshotId,addressed,q,fields,roles,compare,day,full,options.shared,matches.map(r=>r.key)]).slice(0,24);
  const offset=pageOffset(options,key);
  const limit=compare?matches.length:Math.min(options.limit??(full?5:search?10:rows.length),full?8:100);
  const page=matches.slice(offset,offset+limit);
  const windowFor=(row:typeof rows[number])=>versionWindow(row.window??{},ctx?.windows?.[row.key]);
  const versions=Array.from(new Set(page.map(r=>r.summary.rule)),rule=>versionOptions(rule,
    rows.filter(r=>r.summary.rule===rule).map(r=>({version:r.summary.version,window:windowFor(r)})),day,ctx))
    .filter(info=>info.alternatives.length>1||info.sources.length||info.alternatives.some(v=>v.effective_from||v.effective_until));

  // One copy per distinct document, even if only one of the common documents varies.
  const sent=new Set<string>();
  const mixed=options.shared&&page.some(row=>row.shared.general!==page[0].shared.general ||
    row.shared.supplement!==page[0].shared.supplement);
  function once(hash:string,text:string) {
    if(sent.has(hash)) return undefined;
    sent.add(hash);
    return text;
  }
  const describe=(search||compact)&&!full?describeMatches({text:q,fields,roles}):undefined;
  const hits=page.map(row=>{
    const {summary,policy,entry,fields,roles,plan,shared,clauses,quoteIds}=row;
    if(start>=clauses.length) throw new AuditError('rule_clause_invalid','条款起点超过正文范围。');
    const end=paged?Math.min(start+span,clauses.length):clauses.length;
    const ref=digest([snapshotId,row.key,entry.sha256]).slice(0,24);
    const hit={
      ...summary,key:row.key,
      ...(compact&&{required_metadata:fields,material_roles:roles,applicability:plan?.applicability,
        distinctive:clauses.flatMap((part,j)=>part.trim()&&page.some(other=>other!==row&&
          !other.clauses.some(c=>c.trim()===part.trim()))?[{at:j+1,quote:part.trim().slice(0,150)}]:[]).slice(0,3)}),
      ...(describe&&{preview:{...describe(clauses,fields,roles),required:fields,materials:roles,
        conditions:plan?.applicability?.length?plan.applicability:undefined}}),
      ...(full&&{ref,artifact:entry.artifact_version,text:paged?clauses.slice(start,end).join(''):policy.rule.rule_text,
        required_metadata:[...fields],material_roles:[...roles],applicability:plan?.applicability,
        binding_fields:fieldHints(fields,clauses.slice(start,end).join('')),
        field_names:Object.fromEntries([...fields,...roles].map(k=>[k,fieldNames[k]??k])),
        focus:policy.clarifications?.map(c=>c.quote)}),
      ...(paged&&{quote_start:start+1,quote_total:clauses.length,quote_ids:quoteIds.slice(start,end),
        next_quote:end<clauses.length?end+1:undefined,partial:start>0||end<clauses.length}),
      ...(options.shared&&{general:once(shared.general,policy.general),supplement:once(shared.supplement,policy.supplement)}),
      ...(mixed&&{documents:shared}),
    };
    if(full) proof.set(hit,{snapshot:snapshotId,rule:summary.rule,version:summary.version,artifact:entry.artifact_version,ref,
      fields,roles,clauses,start,end,count:clauses.length,window:windowFor(row),day,
      versions:versions.find(v=>v.rule===summary.rule)});
    return hit;
  });
  pages.set(hits,{snapshot:snapshotId,total:matches.length,versions,compare:!!compare,
    next_cursor:offset+limit<matches.length?(offset+limit)+'.'+key:undefined});
  return hits;
}
export type RuleHit=ReturnType<typeof searchRules>[number];

function provided(metadata:Record<string,unknown>,key:string) {
  if(Object.hasOwn(metadata,key)) return metadata[key];
  let value:unknown=metadata;
  for(const part of key.split('.')) {
    if(!value||typeof value!=='object'||!Object.hasOwn(value,part)) return;
    value=(value as Record<string,unknown>)[part];
  }
  return value;
}

export function rulePage(rows:RuleHit[],knownMetadata:Record<string,unknown>={},context?:{
  facts:{ref:string;key:string}[];observedRoles:string[];questions:string[];observations?:{ref:string;role:string}[];
}) {
  const page=pages.get(rows);
  const hasValue=(name:string)=>{
    const value=provided(knownMetadata,name);
    return value!==undefined&&value!==null&&value!=='';
  };
  const clauses=page?.compare&&!rows.some(r=>r.partial||!r.text)?new Map(
    rows.map(row=>[row,row.text?.split(/(?<=[。！？；\n])/u).map(s=>s.trim())??[]])):undefined;
  const membership=new Map(Array.from(clauses??[],([row,parts])=>[row,new Set(parts)]));
  const comparison=page?.compare?rows.map(row=>{
    const fields=row.required_metadata??[];
    const known:Record<string,unknown>=Object.create(null);
    const missing:string[]=[];
    for(const k of fields) {
      if(!hasValue(k)) missing.push(k);
      else known[k]=provided(knownMetadata,k);
    }
    const others=rows.filter(r=>r!==row);
    const unique=(keys:string[],pick:(hit:RuleHit)=>string[]|undefined)=>keys.filter(k=>others.some(other=>!pick(other)?.includes(k)));
    return {rule:row.rule,version:row.version,known,missing,different_fields:unique(fields,r=>r.required_metadata),
      ...(context&&{related_facts:context.facts.filter(f=>fields.includes(f.key)).map(f=>f.ref),
        other_facts:context.facts.filter(f=>!fields.includes(f.key)).map(f=>f.ref),
        common_roles:context.observedRoles.filter(role=>row.material_roles?.includes(role)),
        related_observations:context.observations?.filter(o=>row.material_roles?.includes(o.role)).map(o=>o.ref)}),
      different_materials:unique(row.material_roles??[],r=>r.material_roles),
      // Point to the source sentences above instead of repeating the same document.
      different_clauses:row.distinctive?.map(x=>x.at)??clauses?.get(row)?.flatMap((s,i)=>s&&others.some(r=>!membership.get(r)?.has(s))?[i+1]:[])};
  }):undefined;
  const previews=context?rows.flatMap(row=>{
    if(!row.preview||page?.compare) return [];
    const known=row.preview.required.filter(hasValue);
    return [{key:row.key,known,missing:row.preview.required.filter(name=>!known.includes(name)),
      related:context.facts.filter(f=>known.includes(f.key)).map(f=>f.ref)}];
  }):[];
  return {matches:rows,...(previews.length&&{coverage:previews}),total:page?.total??rows.length,snapshot:page?.snapshot,next_cursor:page?.next_cursor,
    versions:page?.versions.length?page.versions:undefined,comparison,
    ...(comparison&&context&&{open_questions:context.questions})};
}

export class RuleBindings {
  private snapshot?:string;
  private readonly read=new Map<string,ReadProof>();
  private readonly parts=new Map<string,Set<number>>();
  private readonly comparisons=new Set<string>();
  private readonly titles=new Map<string,string>();
  private readonly previewFields=new Map<string,string[]>();
  private readonly compared=new Map<string,Set<string>>();
  private lastComparison?:string[];
  comparedPair(a:string,b:string) {return this.compared.get(a)?.has(b)??false;}
  comparisonKeys(items:string[]) {
    return items.map(value=>{
      const hit=this.read.get(value);
      return hit?hit.rule+'@'+hit.version:value;
    });
  }
  /** Project only material actually delivered in this session. A title, a
   * preview, and a fully read rule grant different abilities. This view cannot
   * record a comparison, choose a candidate, or grant a read proof. */
  decisionContext(selected:string[],metadata:Record<string,unknown>,date?:string) {
    if(!this.titles.size) return;
    const seen=new Set(this.comparisonKeys([...this.read.keys()]));
    const unread=[...this.titles].filter(([key])=>!seen.has(key)).slice(0,4)
      .map(([key,title])=>({key,title:title.slice(0,72)}));
    const hits=[...new Set([...selected,...[...this.read.keys()].reverse()])]
      .flatMap(ref=>this.read.get(ref)??[]).slice(0,4);
    const clauses=hits.map(hit=>new Set(hit.clauses.map(text=>text.trim())));
    const read=hits.map((hit,i)=>{
      const {rule,version,ref,fields,roles}=hit;
      const key=rule+'@'+version;
      const at=hit.clauses.findIndex(part=>part.trim()&&clauses.some((others,j)=>i!==j&&!others.has(part.trim())));
      const missing=fields.filter(field=>{
        const value=provided(metadata,field);
        return value==null||value==='';
      });
      return {key,ref,title:this.titles.get(key)?.slice(0,72),missing:missing.slice(0,12),roles:roles.slice(0,8),
        known:fields.filter(field=>!missing.includes(field)).slice(0,12),
        compared:[...this.compared.get(key)??[]].slice(-4),
        version_confirmed:this.versionBasis(ref,date).confirmed,
        distinct:at<0?undefined:{at:at+1,text:hit.clauses[at].trim().slice(0,120)}};
    });
    return {read,unread,last_comparison:this.lastComparison?.slice()};
  }
  /** Give Pi the questions it can actually investigate after a draft. A field
   * seen in another candidate is a lead, never a score or a rule selection. */
  reviewContext(key:string,unexamined:{ref:string;key:string}[]) {
    if(!this.titles.has(key)) return;
    const read=new Set(this.comparisonKeys([...this.read.keys()]));
    const compared=this.compared.get(key);
    const candidates=[...this.titles.keys()].filter(other=>other!==key);
    if(!candidates.length) return;
    const alternatives=candidates.map(other=>{
      const fields=this.previewFields.get(other);
      const links=unexamined.filter(f=>fields?.some(name=>name===f.key||name.startsWith(f.key+'.')||f.key.startsWith(name+'.')));
      return {key:other,read:read.has(other),compared:!!compared?.has(other),
        ...(links.length&&{related_facts:links.slice(0,6).map(f=>f.ref)})};
    });
    // Preserve retrieval order. A later page can hold a still-unexamined
    // field, even if all of the first four candidates came from a new query.
    const more=alternatives.slice(4);
    const other_links=more.filter(row=>row.related_facts?.length).slice(0,4);
    return {selected:key,alternatives:alternatives.slice(0,4),others:more.length,
      ...(other_links.length&&{other_links})};
  }
  progress() {
    return [...this.parts].map(([ref,parts])=>'clauses:'+ref+':'+parts.size)
      .concat([...this.comparisons].map(k=>'comparison:'+k));
  }
  private scope(id:string) {
    if(this.snapshot!==id) this.clear();
    this.snapshot=id;
  }
  remember(rows:RuleHit[]) {
    const page=pages.get(rows);
    if(page) this.scope(page.snapshot);
    if(page?.compare&&rows.length>1) {
      this.lastComparison=rows.map(row=>row.key);
      this.comparisons.add(JSON.stringify(this.lastComparison.slice().sort()));
      for(const key of this.lastComparison) {
        const related=this.compared.get(key)??new Set<string>();
        for(const other of this.lastComparison) if(other!==key) related.add(other);
        this.compared.set(key,related);
      }
    }
    if(page) {
      // The first matches of the latest query stay accessible after folding.
      const older=[...this.titles];
      this.titles.clear();
      for(const row of rows) {
        this.titles.set(row.key,row.title);
        const fields=row.required_metadata??row.preview?.required;
        if(fields) this.previewFields.set(row.key,[...fields]);
      }
      for(const [key,title] of older) if(!this.titles.has(key)) this.titles.set(key,title);
    }
    for(const row of rows) {
      const hit=proof.get(row);
      if(!hit||hit.ref!==row.ref||!row.text) continue;
      this.scope(hit.snapshot);
      if(hit.start!==0||hit.end!==hit.count) {
        const parts=this.parts.get(hit.ref)??new Set<number>();
        for(let i=hit.start;i<hit.end;i++) parts.add(i);
        this.parts.set(hit.ref,parts);
        if(parts.size<hit.count) continue;
      }
      this.read.set(hit.ref,hit);
    }
    return rows;
  }
  knows(ref:string) {return this.titles.has(ref)||this.parts.has(ref)||this.read.has(ref);}
  hasRead(ref:string) {return this.read.has(ref);}
  references() {return [...this.read.values()].map(({ref,rule,version})=>({ref,rule,version}));}
  // A display key is usable only if it identifies one fully read entry in this snapshot.
  readReference(value:string,path='ref') {
    if(this.read.has(value)) return value;
    const hits=this.references().filter(r=>r.rule+'@'+r.version===value);
    if(hits.length===1) return hits[0].ref;
    throw new ValidationError('该项尚无完整正文引用，请核对对应版本。',[
      problem('rule_read_incomplete',path,undefined,this.references().map(r=>r.ref))],'rule_reference_missing');
  }
  // Keep accepting older clients that supplied explicit binding fields.
  // A reference never overrides a conflicting assertion, even on amendment.
  select(id:string,input:{rule?:unknown;version?:unknown;artifact?:unknown}) {
    const bound=this.requireRead(id);
    const conflicts=(['rule','version','artifact'] as const)
      .filter(k=>input[k]!==undefined&&input[k]!==bound[k])
      .map(k=>problem('rule_binding_mismatch',k,id,[id]));
    if(conflicts.length) throw new ValidationError('所传字段与已读条文不一致，请核对引用。',conflicts,'revision_conflict');
    return bound;
  }
  verifyAlternatives(ref:string,others:readonly {ref:string;difference:string}[]) {
    this.requireRead(ref);
    const seen=new Set([ref]);
    return others.map((entry,index)=>{
      const path='alternatives.'+index+'.';
      const other=this.readReference(entry.ref,path+'ref');
      if(seen.has(other)||!entry.difference.trim())
        throw new ValidationError('请只列其他已读的候选，每个版本列一次，写明具体差异。',[
          problem('comparison_invalid',path+(seen.has(other)?'ref':'difference'))],'rule_comparison_invalid');
      seen.add(other);
      return {...entry,ref:other};
    });
  }
  verifyClauses(ref:string,parts:number[]) {
    const {clauses}=this.requireRead(ref);
    const invalid=parts.flatMap((part,i)=>Number.isInteger(part)&&clauses[part-1]?.trim()?[]:
      [problem('rule_read_incomplete','clauses.'+i,ref)]);
    if(invalid.length) throw new ValidationError('条款序号超出当前规则正文，请核对原句。',invalid,'rule_clause_invalid');
  }
  // Resolve only an explicit, exact pair that Pi has already read in full.
  // Never choose a default version, a partial match, or the first search hit.
  exactReference(rule:string,version:string) {
    const hits=[...this.read.values()].filter(h=>h.rule===rule&&h.version===version);
    return hits.length===1?hits[0].ref:undefined;
  }
  requireRead(ref:string) {
    const hit=this.read.get(ref);
    if(!hit) throw new AuditError('rule_reference_missing','请查阅这条生效规则的完整正文，再使用返回的引用。');
    return hit;
  }
  requirements(ref:string) {
    const hit=this.requireRead(ref);
    return {fields:[...hit.fields],roles:[...hit.roles]};
  }
  resolve(ref:string,reviewDate?:string) {
    const hit=this.requireRead(ref);
    if(availability(hit.window,reviewDate??hit.day)==='outside')
      throw new AuditError('rule_version_inactive','该版本在审核日期不生效，请核对版本和日期。');
    return {rule:hit.rule,version:hit.version,artifact:hit.artifact};
  }
  versionBasis(ref:string,day?:string) {
    const hit=this.requireRead(ref);
    const options=hit.versions;
    if(!options) return {status:'unique' as const,selected:hit.version,confirmed:true,sources:[]};
    const context:VersionContext={};
    for(const s of options.sources) context[s.source]={[hit.rule]:s.version};
    const {status,sources,alternatives}=versionOptions(hit.rule,
      options.alternatives.map(v=>({version:v.version,window:versionWindow(v)})),day??hit.day,context);
    const selected=status==='unique'?alternatives.find(v=>v.validity!=='outside')?.version:
      status==='specified'?sources[0]?.version:undefined;
    return {status,sources,selected,confirmed:selected===hit.version};
  }
  assertCommittable(ref:string,day:string) {
    this.resolve(ref,day);
    const basis=this.versionBasis(ref,day);
    if(!basis.confirmed) throw new AuditError('rule_version_unresolved',
      '当前版本缺少唯一的生效依据或与指定版本冲突。请核对发布信息、审核时间或用户原话。');
  }
  clear() { this.read.clear();this.parts.clear();this.comparisons.clear();this.titles.clear();this.previewFields.clear();this.compared.clear();this.lastComparison=undefined;this.snapshot=undefined; }
}
