import { apiPath, refreshSession } from './states.js';

export function followChat(id, handlers, onDisconnect) {
  const url = apiPath('/api/chat/' + encodeURIComponent(id) + '/stream');
  let source, stopped = false, retries = 0;
  const stop = () => { stopped = true; source?.close(); };

  function connect() {
    if (stopped) return;
    source = new EventSource(url);
    for (const [name, receive] of handlers) {
      source.addEventListener(name, event => {
        if (stopped) return;
        const frame = JSON.parse(event.data);
        if (name === 'done' || (name === 'snapshot' && !frame.live)) stop();
        receive(frame);
      });
    }
    source.onerror = async () => {
      if (stopped) return;
      source.close();
      if (retries++ === 0) {
        await refreshSession().catch(() => null);
        connect();
      } else {
        stop();
        onDisconnect();
      }
    };
  }

  connect();
  return stop;
}
