import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const unavailable = '暂时连不上审核服务，请核对地址和网络。';
const wrongServer = '该地址没有提供可用的审核服务。';
export const localServers = [
  { url:'http://127.0.0.1:8792', name:'本机' },
  { url:'http://localhost:8792', name:'本机（localhost）' },
];

export function serverUrl(input) {
  if (typeof input!=='string' || !input.trim() || input.length>2048) throw new Error('请输入审核服务器地址。');
  const value = input.trim();
  const parts = /^(https?):\/\/([^/@?#\\\s]+)\/?$/i.exec(value);
  const url = URL.canParse(value) && new URL(value);
  const loopback = parts && /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(parts[2]);
  if (!parts || !url || (url.protocol!=='https:' && !loopback))
    throw new Error('请填写 HTTPS 服务器的根地址。本机可使用 http://127.0.0.1 或 http://localhost。');
  return url.origin;
}

export async function probeServer(input, timeout = 1200) {
  const url = serverUrl(input);
  const started = performance.now();
  let response;
  try {
    response = await fetch(url+'/api/auth/status', { redirect:'manual', signal:AbortSignal.timeout(timeout),
      headers:{ accept:'application/json' } });
  } catch { throw new Error(unavailable); }
  const latencyMs = Math.round(performance.now()-started);
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    await response.body?.cancel();
    throw new Error(wrongServer);
  }
  let status;
  try { status = await response.json(); }
  catch { throw new Error(wrongServer); }
  if (!status || typeof status!=='object' || !Object.hasOwn(status,'user'))
    throw new Error(wrongServer);
  return { url, latencyMs };
}

export async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path,'utf8')); }
  catch (error) { if (error.code==='ENOENT') return fallback; throw error; }
}

export async function writeJson(data, file, value) {
  await mkdir(data,{recursive:true,mode:0o700});
  const temp = join(data,file+'-'+randomUUID()+'.tmp');
  try {
    await writeFile(temp,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
    await rename(temp,join(data,file));
  } finally { await rm(temp,{force:true}); }
}

const configFile = 'client-config.json';

function serverEntry(raw) {
  return { url:serverUrl(typeof raw==='string' ? raw : raw.url),
    name:typeof raw.name==='string' ? raw.name.trim().slice(0,60) : '',
    lastConnectedAt:typeof raw.lastConnectedAt==='string' ? raw.lastConnectedAt : '' };
}

export async function readConnection(data) {
  const config = await readJson(join(data,configFile),{});
  const active = config.active || config.serverUrl;
  const servers = (config.servers ?? []).map(serverEntry);
  const url = active ? serverUrl(active) : '';
  if (url && !servers.some(item=>item.url===url)) servers.unshift(serverEntry(url));
  return { active:url, servers };
}

export function recordConnection(config, input, now = new Date()) {
  const item = serverEntry(input);
  const previous = config.servers.find(server=>server.url===item.url);
  const lastConnectedAt = now.toISOString();
  return { active:item.url, servers:[
    { url:item.url, name:item.name || previous?.name || new URL(item.url).host, lastConnectedAt },
    ...config.servers.filter(server=>server.url!==item.url),
  ] };
}

export function removeConnection(config, input) {
  const url = serverUrl(input);
  return { active:config.active===url ? '' : config.active, servers:config.servers.filter(item=>item.url!==url) };
}

export function writeConnection(data, config) {
  return writeJson(data,configFile,config);
}

export async function discoverConnection({ config, cli, env, defaults, local = localServers, probe = probeServer, onProgress = () => {}, connect }) {
  const saved = new Map(config.servers.map(item=>[item.url,item]));
  const tiers = [[cli], [env], [config.active], [defaults.defaultServer, ...defaults.presets],
    config.servers, local];
  const seen = new Set();
  for (const tier of tiers) {
    const entries = [];
    for (const candidate of tier.filter(Boolean)) {
      let item;
      try { item = serverEntry(candidate); }
      catch (error) { onProgress({ url:String(candidate.url ?? candidate), state:'offline', message:error.message }); continue; }
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      if (!item.name) item.name = saved.get(item.url)?.name || new URL(item.url).host;
      entries.push(item);
    }
    const results = await Promise.all(entries.map(async item=>{
      onProgress({ ...item, state:'checking' });
      try {
        const result = { ...item, ...await probe(item.url) };
        onProgress({ ...result, state:'online' });
        return result;
      } catch (error) {
        onProgress({ ...item, state:'offline', message:error.message });
        return null;
      }
    }));
    for (const result of results) {
      if (result && (!connect || await connect(result))) return result;
    }
  }
  return null;
}
