const { contextBridge, ipcRenderer } = require('electron');

const argument = name => process.argv.find(value=>value.startsWith(name+'='))?.slice(name.length+1);
const invoke = channel => (...args)=>ipcRenderer.invoke(channel,...args);
const subscribe = channel => listener=>{
  const receive = (_event,value)=>listener(value);
  ipcRenderer.on(channel,receive);
  return ()=>ipcRenderer.removeListener(channel,receive);
};

const url = window.location;
if (process.isMainFrame && url.protocol==='file:' && url.href===argument('--o2-shell-url')) {
  contextBridge.exposeInMainWorld('o2Shell',{
    state:invoke('shell:state'), probe:invoke('shell:probe'), connect:invoke('shell:connect'), remove:invoke('shell:remove'),
    reconnect:invoke('shell:reconnect'), overlay:invoke('shell:overlay'), action:invoke('shell:action'), theme:invoke('shell:theme'),
    onState:subscribe('shell:state'), onCommands:subscribe('shell:commands'),
  });
} else if (process.isMainFrame && ['https:','http:'].includes(url.protocol) && url.origin===argument('--o2-workbench-origin')) {
  contextBridge.exposeInMainWorld('o2Desktop',{ notify:invoke('client:notify'), openExternal:invoke('client:external'), onTheme:subscribe('client:theme') });
}
