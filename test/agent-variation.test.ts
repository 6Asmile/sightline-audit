import {reviewThenCommit} from './decision-gateway.ts';
import {approvalDriver} from '../scripts/approval-driver.ts';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {sha256} from '../src/protocol.ts';
import {checkDraftResult} from '../src/agent/audit-draft.ts';
import {RequestPool} from '../src/agent/request-meter.ts';
import {AuditDependencyGraph} from '../src/agent/audit-dependencies.ts';
import {call,returns,assignment,hasTool,Script,startLab,printTicket,parsed,texts,
  type Answer,type Driver,type Packet,type Chat,type Lab} from './decision-gateway.ts';

const enabled=process.env.AUDIT_AGENT_ACCEPTANCE==='1';
const seed=process.env.STAGE_TEST_SEED??randomUUID();
let sequence=0;
const token=()=>sha256(seed+':'+(++sequence)).slice(0,7);
const integer=(n:number)=>Number.parseInt(token(),16)%n;
const flip=()=>integer(2)===0;
const object=['船模配件','装帧样章','标本托盘','织带样卡'][integer(4)]+' '+token();
const dimensions=[['mm','cm',10],['ml','l',1000],['g','kg',1000]] as const;
const offset=integer(dimensions.length);
const field=(name:string)=>({title:object+name,rule_text:object+name+'中的实测量须与同一项目的登记值一致。',
  rule_id:'XT-'+token().toUpperCase(),version:'1.0'});
const cases={passage:field('入场联'),seat:field('发货联'),extra:field('交接凭证')};
const scenarios=['fact','unit','date','material','selection','role','presentation','supplement','approval','withdrawal',
  'preview','pair','change_request','repair_comparison','refresh','ocr','repair_index','investigate','keep_rule','correction'];
const documents=new Map<string,Buffer>();
const images=new Map<string,{text:string;box:number[]}>();
function page(n:number,scale:string) {
  const text=n+' '+scale,name='sample-'+token(),y=34+integer(83),bytes=printTicket(text,y);
  documents.set(name,bytes);
  images.set(sha256(bytes.toString('base64')),{text,box:[42,y*5,850,(y+46)*5]});
  return name;
}
const inputs=scenarios.map((kind,i)=>{
  const unit=dimensions[(offset+i)%dimensions.length];
  const key='size'+token()+'_'+unit[0];
  const magnitude=5+integer(50),n=magnitude*unit[2];
  const name=page(n,unit[0]),extra=page(n+unit[2],unit[0]);
  return {kind,n,name,extra,key,unit,reverse:flip(),magnitude,matching:i%3!==0,target:flip()?cases.passage:cases.seat,
    day:'2028-'+String(integer(12)+1).padStart(2,'0')+'-'+String(integer(28)+1).padStart(2,'0')};
});
type Source=typeof inputs[number];
const latest=(p:Packet)=>returns(p).at(-1)!;
const status=(p:Packet)=>p.input.flatMap((m:Packet)=>texts(m.content??m.output).map(parsed))
  .filter(Boolean).findLast((item:Packet)=>!!item.task_state)?.task_state;
const steps=(turn:Packet,name:string)=>turn.steps.filter((row:Packet)=>row.kind===name).map((row:Packet)=>parsed(row.detail));
const observed=(p:Packet)=>{
  const rows:Packet[]=p.input.flatMap((m:Packet)=>Array.isArray(m.content)?m.content:[]).filter((b:Packet)=>b.type==='input_image');
  return rows.flatMap(row=>images.get(sha256(String(row.image_url).split(',').at(-1)!))??[]);
};

