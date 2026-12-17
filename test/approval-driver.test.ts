import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {approvalDriver,supplementReady} from '../scripts/approval-driver.ts';

for(const allow of [true,false])test('approval mailbox | scoped single decision '+allow,async()=>{
  const rows:{binding:string;state:string;elapsed?:number}[]=[],sent:unknown[]=[];
  let time=4;
  const ctx={owner:randomUUID(),session:randomUUID(),turn:randomUUID(),revision:'1'};
  const a={id:randomUUID(),tool:randomUUID(),detail:randomUUID()};
  const d=approvalDriver(p=>rows.push(p),()=>time);
  const send=async(body:unknown)=>{sent.push(body)};
  for(let n=0;n<10;n++) assert.equal(await d.poll(ctx,[a],()=>undefined,send),true);
  assert.equal(rows.length,1);
  time+=640;
  ctx.revision='2';
  await d.poll(ctx,[a],()=>({binding:rows[0].binding,allow:true}),send);
  assert.equal(sent.length,0);
  assert.equal(rows[2].state,'expired');
  assert.equal(rows[2].elapsed,640);
  await Promise.all([1,2].map(()=>d.poll(ctx,[a],binding=>({binding,allow}),send)));
  assert.deepEqual(sent,[{id:a.id,allow}]);
  assert.equal(rows.at(-1)?.state,allow?'approved':'rejected');
});
test('approval mailbox | ambiguous transport never silently resends',async()=>{
  const d=approvalDriver(()=>{}),ctx={owner:'a',session:'b',turn:'c',revision:'d'};
  const run=()=>d.poll(ctx,[{id:'e',tool:'f',detail:'g'}],binding=>({binding,allow:true}),async()=>{throw Error('offline')});
  await assert.rejects(run(),/offline/);
  assert.equal(await run(),false);
});
test('supplement requires both draft events and no registration',()=>{
  for(const sent of [true,false])for(const ok of [true,false])for(const written of [true,false])
    assert.equal(supplementReady(sent,[{kind:'audit_draft',ok}],written),sent&&ok&&!written);
});
