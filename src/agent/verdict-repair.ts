import {AuditError} from '../config.ts';
import {bboxOk,sha256} from '../protocol.ts';
import {canonicalJson,type ToolArgs,type ToolResult} from '../react-tool-registry.ts';
import type {RunEvent} from '../runtime.ts';
import type {AuditHandoff} from './audit-handoff.ts';
import {noteReferences,type ReviewNote} from './draft-review.ts';
import {comparesField,comparisonOptions,localSupport,type LinkedComparison} from './comparison-links.ts';
import type {ReactToolState} from '../react-tools.ts';
import type {EvidenceRef} from '../audit-evidence-registry.ts';
import {covers,scopeFields,scopeShape,type EvidenceClaim,type VerifiedClaim} from './evidence-scope.ts';
import type {AuditEvidenceRegistry,ImageSource} from '../audit-evidence-registry.ts';

type Row=Record<string,unknown>;
const record=(v:unknown):Row=>v&&typeof v==='object'&&!Array.isArray(v)?v as Row:{};
const list=(v:unknown):unknown[]=>Array.isArray(v)?v:[];
const hash=(v:unknown)=>sha256(canonicalJson(v)).slice(0,24);
const strong=new Set(['absent','exclusive','attribution','consistent']);
const pageKey=(s:{material_id:string;page_index:number})=>JSON.stringify([s.material_id,s.page_index]);
// Co-located readings need an independent check, not a preference for either
// source. Match only legible boxes whose centers lie inside each other.
function competingReadings(a:ImageSource,b:ImageSource) {
  const inside=(box:number[],outer:number[])=>[0,1].every(i=>{
    const mid=(box[i]+box[i+2])/2;
    return mid>outer[i]&&mid<outer[i+2];
  });
  return a.kind!==b.kind&&a.state==='readable'&&b.state==='readable'&&pageKey(a)===pageKey(b)&&
    a.fact.normalize('NFKC').trim()!==b.fact.normalize('NFKC').trim()&&
    !!a.bbox&&!!b.bbox&&inside(a.bbox,b.bbox)&&inside(b.bbox,a.bbox);
}
type Obligation={claim_sources:string[];refs:EvidenceRef[];kind:string;subject:string;extent:string;pages:string[];bbox?:number[];label:unknown;reason:unknown;sources:string[]};
type Fix={path:string;repair:string};
const repairable=new Set(['recheck_incomplete','invalid_tool_arguments','evidence_invalid','evidence_scope_mismatch','fact_reference_invalid',
  'evidence_not_supported','comparison_invalid','claim_revision_required','applicability_mismatch','applicability_unchecked','check_conflict','check_withdrawal_invalid','calculation_pending','range_withdrawal_invalid','calculation_source_missing']);

