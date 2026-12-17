import {AuditError} from '../config.ts';
import type {EvidenceRef,ImageSource} from '../audit-evidence-registry.ts';
import type {ToolArgs} from '../react-tool-registry.ts';
import {measurement,normalize} from './quantity.ts';
import type {RegisteredCheck} from './check-identity.ts';

// Only provable domain refinements can be withdrawn. Other disputed
// interpretations must be re-inspected or left open for review.
type Proposal={check_id:string;alternative_id:string;quote_id:string;reason:string;effect:'replace_requirement'};
export type WithdrawalProof=Proposal&{old_revision:string;new_revision:string;condition:string;source_ids:string[]};
const token={type:'string',pattern:'^C[1-9][0-9]*$'};
export const withdrawalSchema={type:'array',maxItems:24,
  description:'Correct an extra numeric format restriction only with an active passing check of the exact predicate stated in the clause, on the same operands. Cite all those observations.',
  items:{type:'object',additionalProperties:false,required:['check_id','alternative_id','quote_id','reason','effect'],
    properties:{check_id:token,alternative_id:token,quote_id:{type:'string',pattern:'^Q[1-9][0-9]*$'},
      reason:{type:'string',minLength:1,maxLength:240},effect:{type:'string',enum:['replace_requirement']}}}};
const stronger=new Map<string,Set<string>>([
  ['integer',new Set(['positive','nonnegative','negative'])],
  ['positive_integer',new Set(['positive','nonnegative'])],
  ['positive_integer_unit',new Set(['positive','nonnegative'])],
]);
const math=new Map<string,RegExp>([
  ['positive',/(?:为|是|取|须|要求)正数(?!字)|(?:大于|>)\s*(?:零|0)(?![\d.])/u],
  ['nonnegative',/(?:为|是|取|须|要求)非负数|(?:大于等于|不小于|>=|≥)\s*(?:零|0)(?![\d.])/u],
  ['negative',/(?:为|是|取|须|要求)负数|(?:小于|<)\s*(?:零|0)(?![\d.])/u],
]);
const fail=():never=>{throw new AuditError('check_withdrawal_invalid',
  'Keep unresolved checks. An extra integer restriction needs the exact numeric condition in the frozen clause, a cited passing check of that condition and identical readings.');};

function predicateFor(quote:string,rule:string) {
  if(!quote||!rule.includes(quote)) return;
  const clause=normalize(quote).replace(/\s+/gu,'');
  if(/整数|整型|位数|小数位|格式|取整|integer|舍入/iu.test(rule)||
    /不得|禁止|不能|不应|不可|不为|非正|不大于|不低于|不高于|不超过|不少于|不允许|或者|否则|[<>]=?0[.,]\d/u.test(clause)) return;
  const exact=[...math].filter(([,p])=>p.test(clause));
  if(exact.length===1) return exact[0][0];
}

function sameReadings(a:RegisteredCheck,b:RegisteredCheck,image:(id:string)=>ImageSource) {
  const first=a.binding?.slots,second=b.binding?.slots;
  if(!first?.length||first.length!==second?.length||a.target||b.target||a.fields?.length||b.fields?.length) return false;
  return first.every((old,i)=>{
    const next=second[i];
    if(old.source_id!==next.source_id||old.role!==next.role||!old.role.startsWith('value.')) return false;
    if(old.index!==undefined) return old.index===next.index;
    // A format probe over a single complete literal may be replaced by its
    // mathematical predicate. Never let a substring stand in for another field.
    const row=image(old.source_id);
    return !old.span&&next.index===1&&!!measurement(row.fact)?.unit&&
      !/^\s*[+-]?0\d/u.test(normalize(row.fact))&&row.state==='readable';
  });
}

export function approveWithdrawals(args:ToolArgs,checks:RegisteredCheck[],refs:EvidenceRef[],
  quotes:Record<string,string>,rule:string,image:(id:string)=>ImageSource) {
  const verified=new Map<string,WithdrawalProof>();
  for(const request of (args.check_withdrawals??[]) as Proposal[]) {
    const old=checks.find(c=>c.id===request.check_id),alt=checks.find(c=>c.id===request.alternative_id);
    const clause=quotes[request.quote_id],condition=predicateFor(clause,rule);
    if(!old?.active||!alt?.active||!old.binding||!alt.binding||verified.has(old.id)||!request.reason.trim()||
       args.applicability!=='applicable'||old.result.passed!==false||alt.result.passed!==true||
       !condition||alt.name!=='check_unit_math'||alt.operation!==condition||!stronger.get(old.operation??'')?.has(condition)||
       old.binding.constrained||old.quote_id!==request.quote_id||alt.quote_id!==request.quote_id||
       !sameReadings(old,alt,image)||!old.source_ids.every(source_id=>refs.some(r=>r.source_id===source_id&&r.quote_id===request.quote_id)))
      return fail();
    verified.set(old.id,{...request,old_revision:old.binding.revision,new_revision:alt.binding.revision,
      condition,source_ids:[...old.source_ids]});
  }
  return [...verified.values()];
}

export function verifyWithdrawals(checks:RegisteredCheck[],proofs:WithdrawalProof[],refs:EvidenceRef[],image:(id:string)=>ImageSource) {
  const removed=new Set<string>();
  for(const p of proofs) {
    const old=checks.find(c=>c.id===p.check_id),alt=checks.find(c=>c.id===p.alternative_id);
    if(!old||old.active||!alt?.active||old.result.passed!==false||alt.result.passed!==true||
       old.binding?.revision!==p.old_revision||alt.binding?.revision!==p.new_revision||
       old.quote_id!==p.quote_id||alt.quote_id!==p.quote_id||alt.operation!==p.condition||
       !stronger.get(old.operation??'')?.has(p.condition)||!sameReadings(old,alt,image)||removed.has(p.check_id)||
       !old.source_ids.every(source_id=>refs.some(r=>r.source_id===source_id&&r.quote_id===p.quote_id))) return fail();
    removed.add(old.id);
  }
  return removed;
}
