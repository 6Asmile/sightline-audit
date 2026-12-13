import {sha256} from '../protocol.ts';
import type {ImageSource} from '../audit-evidence-registry.ts';
import type {RunBudget} from './budget.ts';
import {canonicalJson,type ToolArgs,type ToolResult} from '../react-tool-registry.ts';
import type {ReactToolState} from '../react-tools.ts';
import type {RangeRepairs} from './range-repairs.ts';

const signature=(v:unknown)=>sha256(canonicalJson(v));
const ignored=new Set(['cancelled','agent_incomplete','tool_timeout','ocr_execution_failed','tool_execution_failed']);
type Budget=ReturnType<RunBudget['snapshot']>;
type Problem={tool:string;code:string;attempts:number};

// One instance per specialist. Count unanswered questions at the boundary
// between model turns, never individual calls in a parallel tool batch.
export class SpecialistProgress {
  private readonly ranges:RangeRepairs;
  private readonly state:ReactToolState;
  private readonly known=new Set<string>();
  private readonly attempts=new Map<string,Problem>();
  private failed=new Map<string,Pick<Problem,'tool'|'code'>>();
  private progress=new Set<string>();
  private fresh=false;
  private idle=0;
  private open=false;
  private previousPending=new Set<string>();
  private notice?:{tool:string;code:string;stalled_turns:number;remaining_requests:number|null;action:string};
  constructor(state:ReactToolState,ranges:RangeRepairs) {
    this.ranges=ranges;
    this.state=state;
  }
  get snapshot(){return this.notice;}
  private mark(key:string,tool:string) {
    if(this.known.has(key)) return;
    this.known.add(key);
    this.fresh=true;
    this.progress.add(tool);
  }
  observe(tool:string,args:ToolArgs,result:ToolResult) {
    if(!result.ok) {
      const code=String(result.error_code??'invalid_tool_arguments');
      if(ignored.has(code)||/^(model|ocr|http)_/.test(code)) return result;
      const pending=this.ranges.pending;
      const id=[result.pending_id,args.repairs_range,args.replaces_check_id].find(id=>typeof id==='string'&&pending.has(id));
      if(id) this.failed.set('range:'+id,{tool,code});
      else if(pending.size&&(code==='calculation_pending'||code==='range_withdrawal_invalid')) {
        for(const item of pending.keys()) this.failed.set('range:'+item,{tool,code});
      } else this.failed.set(tool,{tool,code});
      return result;
    }
    if(tool==='ocr_material'||tool==='inspect_image_region') {
      // An image cached by the caller may be entirely new in this session.
      // Only the rows actually returned count, never a previous failed read.
      const rows=tool==='ocr_material'?result.lines:result.facts;
      if(Array.isArray(rows)) for(const s of rows as ImageSource[]) this.mark(signature([
        s.material_id,s.page_index,s.state,s.fact,s.bbox,s.observed_region,s.carrier,s.void_mark,s.table_complete,
      ]),tool);
      return result;
    }
    if(result.reused||!result.check_id) return result;
    const check=this.state.checks.find(c=>c.id===result.check_id);
    if(check) {
      // Parameters, generated check IDs and arbitrary comments alone are not progress.
      const {operands,passed,applicability,rational_values}=check.result;
      this.mark(signature([tool,check.operation,check.quote_id,check.target,
        [...check.source_ids].sort(),operands,passed,applicability,rational_values]),tool);
    }
    return result;
  }
  afterTurn(budget:Budget) {
    const pending=new Set(this.ranges.pending.keys());
    const resolved=[...this.previousPending].some(id=>!pending.has(id));
    this.previousPending=pending;
    const failures=this.failed;
    const changed=this.fresh||resolved;
    const repaired=this.progress;
    this.failed=new Map();
    this.fresh=false;
    this.progress=new Set();
    if(this.state.verdict) return;
    for(const [key,p] of this.attempts) {
      if(key.startsWith('range:')?!pending.has(key.slice(6)):repaired.has(p.tool)) this.attempts.delete(key);
    }
    // Count an interval failure, invalid retry and blocked submission against
    // the same outstanding item even when the arguments/error codes change.
    const problems=new Map([...failures].filter(([key])=>!key.startsWith('range:')||pending.has(key.slice(6))));
    for(const [key,problem] of problems) {
      const prior=this.attempts.get(key);
      this.attempts.set(key,{...problem,attempts:(prior?.attempts??0)+1});
    }
    this.open=!!pending.size||!!problems.size||this.open&&!changed;
    this.idle=!this.open||changed?0:this.idle+1;
    this.notice=undefined;
    if(!this.open) return;
    const worst=[...problems.keys()].map(key=>this.attempts.get(key)!).sort((a,b)=>b.attempts-a.attempts)[0];
    const stalled=Math.max(this.idle,worst?.attempts??0);
    const left=budget.requests.remaining;
    const scarce=left!==null&&left<=2||budget.remaining_tokens!==null&&
      budget.remaining_tokens<2*(budget.request_tokens+budget.reserved_output);
    if(stalled<2&&!scarce) return;
    const pause=!changed&&(stalled>=5||scarce&&stalled>=3);
    const action=pending.size?
      '核对未完成的计算和可用的替代项。保留原始目标，修正有依据的输入或说明已有计算为何足够。':
      '检查失败的字段及当前来源。补充能改变判断的证据，或按已有依据修正提交。';
    this.notice={tool:worst?.tool??'submit_verdict',code:worst?.code??'no_new_evidence',
      stalled_turns:stalled,remaining_requests:left,action};
    return {pause,detail:{...this.notice,pending:pending.size,scarce}};
  }
}
