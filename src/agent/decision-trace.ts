import {sha256} from '../protocol.ts';
import type {RuleHit} from '../rule-directory.ts';
import type {TaskContext} from './task-context.ts';

// These events stay on the owner's conversation. No request headers, private model reasoning,
// attachment text, access tokens or hidden model state belong in a decision trace.
const sensitiveKey=/^(?:password|cookie|set-cookie|authorization|api[_-]?key|access[_-]?token|secret|reasoning_content)$/i;
const secret=/\bsk-[\w-]{10,}|\bbearer\s+[\w.~-]+|(?:密码|密钥|口令|password|api[_-]?key|cookie|authorization|access[_-]?token)\s*[:=：]\s*[^\n]+|\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b|(?<!\d)1[3-9]\d{9}(?!\d)/gi;
// A generated digest or UUID can contain a run of digits that looks like a phone number.
// Preserve only complete wire identifiers in their own fields. Prose still goes through redaction.
const identifierFields=new Map<string,RegExp>();
function identifiers(fields:string,format:RegExp) {
  for(const field of fields.split(' ')) identifierFields.set(field,format);
}
identifiers('call_ref provider_call_ref provider_item_ref invocation_ref arg_digest result_digest requirement subject revision quantity_digest context snapshot goal scope requests sources digest query_digest prompt_digest text_sha256 artifact_sha256 user matter auth auxiliary observations rule decision document full',/^[a-f0-9]{64}$/);
identifiers('id draft previous parent draft_id drafts run run_id traceId receipts from to material_id',/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
identifiers('ref file selection unselected received mentioned date_source facts unconfirmed written replaces withdrawn retired',
  /^(?:f[a-f0-9]{12}|[MDIF][a-f0-9]{16}|[a-f0-9]{24})$/);
identifiers('artifact artifact_version',/^pi-[a-f0-9]{20}$/);
identifiers('observation observations observation_refs related_observations',/^[a-f0-9]{16}$/);
identifiers('source_ref source_refs available_refs fact_refs supporting request_refs related_facts other_facts',/^(?:f[a-f0-9]{12}|[MDIF]?[a-f0-9]{16}|[a-f0-9]{24})$/);
identifiers('signature problem_id parent_problem_id',/^[a-f0-9]{20}$/);
/** Pi Responses retains the provider's function id and item id in one
 * compound id. Keep both hashes even if native Pi schema validation stops
 * the call before dispatch. Never correlate by function name or proximity. */
export const invocationRef=(run:string|undefined,turn:number,callRef:string)=>sha256(JSON.stringify([run,turn,callRef]));
export function callIdentity(protocol:string,id:string,run:string|undefined,turn:number) {
  const call_ref=sha256(id);
  const parts=protocol==='openai_responses'?id.split('|'):[id];
  return {call_ref,invocation_ref:invocationRef(run,turn,call_ref),
    ...(parts.length<=2&&parts[0]&&{provider_call_ref:sha256(parts[0])}),
    ...(parts.length===2&&parts[1]&&{provider_item_ref:sha256(parts[1])})};
}
export const decisionText=(value:string)=>value.replace(secret,'[已隐去]');
export function traceJson(value:unknown) {
  const arrays=new WeakMap<object,RegExp>();
  return JSON.stringify(value,function(this:object,key,v) {
    if(sensitiveKey.test(key)) return undefined;
    const format=Array.isArray(this)?arrays.get(this):identifierFields.get(key);
    if(format&&Array.isArray(v)) arrays.set(v,format);
    if(typeof v!=='string'||format?.test(v)) return v;
    return decisionText(v);
  });
}

export function factTrail(task:TaskContext) {
  const state=task.snapshot();
  return {
    revision:state.revision,intent:state.intent,goal:state.goal,requested_scope:state.requested_scope,
    review_date:state.review_date,date_source:state.date_source,issues:state.issues,
    declarations:task.declared.map(({ref,key,spans,value,replaces,unit,original_unit,quantity})=>({ref,key,replaces,
      ...(quantity&&{unit,original_unit,dimension:quantity.dimension,quantity_digest:sha256(JSON.stringify(quantity))}),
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
