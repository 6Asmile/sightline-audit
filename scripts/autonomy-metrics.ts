// Optional post-run evidence only. No references enter a prompt, permission check or tool.
type Row=Record<string,unknown>;
type Event={kind:string;tool?:string;ok?:boolean;detail?:string;data:Row};
export type IndependentReview={
  intent?:string;format?:string;exact?:string;requirements?:boolean[];
  expanded?:number;unauthorized?:number;unnecessary_reaudit?:number;
  incorrect_reuse?:number;missed_invalidation?:number;equivalent?:boolean;
  diagnoses?:boolean[];drafts?:Record<string,boolean>;
};
type Context={answer?:string;review?:IndependentReview;observed?:number};
const n=(v:unknown)=>typeof v==='number'&&v>=0&&Number.isFinite(v)?v:null;
const score=(values:boolean[])=>({correct:values.filter(Boolean).length,total:values.length});
const single=(v:boolean|undefined)=>score(v===undefined?[]:[v]);
const ratio=({correct,total}:{correct:number;total:number})=>total?correct/total:null;
export function decisionMetrics(events:Event[],outcome:Context) {
  const data=(k:string)=>events.filter(e=>e.kind===k).map(e=>e.data);
  const reviewed=outcome.review;
  const first=events.findIndex(e=>e.kind==='audit_draft');
  const sends=events.flatMap((e,i)=>e.kind==='request_meter'&&e.data.phase==='sent'?[{i,number:e.data.number,role:e.data.kind}]:[]);
  const usage=new Map(data('request_meter').filter(e=>e.phase==='usage'&&e.usage).map(e=>[e.number,e.usage as Row]));
  const spent=(rows:typeof sends)=>{
    const known=rows.map(e=>usage.get(e.number)).filter((r):r is Row=>r!==undefined);
    const total=(key:string)=>known.reduce((v,r)=>v+Number(r[key]??0),0);
    return {requests:rows.length,known:known.length,unknown:rows.length-known.length,
      input:total('input')+total('cacheRead')+total('cacheWrite'),uncached:total('input'),
      output:total('output'),cache_read:total('cacheRead'),cache_write:total('cacheWrite')};
  };
  const posts=data('draft_followup');
  const corrections=data('verdict_repair').filter(d=>!['accepted','range_withdrawn'].includes(String(d.code)));
  const toolErrors=data('task_validation_failed').flatMap(r=>Array.isArray(r.issues)?r.issues as Row[]:[]);
  const retries=data('repair_attempted');
  const retried=new Set(retries.map(r=>r.signature));
  const fixes=data('repair_resolved').filter(r=>r.reason==='validated'&&retried.has(r.signature));
  const byIssue=new Map<string,string[]>();
  for(const row of data('audit_draft')){
    if(typeof row.draft_id!=='string') continue;
    const key=String(row.issue??'single');
    const ids=byIssue.get(key)??[];
    if(!ids.includes(row.draft_id)) ids.push(row.draft_id);
    byIssue.set(key,ids);
  }
  const histories=[...byIssue.values()];
  const drafts=histories.flat();
  const decisions=reviewed?.drafts;
  const known=drafts.filter(id=>typeof decisions?.[id]==='boolean');
  const registered=data('draft_committed');
  // Adjacent drafts from two different issues are not revisions of each other.
  const revisions=histories.flatMap(ids=>ids.slice(1).map((id,i)=>[ids[i],id]));
  const classified=known.length>0&&known.length===drafts.length;
  const completed=new Set(registered.map(r=>r.draft));
  const checks=data('evidence_diagnosed').filter(e=>e.supported===false);
  const output=data('output_validated').at(-1)??data('output_contract_updated').at(-1);
  const formats=reviewed?.format;
  const layers=['render','ocr','visual','geometry','calculation','support'];
  const lookups=events.filter(e=>['verification_reused','verification_lookup','verification_invalidated'].includes(e.kind));
  const signals={
    intent:single(reviewed?.intent===undefined?undefined:data('task_ended').at(-1)?.intent===reviewed.intent),
    format:single(formats===undefined?undefined:output?.format===formats&&!data('output_mismatch').length),
    exact:single(reviewed?.exact===undefined?undefined:outcome.answer===reviewed.exact),
    requirements:score(reviewed?.requirements??[]),diagnostic_location:score(reviewed?.diagnoses??[]),
    equivalence:single(reviewed?.equivalent),
    generated:single(!!drafts.length),delivered:score(drafts.map(id=>data('draft_feedback_delivered').some(d=>d.draft===id))),
    ...Object.fromEntries(layers.map(k=>['reuse_'+k,score(lookups.filter(e=>e.data.layer===k).map(e=>e.kind==='verification_reused'))])),
  };
  const manual={
    scope_expansions:n(reviewed?.expanded),unauthorized:n(reviewed?.unauthorized),unnecessary_reaudit:n(reviewed?.unnecessary_reaudit),
    incorrect_reuse:n(reviewed?.incorrect_reuse),missed_invalidation:n(reviewed?.missed_invalidation),
    regressed:classified?revisions.filter(([before,id])=>decisions![before]&&!decisions![id]).length:null,
    corrected:classified?revisions.filter(([before,id])=>!decisions![before]&&decisions![id]).length:null,
    correct_unsubmitted:classified?histories.filter(ids=>ids.some(id=>decisions![id])&&!ids.some(id=>completed.has(id))).length:null,
  };
  const after=events.slice(Math.max(0,first+1));
  const tasks=events.filter(e=>e.kind==='tool_end'&&e.tool==='commit_audit'&&e.ok===false).map(e=>String(e.data.code??e.detail??''));
  const lastCost=data('usage').at(-1)?.task as Row|undefined;
  const totals={
    comparisons:first<0?0:after.filter(e=>e.kind==='rule_comparison').length,
    preserved:data('stable_draft_preserved').length,changed:data('rule_change').length,
    attempts:posts.filter(p=>p.action==='propose').length,
    diagnosed:checks.filter(e=>(e.code??e.problem)&&(e.code??e.problem)!=='unknown').length,disputed:data('evidence_disputed').length,
    initial_errors:new Set(toolErrors.map(e=>e.signature)).size+corrections.filter(e=>e.repeated===1).length,
    repair_attempts:retries.length+data('evidence_repair_attempted').length,
    repair_verified:fixes.length+data('evidence_repair_verified').length,
    withdrawn:data('repair_resolved').filter(e=>e.reason==='withdrawn').length+
      data('verdict_repair').filter(e=>e.code==='range_withdrawn').length,
    repeated:corrections.filter(e=>Number(e.repeated)>1).length+toolErrors.filter(e=>Number(e.attempts)>1).length,
    checks_blocked:data('evidence_diagnosed').filter(r=>r.blocked==='repeat_limit').length,
    no_progress:data('no_progress_detected').length,exhausted:data('action_budget_rejected').length,
    budget_submit_failure:tasks.filter(code=>code.includes('budget')||code==='session_timeout'||code==='agent_turn_limit').length,
    stale_submit_failure:tasks.filter(code=>code==='revision_conflict').length,
    commit_requests:registered.reduce((v,d)=>v+Number(d.actual_requests??0),0),
  };
  return {signals,manual,totals,wire:{all:spent(sends),observed:n(outcome.observed),reasoning:n(lastCost?.reasoning),
    through_first_draft:spent(sends.filter(r=>first<0||r.i<first)),
    after_first_draft:spent(sends.filter(r=>first>=0&&r.i>first)),main:spent(sends.filter(s=>s.role==='main')),
    specialist:spent(sends.filter(s=>s.role!=='main'))}};
}