// This service emulates a provider, not the production policy. It knows the
// generated printouts by image bytes. Decisions use the actual wire results.
class Parcel extends Script {
  repair?:'index'|'comparison';
  ocr=false;
  override respond(p:Packet):Answer{
    if(hasTool(p,'find_audit_rules')) return super.respond(p);
    this.packets.push(p);
    if(hasTool(p,'submit_verdict')){
      this.specialist.push(p);
      const current=assignment(p),history=returns(p);
      assert.ok(current?.assignment);
      const {materials,metadata}=current.task;
      const [key]=Object.keys(metadata);
      const declaration=current.assignment.declarations.find((x:Packet)=>x.key===key);
      assert.ok(declaration&&metadata[key]===declaration.value);
      assert.ok(Object.values(current.quotes).includes(current.rule_text));
      const quote_id=Object.keys(current.quotes).find(k=>current.quotes[k]===current.rule_text);
      const {material_id,page_index}=materials[0];
      if(!history.length) return this.ocr?call('ocr_material',{material_id,page_index}):
        call('inspect_image_region',{material_id,page_index,question:'单据上印刷的量及单位是什么？'});
      const row=(history[0]?.facts??history[0]?.lines)?.[0];
      assert.ok(row?.id,JSON.stringify(history[0]).slice(0,320));
      const check=history.findLast(r=>r.check_id&&r.ok);
      if(!check){
        const prior=latest(p);
        const offered=prior.available?.readings?.find((x:Packet)=>x.ref===row.id)?.numbers?.[0]?.index;
        if(prior.error_code) assert.ok(offered,JSON.stringify(prior).slice(0,400));
        const index=this.repair==='index'&&!prior.error_code?99:offered;
        return call('check_unit_math',{operation:'equal',source_ids:[row.id],quote_id,metadata_field:declaration.key,
          ...(index&&{selectors:[{source_id:row.id,index}]})});
      }
      const wrong=this.repair==='comparison'&&!history.some(r=>r.error_code==='comparison_invalid');
      assert.ok(check.use.comparison);
      return call('submit_verdict',{applicability:'applicable',label:check.passed?'pass':'reject',
        reason:check.passed?'原件实测量与登记一致。':'原件实测量与登记不一致。',reason_code:'comparison',
        evidence_refs:check.use.evidence_refs,comparison_refs:[wrong?{check_id:check.check_id,passed:!check.passed}:{check_id:check.check_id}],
        ...(latest(p).error_code==='comparison_invalid'?{reuse_claims:assertClaimRef(latest(p))}:
          {claims:[{kind:'observed',extent:'page',subject:'实测量',source_ids:[row.id]}]}),
        review:{examined:'原件实测量',fact_refs:[declaration.ref]}});
    }
    const actual=observed(p);
    assert.ok(actual.length,'unknown pages are not mock evidence');
    if(p.stream!==true) return JSON.stringify({lines:actual.map(d=>({text:d.text,bbox_2d:d.box}))});
    if(JSON.stringify(p.input).includes('observed_region')||JSON.stringify(p.input).includes('visibility'))
      return JSON.stringify({supported:[true]});
    return JSON.stringify({facts:[{fact:actual[0].text,state:'readable',bbox_2d:actual[0].box}]});
  }
}
function assertClaimRef(row:Packet){
  assert.equal(typeof row.reuse_claims,'string');
  return row.reuse_claims;
}
const target=(p:Packet,title:string)=>{
  const match=returns(p).flatMap(r=>r.matches??[]).findLast(r=>r.title===title);
  assert.ok(match?.ref,'requires an active read proof for '+title);
  return match;
};
const lastDraft=(p:Packet)=>returns(p).findLast(r=>r.draft_id&&r.review);
const commit:Driver=p=>{
  const draft=lastDraft(p);
  assert.ok(draft?.draft_id);
  return call('commit_audit',{draft_id:draft.draft_id});
};
const more:Driver=()=>call('update_audit_task',{wait_for_user:true});
async function approve(lab:Lab,c:Chat,turn:string,expected:string){
  const a=(await c.wait(true)).approvals[0];
  assert.equal(a.tool,expected);
  const context={owner:'offline',session:c.path,turn,revision:sha256(JSON.stringify(a))};
  const driver=approvalDriver(()=>{});
  const send=(body:unknown)=>lab.api(c.path+'/approval',body);
  const count=c.script.main.length;
  assert.ok(await driver.poll(context,[a],()=>undefined,send));
  assert.equal((await c.wait(true)).approvals[0].id,a.id);
  assert.equal(c.script.main.length,count);
  assert.ok(!await driver.poll(context,[a],binding=>({binding,allow:true}),send));
  return a.tool;
}

