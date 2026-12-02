import { app, BrowserWindow, ipcMain, Menu, Notification, screen, shell, WebContentsView } from 'electron';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { discoverConnection, probeServer, readConnection, readJson, recordConnection, removeConnection, serverUrl,
  writeConnection, writeJson } from './connection.mjs';
import { restoreWindow } from './window-state.mjs';

const title = 'SHEIN O2 审核 Agent';
app.setName('SHEIN O2');
const { values } = parseArgs({ args:process.argv.slice(app.isPackaged ? 1 : 2), strict:false, options:{
  server:{type:'string'}, local:{type:'boolean'}, input:{type:'string'}, artifacts:{type:'string'}, references:{type:'string'},
} });
const shellPage = new URL('./shell.html',import.meta.url).href;
const preload = fileURLToPath(new URL('./preload.cjs',import.meta.url));
const data = app.getPath('userData');
const stop = new AbortController();
const palette = {
  dark:{ background:'#09090B', color:'#131316', symbolColor:'#EDEDF0' },
  light:{ background:'#F9FAFB', color:'#FFFFFF', symbolColor:'#18181B' },
};
const routes = { chat:'/#chat?new=1', audit:'/#audit', history:'/#history', supplier:'/#supplier', admin:'/admin#overview' };
const platform = process.platform;
let window, view, config, defaults, monitor, placement;
let connected = null;
let theme = 'dark';
let overlay = '';
let starting = true;
let message = '';
let connecting = false;
let stateWrites = Promise.resolve();
let configWrites = Promise.resolve();
const probes = new Map();
const sessions = new WeakSet();

function external(input) {
  const url = new URL(input);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('只能打开普通网页链接。');
  return shell.openExternal(url.href);
}

function sameOrigin(url, origin) {
  return Boolean(origin && URL.canParse(url) && new URL(url).origin===origin);
}

function layout() {
  if (!view) return;
  const { width, height } = window.getContentBounds();
  view.setBounds({ x:0, y:38, width, height:Math.max(0,height-62) });
  view.setVisible(!overlay && Boolean(connected));
}

function snapshot() {
  return { connected, starting, message, theme, platform, active:config.active,
    servers:config.servers, probes:[...probes.values()] };
}

function publish() {
  if (window && !window.isDestroyed()) window.webContents.send('shell:state',snapshot());
}

function updateProbe(item,track = true) {
  if (track) probes.set(item.url,item);
  if (connected?.url===item.url && item.state!=='checking')
    connected = { ...connected, state:item.state, latencyMs:item.latencyMs };
  publish();
}

function setOverlay(next) {
  overlay = next;
  layout();
  if (next) window.webContents.focus();
  else if (view && connected) view.webContents.focus();
}

function keyboard(contents) {
  contents.on('before-input-event',(event,input)=>{
    if (input.type!=='keyDown' || input.isAutoRepeat || input.alt || input.shift) return;
    if (!(platform==='darwin' ? input.meta : input.control)) return;
    if (input.key.toLowerCase()==='k') {
      event.preventDefault();
      window.webContents.send('shell:commands');
    }
    if (input.key.toLowerCase()==='r' && view && connected) {
      event.preventDefault();
      view.webContents.reload();
    }
  });
}

function destroyView() {
  if (!view) return;
  const old = view;
  view = null;
  window.contentView.removeChildView(old);
  if (!old.webContents.isDestroyed()) old.webContents.close();
}

