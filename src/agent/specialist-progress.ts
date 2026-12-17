import {causeFor,problem,problemCategory,type ProblemOrigin} from './tool-problems.ts';
import type {RunEvent} from '../runtime.ts';
import {sha256} from '../protocol.ts';
import type {ImageSource} from '../audit-evidence-registry.ts';
import type {RunBudget} from './budget.ts';
import {canonicalJson,type ToolArgs,type ToolResult} from '../react-tool-registry.ts';
import type {ReactToolState} from '../react-tools.ts';
import type {RangeRepairs} from './range-repairs.ts';

const signature=(v:unknown)=>sha256(canonicalJson(v));
const ignored=new Set(['cancelled','agent_incomplete','tool_timeout','ocr_execution_failed','tool_execution_failed']);
type Budget=ReturnType<RunBudget['snapshot']>;
type Observation={tool:string;code:string;operation?:string;origin?:ProblemOrigin;source_refs?:string[];field_path?:string};
type Problem=Observation&{problem_id:string;attempts:number;first:string;history:string[];checks?:string[]};
type Proof={origin?:ProblemOrigin;check_id?:string;readings?:string[]};
type TaskIdentity={task:string;issue?:string;task_revision?:number};
const subject=(tool:string,a:ToolArgs)=>signature([tool,a.operation,a.mode,a.quote_id,a.metadata_field,
  a.source_ids,a.material_id,a.page_index,a.crop_bbox,a.replaces_check_id]).slice(0,24);
const positions=(a:ToolArgs)=>Array.isArray(a.selectors)?signature(a.selectors).slice(0,12):'';
const readKey=(tool:string,a:ToolArgs)=>subject(tool,a)+':'+positions(a);