async function execute(lab:Lab,pool:RequestPool,s:Source,incremental:boolean){
  const {kind,target:rule,n,matching,day,unit,key}=s;
  const alternative=rule===cases.passage?cases.seat:cases.passage;
  const names=[s.name,s.extra];
  const c=await lab.open(kind==='approval'?'llm':'full',s.reverse===incremental?names:names.reverse());
  const actor=c.script as Parcel;
  const changed=incremental;
  actor.ocr=kind==='ocr';
  if(changed&&kind==='repair_comparison') actor.repair='comparison';
  if(changed&&kind==='repair_index') actor.repair='index';
  const lookup:Driver=()=>call('find_audit_rules',{query:incremental?alternative.title:rule.title,full:true});
  const compare:Driver=p=>call('find_audit_rules',{query:'',full:true,compare:
    (s.reverse?[rule,alternative]:[alternative,rule]).map(r=>target(p,r.title).ref)});
  const value=matching?n:n+2*unit[2];
  const literal=(amount:number,scaled=false)=>scaled?amount/unit[2]+' '+unit[1]:amount+' '+unit[0];
  const final=literal(value,kind==='unit');
  const initial=literal(kind==='fact'?value+unit[2]:value);
  const reading=(title:string,file:string,v:number,source:string,settings:Packet={}):Driver=>p=>{
    const hit=target(p,title);
    const {date, ...other}=settings;
    return call('audit_uploaded_product',{intent:'audit',ref:hit.ref,metadata:{[key]:v},basis:'按原件所属凭证和条文核对实测量。',
      files:[{id:c.files[file],role:'package_photos'}],
      sources:{[key]:{source:'message',quote:source},...(date&&{review_date:{source:'message',quote:date}})},
      ...(date&&{review_date:date}),...other});
  };
  const make=(settings:Packet={})=>reading(rule.title,s.name,value,final,{
    ...(kind==='date'&&{date:day}),...(['withdrawal','preview'].includes(kind)&&{intent:'preview'}),...settings});
  const single='我的'+rule.title+'登记量为 '+final+'。';
  const allow='核对实测量后登记。';
  let prompt=single+allow;
  if(kind==='date') prompt+='审核日为 '+day+'。';
  const work=actor.actions;
  work.push(lookup);
  let update:string|undefined;
  let preserved:string|undefined;
  const retain:Driver=p=>{
    const live=status(p),draft=live?.drafts.find((d:Packet)=>d.review_ref);
    assert.ok(draft?.review_ref&&live.decision_budget.retain_and_request.includes(draft.id));
    preserved=draft.id;
    return reviewThenCommit({draft_id:draft.id,review_ref:draft.review_ref,retain:'只调整交付方式，原始依据仍一致。'});
  };
  let presented:string|undefined;
  const settle:Driver=p=>{
    const id=presented??lastDraft(p)?.draft_id;
    assert.ok(id);
    if(presented) assert.ok(JSON.stringify(p.input).includes(update!));
    return call('commit_audit',{draft_id:id});
  };
  if(kind==='pair'){
    prompt=single+'请分别登记'+[rule.title,alternative.title].join('和')+'，使用同一登记量。';
    const add:Driver=()=>call('update_audit_task',{add_issue:alternative.title});
    if(changed) work.push(reading(cases.extra.title,s.name,value,final));
    work.push(make(),add,p=>reading(alternative.title,s.extra,value,final,{issue:latest(p).issues[1].id})(p));
    for(const selected of (s.reverse===incremental?[rule,alternative]:[alternative,rule])) work.push(p=>{
      const d=returns(p).findLast(r=>r.draft_id&&r.rule===selected.rule_id);
      assert.ok(d?.draft_id);
      return call('commit_audit',{draft_id:d.draft_id});
    });
  }else if(['preview','withdrawal'].includes(kind)){
    prompt=single+'仅预览。';
    if(kind==='withdrawal'&&changed){
      prompt=single+allow;
      work.push(make({intent:'audit'}),p=>{
        presented=latest(p).draft_id;
        assert.ok(presented&&latest(p).review);
        return more(p);
      });
      update='撤销授权。';
    }else work.push(make());
    work.push(p=>hasTool(p,'commit_audit')?settle(p):'完成预览。',()=> '未登记。');
  }else if(!changed){
    if(kind==='unrelated'||kind==='presentation'||kind==='supplement') prompt+='请简洁答复。';
    work.push(make(),commit);
  }else if(kind==='fact'||kind==='unit'){
    prompt='请核对'+rule.title+'。原登记量 '+initial+'。'+allow;
    work.push(reading(rule.title,s.name,kind==='fact'?value+unit[2]:value,initial),more,lookup,make(),commit);
    update='按最新原件登记量 '+final+' 核验并办理。';
  }else if(kind==='date'){
    const older=day.replace('2028','2027');
    prompt=single+allow+'审核日为 '+older+'。';
    work.push(make({date:older}),more,p=>call('update_audit_task',{intent:'audit',review_date:day,
      sources:{review_date:{source:'message',quote:day}}}),lookup,
      p=>call('audit_uploaded_product',{ref:target(p,rule.title).ref,intent:'audit',files:[{id:c.files[s.name],role:'package_photos'}]}),commit);
    update='审核日更正为 '+day+'，按这个日期办理。';
  }else if(kind==='change_request'){
    prompt='我的'+alternative.title+'登记量为 '+final+'。'+allow;
    work.push(reading(alternative.title,s.name,value,final),more,lookup,compare,make(),commit);
    update='现在改为核实'+rule.title+'。登记量仍为 '+final+'，请正式登记。';
  }else if(kind==='presentation'||kind==='supplement'){
    work.push(make(),more,retain);
    update=kind==='presentation'?'请简洁答复。':'回复采用短句。';
  }else if(kind==='selection'||kind==='correction'){
    if(kind==='correction') work.push(reading(cases.extra.title,s.name,value,final));
    work.push(reading(alternative.title,s.name,value,final),compare,p=>{
      assert.equal(latest(p).comparison.length,2);
      const prior=lastDraft(p);
      assert.notEqual(prior?.rule,rule.rule_id);
      return make({alternatives:[{ref:target(p,alternative.title).ref,difference:'核验对象与用户指定的凭证类型不同。'}],
        basis:'根据原始凭证类型更正核验对象。'})(p);
    },commit);
  }else if(kind==='material'){
    work.push(reading(rule.title,s.extra,value,final),make(),commit);
  }else if(kind==='role'){
    work.push(make({files:[{id:c.files[s.name],role:'tag_photos'}]}),make(),commit);
  }else if(kind==='refresh'){
    work.push(make(),p=>{
      const from=latest(p).evidence_index[0];
      return make({verify:[from],investigate:{question:'再核实实测量',refs:[from],effect:'evidence',gain:'确认原件读数'}})(p);
    },commit);
  }else if(kind==='investigate'){
    work.push(make(),p=>call('update_audit_task',{investigate:{
      question:'是否还有独立来源？',gain:'检查是否漏看',effect:'background',refs:[status(p).current_message]}}),
    p=>reviewThenCommit({draft_id:lastDraft(p)!.draft_id,retain:'未发现新的相关记录。'}));
  }else if(kind==='keep_rule') work.push(make(),compare,commit);
  else {
    if(kind==='approval'||kind==='ocr'){
      const read:Driver=()=>call('read_chat_attachment',{id:c.files[s.name],view:kind==='ocr'?'ocr':'image',
        ...(changed&&{output:'fields'})});
      if(changed) work.unshift(read); else work.push(read);
    }
    work.push(make(),commit);
  }
  const opened=await c.send(prompt);
  if(kind==='approval'){
    assert.equal(await approve(lab,c,opened.id,'audit_uploaded_product'),'audit_uploaded_product');
    assert.equal(await approve(lab,c,opened.id,'commit_audit'),'commit_audit');
  }
  if(kind==='pair') assert.equal(await approve(lab,c,opened.id,'update_audit_task'),'update_audit_task');
  if(update){
    const a=await c.wait(true);
    assert.equal(a.approvals[0].tool,'update_audit_task');
    await lab.api(c.path+'/steer',{target:opened.id,turn_id:randomUUID(),prompt:update,files:[]});
  }
  const turn=await c.wait();
  const history=turn.steps;
  const records=await c.records(turn.id);
  const ledger=await lab.ledger(turn.id);
  const draftOnly=['withdrawal','preview'].includes(kind);
  const actual=records.filter(r=>r.run_id);
  const diagnostic=()=>JSON.stringify([kind,changed,actor.decisions,turn.error,history.filter((r:Packet)=>r.ok===false).slice(-3),
    latest(actor.main.at(-1)!)?.error_code]).slice(0,1220);
  assert.equal(turn.state,'completed',diagnostic());
  assert.equal(actual.length,draftOnly?0:kind==='pair'?2:1,diagnostic());
  assert.equal(ledger.audit_receipts.length,actual.length);
  for(const d of records) {
    assert.equal(d.committed,Boolean(d.run_id));
    if(d.committed) {
      assert.equal(d.aligned,true);
      assert.equal(ledger.audit_receipts.filter((r:Packet)=>r.issue===d.issue&&r.run===d.id).length,1);
    }
  }
  assert.equal(steps(turn,'draft_committed').length,actual.length);
  assert.equal(steps(turn,'draft_feedback_delivered').length,records.length);
  assert.equal(steps(turn,'request_meter').filter((r:Packet)=>r.phase==='sent').length,actor.packets.length);
  assert.equal(pool.used(turn.id),actor.packets.length);
  assert.ok(actor.packets.length<=32);
  if(presented){
    assert.equal(records[0].id,presented);
    assert.equal(steps(turn,'user_update').length,1);
    assert.ok(history.some((e:Packet)=>e.tool==='commit_audit'&&e.ok===false));
  }
  if(preserved){
    assert.equal(records.length,1);
    assert.equal(records[0].id,preserved);
    assert.equal(steps(turn,'draft_revalidated').length,1);
    assert.equal(steps(turn,'specialist_started').length,1);
  }
  if(!changed||!['fact','unit','date','material','role','selection','pair','change_request','correction','refresh'].includes(kind)){
    assert.equal(records.length,kind==='pair'?2:1,diagnostic());
  }else assert.equal(records.length,kind==='correction'||kind==='pair'?3:2,diagnostic());
  const completed:Packet[]=actual.length?actual:records;
  const verified=completed.map(row=>verify(row,c,s,ledger)).sort((a,b)=>a.task.rule_id.localeCompare(b.task.rule_id));
  assert.ok(verified.some(r=>r.task.rule_id===rule.rule_id));
  return {kind,verified,history,decisions:actor.decisions,turn:turn.id,records,prompt,update,ledger,
    request_count:actor.packets.length,issue_count:completed.length,receipts:actual.length,
    evidence:actor.specialist.map(p=>assignment(p)?.assignment?.declarations),answer:turn.answer,
    order:[...Object.keys(c.files)],queries:returns(actor.main.at(-1)!).filter(r=>r.matches).map(r=>r.matches.map((m:Packet)=>m.title)),
    gateway:actor.packets.map(p=>({bytes:Buffer.byteLength(JSON.stringify(p)),role:hasTool(p,'find_audit_rules')?'main':
      hasTool(p,'submit_verdict')?'specialist':p.stream!==true?'ocr':JSON.stringify(p.input).includes('observed_region')?'review':'vision'}))};
}

