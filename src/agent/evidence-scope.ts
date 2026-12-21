import {AuditError} from '../config.ts';
import {bboxOk,type Task} from '../protocol.ts';
import type {ImageSource} from '../audit-evidence-registry.ts';
import type {AuditHandoff} from './audit-handoff.ts';

type Page={material_id:string;page_index:number};
type Kind='observed'|'absent'|'exclusive'|'consistent'|'attribution'|'uncertain';
export type Extent='region'|'page'|'pages'|'material'|'role'|'all';
export type EvidenceClaim={
  kind:Kind;extent:Extent;subject:string;source_ids:string[];
  pages?:Page[];role?:string;bbox?:number[];
};
const fail=(text:string):never=>{throw new AuditError('evidence_scope_mismatch',text);};
const key=(p:Page)=>JSON.stringify([p.material_id,p.page_index]);
const same=(a:Page,b:Page)=>key(a)===key(b);
const full=[0,0,1,1];
export function covers(view:number[]|undefined,required:number[]=full) {
  const b=view??full;
  return b[0]<=required[0]&&b[1]<=required[1]&&b[2]>=required[2]&&b[3]>=required[3];
}
function single(c:EvidenceClaim,sources:ImageSource[]) {
  if(sources.some(s=>!same(s,sources[0]))) fail(c.extent+' must refer to a single source page.');
  return [sources[0]];
}
type Resolve=(c:EvidenceClaim,rows:ImageSource[],task:Task)=>Page[];
const scopes=new Map<Extent,Resolve>([
  ['region',(c,rows)=>{
    if(!bboxOk(c.bbox)) fail('Give the exact region in normalized coordinates on the original page.');
    return single(c,rows);
  }],
  ['page',single],
  ['pages',(c)=>{
    if(!c.pages?.length) return fail('List every page covered by this claim.');
    return c.pages;
  }],
  ['material',(_,rows,t)=>t.materials.filter(m=>rows.some(s=>s.material_id===m.material_id))],
  ['role',(c,_,t)=>t.materials.filter(m=>m.role===c.role)],
  ['all',(_,__,t)=>t.materials],
]);

// The provider schema, local shape check and correction message share this map.
export const scopeFields=new Map<Extent,'bbox'|'pages'|'role'|null>([
  ['region','bbox'],['page',null],['pages','pages'],['material',null],['role','role'],['all',null],
]);
export function scopeShape(c:Partial<EvidenceClaim>) {
  const required=c.extent&&scopeFields.get(c.extent);
  if(required===undefined) return 'Choose an extent: '+[...scopeFields.keys()].join(', ')+'.';
  const extra=(['bbox','pages','role'] as const).filter(k=>Object.hasOwn(c,k)&&k!==required);
  const missing=required&&!Object.hasOwn(c,required);
  if(extra.length||missing) return [extra.length?'Remove '+extra.join(', '):'',missing?'Supply '+required:'']
    .filter(Boolean).join('. ')+'. Keep the extent consistent with the area actually checked.';
}
export function claimSchema(common:Record<string,unknown>,selectors:Record<'bbox'|'pages'|'role',unknown>) {
  return {type:'object',additionalProperties:false,properties:{...common,extent:{type:'string',enum:[...scopeFields.keys()]},...selectors},
    required:Object.keys(common),anyOf:[{
      properties:{kind:{enum:['observed']},source_ids:{type:'array',maxItems:1},extent:{not:{}},bbox:{not:{}},pages:{not:{}},role:{not:{}}}
    },...[...new Set(scopeFields.values())].map(field=>({
      properties:{extent:{enum:[...scopeFields].filter(([,f])=>f===field).map(([e])=>e)},
        ...Object.fromEntries(Object.keys(selectors).map(k=>[k,k===field?{}:{not:{}}]))},
      required:field?['extent',field]:['extent']
    }))]};
}

type ScopeCheck=(rows:ImageSource[],area:number[],all:ImageSource[])=>boolean;
const clear=(s:ImageSource)=>s.state==='readable';
const visible=(s:ImageSource)=>clear(s)||s.state==='absent';
const evidenceTests=new Map<Kind,ScopeCheck>([
  ['observed',rows=>rows.some(clear)],
  ['absent',(rows,area)=>rows.some(s=>s.kind==='vision'&&s.state==='absent'&&covers(s.observed_region,area))],
  ['exclusive',(rows,area,all)=>all.some(clear)&&rows.some(s=>s.kind==='vision'&&visible(s)&&covers(s.observed_region,area))],
  ['consistent',(rows,area,all)=>all.filter(clear).length>=2&&rows.some(s=>clear(s)&&covers(s.observed_region,area))],
  ['attribution',rows=>rows.some(s=>s.kind==='vision'&&clear(s))],
  ['uncertain',rows=>rows.length>0],
]);

