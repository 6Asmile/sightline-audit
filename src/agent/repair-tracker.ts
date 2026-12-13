import { sha256 } from '../protocol.ts';
import { causeFor, problem, type Problem } from './tool-problems.ts';
import type { ToolArgs, ToolResult } from '../react-tool-registry.ts';

export type ProgressState={
  task:string; revision:number; scope:string; sources:string[]; facts:Record<string,string>; date?:string|null;
  tokens:string[]; rules:string[]; materials:string[];
};
type Failure=Problem & {code:string;operation:string;task_revision:number;error_id:string;signature:string;attempts:number;issue:string};
type Entry={issue:Failure;input:string;module:string;fact?:string;subject?:unknown};
type Report=(type:string,tool:string,detail:Record<string,unknown>)=>void;
const stable=(v:unknown):string=>Array.isArray(v)?'['+v.map(stable).join(',')+']':v&&typeof v==='object'?
  JSON.stringify(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,p])=>[k,stable(p)])):JSON.stringify(v)??'null';
const key=(...v:unknown[])=>sha256(stable(v)).slice(0,20);
const at=(o:unknown,path:string):unknown=>{
  if(o&&typeof o==='object'&&Object.hasOwn(o,path)) return (o as ToolArgs)[path];
  return path.split('.').reduce<unknown>((v,k)=>v&&typeof v==='object'&&Object.hasOwn(v,k)?(v as ToolArgs)[k]:undefined,o);
};
const fields=new Map([['update_audit_task','declarations'],['audit_uploaded_product','metadata']]);
const taskField=(a:ToolArgs,tool:string,path:string)=>{
  const base=a[fields.get(tool)??''];
  const value=path==='review_date'?a.review_date:at(base,path);
  const source=at(a.sources,path)??at(a.sources,'declarations.'+path)??at(a.sources,'metadata.'+path);
  return {value,source,defaultDate:path==='review_date'&&a.use_default_date===true,removed:Array.isArray(a.remove)&&a.remove.includes(path)};
};
const interpretation=(args:ToolArgs,path:string)=>at(args,path.split('.').slice(0,2).join('.')) as ToolArgs|undefined;
const issueOf=(args:ToolArgs)=>String(args.issue??'single');
const family=(path:string)=>path.split(/\.\d+(?:\.|$)/u,1)[0];
const factCodes=new Set(['task_fact_invalid','fact_reference_invalid']);
const doNotRepeat=new Set(['permission_denied','stopped','timeout','service_failure','budget_exhausted']);
const defaultPolicy={warn:2,pause:3,review:4};

