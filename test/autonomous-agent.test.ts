import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {AuditError,config} from '../src/config.ts';
import {build,loadArtifacts} from '../src/artifacts.ts';
import {packagePath} from '../src/protocol.ts';
import {searchRules, RuleBindings} from '../src/rule-directory.ts';
import {capabilities,permitted,userLimits} from '../src/chat-intent.ts';
import {ToolRegistry} from '../src/react-tool-registry.ts';
import {chatHistory} from '../src/chat.ts';
import type {ChatTurn} from '../src/chat-store.ts';
import * as cases from './autonomy-cases.ts';

test('official directory: unlabelled retrieval, scope, source binding and pagination',async t=>{
  const root=await mkdtemp(join(tmpdir(),'autonomy-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cfg=config();
  const source=join(root,'rules.jsonl'),out=join(root,'build');
  const docs=await Promise.all(['基础规则版本.jsonl','进阶规则60条.jsonl'].map(async name=>
    (await readFile(packagePath(cfg,'01_规则包',name),'utf8')).trim()));
  await writeFile(source,docs.join('\n')+'\n');
  await build(cfg,source,packagePath(cfg,'04_最小对接样例','config.json'),out);
  const snapshot=loadArtifacts(out);
  const catalog=searchRules(snapshot,'');
  assert.equal(catalog.length,62);
  assert.ok(catalog.every(row=>!row.text && !row.ref));
  assert.deepEqual(searchRules(snapshot,'',{offset:6,limit:6}),catalog.slice(6,12));
  const locked=searchRules(snapshot,'B001');
  assert.equal(locked.length,2);
  assert.notEqual(locked[0].ref,locked[1].ref);
  for (const row of catalog) {
    const key=row.rule+'@'+row.version;
    const [hit]=searchRules(snapshot,key);
    const seen=new RuleBindings();
    seen.remember(catalog);
    assert.throws(()=>seen.resolve(hit.ref!),/生效规则/);
    seen.remember([hit]);
    const actual=seen.resolve(hit.ref!);
    assert.equal(actual.rule+'@'+actual.version,key);
    assert.equal(actual.artifact,snapshot.resolve(row.rule,row.version).entry.artifact_version);
    assert.equal(hit.text,snapshot.resolve(row.rule,row.version).policy.rule.rule_text);
    assert.throws(()=>new RuleBindings().resolve(hit.ref!));
    seen.clear();
    assert.throws(()=>seen.resolve(hit.ref!));
  }
  const results=['single','materials','multiple'].flatMap(group=>
    cases[group as 'single'|'materials'|'multiple'].map(([query,...targets])=>{
      assert.doesNotMatch(query,/[BR]\d{3}/);
      const top=searchRules(snapshot,query,{limit:5}).map(item=>item.rule);
      assert.ok(top.length>0 && top.length<=5);
      assert.deepEqual(top,searchRules(snapshot,query,{limit:5,full:true}).map(item=>item.rule));
      return {group,query,targets,top,found:targets.filter(key=>top.includes(key))};
    }));
  const single=results.filter(row=>row.group==='single');
  assert.ok(single.filter(row=>row.found.length).length>=.95*single.length);
  const hits=results.filter(row=>row.found.length===row.targets.length).length;
  assert.ok(hits/results.length>=.95);
  t.diagnostic('All required rules retrieved at five: '+hits+'/'+results.length);
  if (process.env.AUDIT_AUTONOMY_OUTPUT) await writeFile(join(process.env.AUDIT_AUTONOMY_OUTPUT,'recall.json'),JSON.stringify(results,null,2));
});

test('conversation inputs remain intact, earlier references are scoped to completed turns',()=>{
  const all=Object.values(cases).flat();
  assert.ok(all.length>=115);
  for (const prompt of [...cases.questions,...cases.colloquial,...cases.incomplete,...cases.followups]) {
    const turn:ChatTurn={prompt,answer:'已查看材料。',id:'1',files:[{id:'original',name:'photo',size:20,media_type:'image/jpeg'}],
      steps:[{at:'',kind:'approval_decision',ok:false,tool:'save_catalog_product'},
        {at:'',kind:'audit_result',detail:JSON.stringify({id:'current',rule:'sample',evidence:'private bytes'})}],
      state:'completed',error:null,mode:'full',model:'vision',started_at:new Date(),finished_at:new Date()};
    const rows=chatHistory([{...turn,state:'error',prompt:'old'},turn]);
    assert.equal(rows.length,2);
    assert.ok(rows[0].text.startsWith(prompt));
    assert.match(rows[0].text,/original/);
    assert.match(rows[1].text,/已拒绝 save_catalog_product/);
    assert.match(rows[1].text,/current/);
    assert.doesNotMatch(rows[1].text,/private bytes/);
    assert.ok(permitted(capabilities.get('find_audit_rules'),'employee','full',userLimits(prompt)));
  }
});
test('explicit limits and portal permissions survive full autonomy',()=>{
  for (const name of cases.isolation) assert.ok(!permitted(capabilities.get(name),'employee','full',userLimits('请执行')));
  for (const [text,name] of cases.restrictions) {
    assert.ok(capabilities.has(name));
    assert.ok(!permitted(capabilities.get(name),'employee','full',userLimits(text),true),text);
  }
  for (const cap of capabilities.values()) for(const role of cap.roles)
    assert.ok(!permitted(cap,role,'dialogue',userLimits('允许')));
  assert.equal(userLimits('只看第二页').page,2);
  for(const [name,cap] of capabilities) if(cap.effect==='audit')
    assert.equal(permitted(cap,cap.roles[0],'full',userLimits('请勿读取任何图片。')),false,name);
  assert.equal(userLimits('分别看两份证明，识别文件编号').noFiles,false);
  assert.ok(permitted(capabilities.get('audit_uploaded_product'),'employee','full',userLimits('帮我看看这个能不能卖。')));
});
test('failed calls do not poison subsequent reads, interrupted operations are not replayed',async()=>{
  for (const code of cases.faults) {
    let count=0;
    const registry=new ToolRegistry();
    registry.register({name:'read',description:'read',parameters:{type:'object',additionalProperties:false},idempotent:true,timeoutMs:200,
      async execute(){if (++count===1) throw new AuditError(code,'test');return {ok:true};}});
    assert.equal((await registry.dispatch('read',{})).error_code,code);
    assert.equal((await registry.dispatch('read',{})).ok,true);
    await registry.dispatch('read',{});
    assert.equal(count,2);
    registry.interrupt();
    registry.resume();
    await registry.dispatch('read',{});
    assert.equal(count,3);
  }
});
