import {compareRational} from '../verification.ts';
import {measurement,normalize,unitPattern} from './quantity.ts';
import type {Declaration,TaskContext} from './task-context.ts';

function disagrees(declaration:Declaration,raw:string) {
  const prior=declaration.quantity;
  if(!prior) return raw!==String(declaration.value)&&raw!==JSON.stringify(declaration.value);
  const reading=measurement(raw);
  if(!reading) return true;
  const old=measurement(prior.digits+(prior.original_unit??prior.unit));
  const actual=reading.unit?reading:measurement(reading.digits+prior.unit);
  return !old||!actual||actual.unit?.dimension!==old.unit?.dimension||compareRational(old.rational,actual.rational)!==0n;
}

// An explicit assignment to an existing field is checkable without semantic
// routing. Only report conflicts. Never import a value or choose a replacement.
export function declarationConflicts(local:TaskContext) {
  if(local.version<2) return [];
  const messages=local.messages,refs=local.requestRefs;
  const assignments=new Map<string,{value:string;index:number}>();
  for(const [index,source] of messages.entries()) {
    if(!index) continue;
    for(const part of source.split(/[。；;，,\n]/u)){
      const row=/^\s*([^:=：\n]{1,180}?)\s*[:=：]\s*(.+?)\s*$/u.exec(part);
      if(row) assignments.set(row[1],{value:row[2],index});
    }
  }
  return local.declared.flatMap(f=>{
    const next=assignments.get(f.key);
    if(!next||!disagrees(f,next.value)) return [];
    const cited=Math.max(-1,...f.spans.map(span=>refs.indexOf(local.aliasOf(span.source))));
    return cited>next.index?[]:[{field:f.key,previous:f.ref,message:refs[next.index]}];
  });
}

// A new, unclassified measurement can affect a verified operand. Until the
// model classifies it, it is not a pure presentation change. Numeric labels
// and bare counts do not constitute measurements in a physical dimension.
export function competingMeasures(local:TaskContext,fromRevision:number) {
  const old=local.declared.filter(f=>f.quantity);
  if(!old.length) return [];
  return local.messages.slice(fromRevision).flatMap((s,index)=>{
    const line=normalize(s);
    const conflicts=new Set<string>();
    for(const m of line.matchAll(/(?<![a-zA-Z0-9.+-])[+-]?\d{1,18}(?:\.\d{1,12})?/gu)){
      const unit=unitPattern.exec(line.slice(m.index+m[0].length))?.[1];
      if(!unit) continue;
      const token=m[0]+unit,dim=measurement(token)?.unit?.dimension;
      const fields=old.filter(f=>f.quantity!.dimension===dim);
      if(fields.every(f=>disagrees(f,token))) for(const f of fields) conflicts.add(f.key);
    }
    return conflicts.size?[{message:local.requestRefs[fromRevision+index],fields:[...conflicts]}]:[];
  });
}