import { randomUUID,randomInt } from 'node:crypto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sha256} from '../src/protocol.ts';
import {ValidationError} from '../src/agent/tool-problems.ts';
import {RuleBindings,rulePage,searchRules} from '../src/rule-directory.ts';
import {defaultRetrievers,vectorRetriever} from '../src/agent/rule-retriever.ts';
import type {Rule,RulePolicy,loadArtifacts} from '../src/artifacts.ts';

type EntryFixture = {rule:Rule;general?:string;supplement?:string};
function snapshot(fixtures:EntryFixture[]):ReturnType<typeof loadArtifacts> {
  const policies=fixtures.map(({rule,general='共享总则',supplement='共享说明'}):RulePolicy=>({
    rule,ruleSourceSha:sha256(rule.rule_text),general,supplement,
    models:{vision:'local',ocr:'local',ocrTask:'local'},executor:'pi-agent-2',
  }));
  const entries=policies.map(policy=>{
    const digest=sha256(JSON.stringify(policy));
    return {rule_id:policy.rule.rule_id,rule_version:policy.rule.version,
      path:digest+'.json',sha256:digest,artifact_version:'pi-'+digest.slice(0,20)};
  });
  return {entries,resolve(rule,version){
    const i=entries.findIndex(e=>e.rule_id===rule&&e.rule_version===version);
    assert.ok(i>=0);
    return {entry:entries[i],policy:policies[i],plan:undefined,dependencies:[]};
  }};
}

test('each page includes one copy per distinct shared document, even for mixed publications',()=>{
  const entries=Array.from({length:48},(_,i)=>({
    rule:{rule_id:'DOC-'+i,version:'1',title:'索引'+i,rule_text:'资料说明。'},
    supplement:i%2?'甲组说明':'乙组说明',
  }));
  const data=snapshot(entries);
  for(const offset of [0,15]) {
    const page=searchRules(data,'',{shared:true,limit:32,offset});
    for(const text of ['共享总则','甲组说明','乙组说明'])
      assert.equal(JSON.stringify(page).split(text).length,2);
    for(const [i,row] of page.entries()) assert.equal(row.documents?.supplement,sha256(entries[i+offset].supplement));
  }
  assert.ok(searchRules(data,'').every(row=>!row.general&&!row.supplement&&!row.documents));
});

const documents:EntryFixture[]=Array.from({length:4},(_,i)=>({
  rule:{rule_id:'DOC-'+i,version:'1',title:'词条'+i,rule_text:'条文'+i+'。\n另有规定时除外。'},
}));
test('catalog cursor binds query and publication, old references cannot survive republish',()=>{
  const original=snapshot(documents);
  const bindings=new RuleBindings();
  const first=rulePage(bindings.remember(searchRules(original,'',{limit:2,full:true})));
  const cursor=first.next_cursor,ref=first.matches[0].ref!;
  assert.ok(cursor);
  assert.equal(first.total,documents.length);
  assert.equal(bindings.resolve(ref).rule,documents[0].rule.rule_id);
  const next=rulePage(searchRules(original,'',{cursor,limit:2,full:true}));
  assert.equal(next.next_cursor,undefined);
  assert.deepEqual([...first.matches,...next.matches],searchRules(original,'',{full:true}));
  assert.throws(()=>searchRules(original,'词条',{cursor,full:true}));
  const replaced=snapshot([...documents.slice(0,-1)]);
  assert.throws(()=>searchRules(replaced,'',{cursor,full:true}));
  bindings.remember(searchRules(replaced,''));
  assert.throws(()=>bindings.resolve(ref));
  const [newEntry]=searchRules(replaced,documents[0].rule.rule_id);
  assert.notEqual(newEntry.ref,ref);
  bindings.remember([{...newEntry}]);
  assert.throws(()=>bindings.resolve(newEntry.ref!));
  // A new manifest with the same object identity also invalidates the index.
  Object.assign(original,replaced);
  assert.equal(searchRules(original,'').length,replaced.entries.length);
});

