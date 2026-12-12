import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sha256} from '../src/protocol.ts';
import {searchRules} from '../src/rule-directory.ts';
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
