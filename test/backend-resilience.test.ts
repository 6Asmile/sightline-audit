import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect, createServer as createTcpServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { ChatStore } from '../src/chat-store.ts';
import { config } from '../src/config.ts';
import { ModelSlots } from '../src/model-slots.ts';
import { pgTransaction } from '../src/postgres.ts';
import { PgRuns } from '../src/store.ts';
import { Telemetry } from '../src/telemetry.ts';
import { startWorkbench, workbenchErrorStatus } from '../src/workbench.ts';
import { authPayload, testCaptcha } from './auth-fixture.ts';

test('a failed rollback preserves the original error and discards the connection', async () => {
  const original = new Error('transaction failed');
  const released: boolean[] = [];
  const queries: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      queries.push(sql);
      if (sql === 'ROLLBACK') throw new Error('connection is already closed');
    },
    release(broken: boolean) { released.push(broken); },
  });
  const pool = { connect: async () => client } as unknown as Pool;
  await assert.rejects(pgTransaction(pool, async () => { throw original; }), error => error === original);
  assert.deepEqual(queries,['BEGIN','ROLLBACK']);
  assert.deepEqual(released,[true]);
  assert.equal(client.listenerCount('error'),0);
});

test('telemetry flush stays bounded and persists logs in batches after the database responds', async () => {
  const root = await mkdtemp(join(tmpdir(),'o2-log-batches-'));
  const blocker = Promise.withResolvers<void>();
  const writes: {level:string}[][] = [];
  const telemetry = new Telemetry(root,()=>undefined);
  telemetry.attach({
    async writeTelemetry(_workspace:string, events:{level:string}[]) {
      writes.push(events);
      await blocker.promise;
    },
  } as unknown as PgRuns);
  try {
    for (let i=0;i<2200;i++) telemetry.record({level:i===50 ? 'warn' : 'info',action:'test',message:String(i)});
    await telemetry.flush();
    assert.equal(writes.length,1);
    blocker.resolve();
    await telemetry.flush();
    assert.ok(writes.every(events=>events.length<=50));
    assert.ok(writes.flat().length<=2050);
    assert.ok(writes.flat().some(event=>event.level==='warn'));
  } finally {
    blocker.resolve();
    await telemetry.flush();
    await rm(root,{recursive:true,force:true});
  }
});

test('model slots stay checked out until the body ends and cancel queued requests', async () => {
  const arrived: string[] = [];
  const finish = Promise.withResolvers<void>();
  const gateway = createServer(async (req,res)=>{
    arrived.push(req.url!);
    res.writeHead(200).flushHeaders();
    if (req.url==='/slow') await finish.promise;
    res.end('done');
  });
  gateway.listen(0,'127.0.0.1');
  await once(gateway,'listening');
  const address=gateway.address();
  assert.ok(address && typeof address!=='string');
  const url='http://127.0.0.1:'+address.port;
  const slots = new ModelSlots(1);
  try {
    const first = await slots.fetch(url+'/slow',{});
    const abort = new AbortController();
    const cancelled = slots.fetch(url+'/cancel',{signal:abort.signal});
    const next = slots.fetch(url+'/next',{});
    abort.abort();
    await assert.rejects(cancelled,{name:'AbortError'});
    assert.deepEqual(arrived,['/slow']);
    finish.resolve();
    assert.equal(await first.text(),'done');
    assert.equal(await (await next).text(),'done');
    assert.deepEqual(arrived,['/slow','/next']);
  } finally {
    finish.resolve();
    gateway.closeAllConnections();
    await new Promise<void>(resolve=>gateway.close(()=>resolve()));
  }
});

test('upstream model and OCR errors have distinct workbench status codes',()=>{
  for (const [code,status] of Object.entries({
    model_timeout:504, model_rate_limited:429, model_access_denied:502, model_key_missing:503, invalid_model_url:400,
    ocr_http_429:429, ocr_http_401:502, ocr_timeout:504, ocr_not_configured:503,
  })) assert.equal(workbenchErrorStatus(code),status,code);
});

const withPostgres = process.env.AUDIT_RESILIENCE_ACCEPTANCE === '1';

