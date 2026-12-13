// Post-run analysis only. This module never imports the workbench, inference or the test driver.
// Each trial represents one requested outcome. Scores require an independently frozen reference.
import {combineDecisions,decisionMetrics,type IndependentReview} from './autonomy-metrics.ts';
import {isDeepStrictEqual} from 'node:util';

type Row=Record<string,unknown>;
type Step={kind:string;tool?:string;ok?:boolean;detail?:string;at?:string};
type Draft={id:string;revision:number;run?:string|null;rule:string;version:string;prediction?:Row|null;
  review_date?:string;metadata?:Row;artifact?:string;materials?:Row[]};
export type Outcome={steps:Step[];answer?:string;review?:IndependentReview;records?:Draft[];state:string;harnessFailure?:string;observed?:number};
export type Reference={keys:string[];label:string;applicability:string;requiresSubmission:boolean;
  checkedEvidence?:boolean;expectedArtifact?:string};
const object=(value:unknown):value is Row=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const list=(x:unknown)=>Array.isArray(x)?x as unknown[]:[];
const key=(o?:Row)=>o?.rule&&o.version?String(o.rule)+'@'+o.version:null;
function detail(s:Step):Row {
  if(!s.detail) return {};
  try {const v:unknown=JSON.parse(s.detail);return object(v)?v:{};}catch{return {};}
}
const ratio=(n:number,d:number)=>({count:n,eligible:d,rate:d?n/d:null});
const sum=(v:number[])=>v.reduce((a,b)=>a+b,0);
const countBy=(keys:string[])=>{
  const total=new Map<string,number>();
  for(const k of keys) total.set(k,(total.get(k)??0)+1);
  return Object.fromEntries([...total].sort());
};
const tokens=()=>({requests:0,unknown:0,input:0,uncached:0,cacheRead:0,cacheWrite:0,output:0});
type Totals=ReturnType<typeof tokens>;
function combine(rows:Totals[]) {
  const t=tokens();
  for(const row of rows) for(const key of Object.keys(t) as (keyof Totals)[]) t[key]+=row[key];
  return {...t,cacheRate:t.input?t.cacheRead/t.input:null};
}
function requests(events:Row[]) {
  const sent=new Map<number,Row>(),used=new Map<number,Row>();
  let invalid=0;
  for(const e of events){
    const id=Number(e.number);
    if(!Number.isSafeInteger(id)||id<1){invalid++;continue;}
    if(e.phase==='sent'){
      if(sent.has(id)) invalid++;
      else sent.set(id,e);
    } else if(!sent.has(id)||sent.get(id)?.kind!==e.kind||sent.get(id)?.run!==e.run) invalid++;
    else if(e.phase==='usage'){
      if(used.has(id)||!object(e.usage)) invalid++;
      else used.set(id,e.usage);
    }
  }
  const groups=new Map<string,Totals>();
  for(const [id,event] of sent){
    const role=String(event.kind);
    const result=groups.get(role)??tokens();
    groups.set(role,result);
    result.requests++;
    const u=used.get(id);
    if(!u){result.unknown++;continue;}
    const counts=[u.input,u.cacheRead??0,u.cacheWrite??0,u.output];
    if(counts.some(n=>typeof n!=='number'||!Number.isSafeInteger(n)||n<0)){result.unknown++;invalid++;continue;}
    const [input,read,write,output]=counts as number[];
    result.input+=input+read+write;
    result.uncached+=input;
    result.cacheRead+=read;
    result.cacheWrite+=write;
    result.output+=output;
  }
  return {invalid,byRole:Object.fromEntries(groups),total:combine([...groups.values()])};
}