/** One per Pi task. State is observed, never used to choose a business action. */
export class RepairTracker {
  private readonly active=new Map<string,Entry>();
  // Keep unresolved value/source pairs across unrelated successful edits, including
  // a second attempted repair rejected for a different reason.
  private readonly unpaired=new Map<string,Problem>();
  private readonly history=new Set<string>();
  private readonly sample:()=>ProgressState;
  private readonly report:Report;
  private readonly policy:typeof defaultPolicy;
  private readonly last:string[]=[];
  private sequence=0;
  private idle=0;
  constructor(sample:()=>ProgressState,report:Report,policy:Partial<typeof defaultPolicy>={}) {
    this.sample=sample;
    this.report=report;
    this.policy={...defaultPolicy,...policy};
    this.register(sample());
  }
  private register(s:ProgressState) {
    const fresh:string[]=[];
    for(const value of s.tokens) if(!this.history.has(value)) {
      fresh.push(value.split(':',1)[0]);
      this.history.add(value);
    }
    return [...new Set(fresh)];
  }
  get unresolved() {return [...this.active.values()].map(x=>x.issue);}
  missingValues(patch?:ToolArgs,tool='update_audit_task') {
    return [...this.unpaired.values()].filter(p=>{
      if(!patch) return true;
      const field=taskField(patch,tool,p.field_path);
      return field.value===undefined&&!field.defaultDate;
    });
  }
  get stalled() {return this.idle>=this.policy.review;}
  get lastCode() {return this.unresolved.at(-1)?.code;}
  summary() {
    const errors=this.unresolved;
    return {...(errors.length&&{problems:errors.slice(-5).map(({error_id,field_path,cause,repair_options,attempts,source_ref,available_refs})=>
        ({error_id,field_path,cause,repair_options,attempts,source_ref,available_refs})),problem_count:errors.length}),
      ...(this.stalled&&{no_progress:{count:this.idle,tools:this.last.slice(-5)}})};
  }
  private resolve(entry:Entry,tool:string,reason:string) {
    this.active.delete(entry.issue.signature);
    this.report('repair_resolved',tool,{signature:entry.issue.signature,error_id:entry.issue.error_id,
      field_path:entry.issue.field_path,reason});
  }
  changed() {
    const state=this.sample();
    for(const entry of this.active.values()) {
      if(entry.issue.task_revision===state.revision) continue;
      const field=family(entry.issue.field_path);
      if(entry.module==='fact'&&state.facts[field]!==entry.fact) {
        if(state.facts[field]!==undefined) this.unpaired.delete(field);
        this.resolve(entry,'steer','new_source');
      }
      else if(entry.module!=='fact') this.resolve(entry,'steer','new_request');
    }
    this.idle=0;
    this.register(state);
  }
  private relevant(entry:Entry,tool:string,args:ToolArgs) {
    if(entry.issue.issue!==issueOf(args)) return false;
    if(entry.module==='interpretation') return fields.has(tool)&&Array.isArray(args.interpretations);
    if(entry.module!=='fact') {
      if(entry.module!==tool) return false;
      // A state read or a successful edit to a different field did not repair a malformed value.
      if(entry.issue.code==='invalid_tool_arguments'&&entry.issue.field_path!==tool)
        return at(args,entry.issue.field_path)!==undefined;
      return true;
    }
    if(!fields.has(tool)) return false;
    const field=taskField(args,tool,entry.issue.field_path);
    return field.removed||field.source!==undefined||field.value!==undefined||
      entry.issue.field_path==='review_date'&&(args.use_default_date===true||tool==='audit_uploaded_product');
  }
  // Only the failing input belongs here, never the prose accompanying an unrelated choice.
  private input(module:string,path:string,tool:string,args:ToolArgs,state:ProgressState) {
    if(module==='interpretation') {
      const row=interpretation(args,path);
      const views=Array.isArray(row?.observation_refs)?row.observation_refs.filter(r=>typeof r==='string').sort():[];
      return key(row?.file,row?.page,views,views.map(r=>state.tokens.includes('observation:'+r)),
        row?.citations,row?.related_files,state.materials,state.sources);
    }
    if(module!=='fact') return key(args);
    const field=taskField(args,tool,path);
    const source=at(field.source,'source');
    // A previously unavailable reference can become valid after an authorized read.
    return key(field,typeof source==='string'&&state.sources.includes(source));
  }
  before(tool:string,args:ToolArgs) {
    const state=this.sample();
    const blocked:Problem[]=[];
    for(const entry of this.active.values()) {
      if(!this.relevant(entry,tool,args)) continue;
      const {issue:f}=entry;
      const unchanged=entry.input===this.input(entry.module,f.field_path,tool,args,state)&&
        f.task_revision===state.revision&&this.signature(state,entry.module,f,f.issue)===f.signature;
      this.report('repair_attempted',tool,{error_id:f.error_id,signature:f.signature,field_path:f.field_path,unchanged});
      if(unchanged&&f.retryable&&f.attempts>=this.policy.pause-1&&
         (entry.module==='interpretation'||entry.module==='fact'&&(taskField(args,tool,f.field_path).value!==undefined||f.cause==='declaration_missing'))) blocked.push(f);
    }
    if(blocked.length) return {ok:false,error_code:'task_fact_invalid',issues:blocked,
      message:'相同字段与出处仍未更正，请检查该项或沿用已确认的信息。',paused:true} as ToolResult;
  }
  private signature(s:ProgressState,module:string,p:Problem,issue:string) {
    const cited=p.source_ref??'';
    return key(s.task,s.revision,issue,module,p.cause,p.field_path,s.facts[family(p.field_path)],cited,
      module==='fact'?[cited&&s.sources.includes(cited),p.field_path==='review_date'&&s.date]:[s.scope,s.rules,s.materials]);
  }
  after(tool:string,args:ToolArgs,result:ToolResult,turn:number) {
    const s=this.sample();
    const added=this.register(s);
    const code=String(result.error_code??'tool_error');
    let excluded=false;
    if(result.ok) {
      if(fields.has(tool)) for(const path of this.unpaired.keys()) {
        const field=taskField(args,tool,path);
        if(field.value!==undefined||field.removed||field.defaultDate&&s.date) this.unpaired.delete(path);
      }
      for(const entry of this.active.values()) {
        if(this.relevant(entry,tool,args)) {
          const path=entry.issue.field_path;
          const field=taskField(args,tool,path);
          if(entry.module==='fact'&&!field.removed&&field.value===undefined&&!(path==='review_date'&&s.date)) continue;
          // An interpretations patch replaces the list. Omitting a failed item
          // withdraws it; validating a different item does not repair the first.
          const withdrawn=field.removed||entry.module==='interpretation'&&Array.isArray(args.interpretations)&&
            !args.interpretations.some(row=>row?.key===entry.subject);
          this.resolve(entry,tool,withdrawn?'withdrawn':'validated');
          if(!withdrawn) added.push('resolved');
        }
      }
    } else {
      const sourceIssues=(result.issues as Problem[]|undefined)??[];
      for(const p of sourceIssues) if(p.cause==='declaration_missing') this.unpaired.set(p.field_path,p);
      const issues=(sourceIssues.length?sourceIssues:[problem(causeFor(code),tool)]).map((p):Failure=>{
        const module=fields.has(tool)&&p.field_path.startsWith('interpretations.')&&p.cause!=='argument_invalid'
          ?'interpretation':factCodes.has(code)&&fields.has(tool)&&
            !/^(supporting|gap\.checked|hypotheses|fact_refs)\./.test(p.field_path)?'fact':tool;
        const issue=issueOf(args);
        const signature=this.signature(s,module,p,issue);
        const input=this.input(module,p.field_path,tool,args,s);
        const prior=this.active.get(signature);
        const attempts=(prior?.input===input?prior.issue.attempts:0)+1;
        const offered=p.cause==='material_changed'?s.materials:p.cause==='rule_read_incomplete'?s.rules:
          module==='fact'?s.sources:[];
        const f:Failure={...p,code,operation:tool,issue,task_revision:s.revision,signature,attempts,
          error_id:'E'+(++this.sequence),available_refs:(p.available_refs??offered).slice(0,8)};
        if(doNotRepeat.has(p.cause)) excluded=true;
        else {
          // Retain independent errors. A later validation of the same field can refine the cause.
          for(const [id,entry] of this.active) if(entry.module===module&&entry.issue.field_path===p.field_path&&
            entry.issue.issue===issue&&id!==signature) this.active.delete(id);
          this.active.set(signature,{issue:f,input,module,fact:s.facts[family(f.field_path)],
            ...(module==='interpretation'&&{subject:interpretation(args,f.field_path)?.key})});
          if(attempts>=this.policy.warn) {
            this.report('loop_guard_triggered',tool,{signature,attempts,field_path:p.field_path,paused:!!result.paused});
            result.correction='该项仍未变化，请核对来源或采用其他可行方式。';
          }
        }
        return f;
      });
      result.issues=issues;
      this.report('task_validation_failed',tool,{turn,code,issues});
    }
    if(!excluded) {
      this.idle=added.length?0:this.idle+1;
      this.last.push(tool);
      if(this.last.length>6) this.last.shift();
      this.report(added.length?'progress_detected':'no_progress_detected',tool,{turn,added,idle:this.idle});
      if(this.idle===this.policy.review)
        this.report('loop_guard_triggered',tool,{turn,idle:this.idle,related:this.last.slice()});
    }
    return result;
  }
}