test('PostgreSQL telemetry limits, full trace, retention and attachment cleanup', {skip:!withPostgres}, async()=>{
  const admin = new Pool();
  const schema = 'o2_resilience_'+randomUUID().replaceAll('-','');
  await admin.query('CREATE SCHEMA '+schema);
  const options = { options:'-c search_path='+schema };
  const db = new Pool(options);
  const runs = new PgRuns(undefined,options), chat = new ChatStore(options);
  try {
    const time = Date.now();
    const trace = randomUUID();
    const events = Array.from({length:5001},(_,index)=>({id:randomUUID(),time:new Date(time-index).toISOString(),
      trace_id:trace, action:'audit.finish',state:'completed'}));
    const expired = {id:randomUUID(),time:new Date(time-31*864e5).toISOString(),trace_id:trace};
    await runs.writeTelemetry('test',[...events,expired]);
    await runs.writeTelemetry('other',[{...expired,id:randomUUID()}]);
    assert.equal((await runs.readTelemetry('test')).length,5000);
    assert.equal((await runs.readTelemetry('test',undefined,undefined,2)).length,2);
    assert.equal((await runs.readTelemetry('test',undefined,trace)).length,5002);
    await runs.pruneTelemetry('test');
    assert.equal((await runs.readTelemetry('test',undefined,trace)).length,5001);
    assert.equal((await runs.readTelemetry('other',undefined,trace)).length,1);
    let metrics=0;
    for await (const _ of runs.metricEvents('test',time-6000,['audit.finish'])) metrics++;
    assert.equal(metrics,5001);

    const owner='temporary-employee';
    const session = await chat.create(owner,'验证清理','llm','rule');
    const file = {name:'temporary.png',type:'image/png',bytes:Buffer.from('attachment fixture')};
    const [stale, active, sent] = await chat.uploadBatch(owner,session.id,[file,file,file]);
    await chat.start(owner,session.id,randomUUID(),{kind:'append',prompt:'验证附件',files:[sent.id],mode:'llm',model:'rule'},60_000);
    const saved = await chat.openSupplierCase(owner,'cleanup-fixture',{
      unit:'fixture',rule:'R001',version:'3.0',artifact:'fixture',ruleTitle:'规则',ruleText:'原文',
      material:'original',page:1,role:'packaging',issue:'blurred',note:'重拍',letter:'重拍',
    });
    const receipt = (await chat.changeSupplierCase(owner,saved.id,saved.revision,file)).receipt!;
    const [product] = await chat.uploadProductFiles(owner,randomUUID(),[file]);
    await db.query("UPDATE o2_chat_files SET expires_at=now()-interval '1 second' WHERE id=ANY($1::uuid[])",[[stale.id,sent.id,receipt.id]]);
    assert.equal(await chat.pruneUploads(),1);
    await assert.rejects(chat.file(owner,stale.id),{code:'chat_file_missing'});
    for (const item of [active,sent,receipt,product]) assert.equal((await chat.file(owner,item.id)).id,item.id);
  } finally {
    await Promise.all([runs.close(),chat.close(),db.end()]);
    await admin.query('DROP SCHEMA '+schema+' CASCADE');
    await admin.end();
  }
});

test('health, database reconnect, and keep-alive shutdown through real HTTP', {skip:!withPostgres,timeout:30_000}, async()=>{
  const root = await mkdtemp(join(tmpdir(),'o2-resilience-http-'));
  const saved = {PGHOST:process.env.PGHOST,PGPORT:process.env.PGPORT};
  const pgHost = saved.PGHOST ?? '127.0.0.1';
  const pgPort = Number(saved.PGPORT ?? 5432);
  const clientSockets = new Set<Socket>();
  let online = true;
  const relay = createTcpServer(client=>{
    if (!online) return client.destroy();
    clientSockets.add(client);
    const backend = pgHost.startsWith('/') ? connect(join(pgHost,'.s.PGSQL.'+pgPort)) : connect(pgPort,pgHost);
    client.on('error',()=>backend.destroy());
    backend.on('error',()=>client.destroy());
    client.on('close',()=>{ clientSockets.delete(client);backend.destroy(); });
    backend.on('close',()=>client.destroy());
    client.pipe(backend).pipe(client);
  });
  relay.listen(0,'127.0.0.1');
  await once(relay,'listening');
  const address=relay.address();
  assert.ok(address && typeof address!=='string');
  process.env.PGHOST='127.0.0.1';
  process.env.PGPORT=String(address.port);
  let app:Awaited<ReturnType<typeof startWorkbench>> | undefined;
  try {
    app=await startWorkbench(config({AUDIT_DATA_DIR:root}),{port:0,settingsFile:join(root,'test.env'),captchaCode:testCaptcha});
    const url=app.url;
    const account = {username:'health-reviewer',password:'isolated-fixture-password'};
    const signup = await fetch(url+'/api/auth/register',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify(await authPayload(url,'/api/auth/register',account))});
    assert.equal(signup.status,201);
    const cookie=signup.headers.getSetCookie()[0].split(';')[0];
    const get = (path:string) => fetch(url+path,{headers:{cookie}});
    const readiness = async (status:number) => {
      for (let i=0;i<40;i++) {
        const response=await get('/readyz');
        if (response.status===status) {
          assert.deepEqual(await response.json(),{ok:status===200});
          return;
        }
        await response.body?.cancel();
        await delay(100);
      }
      assert.fail('database readiness did not change to '+status);
    };
    assert.deepEqual(await (await get('/healthz')).json(),{ok:true});
    assert.equal((await fetch(url+'/healthz',{headers:{origin:'http://other.test'}})).status,403);
    await readiness(200);
    online=false;
    for (const socket of clientSockets) socket.destroy();
    await readiness(503);
    assert.equal((await get('/api/runs')).status,503);
    assert.equal((await get('/healthz')).status,200);
    online=true;
    await readiness(200);
    assert.equal((await get('/api/runs')).status,200);
    await (await get('/healthz')).arrayBuffer();
    const started=performance.now();
    app.close();
    await app.closed;
    assert.ok(performance.now()-started<3000);
  } finally {
    app?.close();
    try { await app?.closed; }
    finally {
      for (const [key,value] of Object.entries(saved)) {
        if (value===undefined) delete process.env[key];
        else process.env[key]=value;
      }
      for (const socket of clientSockets) socket.destroy();
      await new Promise<void>(resolve=>relay.close(()=>resolve()));
      await rm(root,{recursive:true,force:true});
    }
  }
});