function toolSequence(steps:Step[]){
  type Call={role:'main'|'auxiliary'|'specialist';name?:string;ok?:boolean;at?:string;error?:string};
  const result:Call[]=[],open=new Map<string,Call[]>();
  for(const s of steps) {
    const name=s.tool??'';
    if(s.kind==='tool_start'){
      const row:Call={role:name==='OCR'?'auxiliary':'main',name,at:s.at};
      result.push(row);
      const stack=open.get(name)??[];
      stack.push(row);
      open.set(name,stack);
    } else if(s.kind==='tool_end'){
      const row=open.get(name)?.shift();
      if(row){
        row.ok=s.ok;
        if(!s.ok&&row.role==='main'&&s.detail&&/^[a-z0-9_]+$/.test(s.detail)) row.error=s.detail;
      }
    } else if(s.kind==='specialist_tool') result.push({role:'specialist',name,ok:s.ok,at:s.at});
  }
  return result;
}

// Receipt views include a file name and role, and show at most eight citations.
// Compare the full prediction with the draft separately so later pages cannot disappear.
function matchesReceipt(d:Row,stored:Draft) {
  const prediction=stored.prediction;
  if(!prediction) return false;
  if(prediction.audit_unit_id!==d.id) return false;
  const pages=stored.materials;
  if(pages) {
    const actual=list(d.materials);
    const identity=(v:Row)=>[v.material_id,v.page_index,v.role];
    if(actual.length!==pages.length||!actual.every((v,i)=>object(v)&&isDeepStrictEqual(identity(v),identity(pages[i])))) return false;
  }
  if(prediction.evidence===undefined&&d.evidence===undefined) return true;
  if(!Array.isArray(prediction.evidence)||!Array.isArray(d.evidence)) return false;
  if(pages&&prediction.evidence.some(claim=>!object(claim)||
    !pages.some(p=>p.material_id===claim.material_id&&p.page_index===claim.page_index))) return false;
  const visible=prediction.evidence.slice(0,8);
  return d.evidence.length===visible.length&&d.evidence.every((item,i)=>{
    if(!object(item)) return false;
    const {role,name,...claim}=item;
    if(!isDeepStrictEqual(claim,visible[i])) return false;
    return !pages||pages.some(p=>p.material_id===claim.material_id&&p.page_index===claim.page_index&&p.role===role);
  });
}

