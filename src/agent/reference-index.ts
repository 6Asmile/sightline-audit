import {attachmentRef,type TaskContext} from './task-context.ts';
import type {TaskContract} from './task-contract.ts';
import type {RuleBindings} from '../rule-directory.ts';

const uses=new Map<string,string[]>([
  ['message',['citations','intent_basis','sources','supporting']],
  ['document',['sources','citations','parts','supporting']],
  ['file',['files','related_files']],['fact',['fact_refs','field_bindings','supporting']],
  ['reading',['observation_refs','supporting','parts']],['interpretation',['supporting','fact_refs']],
  ['candidate',['query','compare']],['rule',['ref','compare','binding_rule']],
  ['draft',['inspect']],['pending',['inspect','reassess']],['receipt',['run_id']],
]);

// Read-only projection of already registered sources. It never registers a
// reference, confirms a read or expands access. Item order is not a ranking.
export function referenceIndex(task:TaskContext,contract:TaskContract,bindings:RuleBindings) {
  const snapshot=task.snapshot(),issue=contract.issue_id;
  type Item={ref:string;kind:string;origin:string;revision:string|number;active:boolean;verified:boolean;
    source?:string;location?:unknown;value_type?:string;unit?:string;dependencies?:string[];superseded_by?:string;allowed_uses?:string[]};
  const rows:Item[]=[];
  const add=(item:Item)=>rows.push({...item,allowed_uses:item.active?item.allowed_uses??uses.get(item.kind)??[]:[]});
  const types=new Map(task.facts.map(f=>[f.ref,f]));
  const permitted=!contract.user_constraints.noFiles;
  const declarations=new Set(snapshot.interpretations.map(r=>r.ref));
  for(const f of contract.provenance){
    const fact=types.get(f.ref);
    const kind=fact?'fact':declarations.has(f.ref)?'interpretation':
      contract.requested_scope.includes(f.ref)?'message':undefined;
    if(!kind||!permitted&&f.kind==='material_observation') continue;
    add({ref:f.ref,kind,origin:f.kind,source:f.anchors[0],revision:f.version,location:f.location,
      value_type:fact?Array.isArray(fact.value)?'array':typeof fact.value:'text',unit:fact?.unit,
      active:f.active,verified:f.validated,dependencies:f.anchors,superseded_by:f.superseded_by,
      ...(kind==='message'&&f.ref!==task.messageRef&&{allowed_uses:['citations','supporting','sources']})});
  }
  if(permitted) {
    for(const file of snapshot.attachments) add({ref:file.ref,kind:'file',origin:'attachment',active:true,verified:true,
      revision:file.added_in??1,location:{pages:file.pages,page:contract.user_constraints.page}});
    for(const v of snapshot.sources) if(v.kind==='declaration'&&task.textSource(v.ref))
      add({ref:v.ref,kind:'document',origin:'attachment',revision:snapshot.revision,active:true,verified:true,value_type:'text'});
    for(const item of snapshot.observations){
      const ref=String(item.observation),view=task.textSource(ref);
      if(!view||!view.file) continue;
      add({ref,origin:view.kind,kind:'reading',revision:ref,location:{page:view.page,crop:view.crop},active:true,
        verified:false,source:attachmentRef(view.file),value_type:view.kind==='ocr'?'text':'image',
        ...(view.kind!=='ocr'&&{allowed_uses:['observation_refs','supporting']})});
    }
  }
  const read=bindings.references();
  const actual=new Set(bindings.comparisonKeys(read.map(r=>r.ref)));
  for(const key of snapshot.candidate_rules) if(!actual.has(key)) add({ref:key,kind:'candidate',revision:snapshot.revision,
    origin:'search',active:true,verified:false});
  for(const r of read) add({ref:r.ref,kind:'rule',origin:'frozen',source:bindings.comparisonKeys([r.ref])[0],
    revision:bindings.requireRead(r.ref).artifact,active:true,verified:true});
  const draft=task.drafts.get(issue),receipt=task.committed.get(issue);
  if(draft&&permitted&&!receipt&&draft.current!==false&&Array.isArray(draft.evidence)){
    for(const ref of draft.evidence) add({ref,kind:'fact',source:String(draft.id),origin:'observation',revision:Number(draft.revision),
      active:true,verified:false,allowed_uses:['investigate','verify']});
  }
  if(draft) add({ref:String(draft.id),kind:receipt?'receipt':draft.supplement?'pending':'draft',
    origin:receipt?'database':'review',revision:Number(draft.revision),
    active:!!receipt||draft.current!==false||!!draft.supplement,verified:!!receipt});
  return {task:task.turn,revision:snapshot.revision,issue,rows};
}
