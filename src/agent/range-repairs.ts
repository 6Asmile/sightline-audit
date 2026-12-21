import {AuditError} from '../config.ts';
import type {ToolArgs,ToolResult} from '../react-tool-registry.ts';
import type {ReactToolState} from '../react-tools.ts';
import type {EvidenceRef} from '../audit-evidence-registry.ts';
import {normalize} from './quantity.ts';
import {constantsFor,oneSided,operandKey,rangeTarget,type PartialRange,type resolveNumbers} from './number-operands.ts';

type Attempt={quote_id:string;field?:string;sources:string[];code:string;targets?:string[];partial?:PartialRange;mixedLimits?:boolean};
type Check=ReactToolState['checks'][number];
export type Withdrawal={pending_id:string;check_id:string;reason:string};
const same=(a:string[],b:string[])=>a.length===b.length&&a.every((s,i)=>s===b[i]);
const invalid=():never=>{throw new AuditError('range_repair_invalid','Retry a pending range for its original clause and measurements. A new comparison needs a separate check.');};
const notAllowed=(reason:string):never=>{throw new AuditError('range_withdrawal_invalid',reason);};
const ignored=new Set(['range_repair_invalid','check_replacement_invalid','check_superseded','cancelled','tool_timeout']);

// Accept a change of arity only when one simple comparator and the very
// same literal describe the requirement. Compound clauses need the full range.
const conditions=new Map<string,string>([
  ...['>','大于','超过','高于'].map(x=>[x,'greater_than'] as const),
  ...['>=','≥','至少','大于等于','不小于','不得小于','不低于'].map(x=>[x,'at_least'] as const),
  ...['<','小于','低于'].map(x=>[x,'less_than'] as const),
  ...['<=','≤','至多','小于等于','不大于','不得大于','不超过'].map(x=>[x,'at_most'] as const),
]);
function statedCondition(text:string,limit:string) {
  const clause=normalize(text).replace(/\s+/gu,'').replace(/[。.]$/u,'');
  const suffix=normalize(limit).replace(/\s+/gu,'');
  if(!suffix||!clause.endsWith(suffix)) return;
  const prefix=clause.slice(0,-suffix.length);
  const sign=[...conditions.keys()].filter(x=>prefix.endsWith(x)).sort((a,b)=>b.length-a.length)[0];
  if(!sign||/[\d><≤≥否不未非或且~]/u.test(prefix.slice(0,-sign.length))) return;
  return conditions.get(sign);
}

