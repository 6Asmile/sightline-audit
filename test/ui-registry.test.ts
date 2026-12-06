import assert from 'node:assert/strict';
import { test } from 'node:test';

test('workbench registries cover review actions, recovery, deletion and paged work', async () => {
  Object.assign(globalThis,{location:{pathname:'/'}, matchMedia:()=>({matches:false})});
  try {
    const ui = (name:string) => import(new URL('../web/'+name+'.js',import.meta.url).href);
    const [{verdictRegistry,auditPresentation,displayVerdict,feedbackActionRegistry,coreAuditReason,auditSummary,auditNextAction,auditFeedbackEvidence,positionEvidenceLabels},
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
    assert.equal(coreAuditReason('R053适用。两个型号相同；但包装编号与证明的编号不匹配。','reject'),'包装编号与证明的编号不匹配。');
    assert.equal(coreAuditReason('外包装显示蓝色。附签被遮挡，无法判断连接方式。','ambiguous'),'附签被遮挡，无法判断连接方式。');
    assert.equal(auditSummary({label:'ambiguous',reason_code:'unresolved_same_level_conflict',evidence:[
      {rule_quote:'本条要求所有练习盒正面展示空心圆；'},
      {rule_quote:'本条另规定蓝色练习盒正面不得出现空心圆。'},
      {rule_quote:'本条要求所有练习盒正面展示空心圆；'},
      {rule_quote:'两项为同级要求，未指定例外或优先级。'},
    ]}),'「所有练习盒正面展示空心圆」与「蓝色练习盒正面不得出现空心圆」两条同级要求相互冲突，需人工裁定按哪条执行。');
    assert.equal(auditNextAction({label:'ambiguous',reason_code:'unresolved_same_level_conflict'}),'feedback');
    assert.equal(auditNextAction({label:'ambiguous',reason:'包装其他面未拍到。'}),'supplier');
    assert.match(auditSummary({label:'ambiguous', reason:'商品背面与其他表面未展示，无法确认本体序列号。'}),
      /商品背面.*补拍.*序列号/u);
    assert.match(auditSummary({label:'ambiguous', reason:'规则要求包装有“内含物”清单。现有照片无法确认包装其余部分是否有清单。'}),
      /包装其他面.*补拍.*内含物/u);
    const evidence=[
      ['a','材料编号 QLAB-123'],['a','联系方 甲方'],['b','材料编号 QLAB-123'],['b','联系方 乙方'],
      ['a','未见作废标记'],['b','未见作废标记'],
    ].map(([material_id,fact])=>({material_id,fact,page_index:1}));
    assert.deepEqual(auditFeedbackEvidence(evidence,[4,3]),[
      {number:2,text:'文件状态：未见作废或失效标记'},{number:6,text:'联系方：乙方'},
    ]);
    const {ruleSource, ruleActions, ruleQuoteKey} = await ui('audit-source');
    const primary='包装正面须有“内含物”清单；';
    const opposing='蓝色版本正面不得出现“内含物”清单。';
    const explanation='两项为同级要求，未指定优先级。';
    const source=ruleSource(primary+opposing+explanation,[primary,opposing,explanation,'未见于原文']);
    assert.equal(source.entries.get(ruleQuoteKey(primary)).reference,'原文第 1 句');
    assert.equal(source.entries.get(ruleQuoteKey(opposing)).reference,'原文第 2 句');
    assert.equal(source.entries.get(ruleQuoteKey(explanation)).note,'priority');
    assert.equal(source.entries.get('未见于原文').reference,'');
    assert.equal(ruleSource(primary+primary,[primary]).entries.get(ruleQuoteKey(primary)).reference,'');
    assert.deepEqual(ruleActions(opposing).map(({kind,value}:{kind:string;value:string})=>[kind,value]),[['prohibit','不得出现“内含物”清单']]);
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
