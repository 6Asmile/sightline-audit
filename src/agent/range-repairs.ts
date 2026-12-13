import {AuditError} from '../config.ts';
import type {ToolArgs,ToolResult} from '../react-tool-registry.ts';
import type {ReactToolState} from '../react-tools.ts';
import type {EvidenceRef} from '../audit-evidence-registry.ts';
import {operandKey,rangeTarget,type PartialRange,type resolveNumbers} from './number-operands.ts';

type Attempt={quote_id:string;field?:string;sources:string[];code:string;targets?:string[];partial?:PartialRange;mixedLimits?:boolean};
type Check=ReactToolState['checks'][number];
export type Withdrawal={pending_id:string;check_id:string;reason:string};
const same=(a:string[],b:string[])=>a.length===b.length&&a.every((s,i)=>s===b[i]);
const invalid=():never=>{throw new AuditError('range_repair_invalid','Retry a pending range for its original clause and measurements. A new comparison needs a separate check.');};
const notAllowed=(reason:string):never=>{throw new AuditError('range_withdrawal_invalid',reason);};
const ignored=new Set(['range_repair_invalid','check_replacement_invalid','check_superseded','cancelled','tool_timeout']);

// A failed invocation is not an active check. Keep the first target immutable:
// changing arguments on consecutive failed retries cannot move an obligation.
export class RangeRepairs {
  readonly pending=new Map<string,Attempt>();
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
    const prev=this.pending.get(String(args.repairs_range));
    if(args.operation!=='value_in_range'||!prev||!this.matches(prev,this.describe(args,''),true)) invalid();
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
    if(args.operation!=='value_in_range'||typeof args.quote_id!=='string'||
       !Object.hasOwn(this.state.evidence.context().quotes,args.quote_id)||ignored.has(String(result.error_code))) return result;
    const next=this.describe(args,String(result.error_code));
    const explicit=typeof args.repairs_range==='string'?args.repairs_range:undefined;
    const previous=explicit?this.pending.get(explicit):undefined;
    if(explicit&&(!previous||!this.matches(previous,next,true))) {
      // A cached response cannot clear a later, unrelated pending attempt.
      if(result.ok&&result.reused&&!previous) return result;
      return {...result,ok:false,error_code:'range_repair_invalid',pending_ranges:this.snapshot};
    }
    const related=[...this.pending].find(([,p])=>this.matches(p,next));
    if(result.ok) {
      if(typeof result.passed==='boolean') {
        if(explicit) this.pending.delete(explicit);
        else if(related) this.pending.delete(related[0]);
      }
      return result;
    }
    const id=explicit??related?.[0]??'P'+(++this.next);
    const p=previous??related?.[1]??next;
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
        'A closed range needs both bounds. Cite printed limits as {source_id,index}. Retain all original target measurements and use repairs_range when correcting sources.'};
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
    return ()=>{
      if([...accepted].some(([id,p])=>this.pending.get(id)!==p||
        !this.state.checks.some(c=>c.id===requests.find(r=>r.pending_id===id)?.check_id&&this.covers(p,c))))
        return notAllowed('The pending item or alternative changed during verification. Review the active checks.');
      for(const id of accepted.keys()) this.pending.delete(id);
      return requests;
    };
  }
}