test('partial reads preserve source characters and require every segment, including repeated text',()=>{
  const rule={...documents[0].rule,rule_text:'尺寸 11.5 mm；另有约定时除外。\n说明。说明。'};
  const data=snapshot([{rule}]);
  const bindings=new RuleBindings();
  let start:number|undefined=1,joined='';
  const ids=[];
  while(start!==undefined) {
    const [hit]=bindings.remember(searchRules(data,rule.rule_id,{quote_start:start,quote_limit:1}));
    joined+=hit.text;
    ids.push(...hit.quote_ids!);
    start=hit.next_quote;
    if(start) assert.throws(()=>bindings.resolve(hit.ref!));
    else assert.equal(bindings.resolve(hit.ref!).version,rule.version);
  }
  assert.equal(joined,rule.rule_text);
  assert.deepEqual(ids.filter(Boolean),['Q1','Q2','Q3','Q3']);
  assert.throws(()=>searchRules(data,rule.rule_id,{quote_start:1000}));
});

test('version comparison reports unknowns, ranges, contradictions and scoped facts without selecting by number',()=>{
  const base={...documents[1].rule,required_metadata:['base.flag','quantity'],material_role_candidates:['front']};
  const newer={...base,version:'20',rule_text:base.rule_text.replace('条文','新文'),required_metadata:['base.flag','other']};
  const data=snapshot([{rule:newer},{rule:base}]);
  const compare=[base,newer].map(r=>r.rule_id+'@'+r.version);
  const choices=rulePage(searchRules(data,'',{compare}),{base:{flag:false},quantity:0});
  assert.equal(choices.versions?.[0].status,'unresolved');
  assert.equal(choices.comparison?.[0].known['base.flag'],false);
  assert.equal(choices.comparison?.[0].known.quantity,0);
  assert.deepEqual(choices.comparison?.[1].missing,['other']);
  assert.deepEqual(choices.comparison?.[1].different_clauses,[1]);
  assert.deepEqual(choices.comparison?.[0].different_fields,['quantity']);
  const versions={windows:{[compare[0]]:{effective_from:'2024-01-01',effective_until:'2024-01-31'},
    [compare[1]]:{effective_from:'2024-02-01'}},product:{[base.rule_id]:base.version}};
  const bindings=new RuleBindings();
  const page=rulePage(bindings.remember(searchRules(data,'',{compare,version_context:versions,review_date:'2024-01-31'})));
  assert.equal(page.versions?.[0].status,'specified');
  const [first,second]=page.matches;
  assert.equal(bindings.resolve(first.ref!).version,base.version);
  assert.deepEqual(bindings.requirements(first.ref!),{fields:base.required_metadata,roles:base.material_role_candidates});
  assert.throws(()=>bindings.resolve(first.ref!,'2024-02-01'));
  assert.throws(()=>bindings.resolve(second.ref!));
  assert.throws(()=>bindings.resolve(first.ref!,'2024-02-31'));
  assert.equal(bindings.resolve(second.ref!,'2024-02-01').version,newer.version);
  const conflict=rulePage(searchRules(data,base.rule_id,{version_context:{...versions,historical:{[base.rule_id]:newer.version}}}));
  assert.equal(conflict.versions?.[0].status,'conflict');
  assert.throws(()=>searchRules(data,'',{compare:[compare[0],compare[0]]}));
});

test('lexical, BM25, structured and optional vector recall use only the supplied publication',()=>{
  const special={...documents[2].rule,title:'展示资料',rule_text:'语言清晰。',required_metadata:['locale'],material_role_candidates:['context']};
  const data=snapshot([...documents.slice(0,2),{rule:special}]);
  for(const name of ['lexical','bm25']) {
    const hits=searchRules(data,'语言清晰',{},new Map([[name,defaultRetrievers().get(name)!]]));
    assert.equal(hits[0].rule,special.rule_id);
    assert.equal(hits[0].ref,undefined);
  }
  for(const query of [{fields:['locale']},{roles:['context']}])
    assert.deepEqual(searchRules(data,'',query).map(h=>h.rule),[special.rule_id]);
  const seen:string[]=[];
  const injected=vectorRetriever(body=>{seen.push(body);return [1,body.length];});
  const retrievers=defaultRetrievers();
  retrievers.set('local',injected);
  searchRules(data,'语言',{},retrievers);
  assert.equal(seen.length,1+data.entries.length);
  searchRules(data,'语言',{},retrievers);
  assert.equal(seen.length,2+data.entries.length);
  assert.deepEqual(searchRules(data,'语言',{},new Map()),[]);
});

