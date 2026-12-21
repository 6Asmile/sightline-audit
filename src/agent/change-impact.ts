import {AuditDependencyGraph,type DependencyRecord} from './audit-dependencies.ts';
import {identity,type TaskContract} from './task-contract.ts';

export type ChangeKind='source'|'constraint'|'declaration'|'interpretation'|'observation'|'material'|'rule'|'calculation'|'evidence'|'output';
export type ChangeSet=Partial<Record<ChangeKind,string[]>>;
export type Impact='unchanged'|'presentation'|'auxiliary'|'evidence'|'calculation'|'decision'|'applicability'|'authority'|'unknown';
export type Assessment=ReturnType<typeof impact>;
const delta=(a:string[],b:string[])=>[...a.filter(r=>!b.includes(r)),...b.filter(r=>!a.includes(r))];
export function difference(before:TaskContract,after:TaskContract) {
  const changes:ChangeSet={};
  if(before.digests.user!==after.digests.user||before.digests.matter!==after.digests.matter) changes.source=['request'];
  if(before.digests.auth!==after.digests.auth) changes.constraint=['limits'];
  if(before.digests.rule!==after.digests.rule) changes.rule=['rule'];
  if(before.digests.document!==after.digests.document) changes.material=['directory'];
  if(identity(before.output_contract)!==identity(after.output_contract)) changes.output=['delivery'];
  const facts=delta(before.explicit_facts.map(f=>f.ref),after.explicit_facts.map(f=>f.ref));
  if(facts.length) changes.declaration=facts;
  const readings=delta(before.inferred_scope.interpretations,after.inferred_scope.interpretations);
  if(identity(before.inferred_scope)!==identity(after.inferred_scope)) changes.interpretation=readings.length?readings:['inferred_scope'];
  const obs=(t:TaskContract)=>t.provenance.filter(s=>s.kind==='material_observation'&&
    !!s.location&&!Array.isArray(s.location)).map(s=>s.ref);
  const observations=delta(obs(before),obs(after));
  if(observations.length) changes.observation=observations;
  return changes;
}
// A new revision can reuse a local id for a different source. Compare the
// complete derivation (not just the id or final value) before reporting reuse.
export function revisionImpact(previous:DependencyRecord,current:DependencyRecord) {
  const signature=(record:DependencyRecord)=>{
    const map=new Map<string,string>();
    AuditDependencyGraph.read(record,record.scope);
    for(const n of record.nodes)
      map.set(n.id,identity([n.kind,n.digest,n.relation,n.parents.map(ref=>map.get(ref)).sort()]));
    return map;
  };
  const prior=signature(previous),next=signature(current);
  const equivalent=new Set(next.values());
  const changes:ChangeSet={};
  const classes=new Map<string,ChangeKind>([['request','source'],['constraint','constraint'],['issue','source'],['rule','rule'],
    ['declaration','declaration'],['interpretation','interpretation'],['page','material'],['material','material'],
    ['region','observation'],['observation','observation'],['verification','evidence'],['claim','evidence'],
    ['clause','rule'],['calculation','calculation']]);
  for(const node of previous.nodes) {
    const k=classes.get(node.kind);
    if(k&&!equivalent.has(prior.get(node.id)!)) (changes[k]??=[]).push(node.id);
  }
  const checked=impact(previous,changes);
  const former=new Set(prior.values());
  const fresh=current.nodes.filter(n=>classes.has(n.kind)&&!former.has(next.get(n.id)!)).map(n=>n.id);
  return {changed:changes,added:fresh,kind:checked.kind,recheck:checked.recheck,valid:checked.reusable};
}
export function impact(record:DependencyRecord,changes:ChangeSet,conflicts:string[]=[]){
  const graph=AuditDependencyGraph.read(record,record.scope);
  const required=graph.ancestors();
  const changed=new Set(Object.values(changes).flat());
  const downstream=graph.descendants(changed);
  const invalid=record.nodes.filter(n=>downstream.has(n.id));
  const missing=[...changed].filter(id=>!record.nodes.some(n=>n.id===id)&&!changes.output?.includes(id));
  const unresolved=[...new Set([...missing,...conflicts])];
  const decisive=invalid.some(n=>required.has(n.id));
  const affected=new Set(invalid.map(n=>n.id));
  const reusable=record.nodes.filter(n=>!affected.has(n.id)&&n.kind!=='draft'&&n.kind!=='receipt'&&n.kind!=='revision').map(n=>n.id);
  let kind:Impact='unchanged';
  if(changes.source?.length||changes.constraint?.length) kind='authority';
  else if(changes.rule?.length) kind='applicability';
  else if(conflicts.length) kind='decision';
  else if(invalid.some(n=>n.kind==='calculation')) kind='calculation';
  else if(invalid.some(n=>n.kind==='verification'||n.kind==='claim')) kind='evidence';
  else if(decisive) kind='decision';
  else if(unresolved.length) kind='unknown';
  else if(invalid.length) kind='auxiliary';
  else if(changes.output?.length) kind='presentation';
  return {kind,invalid:[...affected],reusable,unresolved,decisive,
    requires_confirmation:kind==='authority'||!!conflicts.length,conflicts,
    recheck:invalid.filter(n=>required.has(n.id)&&['verification','calculation','claim','clause','interpretation'].includes(n.kind)).map(n=>n.id)};
}
