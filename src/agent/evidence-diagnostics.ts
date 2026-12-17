import {AuditError} from '../config.ts';
import {identity} from './task-contract.ts';
import type {ImageSource} from '../audit-evidence-registry.ts';
import type {localClaimView} from './evidence-scope.ts';

const actions=new Map([
  ['text_mismatch','read_text'],['number_mismatch','check_number'],['location_mismatch','inspect_location'],
  ['scope_mismatch','inspect_scope'],['wrong_material','check_material'],['wrong_page','check_page'],
  ['insufficient_visibility','observe_again'],['contradictory_observation','compare_observations'],
  ['unsupported_claim','verify_claim'],['ambiguous_observation','inspect_context'],
  ['verification_incomplete','complete_review'],['response_invalid','check_response'],['transport_failure','check_service'],
  ['unknown','inspect_source'],
]);
export const diagnosticInstruction=' 文字内容、位置和材料归属分别核对，归属存疑时保留能读清的原文。按相同顺序给出 diagnostics 数组，逐项写 confirmed 可确认内容、uncertain 无法确认之处、conflict 直接矛盾，失败时用 code 标明原因：'+
  [...actions.keys()].slice(0,-4).join(' / ')+' 或 unknown。不猜测原因。';
export type Diagnostic={code?:string;confirmed?:string;uncertain?:string;conflict?:string};
export type EvidenceVerificationResult=Diagnostic & {
  source_id:string;material_id:string;page_index:number;location?:number[];observed_region?:number[];
  scopes:ReturnType<typeof localClaimView>['scopes'];supported:boolean|null;
  action?:string;needs_observation:boolean;reused?:boolean;blocked?:'repeat_limit';
};
const clean=(value:unknown)=>typeof value==='string'&&!/(?:\bsk-|bearer\s|api[_-]?key|password|authorization|cookie)/i.test(value)?value.slice(0,220):undefined;
const malformed=():never=>{throw new AuditError('evidence_invalid','原图复核未为每条证据返回明确结果。');};
export function parseDiagnostics(raw:unknown,length:number) {
  const body=raw as {supported?:unknown;diagnostics?:unknown}|undefined;
  const answers=body?.supported,extra=body?.diagnostics;
  if(!Array.isArray(answers)||answers.length!==length||answers.some(v=>typeof v!=='boolean')) return malformed();
  if(extra!==undefined&&(!Array.isArray(extra)||extra.length!==length)) return malformed();
  const details=answers.map((ok,i):Diagnostic=>{
    const info=Array.isArray(extra)?extra[i]:undefined;
    if(info!=null&&(typeof info!=='object'||Array.isArray(info))) return malformed();
    const code=actions.has(info?.code)&&!['response_invalid','verification_incomplete','transport_failure'].includes(info.code)?info.code:'unknown';
    if(ok&&code!=='unknown') return malformed();
    return {code:ok?undefined:code,confirmed:clean(info?.confirmed),uncertain:clean(info?.uncertain),conflict:clean(info?.conflict)};
  });
  return {supported:answers as boolean[],details};
}

export const supportIdentity=(s:ImageSource,view:ReturnType<typeof localClaimView>)=>
  identity([s.material_id,s.page_index,s.role,s.fact,s.bbox,s.observed_region,
    view.scopes.map(v=>identity([v.kind,v.subject,v.extent,v.bbox])).sort()]);
export function diagnostic(s:ImageSource,view:ReturnType<typeof localClaimView>,supported:boolean|null,
  detail:Diagnostic={},reused=false):EvidenceVerificationResult {
  const code=supported?undefined:detail.code??'unknown';
  return {...detail,code,supported,source_id:s.id,location:s.bbox,observed_region:s.observed_region,scopes:view.scopes,
    material_id:s.material_id,page_index:s.page_index,action:code?actions.get(code):undefined,
    needs_observation:supported===false,...(reused&&{reused:true})};
}
export function diagnosticFailure(code:string) {
  if(['evidence_invalid','model_json_invalid','invalid_schema','agent_incomplete'].includes(code)) return 'response_invalid';
  if(code.startsWith('agent_')||code==='cancelled') return 'verification_incomplete';
  return 'transport_failure';
}
