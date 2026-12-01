import { app, BrowserWindow, ipcMain, Menu, Notification, shell } from 'electron';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { probeServer, resetConnection, resolveConnection, writeConnection } from './connection.mjs';

const name='SHEIN O2 审单工作台';
app.setName('SHEIN O2');
const { values }=parseArgs({args:process.argv.slice(app.isPackaged?1:2),strict:false,options:{
  server:{type:'string'},local:{type:'boolean'},input:{type:'string'},artifacts:{type:'string'},references:{type:'string'},
}});
const connector=new URL('./connect.html',import.meta.url);
const preload=fileURLToPath(new URL('./preload.cjs',import.meta.url));
const userData=app.getPath('userData');
const stop=new AbortController();
let window;
let origin=null;
let input='';
let problem='';
let destination=null;
let connecting=false;

function external(inputUrl) {
  const url=new URL(inputUrl);
  if ((url.protocol!=='https:' && url.protocol!=='http:') || url.username || url.password)
    throw new Error('只能打开普通网页链接。');
  return shell.openExternal(url.href);
}

function localConnector(url) {
  return url===connector.href;
}

function sameOrigin(url) {
  return origin!==null && URL.canParse(url) && new URL(url).origin===origin;
}

function showConnection(message='') {
  origin=null;
  problem=message;
  return window.loadURL(connector.href);
}

async function loadServer(url) {
  origin=url;
  destination=url;
  try { await window.loadURL(url); }
  catch (error) {
    if (error.code!=='ERR_ABORTED' && !window.isDestroyed()) await showConnection('服务器未能加载，请重试。');
  }
}

function guard(event, localOnly=false) {
  const frame=event.senderFrame;
  if (!window || event.sender!==window.webContents || !frame || frame!==event.sender.mainFrame ||
      (!localConnector(frame.url) && (localOnly || !sameOrigin(frame.url)))) throw new Error('无法在这个页面执行该操作。');
}

ipcMain.handle('client:state',event=>{
  guard(event,true);
  return {serverUrl:input, message:problem};
});
ipcMain.handle('client:probe',(event,url)=>{
  guard(event,true);
  return probeServer(url);
});
ipcMain.handle('client:connect',async(event,url)=>{
  guard(event,true);
  if (connecting) throw new Error('正在连接，请稍候。');
  connecting=true;
  try {
    const server=await probeServer(url);
    await writeConnection(userData,server);
    input=server;
    setImmediate(()=>void loadServer(server));
    return server;
  } finally { connecting=false; }
});
ipcMain.handle('client:reset',async event=>{
  guard(event,true);
  await resetClient();
});
ipcMain.handle('client:external',(event,url)=>{
  guard(event);
  return external(url);
});
ipcMain.handle('client:notify',(event,title,body)=>{
  guard(event);
  if (typeof title!=='string' || typeof body!=='string' || title.length>80 || body.length>400) throw new Error('通知内容无效。');
  if (Notification.isSupported()) new Notification({title,body}).show();
});

async function resetClient() {
  await resetConnection(userData);
  input='';
  destination=null;
  await showConnection();
}

function createWindow() {
  window = new BrowserWindow({ title:name,width:1260,height:850,minWidth:420,minHeight:520,
    webPreferences:{preload,partition:'persist:o2-client',contextIsolation:true,sandbox:true,nodeIntegration:false},
  });
  const contents=window.webContents;
  contents.session.setPermissionRequestHandler((_contents,permission,callback,details)=>
    callback(permission==='clipboard-sanitized-write' && details.isMainFrame && sameOrigin(details.requestingUrl)));
  contents.session.setPermissionCheckHandler((_contents,permission,requestingOrigin)=>
    permission==='clipboard-sanitized-write' && sameOrigin(requestingOrigin));
  contents.on('will-navigate',event=>{
    const {url}=event;
    if (sameOrigin(url) || localConnector(url)) return;
    event.preventDefault();
    if (URL.canParse(url) && ['http:','https:'].includes(new URL(url).protocol))
      void external(url).catch(error=>console.error(error.message));
  });
  contents.on('will-redirect',event=>{
    if (event.isMainFrame && !sameOrigin(event.url) && !localConnector(event.url)) event.preventDefault();
  });
  contents.on('did-fail-load',(_event,code,_description,url,isMainFrame)=>{
    if (isMainFrame && code!==-3 && sameOrigin(url)) void showConnection('服务器未能加载，请重试。');
  });
  contents.setWindowOpenHandler(({url})=>{
    if (sameOrigin(url)) void contents.loadURL(url);
    else if (URL.canParse(url) && ['http:','https:'].includes(new URL(url).protocol))
      void external(url).catch(error=>console.error(error.message));
    return {action:'deny'};
  });
  contents.session.removeListener('will-download', saveDownload);
  contents.session.on('will-download',saveDownload);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform==='darwin'?[{role:'appMenu'}]:[]),
    {label:'连接',submenu:[
      {label:'切换服务器',click:()=>void showConnection()},
      {label:'重新加载',accelerator:'CmdOrCtrl+R',click:()=>contents.reload()},
      {label:'清除本地连接配置',click:()=>void resetClient().catch(error=>showConnection(error.message))},
    ]},
    {role:'editMenu'},
  ]));
}

function saveDownload(_event,item,_contents) {
  item.setSaveDialogOptions({defaultPath:item.getFilename()});
}

async function startLocal() {
  if (app.isPackaged) throw new Error('请通过连接页填写审核服务器地址。');
  try { process.loadEnvFile(fileURLToPath(new URL('../.env',import.meta.url))); }
  catch (error) { if (error.code!=='ENOENT') throw error; }
  const [{config},{startWorkbench}]=await Promise.all([import('../src/config.ts'),import('../src/workbench.ts')]);
  const web=await startWorkbench(config(),{
    input:values.input && resolve(values.input),artifacts:values.artifacts && resolve(values.artifacts),
    references:values.references && resolve(values.references),signal:stop.signal,
  });
  return web.url;
}

async function start() {
  await app.whenReady();
  createWindow();
  try {
    const configured=values.local ? await startLocal() : await resolveConnection(userData,values.server,process.env.O2_SERVER_URL);
    input=configured ?? '';
    if (configured) await loadServer(values.local ? configured : await probeServer(configured));
    else await showConnection();
  } catch (error) { await showConnection(error.message); }
  app.on('activate',()=>{
    if (BrowserWindow.getAllWindows().length) return;
    createWindow();
    if (destination) void loadServer(destination);
    else void showConnection(problem);
  });
}

app.on('window-all-closed',()=>{if(process.platform!=='darwin')app.quit();});
app.once('before-quit',()=>stop.abort());
void start().catch(error=>{
  console.error(error.message);
  app.exit(1);
});
