import {checkedParameterClauses} from './number-operands.ts';
import {AuditError} from '../config.ts';
import {bboxOk,type Task} from '../protocol.ts';
import {AuditEvidenceRegistry} from '../audit-evidence-registry.ts';
import {identity} from './task-contract.ts';
import {supportIdentity} from './evidence-diagnostics.ts';
import {localClaimView} from './evidence-scope.ts';
import type {AuditHandoff} from './audit-handoff.ts';
import type {AuditDraft} from './audit-draft.ts';

type Kind='request'|'constraint'|'issue'|'rule'|'clause'|'declaration'|'material'|'page'|'region'|'observation'|
  'interpretation'|'calculation'|'verification'|'claim'|'draft'|'receipt'|'conflict'|'revision';
type Relation='requires'|'derives_from'|'observes'|'verifies'|'contradicts'|'supersedes'|'supports'|'depends_on';
export type DependencyNode={id:string;kind:Kind;digest:string;parents:string[];relation:Relation};
export type DependencyRecord={version:1;scope:string;nodes:DependencyNode[];decision:string;digest:string};
const fail=(id:string):never=>{throw new AuditError('dependency_invalid','核验来源已失效，请重新核对。'+id.slice(0,48));};
const wire=(value:unknown)=>identity(JSON.parse(JSON.stringify(value??null)));

// The only edges are built server-side, in dependency order. A parent may never
// name another scope, a future node, or the node currently being constructed.
export class AuditDependencyGraph {
  private nodes=new Map<string,DependencyNode>();
  readonly scope:string;
  constructor(scope:string){this.scope=scope;}
  add(id:string,kind:Kind,data:unknown,parents:string[]=[],relation:Relation='depends_on') {
    return this.append({id,kind,digest:wire(data),parents:[...new Set(parents)].sort(),relation});
  }
  private append(node:DependencyNode) {
    if(!node.id||this.nodes.has(node.id)||node.parents.some(ref=>!this.nodes.has(ref))) return fail(node.id);
    this.nodes.set(node.id,node);
    return node.id;
  }
  static read(data:DependencyRecord,scope:string) {
    if(data.version!==1||scope!==data.scope) return fail('scope');
    const graph=new AuditDependencyGraph(scope);
    for(const node of data.nodes) graph.append(structuredClone(node));
    const check=graph.snapshot();
    if(check.digest!==data.digest||check.decision!==data.decision) return fail('dependency');
    return graph;
  }
  descendants(refs:Iterable<string>) {
    const affected=new Set(refs);
    for(const n of this.nodes.values()) if(n.parents.some(r=>affected.has(r))) affected.add(n.id);
    return affected;
  }
  ancestors(ref='draft') {
    if(!this.nodes.has(ref)) return fail(ref);
    const required=new Set([ref]);
    for(const n of [...this.nodes.values()].reverse()) if(required.has(n.id)) for(const p of n.parents) required.add(p);
    return required;
  }
  supports(digest:string) {
    const required=this.ancestors();
    return [...this.nodes.values()].some(n=>n.kind==='verification'&&required.has(n.id)&&n.digest===wire(digest));
  }
  snapshot():DependencyRecord {
    const nodes=[...this.nodes.values()].map(n=>structuredClone(n));
    const required=this.ancestors();
    const decision=wire(nodes.filter(n=>required.has(n.id)));
    return {version:1,scope:this.scope,nodes,decision,digest:wire([this.scope,nodes])};
  }
}
export const pageRef=(material:string,page:number)=>'page:'+identity([material,page]).slice(0,24);
export const fieldRefs=(key:string,fields:{key:string;ref:string}[])=>fields
  .filter(f=>f.key===key||f.key.startsWith(key+'.')||key.startsWith(f.key+'.')).map(f=>f.ref);
