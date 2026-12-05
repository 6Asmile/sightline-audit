import assert from 'node:assert/strict';
import { test } from 'node:test';

test('workbench registries cover review actions, recovery, deletion and paged work', async () => {
  Object.assign(globalThis,{location:{pathname:'/'}, matchMedia:()=>({matches:false})});
  try {
    const ui = (name:string) => import(new URL('../web/'+name+'.js',import.meta.url).href);
    const [{verdictRegistry,feedbackActionRegistry},{errorRecoveryRegistry},{dissolveRegistry},{paginationRegistry,pageWindow}] =
      await Promise.all(['audit-result','error-recovery','dissolve','pagination'].map(ui));
    assert.deepEqual([...verdictRegistry.keys()],['pass','reject','ambiguous']);
    assert.deepEqual([...feedbackActionRegistry.keys()],['verdict','evidence','rule']);
    assert.deepEqual([...errorRecoveryRegistry.keys()],['import','build','plugin']);
    assert.deepEqual([...dissolveRegistry.keys()],['session','template','pending','draft','candidate','verification','build','employee','provider']);
    assert.equal(paginationRegistry.get('history-data').adapter,'remote');
    assert.equal(paginationRegistry.get('comparison-results').adapter,'remote');
    for (const id of ['employee-task-list','employee-import-pending','employee-batch-results','supplier-list',
      'benchmark-result-rows','build-ledger-rows','build-impact-rows']) assert.equal(paginationRegistry.get(id).adapter,'local');
    const rows = Array.from({length:164},(_,index)=>index+1);
    assert.deepEqual(pageWindow(rows,9,20),{items:[161,162,163,164],total:164,page:9,pageSize:20});
    assert.deepEqual(pageWindow(rows,9,50),{items:rows.slice(150),total:164,page:4,pageSize:50});
    assert.deepEqual(pageWindow([],99,20),{items:[],total:0,page:1,pageSize:20});
  } finally {
    Reflect.deleteProperty(globalThis,'location');
    Reflect.deleteProperty(globalThis,'matchMedia');
  }
});
