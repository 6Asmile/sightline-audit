import {sha256} from '../protocol.ts';
import {canonicalJson} from '../react-tool-registry.ts';
import type {TaskContext} from './task-context.ts';
import type {userLimits} from '../chat-intent.ts';

type Origin='user_explicit'|'user_correction'|'catalog_fact'|'material_observation'|'rule_requirement'|'derived_fact'|'model_hypothesis';
type Source={ref:string;kind:Origin;version:string;active:boolean;derived:boolean;validated:boolean;
  anchors:string[];superseded_by?:string;location?:unknown};
export const identity=(value:unknown)=>sha256(canonicalJson(value));
export type TaskContract=ReturnType<typeof taskContract>;

// A source match verifies provenance, never the truth of an interpretation.
// User text and model summaries deliberately have different owners and digests.
export function taskContract(task:TaskContext,issue:string,constraints:ReturnType<typeof userLimits>,
  access:{mode?:string;denied?:string[];approved?:string[]}={}) {
  const t=task.forIssue(issue),s=t.snapshot(),requests=t.requestRefs,selection=t.selections.get(issue);
  const provenance:Source[]=[];
  const asserted=(ref:string,kind:Origin,anchors:string[],data:unknown,location?:unknown,active=true,superseded_by?:string)=>{
    const derived=kind==='model_hypothesis'||kind==='derived_fact';
    provenance.push({ref,kind,version:identity(data),anchors,active,derived,validated:active&&!derived,location,superseded_by});
  };
  t.messages.forEach((text,i)=>asserted(requests[i],i?'user_correction':'user_explicit',[],text,{offset:0,length:text.length}));
  for(const f of t.facts) {
    const anchors=f.spans.map(r=>t.aliasOf(r.source));
    const supplied=anchors.every(ref=>requests.includes(ref));
    asserted(f.ref,supplied?(f.replaces?'user_correction':'user_explicit'):'material_observation',anchors,
      [f.key,f.value,f.spans,f.unit,f.quantity],f.spans.map(({offset,quote})=>[offset,quote.length]),f.active,t.facts.find(a=>a.replaces===f.ref)?.ref);
  }
  for(const o of s.observations) asserted(String(o.observation),'material_observation',[String(o.file)],o,{page:o.page,crop:o.crop});
  const inferred={...t.objective,intent:s.intent,origin:s.intent_origin,interpretations:t.readings.map(i=>i.ref),hypotheses:t.hypotheses.filter(h=>h.status!=='discarded')};
  for(const r of t.readings) asserted(r.ref,'model_hypothesis',[...r.spans.map(p=>t.aliasOf(p.source)),...r.observation_refs??[]],r);
  for(const h of inferred.hypotheses) asserted(identity(h),'model_hypothesis',h.refs,h);
  asserted('inferred_scope','model_hypothesis',requests,t.objective);
  asserted('constraints','derived_fact',requests,constraints);
  const output=t.outputs.get(issue);
  if(output) asserted('output','model_hypothesis',[output.request],output);
  const required=selection?.ref?{ref:String(selection.ref),version:selection.version,artifact:selection.artifact,clauses:selection.clauses}:undefined;
  if(required) asserted(required.ref,'rule_requirement',[String(required.artifact)],required);
  const user=identity([s.task,requests,t.messages,constraints,s.revision]);
  const matter=identity([user,s.issues.find(i=>i.id===issue),s.review_date]);
  const auth=identity([constraints,access]);
  const auxiliary=identity([inferred,s.plan,s.unresolved,selection?.basis,output]);
  return {task_id:s.task,turn_id:t.turn,issue_id:issue,revision:s.revision,intent:s.intent,
    objective:t.messages,requested_scope:requests,user_constraints:constraints,required_outputs:output?[output.format]:[],
    explicit_facts:s.declarations,required_checks:required,inferred_scope:inferred,open_questions:s.unresolved,
    output_contract:output,provenance,authorization_state:access,
    digests:{user,matter,auth,auxiliary,objective:identity(t.objective),
      declarations:identity(s.declarations),hypotheses:identity(inferred.hypotheses),plan:identity(s.plan),
      delivery:identity(output??null),document:identity([s.attachments,s.retired_files]),
      rule:identity(required??null),observations:identity(s.observations),
      full:identity([s,provenance,access,t.facts,t.messages])}};
}