export function combineDecisions(rows:ReturnType<typeof decisionMetrics>[]) {
  const sample=rows[0]??decisionMetrics([],{});
  const rates=Object.fromEntries(Object.keys(sample.signals).map(k=>{
    const measures=rows.map(s=>(s.signals as Record<string,ReturnType<typeof score>>)[k]);
    const count=measures.reduce((v,r)=>({correct:v.correct+r.correct,total:v.total+r.total}),{correct:0,total:0});
    return [k,{...count,rate:ratio(count)}];
  }));
  const counts=Object.fromEntries(Object.keys(sample.totals).map(k=>[k,rows.reduce((s,r)=>s+r.totals[k as keyof typeof sample.totals],0)]));
  const reviewed=Object.fromEntries(Object.keys(sample.manual).map(k=>{
    const eligible=rows.flatMap(r=>r.manual[k as keyof typeof sample.manual]??[]);
    return [k,{items:eligible.length,count:eligible.length?eligible.reduce((n,x)=>n+x,0):null}];
  }));
  const sections=['all','through_first_draft','after_first_draft','main','specialist'] as const;
  const cost=Object.fromEntries(sections.map(section=>[section,Object.fromEntries(Object.keys(sample.wire.all).map(key=>
    [key,rows.reduce((total,s)=>total+s.wire[section][key as keyof typeof sample.wire.all],0)]))]));
  const complete=(key:'reasoning'|'observed')=>rows.length&&rows.every(s=>s.wire[key]!==null)?rows.reduce((n,s)=>n+s.wire[key]!,0):null;
  return {rates,counts,reviewed,cost:{...cost,reasoning:complete('reasoning'),observed:complete('observed')}};
}