/** Per-specialist state. No answer, rule identity, free-text matcher or cross-task memory. */
export class VerdictRepair {
  private readonly evidence:AuditEvidenceRegistry;
  private readonly facts:Set<string>;
  private readonly emit?:(e:RunEvent)=>void;
  private readonly pending=new Map<string,Obligation>();
  private readonly rejected:Map<string,number>;
  private readonly checks:ReactToolState['checks'];
  private diagnostics:import('./evidence-diagnostics.ts').EvidenceVerificationResult[]=[];
  private resolving=false;
  diagnose(items:typeof this.diagnostics) {
    if(items.length&&this.diagnostics.length&&!items.some(i=>!i.supported)) this.resolving=true;
    this.diagnostics=items.filter(i=>!i.supported);
  }
  private readonly contested=new Set<string>();
  pageSources(sources:ImageSource[],claims:VerifiedClaim[]) {
    // Keep checking these OCR readings if a retry leaves out the visual
    // counterpart. The page verifier and cache still bind each reading separately.
    for(const text of sources) {
      if(text.kind!=='ocr') continue;
      for(const other of sources){
        if(!competingReadings(text,other)) continue;
        // When a single observation combines both sources (e.g. text
        // and its carrier), keep the existing joint scope check.
        if(claims.some(c=>c.kind==='observed'&&c.source_ids.includes(text.id)&&c.source_ids.includes(other.id))) continue;
        this.contested.add(text.id);
      }
    }
    return new Set(sources.filter(s=>s.kind==='vision'||this.contested.has(s.id)).map(s=>s.id));
  }
  private readonly repeats=new Map<string,number>();
  private attempts=0;
  private previous?:{index:Set<string>;cited:Set<string>;claims:Set<string>;label:unknown};
  private readonly disputed=new Map<string,{label:unknown;reason:unknown;cited:Set<string>;quotes:string[]}>();
  private progress(args:ToolArgs) {
    const index=new Set(this.evidence.index().map(s=>s.id));
    const cited=new Set(list(args.evidence_refs).map(x=>record(x).source_id)
      .filter((id):id is string=>typeof id==='string'&&index.has(id)));
    const claims=new Set(list(args.claims).slice(0,32).map(value=>{
      const c=record(value);
      return hash([c.kind,c.extent,c.role,c.bbox,list(c.pages).map(hash).sort(),list(c.source_ids).map(hash).sort()]);
    }));
    const prior=this.previous;
    this.previous={index,cited,claims,label:args.label};
    if(!prior) return {change:'first'};
    const added=[...cited].filter(id=>!prior.cited.has(id));
    const removed=[...prior.cited].filter(id=>!cited.has(id));
    const fresh=added.filter(id=>!prior.index.has(id));
    const claims_added=[...claims].filter(c=>!prior.claims.has(c)).length;
    const claims_removed=[...prior.claims].filter(c=>!claims.has(c)).length;
    const label_changed=prior.label!==args.label;
    return {change:fresh.length?'new_evidence':label_changed?'reconsidered':added.length||removed.length?'citations':
      claims_added||claims_removed?'claim_scope':'same_support',fresh,added,removed,claims_added,claims_removed,label_changed};
  }
  private last?:{code:string;fixes:Fix[];repeated:number};
  constructor(evidence:AuditEvidenceRegistry,handoff?:AuditHandoff,emit?:(e:RunEvent)=>void,rejected=new Map<string,number>(),checks:ReactToolState['checks']=[]) {
    this.rejected=rejected;
    this.checks=checks;
    this.evidence=evidence;
    this.facts=noteReferences(handoff);
    this.emit=emit;
  }
  private alternatives(prior:Obligation){
    if(prior.kind!=='consistent'||prior.pages.length!==1||!['page','region'].includes(prior.extent)) return [];
    const sources=this.evidence.index();
    return comparisonOptions(this.checks,prior.refs).filter(check=>
      check.passed&&comparesField(check.source_ids,prior.claim_sources,sources,
        this.checks.find(c=>c.id===check.check_id)?.result.values));
  }
  // A candidate is only a pointer. The submitted claim still goes through page review.
  private candidates(id:string,prior:{cited:Set<string>}) {
    const original=this.evidence.image(id);
    return this.evidence.index().filter(s=>!prior.cited.has(s.id)&&pageKey(s)===pageKey(original)&&
      s.state==='readable'&&s.bbox&&original.bbox&&
      s.bbox[0]<original.bbox[2]&&s.bbox[2]>original.bbox[0]&&
      s.bbox[1]<original.bbox[3]&&s.bbox[3]>original.bbox[1]);
  }
  get snapshot() {
    if(!this.last) return;
    const disputed=[...this.disputed].slice(-12).map(([source_id,prior])=>({
      source_id,quote_ids:prior.quotes,overlapping:this.candidates(source_id,prior).slice(-6).map(s=>s.id)
    }));
    return {...this.last,attempts:this.attempts,...(disputed.length&&{disputed}),...(this.diagnostics.length&&{diagnostics:this.diagnostics.slice(0,8)}),obligations:[...this.pending].slice(-8)
      .map(([id,p])=>{
        const options=this.alternatives(p);
        return {id,kind:p.kind,extent:p.extent,subject:p.subject,
          keep_refs:p.refs.filter(r=>p.claim_sources.includes(r.source_id)).slice(0,16),
          ...(options.length&&{comparison_options:options.slice(-6)})};
      })};
  }
  // A provider may enforce the schema before Pi calls execute. This callback
  // takes untrusted input and can only report failures, never approve them.
  feedback=(args:ToolArgs,result:ToolResult):ToolResult=>{
    const code=String(result.error_code??'');
    if(!result.ok&&!repairable.has(code)) return result;
    const progress=this.progress(args);
    if(result.ok) {
      if(this.resolving) this.emit?.({type:'evidence_repair_verified',time:new Date().toISOString(),subagent:'audit_react',
        tool:'submit_verdict',ok:true,output:{...progress,attempts:this.attempts}});
      if(this.attempts) this.event('accepted',true,progress);
      this.last=undefined;
      return result;
    }
    this.attempts++;
    const index=this.evidence.index();
    const byId=new Map(index.map(s=>[s.id,s]));
    const quotes=Object.keys(this.evidence.context().quotes);
    const refs=list(args.evidence_refs).slice(0,100).map(record);
    const cited=new Set(refs.map(r=>r.source_id).filter((id):id is string=>typeof id==='string'&&byId.has(id)));
    const fixes:Fix[]=[];
    const hint=(path:string,repair:string)=>{if(fixes.length<12) fixes.push({path,repair});};
    const indexed=code!=='invalid_tool_arguments'&&Array.isArray(result.issues)&&result.issues.some(i=>i.field_path?.startsWith('evidence_refs.'));
    if(indexed)for(const issue of result.issues as {field_path:string}[])hint(issue.field_path,'使用本单有效的检查编号，或指定观察与条文。');
    else if(code==='comparison_invalid') hint('comparison_refs',String(result.message??code).slice(0,380));
    list(record(args.review).fact_refs).slice(0,64).forEach((ref,i)=>{
      if(typeof ref!=='string'||!this.facts.has(ref)) hint('review.fact_refs.'+i,'Use an assignment declaration or interpretation ref, or omit unused entries.');
    });
    // Before normalization, compact citations are strings, not broken objects.
    const malformed=code==='invalid_tool_arguments';
    if(!indexed&&!malformed) refs.forEach((r,i)=>{
      if(r.check_id) return;
      if(!cited.has(String(r.source_id))) hint('evidence_refs.'+i+'.source_id','Use an actual image or OCR source. Check results and clauses are not image sources.');
      if(!quotes.includes(String(r.quote_id))) hint('evidence_refs.'+i+'.quote_id','Choose a frozen clause from quotes.');
    });
    for(const [i,value] of list(args.claims).slice(0,32).entries()){
      const c=record(value) as Partial<EvidenceClaim>;
      const simple=c.kind==='observed'&&!c.extent&&Array.isArray(c.source_ids)&&c.source_ids.length===1;
      const shape=simple?undefined:scopeShape(c);
      if(shape) hint('claims.'+i,shape);
      const ids=list(c.source_ids).filter((id):id is string=>typeof id==='string');
      if(!malformed&&(!ids.length||ids.some(id=>!cited.has(id)))) hint('claims.'+i+'.source_ids','Cite each source in evidence_refs first.');
      if(c.kind==='consistent'&&new Set(ids).size<2)
        hint('claims.'+i,'One reading is a local observation, not a relationship. Use observed for a local fact. Check relationships separately against all relevant sources.');
      // An argument or scope failure did not reach original-page review.
      // Never add phantom disputes for malformed submissions. Existing
      // disputes survive every retry and are still verified on submission.
      if(code!=='evidence_not_supported'||shape||
        !this.diagnostics.some(d=>d.supported===false&&ids.includes(d.source_id))) continue;
      if(!c.kind||!strong.has(c.kind)||!c.extent||!scopeFields.has(c.extent)||typeof c.subject!=='string'||!c.subject.trim()) continue;
      const pages=[...new Set(ids.flatMap(id=>byId.has(id)?[pageKey(byId.get(id)!)]:[]))].sort();
      const obligation={kind:c.kind,extent:c.extent,subject:c.subject.trim().slice(0,280),pages,
        ...(c.extent==='region'&&bboxOk(c.bbox)&&{bbox:c.bbox})};
      const id=hash(obligation);
      if(!this.pending.has(id)&&this.pending.size<32) this.pending.set(id,{...obligation,
        claim_sources:ids,refs:refs.flatMap(r=>typeof r.source_id==='string'&&typeof r.quote_id==='string'?
          [{source_id:r.source_id,quote_id:r.quote_id}]:[]),label:args.label,reason:args.reason,sources:[...cited]});
    }
    if([...this.pending.values()].some(p=>this.alternatives(p).length)){
      hint('comparison_refs','If comparing against a declaration, keep the original local readings as observed claims. Link a matching check_id and passed result to replaces_claim using the obligation id, revise reason and explain the change in review.revision_reason. Recheck unsupported observations.');
    }
    if(this.disputed.size){
      const partial=this.diagnostics.filter(d=>d.supported===false&&d.confirmed&&(d.uncertain||d.conflict));
      if(partial.length) hint('claims','Separate supported observations from the disputed parts. Recheck each claim on its source: '+partial.map(d=>d.source_id).join(', '));
      hint('review.revision_reason','Check the same object, page and clause. Explain any change to the evidence or decision. Overlapping IDs are candidates only.');
    }
    if(code==='evidence_scope_mismatch'&&Array.isArray(result.issues)){
      for(const issue of result.issues) hint(issue.field_path,issue.repair_options.join(' '));
    }
    if(code==='fact_reference_invalid'&&Array.isArray(result.issues)) {
      for(const issue of result.issues) if(issue.cause==='scope_incomplete')
        hint(issue.field_path,'Review the remaining selected interpretations against the evidence. Record unresolved points separately. Missing: '+issue.available_refs?.join(', '));
    }
    if(code==='invalid_tool_arguments') {
      for(const e of list(result.issues??result.errors).slice(0,6).map(record))
        hint(String(e.field_path??e.instancePath??'').slice(0,140),String(e.expected??e.message??'Check the field type and allowed keys.'));
    }
    if(!fixes.length) hint('submit_verdict',String(result.message??code).slice(0,380));
    // Rewording the conclusion or toggling between errors is not new evidence.
    const signature=hash([code,fixes.map(f=>[f.path.replace(/\.\d+\b/g,'.*'),f.repair]).sort(),index.length]);
    const repeated=(this.repeats.get(signature)??0)+1;
    this.repeats.set(signature,repeated);
    this.last={code,fixes,repeated};
    this.event(code,false,progress,repeated);
    const {errors,issues,...rest}=result;
    const failed=code==='comparison_invalid'&&Array.isArray(issues)?issues.find(row=>row.cause===code||String(row.field_path).endsWith('.check_id'))?.source_ref:undefined;
    return {...rest,...(Array.isArray(issues)&&{issues}),...(typeof failed==='string'&&/^C[1-9]\d*$/.test(failed)&&{failed_comparison:failed}),
      repair:this.snapshot,available:{image_source_ids:index.slice(-32).map(s=>s.id),
      fact_refs:[...this.facts].slice(0,32),quote_ids:quotes.slice(0,32)},
      hint:repeated>1?'Same problem remains. Recheck the relevant source or revise the conclusion and explain the change.':
        'Correct the listed fields together. inspect_task_context returns the full source directory.'};
  };
  private event(code:string,ok:boolean,progress:object,repeated=0) {
    this.emit?.({type:'verdict_repair',subagent:'audit_react',tool:'submit_verdict',time:new Date().toISOString(),code,ok,
      output:{...progress,attempts:this.attempts,repeated,obligations:this.pending.size,paths:this.last?.fixes.map(f=>f.path)}});
  }
  verifyRevision(args:ToolArgs,claims:VerifiedClaim[],sources:ImageSource[],note:ReviewNote,comparisons:LinkedComparison[]=[]) {
    if(this.diagnostics.length) this.emit?.({type:'evidence_repair_attempted',time:new Date().toISOString(),subagent:'audit_react',
      tool:'submit_verdict',output:{reconsidered:this.diagnostics.map(d=>d.source_id),revision:!!note.revision_reason,
        disputes:this.diagnostics.map(d=>({source:d.source_id,code:d.code,confirmed:!!d.confirmed,
          retained:sources.some(s=>s.id===d.source_id),changed_label:this.disputed.has(d.source_id)&&this.disputed.get(d.source_id)?.label!==args.label}))}});
    const quotesFor=(source:string)=>list(args.evidence_refs).filter(r=>record(r).source_id===source)
      .map(r=>String(record(r).quote_id));
    const keepRefs=(prior:Obligation)=>prior.refs.every(r=>!prior.claim_sources.includes(r.source_id)||
      r.quote_id!==undefined&&quotesFor(r.source_id).includes(r.quote_id));
    for(const [id,prior] of this.disputed) {
      if(args.label!==prior.label&&(!note.revision_reason?.trim()||args.reason===prior.reason))
        throw new AuditError('claim_revision_required','Explain the changed decision in reason and review.revision_reason. Check the original dispute: '+id);
      if(sources.some(s=>s.id===id)) continue;
      const original=this.evidence.image(id);
      // A correction can keep a co-cited reading of the same field. It
      // must still pass the original-page check below, with the same clause.
      const counterpart=sources.find(s=>prior.cited.has(s.id)&&competingReadings(original,s)&&
        this.contested.has(original.kind==='ocr'?id:s.id)&&
        prior.quotes.every(q=>quotesFor(s.id).includes(q))&&!this.disputed.has(s.id));
      if(counterpart&&note.revision_reason?.trim()&&args.reason!==prior.reason&&
         !this.checks.some(c=>c.active&&c.source_ids.includes(id))) {
        continue;
      }
      const overlaps=new Set(this.candidates(id,prior).map(s=>s.id));
      const replacements=sources.filter(s=>!prior.cited.has(s.id)&&pageKey(s)===pageKey(original)&&
        quotesFor(s.id).some(q=>prior.quotes.includes(q))&&
        (overlaps.has(s.id)||claims.some(c=>c.source_ids.includes(s.id)&&this.diagnostics.some(d=>
          d.source_id===id&&d.scopes.some(v=>v.kind===c.kind&&v.subject===c.subject)))));
      const sameReading=replacements.filter(s=>overlaps.has(s.id)&&
        s.fact.normalize('NFKC').trim()===original.fact.normalize('NFKC').trim());
      // Correcting a box for the same literal does not require paraphrasing a valid reason.
      if(note.revision_reason?.trim()&&(sameReading.length===1||args.reason!==prior.reason&&
          (replacements.length||args.label!==prior.label&&sources.length&&sources.every(s=>prior.cited.has(s.id))))) continue;
      throw new AuditError('claim_revision_required','An unsupported observation was dropped: '+id+
        '. Replace it with verified evidence or change the decision, and explain the revision in review.revision_reason.');
    }
    const repaired=new Set<string>();
    for(const link of comparisons){
      if(!link.replaces_claim) continue;
      const prior=this.pending.get(link.replaces_claim);
      if(!prior||repaired.has(link.replaces_claim)||!note.revision_reason?.trim()||prior.reason===args.reason||
        !this.alternatives(prior).some(o=>o.check_id===link.check_id)||
        !localSupport(prior.claim_sources,sources,claims)||
        !keepRefs(prior)||
        claims.some(c=>c.kind===prior.kind&&c.subject.trim()===prior.subject))
        throw new AuditError('claim_revision_required','Keep all original observations as local facts and cite the matching active comparison. Explain the revision.');
      repaired.add(link.replaces_claim);
    }
    for(const [key,prior] of this.pending) {
      if(repaired.has(key)) continue;
      const intact=claims.some(c=>c.kind===prior.kind&&c.subject.trim()===prior.subject&&
        // Broadening a local search to its whole page is a valid repair.
        (c.extent===prior.extent||prior.pages.length>0&&prior.extent==='region'&&c.extent==='page')&&
        prior.pages.every(p=>c.covered.some(page=>pageKey(page)===p))&&
        covers(c.bbox,prior.bbox));
      if(intact) continue;
      if(note.revision_reason?.trim()&&args.reason!==prior.reason) {
        if(args.label!==prior.label||sources.some(s=>!prior.sources.includes(s.id))) continue;
        // A material-wide absence may be restated as local claims. Every
        // original visual source and clause must still go through page review.
        if(prior.kind==='absent'&&keepRefs(prior)&&prior.claim_sources.every(id=>
          sources.some(s=>s.id===id&&s.kind==='vision'&&s.state==='absent')&&
          claims.some(c=>c.kind===prior.kind&&c.source_ids.includes(id)&&covers(c.bbox,prior.bbox)))) continue;
      }
      throw new AuditError('claim_revision_required','An earlier claim is now missing or narrower. Support it, or revise the reason and label or evidence, and describe the change in review.revision_reason.');
    }
  }
  // At most one independent recheck of an identical negative observation.
  // Quote IDs, ordering, rationale and cosmetic subject edits cannot reset it.
  checkable(s:ImageSource,claims:VerifiedClaim[],imageHash?:string) {
    const scopes=[...new Set(claims.filter(c=>c.source_ids.includes(s.id)).map(c=>hash([c.kind,c.extent,c.bbox])))].sort();
    const token=hash([imageHash,s.material_id,s.page_index,s.fact.normalize('NFKC').trim(),s.bbox,s.observed_region,scopes]);
    if((this.rejected.get(token)??0)>=2) throw new AuditError('evidence_not_supported',
      'Original page already rejected this evidence twice. Obtain a different observation or revise the unsupported claim. '+s.id);
    return token;
  }
  reviewed(token:string,source:string,supported:boolean,args:ToolArgs,cited:Set<string>) {
    if(supported) {
      this.disputed.delete(source);
      return;
    }
    this.rejected.set(token,(this.rejected.get(token)??0)+1);
    if(cited.has(source)&&!this.disputed.has(source))
      this.disputed.set(source,{label:args.label,reason:args.reason,cited,
        quotes:list(args.evidence_refs).filter(v=>record(v).source_id===source).map(v=>String(record(v).quote_id))});
  }
}