// Diagnostic only. Report every missing page for the requested extent, not
// just the first rejecting page. Never promote an uncited or cropped reading.
export function coverageGaps(task:Task,cited:ImageSource[],claims:EvidenceClaim[],handoff?:AuditHandoff) {
  return claims.flatMap((c,index)=>{
    const sources=cited.filter(s=>c.source_ids.includes(s.id));
    const valid=sources.length&&c.source_ids.every(id=>sources.some(s=>s.id===id));
    const test=evidenceTests.get(c.kind);
    if(!valid||!test||scopeShape(c)) return [];
    let pages:Page[];
    try {pages=scopes.get(c.extent)!(c,sources,task);}
    catch {return [];}
    const missing:Page[]=[];
    if(['all','role','material'].includes(c.extent)) for(const m of handoff?.materials??[]){
      if(!pages.some(p=>p.material_id===m.id)) continue;
      const n=handoff?.available.find(a=>a.ref===m.ref)?.pages??0;
      for(let i=1;i<=n&&missing.length<24;i++) if(!pages.some(p=>p.material_id===m.id&&p.page_index===i))
        missing.push({material_id:m.id,page_index:i});
    }
    const unsupported=pages.filter(p=>!test(sources.filter(s=>same(s,p)),c.bbox??full,sources))
      .map(({material_id,page_index})=>({material_id,page_index}));
    if(!unsupported.length&&!missing.length) return [];
    return [{claim:index,kind:c.kind,area:c.bbox??full,extent:c.extent,unsupported:unsupported.slice(0,24),
      unavailable:missing,observed:sources.slice(0,12).map(s=>({ref:s.id,kind:s.kind,area:s.observed_region??full,state:s.state}))}];
  }).slice(0,12);
}

/** Verify physical reach and membership. The specialist and independent page review judge meaning. */
export function validateClaims(task:Task,cited:ImageSource[],claims:EvidenceClaim[],handoff?:AuditHandoff) {
  const sources=new Map(cited.map(s=>[s.id,s]));
  const checked=claims.map(claim=>{
    const {kind,extent}=claim;
    if(!claim.subject.trim()||!claim.source_ids.length) fail('Name the object checked and its sources.');
    const mismatch=scopeShape(claim);
    if(mismatch) fail(mismatch);
    if(!evidenceTests.has(kind)||new Set(claim.source_ids).size!==claim.source_ids.length)
      fail('Choose a valid claim kind and distinct sources.');
    const rows=claim.source_ids.map(id=>sources.get(id)??fail(id+' is not cited by this verdict.'));
    const required=scopes.get(extent)!(claim,rows,task);
    if(!required.length||rows.some(s=>!required.some(p=>same(p,s)))) fail('Cited source is outside the stated material scope.');
    if(extent==='material'||extent==='all'||extent==='role') {
      for(const m of handoff?.materials??[]) {
        if(!m.ref||!required.some(row=>row.material_id===m.id)) continue;
        const available=handoff?.available.find(a=>a.ref===m.ref)?.pages;
        if(available&&new Set(required.filter(r=>r.material_id===m.id).map(p=>p.page_index)).size<available)
          fail('Only part of '+m.id+' was provided. Limit the claim to reviewed pages or obtain the remaining pages.');
      }
    }
    const area=claim.bbox??full;
    if(extent==='region'&&rows.some(s=>s.bbox&&
      (s.bbox[2]<=area[0]||s.bbox[3]<=area[1]||s.bbox[0]>=area[2]||s.bbox[1]>=area[3])))
      fail('The cited location is outside the claimed region.');
    for(const p of required) {
      if(!task.materials.some(m=>same(m,p))) fail('Page outside this task: '+key(p));
      const local=rows.filter(s=>same(s,p));
      if(!evidenceTests.get(kind)!(local,area,rows)) fail('Insufficient '+kind+' evidence on '+key(p)+
        (kind==='absent'?'. Visual absence requires an absent observation covering the area. For file inventory, cite visible facts and compare the materials in the task.':
        '. Check visibility and coverage of the requested area.'));
    }
    return {...claim,covered:required.map(({material_id,page_index})=>({material_id,page_index}))};
  });
  for(const s of cited) {
    if(s.state==='absent'&&s.observed_region&&!covers(s.observed_region,full)&&
      !checked.some(c=>c.source_ids.includes(s.id)&&(c.kind==='uncertain'||c.kind==='absent'||c.kind==='exclusive')))
      fail(s.id+' covers only a crop. State the area checked or verify the entire required scope.');
  }
  return checked;
}
export type VerifiedClaim=ReturnType<typeof validateClaims>[number];
export function localClaimView(source:ImageSource,claims:VerifiedClaim[]) {
  const scopes=claims.filter(c=>c.source_ids.includes(source.id)).map(({kind,extent,subject,bbox,covered})=>{
    // Cross-page consistency stays a claim over all sources. One page
    // can attest only to its own reading, never to the other pages.
    if(kind==='consistent'&&covered.length>1)
      return {kind,extent:'page' as const,subject,local_fact:source.fact,comparison_extent:extent,bbox};
    return {kind,extent,subject,bbox};
  });
  return {observed_region:source.observed_region,visibility:source.state,scopes};
}
