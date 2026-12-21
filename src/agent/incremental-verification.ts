import {AuditError} from '../config.ts';
import type {AuditDraft} from './audit-draft.ts';
import type {ToolArgs,ToolResult} from '../react-tool-registry.ts';
import type {ReactToolDependencies,ReactToolState} from '../react-tools.ts';
import {identity} from './task-contract.ts';
import {fieldRefs,pageRef} from './audit-dependencies.ts';
import {VerificationStore} from './verification-store.ts';
import type {ImageSource} from '../audit-evidence-registry.ts';

export type ReviewRegion=Pick<ImageSource,'kind'|'material_id'|'page_index'|'observed_region'|'bbox'>;
type Target={action:string;fields:string[];pages:string[];clause?:string;subject?:string};
export type Refresh={pages:string[];checks:string[];support:string[];regions:ReviewRegion[];targets:Target[]};
const target=(check:ReactToolState['checks'][number],evidence:ImageSource[]):Target=>({
  ...(check.binding&&{subject:check.binding.subject}),
  action:check.operation??check.name,fields:check.fields?.slice().sort()??[],clause:check.quote_id,
  pages:[...new Set(check.source_ids.map(ref=>{
    const row=evidence.find(s=>s.id===ref);
    if(!row) throw new AuditError('evidence_invalid','核算依据不存在，请重新查看草稿。');
    return pageRef(row.material_id,row.page_index);
  }))].sort(),
});
type ReviewInput={committed:boolean;result:{trace:Pick<AuditDraft['result']['trace'],'evidence_index'|'checks'>}};
export function refreshScope(draft:ReviewInput|undefined,refs?:string[]):Refresh|undefined {
  if(!refs?.length) return;
  if(!draft||draft.committed) throw new AuditError('revision_conflict','请先核对当前草稿。');
  const {trace}=draft.result,update:Refresh={pages:[],checks:[],support:[],regions:[],targets:[]};
  for(const ref of refs){
    const o=trace.evidence_index.find(item=>item.id===ref);
    const check=trace.checks.find(item=>item.id===ref&&item.active);
    if(o){
      update.pages.push(pageRef(o.material_id,o.page_index));
      update.support.push(observationIdentity(o));
      const {kind,material_id,page_index,observed_region,bbox}=o;
      update.regions.push({kind,material_id,page_index,observed_region,bbox});
    } else if(check) {
      const criterion=target(check,trace.evidence_index);
      update.checks.push(criterion.action);
      update.targets.push(criterion);
    }
    else throw new AuditError('evidence_invalid','请选择当前草稿中的证据或计算引用。');
  }
  return update;
}
export const observationIdentity=({id,check_id,...source}:ImageSource)=>identity(source);

// Never store serialized local O/V/Q/C ids. Bind operands before consulting the store
// and return primitive math results only. Registration and scope checks still run.
export function calculationSources(args:ToolArgs) {
  const refs=new Set<string>();
  const visit=(key:string,value:unknown)=>{
    if(Array.isArray(value)) value.forEach(v=>visit(key,v));
    else if(value&&typeof value==='object') for(const [k,v] of Object.entries(value)) visit(k,v);
    else if(typeof value==='string'&&(key.endsWith('source_id')||key.endsWith('source_ids'))) refs.add(value);
  };
  visit('',args);
  return [...refs];
}

export function incrementalVerification(deps:ReactToolDependencies,state:ReactToolState,used:WeakMap<ToolArgs,Set<string>>){
  const {task,handoff,refresh}=deps;
  const store=deps.materialCache??new VerificationStore('local',task.audit_unit_id);
  const issue=handoff?.issue.id;
  const rule=identity([task.rule_id,task.rule_version,deps.artifactHash,deps.policy,deps.dependencies,deps.frozenPlan]);
  const scope=[issue,rule,handoff?.constraints,identity(deps.cfg.model)];
  const bindings=new Map<string,string>();
  const fresh=new Set<string>();
  // Invalidate the previous draft's confirmation once per exact request.
  // Other pages can fail without erasing this revision's new positive result.
  const refreshed=new Set<string>();
  const refreshSupport=(key:string,s:ImageSource)=>{
    if(!refresh?.support.includes(observationIdentity(s))||refreshed.has(key)) return false;
    refreshed.add(key);
    return true;
  };
  const bind=(observations:ImageSource[],key?:string,cached=false)=>{
    for(const o of observations){
      if(key) bindings.set(o.id,key);
      if(!cached) fresh.add(o.id);
    }
  };
  const source=(o:ImageSource)=>[observationIdentity(o),bindings.get(o.id)];
  const refreshRegion=(m:{material_id:string;page_index:number},kind:ImageSource['kind'],crop?:number[])=>
    refresh?.regions.some(r=>r.material_id===m.material_id&&r.page_index===m.page_index&&r.kind===kind&&
      identity(r.observed_region??null)===identity(crop??null))??false;
  // An explicit recheck is a proof obligation, not an instruction to replay a
  // tool script. Different views are valid when they cover the requested area.
  const verifyRequested=()=>{
    if(!refresh) return;
    const seen=state.evidence.index();
    const missing=refresh.regions.filter(r=>!seen.some(s=>{
      if(!fresh.has(s.id)||r.material_id!==s.material_id||r.page_index!==s.page_index||r.kind!==s.kind) return false;
      const box=r.bbox??r.observed_region;
      return !s.observed_region||!!box&&s.observed_region.every((n,i)=>i<2?n<=box[i]:n>=box[i]);
    }));
    const completed=state.checks.filter(c=>c.active&&c.result.ok&&c.result.passed!==null).map(c=>target(c,seen));
    const operations=refresh.targets.filter(t=>!completed.some(({subject,...c})=>
      identity(t)===identity(t.subject?{...c,subject}:c)));
    if(missing.length||operations.length) throw new AuditError('recheck_incomplete',
      '以下原图范围或计算尚未重新核实。'+JSON.stringify({regions:missing,checks:operations.map(c=>[c.action,c.fields])}));
  };
  const checked=(args:ToolArgs,values:unknown,compute:()=>ToolResult)=>{
    if(!deps.materialCache) return compute();
    const refs=calculationSources(args);
    const observations=refs.map(r=>state.evidence.image(r));
    if(observations.some(o=>!bindings.has(o.id))) return compute();
    const fields=[...used.get(args)??[]].sort();
    const origins=fields.flatMap(k=>fieldRefs(k,handoff?.declarations??[]));
    const {replaces_check_id,repairs_range,quote_id,...parameters}=args;
    const rebind=(name:string,v:unknown):unknown=>{
      if(Array.isArray(v)) return v.map(a=>rebind(name,a));
      if(v&&typeof v==='object') return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,rebind(k,x)]));
      return typeof v==='string'&&(name.endsWith('source_id')||name.endsWith('source_ids'))?source(state.evidence.image(v)):v;
    };
    const key=store.identity('calculation',[scope,fields,origins,values,rebind('',parameters),
      state.evidence.context().quotes[String(quote_id)],handoff?.date_source]);
    const requested=refresh?.targets.some(t=>t.action===args.operation&&t.clause===quote_id&&identity(t.fields)===identity(fields));
    const hit=store.get<ToolResult>(key,'calculation',requested);
    if(hit) return hit;
    const answer=compute();
    if(answer.ok&&answer.passed!==null) store.put(key,answer);
    return answer;
  };
  return {scope,store,source,bind,checked,refreshRegion,refreshSupport,verifyRequested};
}