test('model failures and client aborts return the workbench slot', {skip:!withPostgres,timeout:25_000}, async()=>{
  const root = await mkdtemp(join(tmpdir(),'o2-model-errors-'));
  let outcome: number | 'stall' = 401;
  let modelReached = Promise.withResolvers<void>();
  const gateway = createServer(async (req,res)=>{
    for await (const _ of req) { /* drain the test prompt */ }
    modelReached.resolve();
    if (outcome==='stall') return;
    if (outcome!==200) {
      res.writeHead(outcome,{'content-type':'application/json'});
      res.end(JSON.stringify({error:{message:'fixture return '+outcome}}));
      return;
    }
    res.writeHead(200,{'content-type':'text/event-stream'});
    const message = {id:'fixture',object:'chat.completion.chunk',created:1,model:'fixture-model',
      choices:[{index:0,delta:{role:'assistant',content:'verified'},finish_reason:'stop'}]};
    res.end('data: '+JSON.stringify(message)+'\n\ndata: [DONE]\n\n');
  });
  gateway.listen(0,'127.0.0.1');
  await once(gateway,'listening');
  const address = gateway.address();
  assert.ok(address && typeof address!=='string');
  let app:Awaited<ReturnType<typeof startWorkbench>> | undefined;
  try {
    const cfg = config({AUDIT_DATA_DIR:root,AUDIT_MODEL_CONCURRENCY:'1',AUDIT_RULE_MODEL:'fixture-model',
      OPENAI_BASE_URL:'http://127.0.0.1:'+address.port+'/v1',OPENAI_API_KEY:'local-test-key'});
    cfg.modelTimeout=750;
    app=await startWorkbench(cfg,{port:0,settingsFile:join(root,'fixture.env'),captchaCode:testCaptcha});
    const url=app.url;
    const signup=await fetch(url+'/api/auth/register',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify(await authPayload(url,'/api/auth/register',{username:'model-check',password:'isolated-fixture-password'}))});
    assert.equal(signup.status,201);
    const cookie=signup.headers.getSetCookie()[0].split(';')[0];
    const run = (signal?:AbortSignal) => fetch(url+'/api/analyze',{method:'POST',headers:{cookie,'content-type':'application/json'},
      body:JSON.stringify({prompt:'验证模型接口'}),signal});
    for (const [mode,status,code] of [[401,502,'model_access_denied'],[429,429,'model_rate_limited'],['stall',504,'model_timeout']] as const) {
      outcome=mode;
      const response=await run();
      const body=await response.json();
      assert.equal(response.status,status,JSON.stringify(body));
      assert.equal(body.code,code);
    }
    const controller=new AbortController();
    modelReached=Promise.withResolvers<void>();
    const cancelled=run(controller.signal);
    await modelReached.promise;
    controller.abort();
    await assert.rejects(cancelled,{name:'AbortError'});
    outcome=200;
    for (let i=0;i<20;i++) {
      const next=await run();
      const body=await next.json();
      if (next.ok) {
        assert.equal(body.text,'verified');
        return;
      }
      assert.equal(body.code,'busy');
      await delay(50);
    }
    assert.fail('the aborted run retained its concurrency slot');
  } finally {
    app?.close();
    try { await app?.closed; }
    finally {
      gateway.closeAllConnections();
      await new Promise<void>(resolve=>gateway.close(()=>resolve()));
      await rm(root,{recursive:true,force:true});
    }
  }
});