test('source previews cannot bind a rule and comparisons trace only matching facts and observed roles',()=>{
  const fields=['opening','closing'],roles=['invitation','admission'];
  const rows=fields.map((name,i)=>({rule:{rule_id:randomUUID(),version:'1',title:'活动安排',
    required_metadata:[name],material_role_candidates:[roles[i]],rule_text:'活动细则。'+(i?'核对散场地点。':'核对入场通道。')}}));
  const data=snapshot(rows),bindings=new RuleBindings();
  const [preview]=bindings.remember(searchRules(data,'入场通道'));
  assert.equal(preview.preview?.excerpt,'核对入场通道。');
  assert.equal(preview.preview?.clause,2);
  assert.ok(preview.preview!.matched.length);
  assert.equal(preview.ref,undefined);
  assert.deepEqual(bindings.references(),[]);
  const page=rulePage(bindings.remember(searchRules(data,'',{compare:rows.map(r=>r.rule.rule_id+'@1')})),
    {opening:false},{facts:[{ref:'F',key:'opening'}],observedRoles:['admission'],observations:[{ref:'P',role:'admission'}],questions:['入场时间是否变动']});
  assert.deepEqual(page.comparison![0].related_facts,['F']);
  assert.deepEqual(page.comparison![1].other_facts,['F']);
  assert.deepEqual(page.comparison![0].related_observations,[]);
  assert.deepEqual(page.comparison![1].related_observations,['P']);
  assert.equal(page.open_questions!.length,1);
  bindings.verifyClauses(page.matches[0].ref!,[2]);
  assert.throws(()=>bindings.verifyClauses(page.matches[0].ref!,[3]));
});

test('exploratory versions need reliable provenance before commit, even if the agent chose a version to read',()=>{
  const rule=randomUUID(),data=snapshot(['12','3'].map(version=>({rule:{rule_id:rule,version,title:'预约',rule_text:'以当期预约信息为准。'}})));
  const bindings=new RuleBindings(),day='2025-02-23';
  const [a,b]=bindings.remember(searchRules(data,rule));
  assert.equal(bindings.resolve(a.ref!).version,'12');
  for(const r of [a,b]) assert.throws(()=>bindings.assertCommittable(r.ref!,day),{code:'rule_version_unresolved'});
  bindings.remember(searchRules(data,rule,{version_context:{requested:{[rule]:'3'}}}));
  assert.throws(()=>bindings.assertCommittable(a.ref!,day),{code:'rule_version_unresolved'});
  bindings.assertCommittable(b.ref!,day);
  bindings.remember(searchRules(data,rule,{version_context:{requested:{[rule]:'3'},product:{[rule]:'12'}}}));
  assert.throws(()=>bindings.assertCommittable(b.ref!,day),{code:'rule_version_unresolved'});
  const [effective]=bindings.remember(searchRules(data,rule,{version_context:{windows:{[rule+'@3']:{effective_until:'2024-01-01'}}}}));
  bindings.assertCommittable(effective.ref!,day);
  assert.throws(()=>bindings.assertCommittable(effective.ref!,'2023-01-01'),{code:'rule_version_unresolved'});
});

