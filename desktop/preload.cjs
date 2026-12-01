const {contextBridge,ipcRenderer}=require('electron');

const url=window.location;
if (url.protocol==='file:' && url.pathname.endsWith('/connect.html')) {
  contextBridge.exposeInMainWorld('o2Connection',{
    state:()=>ipcRenderer.invoke('client:state'),
    probe:serverUrl=>ipcRenderer.invoke('client:probe',serverUrl),
    connect:serverUrl=>ipcRenderer.invoke('client:connect',serverUrl),
    reset:()=>ipcRenderer.invoke('client:reset'),
  });
}
contextBridge.exposeInMainWorld('o2Desktop',{
  notify:(title,body)=>ipcRenderer.invoke('client:notify',title,body),
  openExternal:url=>ipcRenderer.invoke('client:external',url),
});
