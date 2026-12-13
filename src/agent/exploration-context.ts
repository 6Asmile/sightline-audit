import type { TaskContext } from './task-context.ts';
import { AuditError } from '../config.ts';

type Facet={text:string;key?:string;role?:string};
const providers=new Map<string,(t:TaskContext,full:boolean)=>Facet[]>([
  ['request',t=>t.messages.map(text=>({text}))],
  ['facts',t=>t.resolveRefs(t.declared.map(f=>f.ref))],
  ['observations',(t,full)=>t.resolveRefs([...t.observations.keys()],full)],
  ['interpretations',t=>t.resolveRefs(t.readings.map(r=>r.ref))],
  ['questions',t=>[...t.unresolved,t.clarification].flatMap(text=>text?[{text}]:[])],
  ['conflicts',t=>t.hypotheses.filter(h=>h.status==='conflict').map(h=>({text:[h.topic,h.question].join(' ')}))],
]);
export const explorationProperties={
  use:{type:'array',items:{type:'string',enum:[...providers.keys()]},uniqueItems:true,
    description:'按需选用当前任务信息检索，也可用 fact_refs 指定单独的来源。'},
  full_text:{type:'boolean',description:'用选中引用的已读全文分段检索，内容留在本地。'},
  compact:{type:'boolean',description:'仅比较关键原句、条件和缺项。完整阅读后才有审核引用。'},
};
export type Exploration={use?:string[];fact_refs?:string[];full_text?:boolean;roles?:string[];fields?:string[]};
export function explorationContext(task:TaskContext,options:Exploration,allowed=true,isRule?:(ref:string)=>boolean) {
  const {use=[],fact_refs=[],full_text=false}=options;
  if(!allowed&&(use.includes('observations')||use.includes('interpretations')||
    fact_refs.some(ref=>task.observations.has(ref)||task.readings.some(r=>r.ref===ref))))
    throw new AuditError('permission_denied','请按本次允许的材料范围核对。');
  const facets=[...task.resolveRefs(fact_refs,full_text,'fact_refs',isRule,allowed),
    ...use.flatMap(name=>name==='facts'&&!allowed?
      task.resolveRefs(task.declarationRefs(false),full_text,'fact_refs',isRule,false):
      providers.get(name)?.(task,full_text)??[])];
  const fields=[...new Set([...options.fields??[],...facets.flatMap(f=>f.key?[f.key]:[])])];
  const roles=[...new Set([...options.roles??[],...facets.flatMap(f=>f.role?[f.role]:[])])];
  const fact_text=[...new Set(facets.map(f=>f.text.trim()).filter(Boolean))].join('\n');
  return {fields,roles,fact_text};
}
