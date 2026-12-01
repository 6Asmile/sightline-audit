import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const configPath=data=>join(data,'client-config.json');

export function serverUrl(input) {
  if (typeof input!=='string' || !input.trim() || input.length>2048) throw new Error('请输入审核服务器地址。');
  let url;
  try { url=new URL(input.trim()); }
  catch { throw new Error('请输入完整地址，例如 https://audit.example.com。'); }
  const loopback=url.hostname==='localhost' || url.hostname==='127.0.0.1';
  if ((url.protocol!=='https:' && !(url.protocol==='http:' && loopback)) || url.username || url.password ||
      url.pathname!=='/' || url.search || url.hash) {
    throw new Error('请填写 HTTPS 服务器的根地址。本机调试可使用 http://127.0.0.1 或 http://localhost。');
  }
  return url.origin;
}

export async function probeServer(input) {
  const origin=serverUrl(input);
  let response;
  try {
    response=await fetch(origin+'/api/auth/status',{redirect:'error',signal:AbortSignal.timeout(4500),
      headers:{accept:'application/json'}});
  } catch { throw new Error('暂时连不上审核服务，请核对地址和网络。'); }
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json'))
    throw new Error('该地址没有提供可用的审核服务。');
  const status=await response.json();
  if (!status || typeof status!=='object' || !Object.hasOwn(status,'user'))
    throw new Error('该地址没有提供可用的审核服务。');
  return origin;
}

export async function readConnection(data) {
  let value;
  try { value=await readFile(configPath(data),'utf8'); }
  catch (error) { if (error.code==='ENOENT') return null; throw error; }
  return serverUrl(JSON.parse(value).serverUrl);
}

export async function writeConnection(data,input) {
  const origin=serverUrl(input);
  await mkdir(data,{recursive:true,mode:0o700});
  const temp=join(data,'client-config-'+randomUUID()+'.tmp');
  try {
    await writeFile(temp,JSON.stringify({serverUrl:origin})+'\n',{flag:'wx',mode:0o600});
    await rename(temp,configPath(data));
  } finally { await rm(temp,{force:true}); }
  return origin;
}

export function resetConnection(data) {
  return rm(configPath(data),{force:true});
}

export async function resolveConnection(data,cli,env) {
  return cli ?? env ?? await readConnection(data);
}
