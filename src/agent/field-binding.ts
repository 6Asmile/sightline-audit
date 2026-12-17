import {catalogRequirement,fieldNames,materialRoles} from '../chat-materials.ts';
import type {TaskContext,Amendment} from './task-context.ts';
import {fieldUnit,assertDeclarationUnit} from './quantity.ts';
import {invalid} from './tool-problems.ts';

export type FieldBinding={fact_ref:string;field:string};
export const bindingSchema={type:'array',minItems:1,maxItems:32,
  description:'需要将已有申报转为已读规则的字段时，指定当前事实引用与目标字段。保留原始引文并换算同类单位。',
  items:{type:'object',additionalProperties:false,required:['fact_ref','field'],
    properties:{fact_ref:{type:'string',maxLength:80},field:{type:'string',minLength:1,maxLength:160}}}};

// Only expose field paths expressly named by the rule or its schema. Textual
// mentions provide possible bindings, never extra mandatory requirements.
const known=new Set(Object.keys(fieldNames).filter(key=>!materialRoles.includes(key)));
export function fieldHints(fields:string[],text:string) {
  const names=new Set(fields);
  for(const [id] of text.matchAll(/[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*/gu))
    if(known.has(id)||fieldUnit(id)) names.add(id);
  return [...names].filter(key=>key!=='review_date'&&!key.startsWith('material_context.')&&
    !key.split('.').some(k=>Object.hasOwn(Object.prototype,k)||k==='prototype'||!k))
    .map(key=>{
      const spec=catalogRequirement(key),unit=fieldUnit(key);
      return {field:key,type:unit?'number':spec.type,...unit&&{unit:unit.name}};
    });
}

// Turn an explicit choice into an ordinary atomic amendment. Referencing an
// existing fact never grants the model permission to supply a replacement value.
export function bindDeclarations(t:TaskContext,patch:Amendment,links:FieldBinding[]|undefined,
  rule?:{fields:string[];clauses:string[]}) {
  if(!links?.length) return patch;
  if(!rule) return invalid('rule_read_incomplete','请先读取目标规则。','field_bindings');
  const allowed=new Map(fieldHints(rule.fields,rule.clauses.join('')).map(h=>[h.field,h]));
  const next={...patch,declarations:{...patch.declarations},sources:{...patch.sources},remove:[...patch.remove??[]],
    boundFrom:{} as Record<string,string>};
  for(const [i,{fact_ref,field}] of links.entries()) {
    const path='field_bindings.'+i;
    const f=t.declared.find(row=>row.ref===fact_ref);
    if(!f||f.key==='review_date'||f.key.startsWith('material_context.')||next.remove.includes(f.key))
      return invalid('source_retired','请引用当前事项仍有效的申报。',path+'.fact_ref');
    const spec=allowed.get(field);
    if(!spec) return invalid('binding_unknown','请选择已读规则列出的字段。',path+'.field');
    if(t.declared.some(d=>d.key===field)||Object.hasOwn(next.declarations,field)||
      Object.hasOwn(next.sources,field)||next.remove.includes(field))
      return invalid('fact_conflict','已有对应申报，请先核对字段来源。',path+'.field');
    assertDeclarationUnit(f);
    const unit=fieldUnit(field);
    if(unit&&(!f.quantity?.original_unit||unit.dimension!==f.quantity.dimension)||
       f.quantity&&spec.type!=='number')
      return invalid(f.quantity?'unit_mismatch':'unit_missing','请从申报中核对原始计量单位。',path+'.field');
    const [first,...fragments]=f.spans;
    next.remove.push(f.key);
    next.boundFrom[field]=f.ref;
    next.sources[field]={source:first.source,quote:first.quote,fragments};
    next.declarations[field]=f.quantity?f.quantity.digits+f.quantity.original_unit:f.value;
  }
  return next;
}
