import { paintIcon } from './shell.icons.js';

for (const host of document.querySelectorAll('[data-shell-icon]')) paintIcon(host, host.dataset.shellIcon);
import { dissolveElement } from './dissolve.js';

const $ = id=>document.getElementById(id);
const client = window.o2Shell;
const commands = [
  ['chat','新建 Agent 会话','会话 对话 聊天 助手'],
  ['audit','商品审核','商品清单 审单'],
  ['history','审核记录','历史 台账'],
  ['supplier','补证中心','供应商 补拍 回件'],
  ['admin','管理后台','管理员 运营'],
  ['connections','切换服务器','连接 环境 节点'],
  ['reload','重载页面','刷新'],
];
const buttons = new Map();
const retiring = new Set();
let state;
let open = '';
let opener;
let toastTimer, toastMotion;
let cursor = 0;
let matching = [];
let openedFallback = false;
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const latency = value=>Number.isInteger(value) ? value+' ms' : '';
const errorText = error=>error.message.replace(/^Error invoking remote method '[^']+': Error: /,'');
const statusText = { online:'已连接', offline:'未连接', checking:'正在探测', unknown:'未探测' };

function toast(message) {
  const el = $('toast');
  if (open) $(open).append(el);
  else document.body.append(el);
  clearTimeout(toastTimer);
  toastMotion?.cancel();
  el.textContent = message;
  el.hidden = false;
  if (!motion.matches) toastMotion = el.animate([{ opacity:0, transform:'translateY(4px)' },{ opacity:1, transform:'none' }],{duration:200,easing:'ease-out'});
  toastTimer = setTimeout(()=>{
    if (motion.matches) { el.hidden = true; return; }
    toastMotion = el.animate([{ opacity:1 },{ opacity:0 }],180);
    toastMotion.onfinish = ()=>{ el.hidden = true; };
  },2500);
}

async function request(work) {
  try { await work(); }
  catch (error) { toast(errorText(error)); }
}

function setOverlay(next) {
  if (open===next) return;
  if (!open && next) opener = document.activeElement;
  if (open) $(open).close();
  open = next;
  if (next) {
    $(next).showModal();
    if (next==='commands') {
      $('command-query').value = '';
      filterCommands();
      $('command-query').focus();
    } else $('server-url').focus();
  } else {
    opener?.focus();
    opener = null;
    if (!state?.connected) $('landing-settings').focus();
  }
  void request(()=>client.overlay(next));
}

function paint(next) {
  state = next;
  const { connected, starting, message, theme, platform } = next;
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.platform = platform;
  const shortcut = platform==='darwin' ? 'Command K' : 'Ctrl K';
  for (const node of document.querySelectorAll('.shortcut')) node.textContent = shortcut;
  const phase = starting ? 'checking' : connected?.state || 'offline';
  const suffix = connected?.latencyMs;
  $('environment').dataset.state = $('status-label').parentElement.dataset.state = phase;
  $('environment-name').textContent = connected?.name || (starting ? '正在连接' : '选择服务器');
  $('environment').title = connected?.url || '切换服务器';
  $('environment-time').textContent = latency(suffix);
  $('status-label').textContent = statusText[phase];
  $('status-address').textContent = connected?.url || '';
  $('status-time').textContent = latency(suffix);
  $('reload').disabled = !connected;
  $('reconnect').disabled = starting;
  paintIcon($('theme-icon'),theme==='dark' ? 'sun' : 'moon');
  const appearance = theme==='dark' ? '切换浅色' : '切换深色';
  $('theme-toggle').title = appearance;
  $('theme-toggle').setAttribute('aria-label',appearance);
  $('landing').hidden = Boolean(connected && !open);
  $('landing-title').textContent = starting ? '正在连接 Agent' : '连接审核 Agent';
  $('landing-message').textContent = connected?.url || message;
  $('landing-settings').hidden = Boolean(starting || connected);
  $('connection-message').textContent = connected ? '' : message;
  renderServers(next);
  if (!starting && !connected && !openedFallback) {
    openedFallback = true;
    setOverlay('connections');
  }
  if (open==='commands') updateCommands();
}

function serverRow(url) {
  const row = document.createElement('li');
  row.className = 'server-row';
  row.innerHTML = '<div><div class="server-row-name"><span class="dot" aria-hidden="true"></span><span></span></div><p class="server-row-address"></p><p class="server-row-status numbers"></p></div><div class="server-row-actions"><button class="button" type="button">连接</button><button class="dismiss" type="button" title="移除服务器">×</button></div>';
  const [connect,remove] = row.querySelectorAll('button');
  connect.addEventListener('click',()=>void request(async()=>{
    connect.disabled = true;
    try { paint(await client.connect(url)); setOverlay(''); }
    finally { connect.disabled = false; }
  }));
  remove.addEventListener('click',()=>void request(async()=>{
    retiring.add(url);
    for (const control of row.querySelectorAll('button')) control.disabled = true;
    try {
      await client.remove(url);
      await dissolveElement(row);
      buttons.delete(url);
    } finally {
      retiring.delete(url);
      renderServers(state);
    }
  }));
  return row;
}