test('renumbering, arbitrary directory order and new publications preserve content-based recall',()=>{
  const expected='增补通行票须带验证水印。';
  for(let run=0;run<6;run++) {
    const entries=documents.map(({rule})=>({rule:{...rule,rule_id:randomUUID()}}));
    const added={rule:{rule_id:randomUUID(),version:'1',title:'增补通行票',rule_text:expected}};
    const before=snapshot(entries);
    assert.ok(!searchRules(before,'验证水印',{full:true}).some(hit=>hit.text===expected));
    entries.splice(randomInt(entries.length+1),0,added);
    const after=snapshot(entries);
    for(const query of ['通行票的水印','核实验证水印']) assert.equal(searchRules(after,query,{full:true})[0]?.text,expected);
    const pair=snapshot([added,{rule:{...added.rule,version:'2',rule_text:'增补通行票需有防伪水印。'}}]);
    for(const query of ['增补通行票','通行票的水印']) {
      const page=rulePage(searchRules(pair,query,{full:true}));
      assert.equal(page.versions?.[0].status,'unresolved');
      assert.equal(page.matches.length,2);
    }
  }
});

test('a renamed candidate follows the current publication and changed condition, even beside a distractor',()=>{
  const rule_id=randomUUID();
  const rule={rule_id,version:'7',title:'演奏席',rule_text:'仅室内场次核对座位旁的灯号。'};
  const renamed={...rule,title:'台前指引'};
  const revised={...renamed,rule_text:'仅露天场次核对座位旁的灯号。'};
  const foil={...renamed,rule_id:randomUUID(),rule_text:'音乐会门厅内的灯号供引座员使用。'};
  const read=(primary:typeof rule,flip:boolean)=>{
    const rows=searchRules(snapshot((flip?[foil,primary]:[primary,foil]).map(rule=>({rule}))),
      '座位旁的灯号',{full:true});
    const result=rows.find(r=>r.rule===rule_id);
    assert.ok(result?.ref);
    return result;
  };
  const a=read(rule,true),b=read(renamed,false),c=read(revised,true);
  assert.equal(a.text,b.text);
  assert.notEqual(b.ref,c.ref);
  assert.equal(c.text,revised.rule_text);
  assert.doesNotMatch(JSON.stringify(c),/室内场次/);
});

test('an explicit catalog address can use task facts, but a fact alone cannot address a rule',()=>{
  const rule_id=randomUUID();
  const view=snapshot([{rule:{rule_id,version:'3',title:'场次',rule_text:'彩排须核对场次顺序。'}},
    {rule:{rule_id:randomUUID(),version:'3',title:'其他',rule_text:'核对舞台幕布。'}}]);
  const query=rule_id+'@3';
  const [exact]=searchRules(view,query,{fact_text:'舞台幕布'});
  assert.ok(exact?.ref);
  assert.equal(exact.rule,rule_id);
  assert.equal(exact.text,'彩排须核对场次顺序。');
  assert.equal(searchRules(view,'',{fact_text:'场次顺序'})[0].rule,rule_id);
  assert.ok(searchRules(view,'',{fact_text:query}).every(hit=>!hit.ref));
});

test('a local observation can recover a missed candidate beyond the first OCR windows, without granting read proof',()=>{
  const marker='north'+randomUUID().replaceAll('-','');
  const make=(text:string)=>({rule:{rule_id:'REF-'+randomUUID().slice(0,8),version:'1',title:'归档要求',rule_text:text}});
  const a=make('档案附录必须含 '+marker+' 标志。');
  const b=make('档案附录必须含归属机构。');
  const book=snapshot([b,a]);
  const probe='east'+randomUUID().replaceAll('-','');
  assert.equal(searchRules(book,probe).length,0);
  const results=searchRules(book,probe,{fact_text:(' · ').repeat(1800)+marker+' 结束'});
  assert.equal(results.length,1);
  assert.equal(results[0].rule,a.rule.rule_id);
  assert.equal(results[0].ref,undefined);
  const compared=searchRules(book,'',{compare:[a,b].map(item=>item.rule.rule_id+'@1'),compact:true});
  const binding=new RuleBindings();
  binding.remember(compared);
  assert.equal(binding.references().length,0);
  const read=searchRules(book,results[0].key);
  assert.throws(()=>binding.requireRead(read[0].ref!),{code:'rule_reference_missing'});
  assert.equal(binding.exactReference(a.rule.rule_id,a.rule.version),undefined);
  binding.remember(read);
  assert.equal(binding.requireRead(read[0].ref!).rule,a.rule.rule_id);
  assert.equal(binding.exactReference(a.rule.rule_id,a.rule.version),read[0].ref);
  assert.equal(binding.exactReference(a.rule.rule_id,a.rule.version+'.0'),undefined);
  assert.equal(binding.exactReference(a.rule.rule_id.slice(0,-1),a.rule.version),undefined);
  assert.equal(new RuleBindings().exactReference(a.rule.rule_id,a.rule.version),undefined);
});