function webView(origin) {
  const workbench = new WebContentsView({ webPreferences:{ preload, partition:'persist:o2-client',
    additionalArguments:['--o2-workbench-origin='+origin], contextIsolation:true, sandbox:true, nodeIntegration:false } });
  const contents = workbench.webContents;
  workbench.setBackgroundColor(palette[theme].background);
  workbench.setVisible(false);
  if (!sessions.has(contents.session)) {
    const session = contents.session;
    sessions.add(session);
    session.setPermissionRequestHandler((sender,permission,callback,details)=>
      callback(sender===view?.webContents && permission==='clipboard-sanitized-write' &&
        details.isMainFrame && sameOrigin(details.requestingUrl,connected?.url)));
    session.setPermissionCheckHandler((sender,permission,requestingOrigin)=>
      sender===view?.webContents && permission==='clipboard-sanitized-write' && sameOrigin(requestingOrigin,connected?.url));
    session.on('will-download',(_event,item)=>{
      item.setSaveDialogOptions({defaultPath:item.getFilename()});
    });
  }
  contents.on('will-navigate',event=>{
    if (sameOrigin(event.url,origin)) return;
    event.preventDefault();
    if (URL.canParse(event.url) && ['http:','https:'].includes(new URL(event.url).protocol))
      void external(event.url).catch(error=>console.error(error.message));
  });
  contents.on('did-fail-load',(_event,code,_description,url,isMainFrame)=>{
    if (isMainFrame && code!==-3 && contents===view?.webContents && sameOrigin(url,origin))
      updateProbe({ ...connected, state:'offline', latencyMs:undefined, message:'服务器未能加载，请重试。' });
  });
  contents.on('will-redirect',event=>{
    if (event.isMainFrame && !sameOrigin(event.url,origin)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({url})=>{
    if (sameOrigin(url,origin)) navigate(contents,url);
    else if (URL.canParse(url) && ['http:','https:'].includes(new URL(url).protocol))
      void external(url).catch(error=>console.error(error.message));
    return {action:'deny'};
  });
  keyboard(contents);
  return workbench;
}

function navigate(contents,url) {
  const target = new URL(url);
  const current = contents.getURL();
  if (target.hash && URL.canParse(current)) {
    const page = new URL(current);
    if (page.origin===target.origin && page.pathname===target.pathname && page.search===target.search) {
      void contents.executeJavaScript('location.hash = '+JSON.stringify(target.hash)).catch(error=>console.error(error.message));
      return;
    }
  }
  void contents.loadURL(url).catch(error=>{ if (error.code!=='ERR_ABORTED') console.error(error.message); });
}

function changeConfig(update) {
  const pending = configWrites.then(async()=>{
    const next = update(config);
    await writeConnection(data,next);
    config = next;
  });
  configWrites = pending.catch(()=>{});
  return pending;
}

async function loadServer(item,destination = item.url+'/#chat') {
  const owner = window;
  const next = webView(item.url);
  owner.contentView.addChildView(next);
  try {
    await next.webContents.loadURL(destination);
    if (owner.isDestroyed() || owner!==window) return false;
    if (!sameOrigin(next.webContents.getURL(),item.url)) throw new Error('服务器未能加载，请重试。');
    await changeConfig(current=>recordConnection(current,item));
  } catch (error) {
    if (!owner.isDestroyed()) {
      owner.contentView.removeChildView(next);
      if (!next.webContents.isDestroyed()) next.webContents.close();
      updateProbe({ ...item, state:'offline', message:'服务器未能加载，请重试。' });
      console.error(error.message);
    }
    return false;
  }
  if (owner.isDestroyed() || owner!==window) return false;
  destroyView();
  view = next;
  connected = { ...item, state:'online' };
  message = '';
  layout();
  publish();
  view.webContents.send('client:theme',theme);
  return true;
}

async function testServer(input,track = true) {
  const url = serverUrl(input);
  const item = config.servers.find(server=>server.url===url) ?? { url, name:new URL(url).host };
  updateProbe({ ...item, state:'checking' },track);
  try {
    const result = { ...item, ...await probeServer(url), state:'online' };
    updateProbe(result,track);
    return result;
  } catch (error) {
    updateProbe({ ...item, state:'offline', message:error.message },track);
    throw error;
  }
}

async function autoConnect() {
  starting = true;
  message = '';
  publish();
  try {
    const cli = values.local ? await startLocal() : values.server;
    await discoverConnection({ config, cli, env:process.env.O2_SERVER_URL, defaults, onProgress:updateProbe, connect:loadServer });
    if (!connected) message = '暂未找到可连接的服务器。';
  } finally {
    starting = false;
    publish();
  }
}

async function reconnect() {
  if (connecting || starting) return;
  connecting = true;
  try {
    if (!connected) { await autoConnect(); return; }
    const { url } = connected;
    const current = view.webContents.getURL();
    if (!await loadServer(await testServer(url),sameOrigin(current,url) ? current : undefined))
      throw new Error('服务器未能加载，请重试。');
  } finally { connecting = false; }
}

function guard(event, local) {
  const frame = event.senderFrame;
  const contents = local ? window?.webContents : view?.webContents;
  if (!contents || event.sender!==contents || !frame || frame!==contents.mainFrame ||
      (local ? frame.url!==shellPage : !sameOrigin(frame.url,connected?.url)))
    throw new Error('无法在这个页面执行该操作。');
}

function handle(name, local, work) {
  ipcMain.handle(name,(event,...args)=>{
    guard(event,local);
    return work(...args);
  });
}

function saveWindow() {
  const normal = window.getNormalBounds();
  if (placement) {
    for (const key of ['x','y','width','height']) {
      if (normal[key]===placement.actual[key]) normal[key] = placement.saved[key];
    }
  }
  const bounds = { ...normal, maximized:window.isMaximized(), theme };
  const pending = stateWrites.then(()=>writeJson(data,'window-state.json',bounds));
  stateWrites = pending.catch(error=>console.error(error.message));
  return pending;
}

handle('shell:state',true,snapshot);
handle('shell:probe',true,input=>testServer(input));
handle('shell:connect',true,async(input,name)=>{
  if (connecting || starting) throw new Error('正在连接，请稍候。');
  connecting = true;
  try {
    const item = await testServer(input);
    if (!await loadServer({ ...item, name:typeof name==='string' && name.trim() ? name.trim().slice(0,60) : item.name }))
      throw new Error('服务器未能加载，请重试。');
    return snapshot();
  } finally { connecting = false; }
});
handle('shell:remove',true,async input=>{
  const url = serverUrl(input);
  await changeConfig(current=>removeConnection(current,url));
  probes.delete(url);
  publish();
});
handle('shell:reconnect',true,reconnect);
handle('shell:overlay',true,next=>{
  if (['','commands','connections'].includes(next)) setOverlay(next);
});
handle('shell:action',true,action=>{
  if (!view || !connected) throw new Error('请先连接服务器。');
  if (action==='reload') view.webContents.reload();
  else if (Object.hasOwn(routes,action)) navigate(view.webContents,connected.url+routes[action]);
});
handle('shell:theme',true,async next=>{
  if (!Object.hasOwn(palette,next)) return;
  theme = next;
  updateColors();
  view?.webContents.send('client:theme',theme);
  publish();
  await saveWindow();
});
handle('client:external',false,external);
handle('client:notify',false,(title,body)=>{
  if (typeof title!=='string' || typeof body!=='string' || title.length>80 || body.length>400)
    throw new Error('通知内容无效。');
  if (Notification.isSupported()) new Notification({title,body}).show();
});

function updateColors() {
  const { background, color, symbolColor } = palette[theme];
  window.setBackgroundColor(background);
  view?.setBackgroundColor(background);
  if (platform==='win32') window.setTitleBarOverlay({ color, symbolColor, height:38 });
}

async function createWindow() {
  const saved = await readJson(join(data,'window-state.json'),null);
  theme = saved?.theme==='light' ? 'light' : 'dark';
  const { maximized, ...bounds } = restoreWindow(saved,screen.getAllDisplays().map(display=>display.workArea));
  const owner = new BrowserWindow({ ...bounds, title, minWidth:420, minHeight:520, show:false, titleBarStyle:'hidden',
    backgroundColor:palette[theme].background,
    ...(platform==='win32' && { titleBarOverlay:{ color:palette[theme].color, symbolColor:palette[theme].symbolColor, height:38 } }),
    ...(platform==='darwin' && { trafficLightPosition:{ x:14, y:12 } }),
    webPreferences:{ preload, additionalArguments:['--o2-shell-url='+shellPage],
      contextIsolation:true, sandbox:true, nodeIntegration:false },
  });
  window = owner;
  placement = null;
  overlay = '';
  connected = null;
  message = '';
  starting = true;
  probes.clear();
  owner.webContents.on('will-navigate',event=>event.preventDefault());
  owner.webContents.on('will-redirect',event=>event.preventDefault());
  owner.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  keyboard(owner.webContents);
  owner.on('resize',layout);
  owner.once('ready-to-show',()=>{
    if (maximized) owner.maximize();
    owner.show();
    // Windows may round restored bounds at fractional display scaling.
    if ('x' in bounds) placement = { actual:owner.getNormalBounds(), saved:bounds };
  });
  let savedOnClose = false;
  owner.on('close',event=>{
    if (savedOnClose) return;
    event.preventDefault();
    clearInterval(monitor);
    void saveWindow().finally(()=>{
      if (owner.isDestroyed()) return;
      savedOnClose = true;
      destroyView();
      owner.close();
    }).catch(()=>{});
  });
  owner.on('closed',()=>{ if (owner===window) window=null; });
  await owner.loadURL(shellPage);
  try { await autoConnect(); }
  catch (error) { message=error.message; publish(); }
  if (owner.isDestroyed()) return;
  monitor = setInterval(()=>{
    if (connected && !connecting) {
      const { url } = connected;
      const saved = config.servers.some(item=>item.url===url);
      void testServer(url,saved).catch(()=>{});
    }
  },24000);
}

async function startLocal() {
  if (app.isPackaged) throw new Error('请通过连接面板选择审核服务器。');
  try { process.loadEnvFile(fileURLToPath(new URL('../.env',import.meta.url))); }
  catch (error) { if (error.code!=='ENOENT') throw error; }
  const [{ config:serverConfig },{ startWorkbench }] = await Promise.all([import('../src/config.ts'),import('../src/workbench.ts')]);
  const web = await startWorkbench(serverConfig(),{ input:values.input && resolve(values.input),
    artifacts:values.artifacts && resolve(values.artifacts), references:values.references && resolve(values.references), signal:stop.signal });
  return web.url;
}

async function start() {
  await app.whenReady();
  [config,defaults] = await Promise.all([readConnection(data),readJson(new URL('./defaults.json',import.meta.url))]);
  Menu.setApplicationMenu(Menu.buildFromTemplate([...(platform==='darwin' ? [{role:'appMenu'}] : []), {role:'editMenu'}]));
  await createWindow();
  app.on('activate',()=>{
    if (!window) void createWindow().catch(error=>console.error(error.message));
  });
}

app.on('window-all-closed',()=>{ if (platform!=='darwin') app.quit(); });
app.once('before-quit',()=>stop.abort());
void start().catch(error=>{ console.error(error.message); app.exit(1); });