function renderServers({ servers, probes, connected }) {
  const list = $('servers');
  const byUrl = new Map(servers.map(server=>[server.url,{ ...server, saved:true }]));
  for (const probe of probes) {
    const saved = byUrl.get(probe.url);
    byUrl.set(probe.url,{ ...saved, ...probe, name:saved?.name || probe.name });
  }
  for (const [url,row] of buttons) {
    if (!byUrl.has(url) && !retiring.has(url)) { row.remove(); buttons.delete(url); }
  }
  for (const [url,info] of byUrl) {
    if (retiring.has(url)) continue;
    const existing = buttons.get(url);
    const row = existing || serverRow(url);
    if (!existing) { list.append(row); buttons.set(url,row); }
    row.dataset.state = info.state || 'unknown';
    row.querySelector('.server-row-name span:last-child').textContent = info.name || url;
    row.querySelector('.server-row-address').textContent = url;
    row.querySelector('.server-row-status').textContent = [info.state==='online' && connected?.url!==url ? '可连接' :
      statusText[row.dataset.state],latency(info.latencyMs)].filter(Boolean).join(' · ');
    row.title = info.message || url;
    const [connect,remove] = row.querySelectorAll('button');
    connect.hidden = !URL.canParse(url);
    connect.disabled = info.state==='checking' || (url===connected?.url && connected.state==='online');
    connect.textContent = url===connected?.url && connected.state==='online' ? '当前' : '连接';
    remove.hidden = !info.saved;
    remove.disabled = false;
    remove.setAttribute('aria-label','移除 '+(info.name || url));
  }
}

function filterCommands() {
  const search = $('command-query').value.trim().toLowerCase();
  matching = commands.filter(command=>command.slice(1).join(' ').toLowerCase().includes(search));
  cursor = 0;
  updateCommands();
}

function updateCommands() {
  const list = $('command-list');
  const entries = matching.map(([action,label], index)=>{
    const li = document.createElement('li');
    const button = document.createElement('button');
    const instruction = document.createElement('span');
    instruction.textContent = '↵';
    instruction.setAttribute('aria-hidden','true');
    button.append(label,instruction);
    button.disabled = action!=='connections' && !state?.connected;
    button.toggleAttribute('data-current',index===cursor && !button.disabled);
    button.addEventListener('click',()=>void invokeCommand(action));
    li.append(button);
    return li;
  });
  list.replaceChildren(...entries);
  $('command-empty').hidden = entries.length>0;
}

async function invokeCommand(action) {
  if (action==='connections') { setOverlay('connections'); return; }
  if (!state.connected) return;
  setOverlay('');
  await request(()=>client.action(action));
}

$('command-query').addEventListener('input',filterCommands);
$('commands').addEventListener('keydown',event=>{
  if (!matching.length || !['ArrowDown','ArrowUp','Enter'].includes(event.key)) return;
  if (event.key==='Enter' && event.target!==$('command-query')) return;
  event.preventDefault();
  if (event.key==='Enter') { void invokeCommand(matching[cursor][0]); return; }
  if (!state.connected) cursor = matching.findIndex(([action])=>action==='connections');
  else cursor = (cursor + (event.key==='ArrowDown' ? 1 : -1) + matching.length) % matching.length;
  if (cursor<0) cursor = 0;
  if (event.target!==$('command-query')) $('command-query').focus();
  updateCommands();
});

const form = $('server-form');
const address = $('server-url');
const fields = [...form.querySelectorAll('input,button')];
function feedback(message,error = false) {
  $('form-feedback').textContent = message;
  $('form-feedback').toggleAttribute('data-error',error);
  if (!error) { address.removeAttribute('aria-invalid'); return; }
  address.setAttribute('aria-invalid','true');
  if (!motion.matches) address.animate([
    {transform:'translateX(0)'},{transform:'translateX(-6px)'},{transform:'translateX(6px)'},
    {transform:'translateX(-4px)'},{transform:'translateX(4px)'},{transform:'translateX(0)'},
  ],{duration:350,easing:'ease-out'});
}

async function sendForm(action) {
  if (!address.value.trim()) { feedback('请输入服务器地址。',true); address.focus(); return; }
  for (const field of fields) field.disabled = true;
  feedback(action==='probe' ? '正在测试连接…' : '正在连接…');
  try {
    if (action==='probe') {
      const result = await client.probe(address.value);
      address.value = result.url;
      feedback('可以连接 · '+latency(result.latencyMs));
    } else {
      paint(await client.connect(address.value,$('server-name').value));
      form.reset();
      feedback('');
      setOverlay('');
    }
  } catch (error) { feedback(errorText(error),true); }
  finally {
    for (const field of fields) field.disabled = false;
    if (open==='connections' && address.hasAttribute('aria-invalid')) address.focus();
  }
}

form.addEventListener('submit',event=>{ event.preventDefault(); void sendForm('connect'); });
address.addEventListener('input',()=>feedback(''));
$('probe').addEventListener('click',()=>void sendForm('probe'));
for (const id of ['environment','settings','landing-settings']) $(id).addEventListener('click',()=>setOverlay('connections'));
for (const id of ['command-trigger','status-commands']) $(id).addEventListener('click',()=>setOverlay('commands'));
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('cancel',event=>{ event.preventDefault(); setOverlay(''); });
  dialog.addEventListener('click',event=>{ if (event.target===dialog || event.target.closest('[data-close]')) setOverlay(''); });
}
$('theme-toggle').addEventListener('click',()=>void request(()=>client.theme(state.theme==='dark' ? 'light' : 'dark')));
$('reload').addEventListener('click',()=>void invokeCommand('reload'));
$('reconnect').addEventListener('click',()=>void request(async()=>{ await client.reconnect(); if (!state.connected) setOverlay('connections'); }));
function toggleCommands() { setOverlay(open==='commands' ? '' : 'commands'); }
document.addEventListener('keydown',event=>{
  if (event.key.toLowerCase()!=='k' || event.repeat || event.altKey || event.shiftKey ||
      !(state?.platform==='darwin' ? event.metaKey : event.ctrlKey)) return;
  event.preventDefault();
  toggleCommands();
});
client.onState(paint);
client.onCommands(toggleCommands);
void request(async()=>paint(await client.state()));
