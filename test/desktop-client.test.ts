import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const connection=new URL('../desktop/connection.mjs',import.meta.url).href;
const states=new URL('../desktop/window-state.mjs',import.meta.url).href;
const particles=new URL('../web/dissolve.js',import.meta.url);

test('desktop normalizes root addresses and probes workbench identity and latency',async t=>{
  const { serverUrl, probeServer }=await import(connection);
  assert.equal(serverUrl(' https://ops.example.com/ '),'https://ops.example.com');
  assert.equal(serverUrl('http://localhost:8792'),'http://localhost:8792');
  for (const invalid of ['javascript:alert(1)','https://admin:pass@example.com','http://ops.example.com','file:///local',
    'https://ops.example.com/search?q=x','https://ops.example.com/#route','https://ops.example.com/?','http://127.1',
    'https://ops.example.com/foo/..','https://@ops.example.com']) assert.throws(()=>serverUrl(invalid));
  let status='workbench';
  const server=createServer((request,response)=>{
    assert.equal(request.url,'/api/auth/status');
    if (status==='hang') return;
    if (status==='redirect') response.writeHead(302,{Location:'/moved'}).end();
    else response.writeHead(200,{'Content-Type':'application/json'}).end(status==='workbench'?'{"user":null}':'{"ok":true}');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections(); server.close();});
  const address=server.address();
  assert.ok(address && typeof address!=='string');
  const url='http://127.0.0.1:'+address.port;
  const result=await probeServer(url);
  assert.equal(result.url,url);
  assert.ok(Number.isInteger(result.latencyMs) && result.latencyMs>=0);
  status='unrelated';
  await assert.rejects(probeServer(url),/审核服务/);
  status='redirect';
  await assert.rejects(probeServer(url),/审核服务/);
  status='hang';
  await assert.rejects(probeServer(url,60),/连不上/);
});

test('desktop migrates the legacy server, writes history, and clears only the removed active entry',async t=>{
  const { readConnection, writeConnection, recordConnection, removeConnection }=await import(connection);
  const data=await mkdtemp(join(tmpdir(),'o2-desktop-'));
  t.after(()=>rm(data,{recursive:true,force:true}));
  assert.deepEqual(await readConnection(data),{active:'',servers:[]});
  await writeFile(join(data,'client-config.json'),'{"serverUrl":"https://ops.example.com/"}');
  const legacy=await readConnection(data);
  assert.deepEqual(legacy,{active:'https://ops.example.com',servers:[{url:'https://ops.example.com',name:'',lastConnectedAt:''}]});
  const date=new Date('2026-12-01T00:00:00Z');
  const saved=recordConnection(legacy,{url:'https://team.example.com/',name:' 团队工作台 '},date);
  await writeConnection(data,saved);
  assert.deepEqual(await readConnection(data),saved);
  assert.deepEqual(saved.servers[0],{url:'https://team.example.com',name:'团队工作台',lastConnectedAt:date.toISOString()});
  const updated=recordConnection(saved,'https://team.example.com',date);
  assert.equal(updated.servers.length,2);
  assert.equal(updated.servers[0].name,'团队工作台');
  assert.equal(removeConnection(saved,'https://ops.example.com').active,saved.active);
  await writeConnection(data,removeConnection(saved,saved.active));
  assert.deepEqual(await readConnection(data),{active:'',servers:legacy.servers});
});

