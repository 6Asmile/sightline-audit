const form=document.getElementById('connection');
const address=document.getElementById('server');
const probe=document.getElementById('probe');
const status=document.getElementById('status');
const connect=form.querySelector('[type=submit]');
const client=window.o2Connection;

function display(message,error=false) {
  status.textContent=message;
  status.toggleAttribute('data-error',error);
}

async function run(action) {
  if (!address.reportValidity()) return;
  const value=address.value.trim();
  for(const control of [address,probe,connect]) control.disabled=true;
  display(action==='probe'?'正在测试连接…':'正在连接…');
  try {
    address.value=await client[action](value);
    display(action==='probe'?'服务器可连接。':'连接成功，正在打开工作台…');
  } catch (error) {
    display(error.message.replace(/^Error invoking remote method '[^']+': Error: /,''),true);
  } finally {
    for(const control of [address,probe,connect]) control.disabled=false;
  }
}

form.addEventListener('submit',event=>{event.preventDefault();void run('connect');});
probe.addEventListener('click',()=>void run('probe'));
client.state().then(state=>{address.value=state.serverUrl;display(state.message,Boolean(state.message));address.focus();},
  error=>display(error.message,true));
