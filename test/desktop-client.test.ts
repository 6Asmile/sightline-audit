import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const moduleUrl=new URL('../desktop/connection.mjs',import.meta.url).href;

test('desktop accepts HTTPS and loopback HTTP, normalizes URLs and validates workbench identity',async t=>{
  const { serverUrl, probeServer }=await import(moduleUrl);
  assert.equal(serverUrl(' https://ops.example.com/ '),'https://ops.example.com');
  assert.equal(serverUrl('http://localhost:8792'),'http://localhost:8792');
  for(const invalid of ['javascript:alert(1)','https://admin:pass@example.com','http://ops.example.com','file:///local','https://ops.example.com/search?q=x','https://ops.example.com/#route']) {
    assert.throws(()=>serverUrl(invalid));
  }
  let status='workbench';
  const server=createServer((request,response)=>{
    assert.equal(request.url,'/api/auth/status');
    if(status==='redirect') response.writeHead(302,{Location:'/moved'}).end();
    else response.writeHead(200,{'Content-Type':'application/json'}).end(status==='workbench'?'{"user":null}':'{"ok":true}');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const address=server.address();
  assert.ok(address && typeof address!=='string');
  const url='http://127.0.0.1:'+address.port;
  assert.equal(await probeServer(url),url);
  status='unrelated';
  await assert.rejects(probeServer(url),/审核服务/);
  status='redirect';
  await assert.rejects(probeServer(url),/审核服务/);
});

test('desktop persists only the local server setting and can reset it',async t=>{
  const { readConnection, writeConnection, resetConnection, resolveConnection }=await import(moduleUrl);
  const data=await mkdtemp(join(tmpdir(),'o2-desktop-'));
  t.after(()=>rm(data,{recursive:true,force:true}));
  assert.equal(await readConnection(data),null);
  await writeConnection(data,'https://ops.example.com/');
  assert.deepEqual(JSON.parse(await readFile(join(data,'client-config.json'),'utf8')),{serverUrl:'https://ops.example.com'});
  assert.equal(await readConnection(data),'https://ops.example.com');
  assert.equal(await resolveConnection(data,'https://cli.example.com','https://env.example.com'),'https://cli.example.com');
  assert.equal(await resolveConnection(data,undefined,'https://env.example.com'),'https://env.example.com');
  assert.equal(await resolveConnection(data),'https://ops.example.com');
  await resetConnection(data);
  assert.equal(await readConnection(data),null);
});