export function buildDependencies(scope:string,task:Task,h:AuditHandoff,result:AuditDraft['result'],
  documents:string[],hashes:Map<string,string>,previous?:string) {
  const {trace,prediction}=result;
  const graph=new AuditDependencyGraph(scope);
  const add=graph.add.bind(graph);
  const request=add('request','request',[h.request_refs,h.requests,h.revision]);
  add('limits','constraint',h.constraints,[request],'requires');
  add('issue','issue',[h.issue,task.review_date,h.date_source],[request,'limits']);
  add('rule','rule',[task.rule_id,task.rule_version,trace.artifact_version,trace.artifact_sha256],['issue'],'requires');
  const anchors=['rule'];
  const registry=new AuditEvidenceRegistry(task,documents);
  const {quotes}=registry.context();
  const clauses=new Set<string>();
  const clause=(ref?:string)=>{
    if(!ref||!Object.hasOwn(quotes,ref)) return fail('clause');
    if(!clauses.has(ref)){add(ref,'clause',quotes[ref],['rule'],'derives_from');clauses.add(ref);}
    return ref;
  };
  const materials=new Set<string>();
  for(const m of task.materials){
    const id='file:'+m.material_id;
    if(!materials.has(id)){add(id,'material',[m.material_id,m.media_type]);materials.add(id);}
    const ref=pageRef(m.material_id,m.page_index);
    if(!hashes.has(ref)) return fail(ref);
    add(ref,'page',[m.role,m.page_index,hashes.get(ref)],[id]);
  }
  for(const f of h.declarations) add(f.ref,'declaration',[f.key,f.value,f.spans,f.replaces,f.unit,f.quantity],[request],'derives_from');
  for(const o of h.observations) add(String(o.observation),'observation',o,[pageRef(String(o.file),Number(o.page))],'observes');
  for(const r of h.interpretations) add(r.ref,'interpretation',[r.meaning,r.spans,r.file,r.page,r.role,r.uncertain],
    [request,...r.observation_refs??[],...r.file?['file:'+r.file]:[]],'derives_from');
  if(!trace.fallback_used) {
    for(const o of trace.evidence_index) {
      const page=pageRef(o.material_id,o.page_index);
      if(o.bbox&&!bboxOk(o.bbox)||o.observed_region&&!bboxOk(o.observed_region)) return fail(o.id);
      const location=add('area:'+o.id,'region',[o.bbox,o.observed_region],[page]);
      add(o.id,'observation',o,[location],'observes');
    }
    const catalog=new Set<string>();
    for(const c of trace.checks.filter(c=>c.active&&c.result.ok)){
      const inputs=[...c.source_ids];
      if(c.quote_id) inputs.push(clause(c.quote_id));
      for(const ref of checkedParameterClauses(c.result,quotes)) inputs.push(clause(ref));
      for(const key of c.fields??[]){
        const refs=fieldRefs(key,h.declarations);
        if(refs.length){inputs.push(...refs);continue;}
        const path='catalog:'+key;
        if(!catalog.has(path)){
          let v:unknown=key==='review_date'?task.review_date:task.metadata;
          if(key!=='review_date') for(const k of key.split('.')) {
            if(!v||typeof v!=='object'||!Object.hasOwn(v,k)) return fail('operand');
            v=(v as Record<string,unknown>)[k];
          }
          add(path,'declaration',v,['issue']);catalog.add(path);
        }
        inputs.push(path);
      }
      anchors.push(add(c.id,'calculation',c,[...inputs,'rule'],'derives_from'));
    }
    const findings=trace.findings;
    const verified=new Map(trace.grounding.map(g=>[g.source_id,g.supported]));
    const seen=new Set<string>();
    for(const [i,row] of (findings?.evidence??[]).entries()) {
      const ref=row.source_id,q=clause(row.quote_id);
      const proof=prediction.evidence[i];
      if(!proof||proof.rule_quote!==quotes[q]) return fail('quote');
      const source=trace.evidence_index.find(s=>s.id===ref);
      if(!source||source.kind==='vision'&&!verified.get(ref)) return fail(ref);
      const id='support:'+ref;
      if(!seen.has(ref)){add(id,'verification',supportIdentity(source,localClaimView(source,findings?.claims??[])),[ref],'verifies');seen.add(ref);}
      anchors.push(add('citation:'+i,'claim',proof,[id,q],'supports'));
    }
    for(const [i,w] of (findings?.check_withdrawals??[]).entries()){
      const old=trace.checks.find(c=>c.id===w.check_id);
      if(!old||old.active||old.binding?.revision!==w.old_revision) return fail(w.check_id);
      const inactive=add('retired:'+w.check_id,'calculation',old,[clause(w.quote_id),...old.source_ids]);
      anchors.push(add('withdrawal:'+i,'revision',w,[inactive,w.alternative_id],'supersedes'));
    }
    for(const [i,c] of (findings?.comparisons??[]).entries())
      anchors.push(add('comparison:'+i,'claim',c,[c.check_id,...c.source_ids,clause(c.quote_id)],'derives_from'));
    for(const [i,c] of (findings?.claims??[]).entries())
      anchors.push(add('claim:'+i,'claim',c,[...c.source_ids,...c.covered.map(m=>pageRef(m.material_id,m.page_index))],'supports'));
    anchors.push(...findings?.note.fact_refs??[]);
    for(const ref of h.selection.supporting??[]) if(h.interpretations.some(r=>r.ref===ref)||h.declarations.some(d=>d.ref===ref))
      anchors.push(ref);
  } else {
    // Historical fallback results have no local specialist bindings. All inputs remain relevant.
    anchors.push(...h.declarations.map(f=>f.ref),...task.materials.map(m=>pageRef(m.material_id,m.page_index)));
  }
  if(previous) add('parent','revision',previous);
  add('draft','draft',[trace.trace_id,prediction],anchors);
  if(previous) add('revision','revision',trace.trace_id,['parent','draft'],'supersedes');
  return graph.snapshot();
}
