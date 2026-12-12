import {sha256,type Task} from '../protocol.ts';
import type {RuleHit} from '../rule-directory.ts';
import type {TaskContext} from './task-context.ts';
import type {TaskHandoff} from './audit-handoff.ts';

// These events stay on the owner's conversation. No request headers, private model reasoning,
// attachment text, access tokens or hidden model state belong in a decision trace.
const sensitiveKey=/^(?:password|cookie|set-cookie|authorization|api[_-]?key|access[_-]?token|secret|reasoning_content)$/i;
const secret=/\bsk-[\w-]{10,}|\bbearer\s+[\w.~-]+|(?:密码|密钥|口令|password|api[_-]?key|cookie|authorization|access[_-]?token)\s*[:=：]\s*[^\n]+|\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b|(?<!\d)1[3-9]\d{9}(?!\d)/gi;
export function traceJson(value:unknown) {
  return JSON.stringify(value,(key,v)=>sensitiveKey.test(key)?undefined:typeof v==='string'?v.replace(secret,'[已隐去]'):v);
}

export function factTrail(task:TaskContext) {
  const state=task.snapshot();
  return {
    revision:state.revision,intent:state.intent,goal:state.goal,requested_scope:state.requested_scope,
    review_date:state.review_date,date_source:state.date_source,issues:state.issues,
    declarations:task.declared.map(({ref,key,spans,value,replaces})=>({ref,key,replaces,
      type:Array.isArray(value)?'array':typeof value,sources:spans.map(s=>[s.source,s.offset,sha256(s.quote)])})),
    interpretations:state.interpretations.map(({ref,key,file,role,page,observation_refs,uncertain})=>({ref,key,file,role,page,observation_refs,uncertain})),
    retired_files:state.retired_files,attachments:state.attachments,
    withdrawn:task.facts.filter(f=>!f.active).map(f=>f.ref),hypotheses:state.hypotheses,
    clarification:state.clarification,unresolved:state.unresolved,
  };
}

// Frozen artifact and range allow the reader to reconstruct the delivered clauses without
// copying long documents to every SSE snapshot. The digest is over exactly the returned text.
export function deliveredText(rows:RuleHit[]) {
  return rows.flatMap(row=>row.text?[{rule:row.rule,version:row.version,ref:row.ref,artifact:row.artifact,
    start:row.quote_start??1,end:row.next_quote?row.next_quote-1:row.quote_total,partial:!!row.partial,
    text_sha256:sha256(row.text)}]:[]);
}

export function recordedFacts(handoff:TaskHandoff|undefined,task:Task) {
  return handoff?.declarations.flatMap(({ref,key})=>{
    let value:unknown=task.metadata;
    if(key==='review_date') value=task.review_date;
    else for(const k of key.split('.')) {
      if(!value||typeof value!=='object'||!Object.hasOwn(value,k)) return [];
      value=(value as Record<string,unknown>)[k];
    }
    return [[ref,key]];
  });
}