// A failed invocation is not an active check. Keep the first target immutable:
// changing arguments on consecutive failed retries cannot move an obligation.
export class RangeRepairs {
  readonly pending=new Map<string,Attempt>();
  // A failed lookup can guide a later retry, but cannot invent a requirement.
  private readonly unbound=new Map<string,Attempt>();
  private lookup(id:string){return this.pending.get(id)??this.unbound.get(id);}
  private next=0;
  private readonly state:ReactToolState;
  private readonly knownField:(key:string)=>boolean;
  constructor(state:ReactToolState,knownField:(key:string)=>boolean) {
    this.state=state;
    this.knownField=knownField;
  }
  private describe(args:ToolArgs,code:string):Attempt {
    const known=new Set(this.state.evidence.index().map(row=>row.id));
    const rows=Array.isArray(args.source_ids)?args.source_ids.slice(0,200):[];
    const sources=[...new Set(rows.filter((s):s is string=>typeof s==='string'&&known.has(s)))].sort();
    const field=typeof args.metadata_field==='string'&&this.knownField(args.metadata_field)?args.metadata_field:undefined;
    const targets=code==='invalid_tool_arguments'?undefined:rangeTarget(args,id=>this.state.evidence.image(id));
    return {quote_id:String(args.quote_id),field,sources,code,targets};
  }
  private matches(prev:Attempt,next:Attempt,explicit=false) {
    if(prev.quote_id!==next.quote_id) return false;
    if(prev.field&&prev.field!==next.field) return false;
    if(prev.targets&&!same(prev.targets,next.targets??[])) return false;
    if(explicit) return !!prev.field||!prev.sources.length||prev.sources.some(s=>next.sources.includes(s));
    return (prev.field===next.field||!prev.field&&prev.code==='metadata_missing')&&same(prev.sources,next.sources);
  }
  validate(args:ToolArgs) {
    if(args.repairs_range===undefined) return;
    const prev=this.lookup(String(args.repairs_range));
    if(!prev) return invalid();
    const side=oneSided.get(String(args.operation));
    if(!side) {
      if(args.operation!=='value_in_range'||!this.matches(prev,this.describe(args,''),true)) invalid();
      return;
    }
    const next=this.describe({...args,operation:'value_in_range'},'');
    const original=prev.partial;
    const quote=this.state.evidence.context().quotes[prev.quote_id];
    if(!original||prev.mixedLimits||original.side!==side||!original.limit.literal||!quote||
       !this.matches(prev,next)||String(args[side])!==original.limit.literal||
       statedCondition(quote,original.limit.value)!==args.operation) return invalid();
  }
  private covers(p:Attempt,c:Check) {
    const trial=p.partial;
    if(!trial||p.mixedLimits||!c.active||c.name!=='check_unit_math'||!c.result.ok||c.result.passed!==true) return false;
    // An actual printed limit needs its own complete verification. A partial
    // literal must be strictly satisfied even under the stricter interpretation.
    if(trial.limit.literal===undefined||!trial.comparisons.every(d=>d===(trial.side==='minimum'?1:-1))) return false;
    const operands=c.result.operands as ReturnType<typeof resolveNumbers>|undefined;
    if(!operands||operands.partial) return false;
    const measured=new Set([...operands.values,...(operands.target?[operands.target]:[])].map(operandKey));
    return trial.values.length>0&&trial.values.every(n=>measured.has(operandKey(n)));
  }
  private entry(id:string,p:Attempt) {
    const alternatives=this.state.checks.filter(c=>this.covers(p,c)).map(c=>({
      check_id:c.id,operation:c.operation,quote_id:c.quote_id,source_ids:c.source_ids,
    }));
    return {pending_id:id,quote_id:p.quote_id,field:p.field,sources:p.sources,initial_error:p.code,
      ...(p.mixedLimits?{needs_complete_interval:true}:p.partial&&{observed_side:p.partial.side,limit:p.partial.limit.value}),
      ...(alternatives.length&&{alternatives:alternatives.slice(-6)})};
  }
  get snapshot() {return [...this.pending].slice(-6).map(([id,p])=>this.entry(id,p));}
  feedback=(args:ToolArgs,result:ToolResult):ToolResult=>{
    if(oneSided.has(String(args.operation))&&typeof args.repairs_range==='string'&&result.ok&&typeof result.passed==='boolean'){
      const prior=this.pending.get(args.repairs_range),trial=prior?.partial;
      const actual=result.operands as ReturnType<typeof resolveNumbers>|undefined;
      if(prior&&trial&&!prior.mixedLimits&&actual&&actual.bounds.length===1&&
        operandKey(actual.bounds[0])===operandKey(trial.limit)&&
        same(actual.values.map(operandKey).sort(),trial.values.map(operandKey).sort())) {
        this.pending.delete(args.repairs_range);
        return {...result,resolved_range:args.repairs_range};
      }
    }
    if(args.operation!=='value_in_range'||typeof args.quote_id!=='string'||
       !Object.hasOwn(this.state.evidence.context().quotes,args.quote_id)||ignored.has(String(result.error_code))) return result;
    const next=this.describe(args,String(result.error_code));
    const explicit=typeof args.repairs_range==='string'?args.repairs_range:undefined;
    const previous=explicit?this.lookup(explicit):undefined;
    if(explicit&&(!previous||!this.matches(previous,next,true))) {
      // A cached response cannot clear a later, unrelated pending attempt.
      if(result.ok&&result.reused&&!previous) return result;
      return {...result,ok:false,error_code:'range_repair_invalid',pending_ranges:this.snapshot};
    }
    const related=[...this.pending].find(([,p])=>this.matches(p,next));
    if(result.ok) {
      if(typeof result.passed==='boolean') {
        if(explicit) {
          this.pending.delete(explicit);
          this.unbound.delete(explicit);
        }
        if(related) this.pending.delete(related[0]);
      }
      return result;
    }
    // A rejected attempt with only unresolved rule literals has no bound
    // interval. Never demote a prior obligation or a partially computed bound.
    const exploratory=!next.field&&!args.metadata_field&&!result.partial&&
      (next.code==='unit_missing'||next.code==='rule_parameter_unbound')&&
      [args.minimum,args.maximum].every(v=>typeof v==='string'||typeof v==='number')&&
      !constantsFor(this.state.evidence.context().quotes,[args.minimum,args.maximum]).length;
    if(!previous&&(exploratory||!next.sources.length||!next.targets&&!next.field&&next.code!=='metadata_missing'||
      next.code==='invalid_tool_arguments')) {
      const possible=[...this.pending].filter(([,p])=>p.quote_id===next.quote_id&&same(p.sources,next.sources)&&p.field===next.field);
      if(possible.length===1) return {...result,retry_for:possible[0][0],pending_ranges:this.snapshot};
      const seen=[...this.unbound].find(([,p])=>this.matches(p,next))?.[0];
      const id=seen??'P'+(++this.next);
      this.unbound.set(id,next);
      return {...result,pending_id:id,blocking:false,hint:'Check the cited rows and number positions before retrying.'};
    }
    const id=related?.[0]??explicit??'P'+(++this.next);
    const p=related?.[1]??(explicit&&this.pending.get(explicit)||next);
    if(explicit) this.unbound.delete(explicit);
    // Do not turn a complete but failed interval into a withdrawable one.
    if(result.partial&&next.code==='range_incomplete') {
      const trial=result.partial as PartialRange;
      if(p===next) p.partial=trial;
      // A different limit on the same readings requires a complete calculation.
      // Replaying the earlier, easier limit must not re-open withdrawal.
      else if(p.partial&&(p.partial.side!==trial.side||operandKey(p.partial.limit)!==operandKey(trial.limit)))
        p.mixedLimits=true;
    }
    this.pending.set(id,p);
    const entry=this.entry(id,p);
    return {...result,...entry,
      hint:entry.alternatives?'Retry with both verified bounds. If the attempt is redundant, explain it in submit_verdict.range_withdrawals, citing the listed check and both clauses.':
        'For a range supply both limits. Cite printed limits as {source_id,index}. If the clause specifies only one bound, correct the operation and cite repairs_range with exactly the same reading and limit.'};
  };
  // Stage changes only. An invalid verdict, rejected original image or abort
  // must not consume even the first item of a multi-item withdrawal.
  prepare(args:ToolArgs,refs:EvidenceRef[]) {
    const requests=(args.range_withdrawals??[]) as Withdrawal[];
    const accepted=new Map<string,Attempt>();
    for(const item of requests) {
      const p=this.pending.get(item.pending_id);
      const c=this.state.checks.find(row=>row.id===item.check_id);
      if(!p||!c||accepted.has(item.pending_id)||!item.reason.trim()||args.applicability!=='applicable'||!this.covers(p,c))
        return notAllowed('Use one active passing alternative for each redundant attempt and explain the substitution. Otherwise correct the original calculation.');
      if(!c.source_ids.every(id=>refs.some(r=>r.source_id===id&&r.quote_id===c.quote_id))||
         !p.sources.every(id=>refs.some(r=>r.source_id===id&&r.quote_id===p.quote_id)))
        return notAllowed('Cite all sources under their original clause and the alternative check clause.');
      accepted.set(item.pending_id,p);
    }
    if(args.applicability==='applicable'&&args.label!=='ambiguous'&&this.pending.size!==accepted.size)
      throw new AuditError('calculation_pending','Correct pending ranges with repairs_range or justify a listed alternative via range_withdrawals: '+JSON.stringify(this.snapshot));
    const version=JSON.stringify([...this.pending]);
    return ()=>{
      if(version!==JSON.stringify([...this.pending])) return notAllowed('Pending calculations changed. Verify them again.');
      if([...accepted].some(([id,p])=>this.pending.get(id)!==p||
        !this.state.checks.some(c=>c.id===requests.find(r=>r.pending_id===id)?.check_id&&this.covers(p,c))))
        return notAllowed('The pending item or alternative changed during verification. Review the active checks.');
      for(const id of accepted.keys()) this.pending.delete(id);
      return requests;
    };
  }
}