// One instance per specialist. Count unanswered questions at the boundary
// between model turns, never individual calls in a parallel tool batch.
export class SpecialistProgress {
  private readonly ranges:RangeRepairs;
  private readonly state:ReactToolState;
  private readonly known=new Set<string>();
  private readonly emit?: (e:RunEvent)=>void;
  private readonly attempts=new Map<string,Problem>();
  private readonly owner:TaskIdentity;
  private generation=0;
  private failed=new Map<string,Observation>();
  private progress=new Map<string,Proof>();
  private fresh=false;
  private observed=false;
  private idle=0;
  private open=false;
  private previousPending=new Set<string>();
  private notice?:{tool:string;code:string;stalled_turns:number;remaining_requests:number|null;action:string};
  constructor(state:ReactToolState,ranges:RangeRepairs,emit?:(e:RunEvent)=>void,owner:TaskIdentity={task:''}) {
    this.owner=owner;
    this.emit=emit;
    this.ranges=ranges;
    this.state=state;
  }
  get snapshot(){return this.notice;}
  private readonly ids=new Map<string,string>();
  private problemId(key:string,origin?:ProblemOrigin) {
    if(!this.ids.has(key)) this.ids.set(key,signature([this.owner,origin?.run_id,key,++this.generation]).slice(0,20));
    return this.ids.get(key)!;
  }
  private trace(id:string,outcome:string,p:Problem,proof?:Proof) {
    const origin=proof?.origin??p.origin;
    const {task_revision,issue}=this.owner;
    this.emit?.({type:'repair_progress',time:new Date().toISOString(),subagent:'audit_react',tool:p.tool,code:outcome,
      run_id:origin?.run_id,turn:origin?.turn,call_ref:origin?.call_ref,
      output:{id,issue,task_revision,outcome,category:problemCategory(p.code),execution_scope:'specialist',
        ...(outcome==='resolved'&&{resolution_evidence:p.checks?
          {checks:p.checks,verified:true,origin:proof?.origin}:proof}),...p}});
    if(outcome==='resolved'||outcome==='retired') this.ids.delete(id);
  }
  private satisfy(tool:string,args:ToolArgs,proof:Proof) {
    this.progress.set(readKey(tool,args),proof);
    // An initially ambiguous row may acquire a precise selector. Never let
    // a different selector retire a position-specific dispute.
    if(positions(args)) this.progress.set(subject(tool,args)+':',proof);
  }
  private mark(key:string,tool:string) {
    if(this.known.has(key)) return;
    this.known.add(key);
    this.fresh=true;
  }
  observe(tool:string,args:ToolArgs,result:ToolResult,origin?:ProblemOrigin) {
    if(!result.ok) {
      const code=String(result.error_code??'invalid_tool_arguments');
      if(ignored.has(code)||/^(model|ocr|http)_/.test(code)) return result;
      const link=code==='comparison_invalid'&&typeof result.failed_comparison==='string'?result.failed_comparison:undefined;
      const pending=this.ranges.pending;
      const id=[result.pending_id,result.retry_for,args.repairs_range,args.replaces_check_id].find(id=>typeof id==='string'&&pending.has(id));
      const refs=Array.isArray(args.source_ids)?args.source_ids.filter(id=>typeof id==='string'&&/^[OV]\d+$/.test(id)).slice(0,24):[];
      const path=Array.isArray(result.issues)?result.issues[0]?.field_path:undefined;
      const failure:Observation={tool,code,origin,source_refs:refs,operation:String(args.operation??tool).slice(0,70),field_path:path};
      let key=link?'comparison:'+link:readKey(tool,args);
      if(!link&&tool==='submit_verdict') {
        const sources=Array.isArray(args.evidence_refs)?args.evidence_refs.map(r=>[r?.source_id,r?.quote_id]).sort():[];
        key='submission:'+signature([code,sources,path]).slice(0,24);
      }
      if(id) {key='range:'+id;this.failed.set(key,failure);}
      else if(pending.size&&(code==='calculation_pending'||code==='range_withdrawal_invalid')) {
        for(const item of pending.keys()) this.failed.set('range:'+item,failure);
        key='range:'+pending.keys().next().value;
      } else this.failed.set(key,failure);
      const p=this.attempts.get(key);
      const cause=causeFor(code);
      const advice=problem(cause,String(args.metadata_field??args.operation??tool));
      return {...result,problem:{id:key,problem_id:this.problemId(key,origin),cause,category:problemCategory(code,cause),attempts:(p?.attempts??0)+1,prior:p?.history,
        ...(typeof args.quote_id==='string'&&{clause:args.quote_id}),...(Array.isArray(args.source_ids)&&{sources:args.source_ids}),
        ...(cause!=='argument_invalid'&&{expected:advice.expected,options:advice.repair_options})}};
    }
    if(tool==='submit_verdict'&&result.accepted===true) {
      // A verified verdict closes submission defects only. Separate unresolved
      // exploratory operations are retired, never credited as validated.
      for(const [key,p] of this.attempts) {
        // An unrelated successful submission or a removed bad link is not
        // proof of repair. Only count the comparisons actually revalidated.
        const checks=this.state.findings?.comparisons?.filter(c=>'comparison:'+c.check_id===key).map(c=>c.check_id)??[];
        const verified=p.tool===tool&&p.code==='comparison_invalid'&&checks.length>0;
        this.trace(key,verified?'resolved':'retired',{...p,...(verified&&{checks})},{origin});
      }
      this.attempts.clear();
      return result;
    }
    this.observed=true;
    if(tool==='inspect_task_context') {
      // Asking for the same projection does not resolve a pending defect.
      if(!this.open&&!this.ranges.pending.size)
        this.mark(signature([tool,args.metadata_field,args.assignment===true,result.metadata]),tool);
      return result;
    }
    if(tool==='ocr_material'||tool==='inspect_image_region') {
      // An image cached by the caller may be entirely new in this session.
      // Only the rows actually returned count, never a previous failed read.
      const rows=tool==='ocr_material'?result.lines:result.facts;
      if(Array.isArray(rows)&&rows.some(s=>s.state==='readable'))
        this.satisfy(tool,args,{origin,readings:rows.filter(s=>s.state==='readable').map(s=>s.id)});
      if(Array.isArray(rows)) for(const s of rows as ImageSource[]) this.mark(signature([
        s.material_id,s.page_index,s.state,s.fact,s.bbox,s.observed_region,s.carrier,s.void_mark,s.table_complete,
      ]),tool);
      return result;
    }
    if(!result.check_id) return result;
    const check=this.state.checks.find(c=>c.id===result.check_id);
    if(check?.active&&check.result.passed!==null) {
      const proof={origin,check_id:check.id};
      this.satisfy(tool,args,proof);
      if(tool==='check_unit_math'&&typeof check.result.passed==='boolean'&&Array.isArray(result.resolved_ranges))
        for(const id of result.resolved_ranges) this.progress.set('range:'+id,proof);
      if(result.reused) return result;
      // Parameters, generated check IDs and arbitrary comments alone are not progress.
      const {passed,applicability,rational_values}=check.result;
      const inputs=check.source_ids.map(id=>this.state.evidence.image(id).fact);
      this.mark(signature([tool,check.binding?.subject,inputs,passed,applicability,rational_values]),tool);
    }
    return result;
  }
  afterTurn(budget:Budget) {
    const pending=new Set(this.ranges.pending.keys());
    const resolved=[...this.previousPending].some(id=>!pending.has(id));
    this.previousPending=pending;
    const failures=this.failed;
    const repeat=this.observed&&!this.fresh;
    this.observed=false;
    let changed=this.fresh||resolved;
    const repaired=this.progress;
    this.failed=new Map();
    this.fresh=false;
    this.progress=new Map();
    if(this.state.verdict) return;
    for(const [key,p] of this.attempts) {
      if(key.startsWith('range:')?!pending.has(key.slice(6)):repaired.has(key)&&!failures.has(key)) {
        this.attempts.delete(key);
        const proof=repaired.get(key);
        this.trace(key,proof?'resolved':'retired',p,proof);
        changed=true;
      }
    }
    // Count an interval failure, invalid retry and blocked submission against
    // the same outstanding item even when the arguments/error codes change.
    const problems=new Map([...failures].filter(([key])=>!key.startsWith('range:')||pending.has(key.slice(6))));
    for(const [key,problem] of problems) {
      const prior=this.attempts.get(key);
      const item={...problem,problem_id:this.problemId(key,problem.origin),attempts:(prior?.attempts??0)+1,first:prior?.first??problem.tool,
        history:[...prior?.history??[],problem.code].slice(-6)};
      this.attempts.set(key,item);
      this.trace(key,prior?'retry':'opened',item);
    }
    this.open=!!pending.size||!!problems.size||(repeat||this.open)&&!changed;
    this.idle=!this.open||changed?0:this.idle+1;
    this.notice=undefined;
    if(!this.open) return;
    const worst=[...problems.keys()].map(key=>this.attempts.get(key)!).sort((a,b)=>b.attempts-a.attempts)[0];
    const stalled=Math.max(this.idle,worst?.attempts??0);
    const left=budget.requests.remaining;
    const scarce=left!==null&&left<=2||budget.remaining_tokens!==null&&
      budget.remaining_tokens<2*(budget.request_tokens+budget.reserved_output);
    if(stalled<2&&!scarce) return;
    // Only independent turns on this unresolved object count. An unrelated
    // success cannot reset its attempts. Never stop on a batch with new evidence.
    const pause=!changed&&(stalled>=5||scarce&&stalled>=3);
    const action=pending.size?
      '核对未完成的计算和可用的替代项。保留原始目标，修正有依据的输入或说明已有计算为何足够。':
      '检查失败的字段及当前来源。补充能改变判断的证据，或按已有依据修正提交。';
    this.notice={tool:worst?.tool??'submit_verdict',code:worst?.code??'no_new_evidence',
      stalled_turns:stalled,remaining_requests:left,action};
    return {pause,detail:{...this.notice,pending:pending.size,scarce}};
  }
}