export function measure(outcome:Outcome,reference?:Reference) {
  const events=outcome.steps.map(s=>({...s,data:detail(s)}));
  const all=(name:string)=>events.filter(e=>e.kind===name).map(e=>e.data);
  const lookups=all('rule_lookup');
  // Proposals and attempts are not proof of a read, a switch or a write.
  const alternatives=all('rule_selection').flatMap(s=>list(s.alternatives).filter(object).filter(a=>
    a.ref!==s.ref&&typeof a.ref==='string'&&typeof a.difference==='string'&&a.difference.trim()));
  const followups=all('draft_followup');
  const verdictEvents=all('verdict_repair');
  const repairs=verdictEvents.filter(e=>e.code!=='range_withdrawn');
  const specialistGuards=all('loop_guard_triggered').filter(e=>e.kind==='audit_react');
  const successful=followups.filter(s=>s.ok===true);
  const refs=new Map<string,string>();
  const read=new Set<string>();
  const recalled=new Set<string>();
  const readTime=new Map<string,number>();
  const rule=(k:string|null)=>!!k&&!!reference?.keys.includes(k);
  let first:string|null=null,proposed=false;
  const delivered=new Set<string>(),revisited=new Set<string>(),changed=new Set<string>();
  const failures=new Set<string>(),attempts=new Set<string>(),repaired=new Set<string>();
  const progress=new Map<string,boolean>();
  let attempt=0;
  let repeated=0;
  for(const [i,e] of events.entries()){
    const d=e.data;
    if(e.kind==='rule_lookup'){
      for(const entry of list(d.delivered).filter(object)) if(entry.ref&&key(entry))
        refs.set(String(entry.ref),key(entry)!);
      for(const raw of list(d.candidates)) recalled.add(String(raw));
      for(const raw of list(d.read)) {
        read.add(String(raw));
        if(!readTime.has(String(raw))) readTime.set(String(raw),i);
      }
    }
    if(e.kind==='rule_proposed'&&!proposed){proposed=true;first=refs.get(String(d.ref))??null;}
    if(e.kind==='draft_feedback_delivered') delivered.add(String(d.draft));
    if(e.kind==='draft_exploration') for(const id of list(d.drafts)) if(delivered.has(String(id))) revisited.add(String(id));
    if(e.kind==='rule_change'){
      const prior=String(list(d.from)[2]);
      if(delivered.has(prior)) changed.add(prior);
    }
    if(e.kind==='task_validation_failed') for(const p of list(d.issues).filter(object)){
      if(!p.retryable||!p.signature) continue;
      const sig=String(p.signature);
      if(failures.has(sig)&&Number(p.attempts)>1) repeated++;
      failures.add(sig);
    }
    if(e.kind==='repair_attempted'&&failures.has(String(d.signature))) attempts.add(String(d.signature));
    if(e.kind==='repair_resolved'&&attempts.has(String(d.signature))&&d.reason==='validated') repaired.add(String(d.signature));
    if(e.kind==='draft_resumed') attempt++;
    if((e.kind==='progress_detected'||e.kind==='no_progress_detected')&&typeof d.turn==='number'){
      const turn=attempt+':'+d.turn;
      progress.set(turn,!!progress.get(turn)||e.kind==='progress_detected');
    }
  }
  const drafts=all('audit_draft');
  const revised=all('draft_review').filter(d=>d.previous&&!d.reused);
  const materialChanges=revised.filter(d=>object(d.changes)&&(d.changes.pages||d.changes.roles));
  const initial=drafts[0],current=drafts.at(-1);
  const committed=all('draft_committed');
  const receipts=all('audit_result');
  const stored=outcome.records?.filter(r=>r.run);
  const latest=stored?.[0];
  const pred=latest?.prediction;
  const finalKey=key(latest);
  const id=latest?.run;
  // Older recordings used task_ended for each attempt. Only the final
  // task_ended can certify a receipt; both formats count prior elapsed time.
  const finals=all('task_ended');
  const segments=[...all('attempt_ended'),...finals];
  const end=finals.at(-1);
  // A resumed turn reuses its ID and trace. Sum active attempts, not the user's wait between them.
  const elapsed=segments.length&&segments.every(s=>typeof s.elapsed_ms==='number')?
    sum(segments.map(s=>Number(s.elapsed_ms))):null;
  const receipt=receipts.find(r=>r.run_id===id);
  const submitted=!!(id&&latest&&stored?.length===1&&latest.id===id&&pred&&pred.trace_id===id&&
    pred.rule_id===latest.rule&&pred.rule_version===latest.version&&pred.execution_status==='completed'&&
    committed.some(c=>c.draft===id&&c.revision===latest.revision&&key(c)===finalKey)&&
    new Set(committed.map(c=>c.draft)).size===1&&receipt&&key(receipt)===finalKey&&
    receipt.applicability===pred.applicability&&receipt.label===pred.label&&receipt.artifact_version===pred.artifact_version&&
    list(end?.receipts).includes(id));
  const eligible=!!reference?.requiresSubmission;
  const label=(d:Row)=>rule(key(d))&&d.conclusion===reference?.label&&d.applicability===reference?.applicability;
  const firstProposalIndex=events.findIndex(e=>e.kind==='rule_proposed');
  const initialRight=initial&&label(initial);
  const currentRight=current&&label(current);
  const proposals=events.filter(e=>e.kind==='tool_start'&&['audit_uploaded_product','run_product_audit'].includes(e.tool??'')).length;
  const measured=requests(all('request_meter'));
  // Workbench rows and trace events must agree in both directions. A replay may emit
  // the same draft or receipt again, but there can only be one stored row per revision.
  const records=outcome.records;
  const matches=(d:Row,r:Draft)=>r.id===d.draft_id&&r.revision===d.revision&&key(r)===key(d)&&
    (r.metadata===undefined||isDeepStrictEqual(r.metadata,d.metadata))&&
    (r.review_date===undefined||r.review_date===d.review_date)&&
    (!r.prediction||r.prediction.label===d.conclusion&&r.prediction.applicability===d.applicability&&
      isDeepStrictEqual(r.prediction.evidence,d.evidence));
  const inconsistent=!!(measured.invalid||outcome.observed!==undefined&&outcome.observed!==measured.total.requests||
    end?.state!==undefined&&end.state!==outcome.state||
    records&&(
      !submitted&&(stored?.length||committed.length||receipts.length||list(end?.receipts).length)||
      new Set(records.map(r=>r.id)).size!==records.length||
      records.some(r=>!drafts.some(d=>matches(d,r)))||
      drafts.some(d=>!records.some(r=>matches(d,r)))||
      submitted&&(records.some(r=>r.revision>latest!.revision)||list(end?.receipts).some(v=>v!==id)||
        committed.some(d=>d.revision!==latest?.revision||key(d)!==finalKey)||
        receipts.some(d=>d.run_id!==id||key(d)!==finalKey||d.applicability!==pred?.applicability||
          d.label!==pred?.label||d.artifact_version!==pred?.artifact_version||!matchesReceipt(d,latest!))||
        latest?.artifact!==undefined&&latest.artifact!==pred?.artifact_version)
    ));
  const strict=eligible&&submitted&&outcome.state==='completed'&&!outcome.harnessFailure&&!inconsistent&&
    rule(finalKey)&&pred?.label===reference?.label&&pred?.applicability===reference?.applicability&&
    (!reference?.expectedArtifact||pred?.artifact_version===reference.expectedArtifact);
  return {
    harness_failure:outcome.harnessFailure??null,state:outcome.state,checked:!!reference,eligible,inconsistent,
    explored:!!(lookups.length||all('material_view').length),candidate_hit:[...recalled].some(rule),
    target_read:[...read].some(rule),read_before_first:!!first&&Number(readTime.get(first))<firstProposalIndex,
    first,first_right:rule(first),last_selection:key(all('rule_selection').at(-1)),final:submitted?finalKey:null,
    final_right:submitted&&rule(finalKey),comparisons:all('rule_comparison').length,proposals,
    alternatives:alternatives.length,alternative_refs:new Set(alternatives.map(a=>a.ref)).size,
    followups:followups.length,followups_ok:successful.length,
    reflection:countBy(successful.map(s=>String(s.action))),
    range_withdrawals:sum(verdictEvents.filter(e=>e.code==='range_withdrawn').map(e=>list(e.withdrawals).length)),
    specialist_guards:specialistGuards.length,
    specialist_pauses:specialistGuards.filter(e=>e.code==='agent_no_progress').length,
    verdict_returns:repairs.filter(r=>r.code!=='accepted').length,
    verdict_repaired:repairs.filter(r=>r.code==='accepted').length,
    support_changes:countBy(repairs.map(r=>String(r.change))),
    repeated_verdict:repairs.filter(r=>Number(r.repeated)>1).length,
    retries:all('model_retry').length,checkpoints:all('draft_checkpoint').length,resumes:all('draft_resumed').length,
    validated:all('audit_handoff').length,specialist_started:all('specialist_started').length,
    specialist_completed:all('specialist_returned').filter(r=>r.execution==='completed').length,
    errors:failures.size,attempted:attempts.size,repaired:repaired.size,repeated,
    guards:all('loop_guard_triggered').length,idle:[...progress.values()].filter(v=>!v).length,turns:progress.size,
    draft_count:new Set(drafts.map(d=>d.draft_id)).size,delivered:delivered.size,decisions:all('draft_decision').length,
    draft_reused:all('draft_review').filter(r=>r.reused).length,revisions:revised.length,
    material_revisions:materialChanges.length,
    role_revisions:materialChanges.filter(d=>object(d.changes)&&d.changes.roles).length,
    reexplored:revisited.size,changed:changed.size,retained:rule(first)&&submitted&&finalKey===first,
    recovered:!!(initial&&!initialRight&&currentRight&&submitted&&current.draft_id===id),
    regressed:!!(initialRight&&current&&!currentRight&&initial.draft_id!==current.draft_id),
    submitted,strict:strict?reference?.checkedEvidence??null:false,requests:measured,
    elapsed_ms:elapsed,
    sequence:toolSequence(outcome.steps),diagnostics:decisionMetrics(events,outcome),
  };
}
type Trial=ReturnType<typeof measure>;
export function summarize(rows:Trial[]) {
  const trials=rows.filter(r=>!r.harness_failure);
  const audits=trials.filter(r=>r.eligible);
  const prop=(a:Trial[],ok:(v:Trial)=>boolean)=>ratio(a.filter(ok).length,a.length);
  const total=(key:keyof Trial)=>sum(trials.map(r=>Number(r[key])));
  const merge=(name:'reflection'|'support_changes')=>{
    const counts=new Map<string,number>();
    for(const row of trials) for(const [key,n] of Object.entries(row[name])) counts.set(key,(counts.get(key)??0)+n);
    return Object.fromEntries([...counts].sort());
  };
  const time=trials.flatMap(r=>r.elapsed_ms===null?[]:[r.elapsed_ms]).sort((a,b)=>a-b);
  const groups=new Set(rows.flatMap(r=>Object.keys(r.requests.byRole)));
  const byRole=Object.fromEntries([...groups].map(k=>[k,combine(rows.map(r=>r.requests.byRole[k]).filter(Boolean))]));
  const all=combine(rows.map(r=>r.requests.total));
  const strict=audits.some(r=>r.strict===null)?null:prop(audits,r=>!!r.strict);
  return {
    diagnostics:combineDecisions(rows.map(row=>row.diagnostics)),
    count:rows.length,harness_failures:rows.length-trials.length,inconsistent:rows.filter(r=>r.inconsistent).length,
    eligible:audits.length,exploration:prop(trials,r=>r.explored),
    candidate_recall:prop(audits,r=>r.candidate_hit),read_rate:prop(audits,r=>r.target_read),
    first_rule:prop(audits,r=>r.first_right),final_rule:prop(audits,r=>r.final_right),
    comparisons:total('comparisons'),handoff:ratio(total('validated'),total('proposals')),
    alternatives:total('alternatives'),followups:ratio(total('followups_ok'),total('followups')),reflection:merge('reflection'),
    range_withdrawals:total('range_withdrawals'),specialist_guards:total('specialist_guards'),specialist_pauses:total('specialist_pauses'),
    verdict_returns:total('verdict_returns'),verdict_repaired:total('verdict_repaired'),
    repeated_verdict:total('repeated_verdict'),support_changes:merge('support_changes'),
    retries:total('retries'),checkpoints:total('checkpoints'),resumes:total('resumes'),
    specialist_started:total('specialist_started'),specialist_completed:total('specialist_completed'),
    self_repair:ratio(total('repaired'),total('errors')),attempts:total('attempted'),repeated:total('repeated'),
    no_progress:ratio(total('idle'),total('turns')),guards:total('guards'),
    drafted:prop(trials,r=>r.draft_count>0),feedback:total('delivered'),decisions:total('decisions'),
    draft_reused:total('draft_reused'),revisions:total('revisions'),material_revisions:total('material_revisions'),
    role_revisions:total('role_revisions'),
    reexploration:ratio(total('reexplored'),total('delivered')),changes:total('changed'),
    change_success:prop(audits.filter(r=>!!r.changed),r=>r.final_right),
    retained:prop(audits.filter(r=>r.first_right),r=>r.retained),
    recovered:audits.filter(r=>r.recovered).length,regressed:audits.filter(r=>r.regressed).length,
    submitted:prop(audits,r=>r.submitted),all_receipts:total('submitted'),strict,
    elapsed_ms:{count:time.length,mean:time.length?sum(time)/time.length:null,p95:time[Math.ceil(time.length*.95)-1]??null},
    // Actual spending includes harness failures, even though model outcomes exclude them.
    requests:{...all,byRole},tools:countBy(rows.flatMap(r=>r.sequence.map(s=>s.role+'.'+s.name))),
  };
}
