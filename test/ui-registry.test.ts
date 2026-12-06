import assert from 'node:assert/strict';
import { test } from 'node:test';

test('workbench registries cover review actions, recovery, deletion and paged work', async () => {
  Object.assign(globalThis,{location:{pathname:'/'}, matchMedia:()=>({matches:false})});
  try {
    const ui = (name:string) => import(new URL('../web/'+name+'.js',import.meta.url).href);
    const [{verdictRegistry,auditPresentation,displayVerdict,feedbackActionRegistry,coreAuditReason,positionEvidenceLabels},
      {errorRecoveryRegistry},{dissolveRegistry},{paginationRegistry,pageWindow},{readableRuleReferences}] =
      await Promise.all(['audit-result','error-recovery','dissolve','pagination','states'].map(ui));
    assert.deepEqual([...verdictRegistry.keys()],['pass','reject','ambiguous']);
    const outsideScope={label:'pass',applicability:'not_applicable'};
    assert.equal(auditPresentation.get(displayVerdict(outsideScope)).title,'无需核验');
    assert.equal(outsideScope.label,'pass');
    assert.equal(displayVerdict({label:'pass',applicability:'applicable'}),'pass');
    assert.equal(readableRuleReferences('category=“台扇”，其他类别不适用（label=pass，applicability=not_applicable）。',{verdicts:true}),
      '商品类别为“台扇”，其他类别不适用。');
    assert.deepEqual([...feedbackActionRegistry.keys()],['verdict','evidence','rule']);
    assert.deepEqual([...errorRecoveryRegistry.keys()],['import','build','plugin']);
    assert.deepEqual([...dissolveRegistry.keys()],['session','template','pending','draft','candidate','verification','build','employee','provider']);
    assert.equal(paginationRegistry.get('history-data').adapter,'remote');
    assert.equal(paginationRegistry.get('comparison-results').adapter,'remote');
    for (const id of ['employee-task-list','employee-import-pending','employee-batch-results','supplier-list',
      'benchmark-result-rows','build-ledger-rows','build-impact-rows','plugin-quality-rows','plugin-evidence-rows']) assert.equal(paginationRegistry.get(id).adapter,'local');
    assert.equal(coreAuditReason('规则适用。外包装缺少编号。应补拍原图。'),'外包装缺少编号。');
    assert.equal(coreAuditReason('本规则适用。90毫米达到80毫米门槛，标签须印贴于外包装。标签在外包装外。'),'90毫米达到80毫米门槛，标签须印贴于外包装。');
    assert.equal(coreAuditReason('本规则适用。'),'本规则适用。');
    const labels=positionEvidenceLabels([
      {index:0,bbox:[0,.01,.24,.08]}, {index:1,bbox:[0,.01,.24,.08]}, {index:2,bbox:[.9,.6,.98,.8]},
    ],300,200);
    assert.equal(labels[0].y,2);
    assert.ok(labels[2].y+labels[2].h < .6*200);
    assert.ok(labels.every(({x,y,w,h}:{x:number;y:number;w:number;h:number})=>x>=0 && y>=0 && x+w<=300 && y+h<=200));
    assert.ok(labels[0].x+labels[0].w<=labels[1].x || labels[1].x+labels[1].w<=labels[0].x ||
      labels[0].y+labels[0].h<=labels[1].y || labels[1].y+labels[1].h<=labels[0].y);
    const rows = Array.from({length:164},(_,index)=>index+1);
    assert.deepEqual(pageWindow(rows,9,20),{items:[161,162,163,164],total:164,page:9,pageSize:20});
    assert.deepEqual(pageWindow(rows,9,50),{items:rows.slice(150),total:164,page:4,pageSize:50});
    assert.deepEqual(pageWindow([],99,20),{items:[],total:0,page:1,pageSize:20});
  } finally {
    Reflect.deleteProperty(globalThis,'location');
    Reflect.deleteProperty(globalThis,'matchMedia');
  }
});