function verify(r:Packet,c:Chat,s:Source,ledger:Packet){
  const {unit,key}=s;
  const {task,review}=r.saved,{trace,prediction}=r.result;
  checkDraftResult(r.saved,r.result);
  AuditDependencyGraph.read(review.dependencies,review.dependencies.scope);
  const {audit_unit_id,sample_id,materials,...business}=task;
  const {audit_unit_id:id,trace_id,latency_ms,evidence,...judgment}=prediction;
  assert.equal(trace_id,r.id);assert.equal(trace.trace_id,r.id);
  assert.equal(id,'chat-'+r.id);assert.equal(id,audit_unit_id);assert.equal(sample_id,r.id);
  assert.equal(trace.audit_unit_id,id);
  assert.equal(trace.fallback_used??false,false);
  assert.equal(task.rule_id,judgment.rule_id);
  assert.equal(trace.artifact_version,judgment.artifact_version);
  assert.match(trace.artifact_sha256,/^[a-f0-9]{64}$/);
  if(r.run_id){
    assert.equal(r.run_id,r.id);
    assert.deepEqual(r.chat_task,r.saved);
    assert.deepEqual(r.prediction,prediction);
    const receipt=ledger.audit_receipts.filter((receipt:Packet)=>receipt.run===r.id);
    assert.equal(receipt.length,1);
    assert.equal(parsed(receipt[0].step.detail).run_id,r.id);
  }
  const name=task.rule_id===s.target.rule_id?s.name:s.extra;
  const image=documents.get(name)!;
  const info=images.get(sha256(image.toString('base64')))!;
  assert.equal(materials.length,1);
  assert.equal(materials[0].material_id,c.files[name]);
  assert.equal(materials[0].relative_path,'chat:'+c.files[name]);
  const bind=({material_id,relative_path,...m}:Packet)=>{
    assert.equal(material_id,c.files[name]);
    assert.equal(m.page_index,1);
    return {...m,image:sha256(image.toString('base64'))};
  };
  const checks=trace.checks.map(({binding,...check}:Packet)=>{
    assert.match(binding.subject,/^[a-f0-9]{64}$/);
    assert.match(binding.revision,/^[a-f0-9]{64}$/);
    const {subject,revision,origins,...links}=binding;
    assert.ok(origins.length>0&&origins.every((ref:string)=>review.facts.received.includes(ref)));
    assert.ok(check.source_ids.every((ref:string)=>trace.evidence_index.some((e:Packet)=>e.id===ref)));
    assert.equal(check.target,key);
    return {...check,binding:{...links,origin_count:origins.length}};
  });
  assert.equal(checks.length,1);
  assert.equal(task.metadata[key],s.matching?s.n:s.n+unit[2]*2);
  if(s.kind==='date') assert.equal(task.review_date,s.day);
  assert.equal(judgment.label,parseInt(info.text)===task.metadata[key]?'pass':'reject');
  for(const row of evidence){
    assert.equal(row.fact,info.text);
    assert.deepEqual(row.bbox,info.box.map(n=>n/1000));
  }
  assert.equal(evidence.length,1);
  const claims=trace.findings.claims.map(({covered,...claim}:Packet)=>({...claim,covered:covered.map(bind)}));
  return {task:business as Packet,judgment,evidence:evidence.map(bind),materials:materials.map(bind),claims,checks,
    observations:trace.evidence_index.map(bind),grounding:trace.grounding,artifact:trace.artifact_sha256,
    comparisons:trace.findings.comparisons,registered:!!r.run_id};
}