test('previews and comparisons agree about missing data while retaining zero and negative answers',()=>{
  const rules=['馆藏图目核查','馆藏图目查阅'].map(title=>({
    rule:{rule_id:randomUUID(),version:'1',title,rule_text:'核实档案借阅要求。',required_metadata:['sheets','loaned','series.title']}
  }));
  const book=snapshot(rules);
  const ctx={facts:[{key:'sheets',ref:'item'}],observedRoles:[],questions:[]};
  const input={sheets:0,loaned:false,series:{title:''}};
  const preview=rulePage(searchRules(book,'馆藏图目'),input,ctx);
  const keys=preview.matches.map(r=>r.key);
  assert.equal(keys.length,2);
  const compact=rulePage(searchRules(book,'',{compare:keys,compact:true}),input,ctx);
  for(const k of keys) {
    const p=preview.coverage!.find(v=>v.key===k)!;
    const c=compact.comparison!.find(v=>v.rule+'@'+v.version===k)!;
    assert.deepEqual(p.known,['sheets','loaned']);
    assert.deepEqual(p.known,Object.keys(c.known));
    assert.deepEqual(p.missing,['series.title']);
    assert.deepEqual(p.missing,c.missing);
    assert.equal(c.known.loaned,false);
    assert.equal(c.known.sheets,0);
  }
});

test('the live comparison view uses delivered sources, preserves scope and never promotes a preview to a binding',()=>{
  const data=snapshot(documents.map(({rule},i)=>({rule:{...rule,required_metadata:['owner','part_'+i]}})));
  const bindings=new RuleBindings();
  const rows=bindings.remember(searchRules(data,'',{full:true,limit:2}));
  const [a,b]=rows.map(r=>r.ref!);
  const preview=bindings.remember(searchRules(data,'',{offset:2,limit:1}))[0];
  const context=bindings.decisionContext([a],{owner:'书社',part_0:0},'2041-01-08');
  assert.equal(context?.read[0].ref,a);
  assert.deepEqual(context?.read[0].missing,[]);
  assert.deepEqual(context?.read[1].missing,['part_1']);
  assert.equal(context?.read[1].distinct?.text,'条文1。');
  assert.equal(context?.unread[0].key,preview.key);
  assert.ok(!('ref' in context!.unread[0]));
  const unused=[{ref:'unused',key:'part_1'},{ref:'separate',key:'part_2'}];
  const initial=bindings.reviewContext(rows[0].key,unused)!;
  assert.deepEqual(initial.alternatives.find(item=>item.key===rows[1].key)?.related_facts,['unused']);
  assert.ok(initial.alternatives.every(item=>!item.compared));
  assert.equal(initial.alternatives.find(item=>item.key===preview.key)?.read,false);
  assert.equal(bindings.requireRead(a).ref,a);
  assert.equal(bindings.progress().filter(k=>k.startsWith('comparison:')).length,0);
  const keys=bindings.comparisonKeys([a,b]);
  assert.deepEqual(keys,rows.map(r=>r.key));
  bindings.remember(searchRules(data,'',{compare:keys,compact:true}));
  assert.deepEqual(bindings.decisionContext([b],{},'2041-01-08')?.last_comparison,keys);
  const after=bindings.reviewContext(rows[0].key,unused)!;
  assert.deepEqual(after.alternatives.filter(x=>x.compared).map(x=>x.key),[rows[1].key]);
  assert.equal(bindings.reviewContext(preview.key,unused)!.alternatives.some(x=>x.compared),false);
  assert.equal(bindings.progress().filter(k=>k.startsWith('comparison:')).length,1);
  bindings.clear();
  assert.equal(bindings.decisionContext([a],{},'2041-01-08'),undefined);
  assert.equal(bindings.reviewContext(rows[0].key,unused),undefined);
  assert.throws(()=>bindings.requireRead(a));
});