test('desktop tries the discovery tiers in order and probes peers concurrently',async ()=>{
  const { discoverConnection }=await import(connection);
  const url=(name:string)=>'https://'+name+'.example.com';
  const config={active:url('last'),servers:[{url:url('last')},{url:url('history')}]};
  const defaults={defaultServer:url('default'),presets:[{url:url('preset')},{url:url('preset2')}]};
  const calls:string[]=[];
  const statuses:string[]=[];
  const input={config,defaults,cli:url('cli'),env:url('env'),onProgress:(row:{ state:string })=>statuses.push(row.state)};
  const first=await discoverConnection({...input,probe:async (address:string)=>{calls.push(address); return {url:address,latencyMs:1};}});
  assert.equal(first.url,url('cli'));
  assert.deepEqual(calls.splice(0),[url('cli')]);
  const fallback=await discoverConnection({...input,probe:async (address:string)=>{
    calls.push(address);
    if (address===url('preset')) {
      await Promise.resolve();
      assert.ok(calls.includes(url('preset2')));
      return {url:address,latencyMs:20};
    }
    if (address===url('preset2') || address===url('history')) return {url:address,latencyMs:2};
    throw new Error('offline');
  },connect:async (row:{ url:string })=>row.url===url('history')});
  assert.equal(fallback.url,url('history'));
  assert.deepEqual(calls.splice(0),['cli','env','last','default','preset','preset2','history'].map(url));
  assert.ok(statuses.includes('offline') && statuses.includes('online') && statuses.includes('checking'));
  const local=await discoverConnection({config:{active:'',servers:[]},defaults:{defaultServer:'',presets:[]},
    probe:async (address:string)=>{
      calls.push(address);
      await Promise.resolve();
      assert.equal(calls.length,2);
      return {url:address,latencyMs:5};
    }});
  assert.equal(local.url,'http://127.0.0.1:8792');
  assert.deepEqual(calls,['http://127.0.0.1:8792','http://localhost:8792']);
});

test('desktop clamps saved coordinates to a visible display and discards offscreen windows',async ()=>{
  const { restoreWindow }=await import(states);
  const displays=[{x:-1200,y:0,width:1200,height:800},{x:0,y:0,width:1600,height:980}];
  assert.deepEqual(restoreWindow({x:-1300,y:55,width:1300,height:850,maximized:true},displays),
    {x:-1200,y:0,width:1200,height:800,maximized:true});
  assert.deepEqual(restoreWindow({x:7800,y:55,width:900,height:670,maximized:true},displays),
    {width:1260,height:850,maximized:false});
  assert.deepEqual(restoreWindow({x:1400,y:55,width:820,height:670},displays),
    {x:780,y:55,width:820,height:670,maximized:false});
});

test('dissolve has matching desktop and web code and respects particle and reduced-motion bounds',async ()=>{
  const { particleSize,makeParticle,particleFrame,dissolveElement }=await import(particles.href);
  const desktop=new URL('../desktop/dissolve.js',import.meta.url);
  assert.equal(await readFile(particles,'utf8'),await readFile(desktop,'utf8'));
  assert.equal(particleSize(200,100),2);
  assert.equal(particleSize(1920,1080),14);
  const first=makeParticle(0,500,()=>0);
  const last=makeParticle(500,500,()=>1);
  assert.deepEqual(first,{delay:0,life:1100,vx:12,vy:-12,ax:35,ay:-38,phase:0});
  assert.deepEqual(last,{delay:700,life:1400,vx:38,vy:8,ax:85,ay:-12,phase:2*Math.PI});
  assert.deepEqual(particleFrame(last,520),{dx:0,dy:0,scale:1,alpha:1});
  const half=particleFrame(last,1400);
  assert.equal(half.scale,.675);
  assert.equal(half.alpha,1-Math.pow(.5,1.6));
  assert.ok(half.dx>0 && half.dy<0);
  assert.equal(particleFrame(last,2100),null);
  let removed=0;
  const el={isConnected:true,getBoundingClientRect:()=>({width:300,height:40}),remove:()=>removed++};
  await dissolveElement(el,{reducedMotion:true});
  assert.equal(removed,1);
});

test('config parses AUDIT_WEB_HOST and validates AUDIT_PUBLIC_ORIGINS for remote desktop access',async ()=>{
  const { config } = await import('../src/config.ts');
  const local = config({});
  assert.equal(local.webHost,'127.0.0.1');
  assert.deepEqual(local.webOrigins,[]);
  const remote = config({ AUDIT_WEB_HOST:'0.0.0.0', AUDIT_PUBLIC_ORIGINS:'https://audit.example.com/, http://localhost:8792' });
  assert.equal(remote.webHost,'0.0.0.0');
  assert.deepEqual(remote.webOrigins,['https://audit.example.com','http://localhost:8792']);
  assert.throws(()=>config({ AUDIT_PUBLIC_ORIGINS:'http://audit.example.com' }));
  assert.throws(()=>config({ AUDIT_WEB_HOST:'127.0.0.1 bad' }));
});
