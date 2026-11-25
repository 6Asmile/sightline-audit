export function element(tag, content = '', className = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

export const adminPortal = /^\/admin(?:\/|$)/.test(location.pathname);
export const apiPath = (path) => adminPortal && path.startsWith('/api/') ? '/api/admin/' + path.slice(5) : path;
const sessionEndpoint = /^\/api\/auth\/(?:status|login|register|logout|refresh|challenge)(?:[/?]|$)/;
let pendingRefresh;

export function refreshSession() {
  if (!pendingRefresh) {
    const renew = async () => {
      const current = await api('/api/auth/status');
      if (current.user) return current.user;
      try { return await api('/api/auth/refresh', undefined, 'POST'); }
      catch (error) { if (error.status === 401) return null; throw error; }
    };
    const key = `o2-refresh:${adminPortal ? 'admin' : 'employee'}`;
    pendingRefresh = (navigator.locks ? navigator.locks.request(key, renew) : renew())
      .finally(() => { pendingRefresh = undefined; });
  }
  return pendingRefresh;
}

export async function api(path, body, method = body ? 'POST' : 'GET', format = 'json', retry = true) {
  let response;
  const signal = method === 'GET' ? AbortSignal.timeout(12000) : undefined;
  try {
    response = await fetch(apiPath(path), { method, signal, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  } catch {
    if (signal?.aborted) throw Object.assign(new Error('读取超时，请重新加载。'), { code: 'request_timeout' });
    throw Object.assign(new Error('无法连接 Agent，请检查本地服务。'), { code: 'network_unavailable' });
  }
  if (response.ok && format === 'blob') return response.blob();
  const data = await response.json().catch(() => undefined);
  if (data?.code === 'auth_required' && !sessionEndpoint.test(path)) {
    if (retry && await refreshSession()) return api(path, body, method, format, false);
    window.dispatchEvent(new Event('workbench:sign-in-required'));
  }
  if (data === undefined && signal?.aborted) throw Object.assign(new Error('读取超时，请重新加载。'), { code: 'request_timeout' });
  if (!response.ok || data === undefined) {
    throw Object.assign(new Error(data?.message || (response.status === 404 ? '这条记录可能已移除，或从未创建。' : 'Agent 返回了无法读取的响应。')), {
      status: response.status, code: data?.code ?? (response.ok ? 'invalid_response' : `HTTP ${response.status}`), traceId: data?.trace_id,
    });
  }
  return data;
}

const statusIcons = { empty: '○', missing: '⌕', error: '!', loading: '·' };
const statusTitles = { empty: '暂无记录', missing: '未找到记录', error: '暂时无法完成', loading: '正在加载' };

export function stateView(target, kind, { title = statusTitles[kind], detail = '', code, compact = false, actions = [] } = {}) {
  target.setAttribute('aria-busy', String(kind === 'loading'));
  const state = element('div', '', `view-state${compact ? ' compact' : ''}`);
  state.dataset.state = kind;
  state.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  if (kind === 'loading' && !compact) {
    const skeleton = element('div', '', 'state-skeleton');
    skeleton.setAttribute('aria-hidden', 'true');
    skeleton.append(...Array.from({ length: 3 }, () => element('i')));
    state.append(element('span', title, 'sr-only'), skeleton);
  } else {
    const icon = element('span', statusIcons[kind], 'state-icon');
    icon.setAttribute('aria-hidden', 'true');
    const content = element('div', '', 'state-text');
    content.append(element('strong', title));
    if (detail) content.append(element('p', detail));
    if (code) content.append(element('code', code, 'state-code'));
    state.append(icon, content);
    if (actions.length) {
      const controls = element('div', '', 'state-actions');
      for (const action of actions) {
        const control = element(action.href ? 'a' : 'button', action.label, 'button small');
        if (action.href) control.href = action.href;
        else { control.type = 'button'; control.addEventListener('click', action.run); }
        controls.append(control);
      }
      state.append(controls);
    }
  }
  target.replaceChildren(state);
}

export function errorView(target, error, { retry, trace, compact = false, missingTitle } = {}) {
  const missing = error.status === 404;
  const actions = [];
  if (error.traceId && trace) actions.push({ label: '查看 Trace', run: () => trace(error.traceId) });
  if (document.body.dataset.role === 'operator' && ['postgres_unavailable', 'model_key_missing', 'model_not_configured', 'model_not_found', 'model_access_denied'].includes(error.code)) {
    actions.push({ label: '打开运行配置', href: '#profile?tab=settings' });
  }
  if (!missing && retry) actions.push({ label: '重新加载', run: retry });
  stateView(target, missing ? 'missing' : 'error', { title: missing ? missingTitle || '未找到记录' : '操作未完成',
    detail: error.message, code: error.code, compact, actions });
}