test('a new page cannot hide earlier links to uncovered declarations or silently promote their previews',()=>{
  const data=snapshot(Array.from({length:10},(_,i)=>({
    rule:{rule_id:randomUUID(),version:'1',title:'归档材料'+i,rule_text:'核实登记资料。',required_metadata:['item_'+i]},
  })));
  const bindings=new RuleBindings();
  const earlier=bindings.remember(searchRules(data,'登记资料',{limit:2}));
  const recent=bindings.remember(searchRules(data,'登记资料',{offset:2,limit:6,full:true}));
  const field=earlier[0].preview!.required[0];
  const refs=[{key:field,ref:randomUUID()}];
  const review=bindings.reviewContext(recent[0].key,refs)!;
  assert.deepEqual(review.alternatives.map(a=>a.key),recent.slice(1,5).map(r=>r.key));
  assert.deepEqual(review.other_links,[{key:earlier[0].key,read:false,compared:false,related_facts:[refs[0].ref]}]);
  assert.ok(!bindings.reviewContext(recent[0].key,[])?.other_links);
  assert.equal(bindings.progress().filter(s=>s.startsWith('comparison:')).length,0);
});

test('comparison references require the exact fully read snapshot, including aliases and versions',()=>{
  const fails=(code:string,...fields:string[])=>(error:unknown)=>{
    assert.ok(error instanceof ValidationError);
    assert.equal(error.code,code);
    assert.deepEqual(error.issues.map(issue=>issue.field_path),fields);
    return true;
  };
  const same=randomUUID(),rev=randomUUID();
  const entries=Array.from({length:5},(_,i)=>({rule:{
    rule_id:i<2?same:randomUUID(),version:i?randomUUID():rev,
    title:randomUUID(),rule_text:randomUUID()+'。'+randomUUID()+'。'
  }}));
  const first=snapshot(entries),bindings=new RuleBindings();
  const previews=bindings.remember(searchRules(first,'',{limit:5}));
  for(const r of previews) assert.throws(()=>bindings.readReference(r.key),{code:'rule_reference_missing'});
  const rows=bindings.remember(searchRules(first,'',{full:true,limit:5}));
  for(const a of rows){
    assert.equal(bindings.readReference(a.key),a.ref);
    assert.equal(bindings.readReference(a.ref!),a.ref);
    assert.throws(()=>bindings.readReference(a.rule),{code:'rule_reference_missing'});
    assert.throws(()=>bindings.readReference(a.rule+'@'+randomUUID()),{code:'rule_reference_missing'});
    const difference=randomUUID(),b=rows.find(v=>v.ref!==a.ref)!;
    assert.throws(()=>bindings.verifyAlternatives(a.ref!,[{ref:a.key,difference}]),{code:'rule_comparison_invalid'});
    assert.throws(()=>bindings.verifyAlternatives(a.ref!,[{ref:b.key,difference},{ref:b.ref!,difference}]),
      fails('rule_comparison_invalid','alternatives.1.ref'));
    assert.deepEqual(bindings.verifyAlternatives(a.ref!,[{ref:b.key,difference}]),[{ref:b.ref,difference}]);
    assert.throws(()=>bindings.verifyClauses(a.ref!,[1,0,100]),fails('rule_clause_invalid','clauses.1','clauses.2'));
  }
  bindings.remember(searchRules(snapshot(entries.map(e=>({rule:{...e.rule,rule_text:randomUUID()}}))),'',{limit:5}));
  for(const a of rows){
    assert.throws(()=>bindings.readReference(a.ref!),{code:'rule_reference_missing'});
    assert.throws(()=>bindings.readReference(a.key),{code:'rule_reference_missing'});
  }
});