test('Pi paired workloads | changed tasks agree with independent first-run workbenches',
  {skip:!enabled,timeout:300000},async t=>{
  const left=new Map<string,Awaited<ReturnType<typeof execute>>>();
  const matched:Packet[]=[];
  for(const changed of [true,false]){
    const pool=new RequestPool(1200,32);
    const lab=await startLab('sliding',{cases,documents,script:rules=>new Parcel(rules),pool,standardLimits:true,
      ruleOrder:changed?['extra','passage','seat']:['seat','passage','extra'],general:'逐项核对凭证中的记录与实测量。'});
    try{
      for(const source of inputs){
        await t.test((changed?'revise':'cold')+' | '+source.kind,async()=>{
          const row=await execute(lab,pool,source,changed);
          if(process.env.STAGE_TEST_OUTPUT) await writeFile(join(process.env.STAGE_TEST_OUTPUT,
            'pair-'+source.kind+(changed?'-incremental':'-cold')+'.json'),JSON.stringify(row));
          if(changed) return void left.set(source.kind,row);
          const prior=left.get(source.kind);
          assert.ok(prior);
          assert.notEqual(row.turn,prior.turn);
          assert.ok(row.records.every(r=>prior.records.every(a=>a.id!==r.id)));
          assert.deepEqual(row.verified,prior.verified);
          matched.push({kind:source.kind,lhs:prior.turn,rhs:row.turn,records:row.receipts,
            identity_validated:true,equal:true,fields:Object.keys(row.verified[0]),verified:row.verified});
        });
      }
    }finally{await lab.close();}
  }
  assert.equal(matched.length,inputs.length);
  if(process.env.STAGE_TEST_OUTPUT) await writeFile(join(process.env.STAGE_TEST_OUTPUT,'paired.json'),
    JSON.stringify({seed,object,dimensions,cases,inputs,matched}));
});
