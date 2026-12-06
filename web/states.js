export function element(tag, content = '', className = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

export const isAdminPath = (path = location.pathname) => /^\/admin(?:\/|$)/.test(path);
export const adminPortal = isAdminPath();
export const apiPath = (path) => isAdminPath() && path.startsWith('/api/') ? '/api/admin/' + path.slice(5) : path;
const sessionEndpoint = /^\/api\/auth\/(?:status|login|register|logout|refresh|challenge)(?:[/?]|$)/;
const pendingRefresh = new Map();

export function refreshSession() {
  const role = isAdminPath() ? 'admin' : 'employee';
  if (!pendingRefresh.has(role)) {
    const renew = async () => {
      if ((isAdminPath() ? 'admin' : 'employee') !== role) return null;
      const current = await api('/api/auth/status');
      if ((isAdminPath() ? 'admin' : 'employee') !== role) return null;
      if (current.user) return current.user;
      try { return await api('/api/auth/refresh', undefined, 'POST'); }
      catch (error) { if (error.status === 401) return null; throw error; }
    };
    const request = navigator.locks ? navigator.locks.request('o2-refresh:'+role,renew) : renew();
    pendingRefresh.set(role,request.finally(() => pendingRefresh.delete(role)));
  }
  return pendingRefresh.get(role);
}

export function ruleVersionLabel(code, version) { return code + ' · ' + version + ' 版'; }
export const declarationLabels = new Map([
  ['production_date','生产日期'],['manufacture_date','生产日期'],['declared_model','申报型号'],['model','申报型号'],
  ['declared_quantity','申报数量'],['quantity','申报数量'],['market','销售市场'],['category','商品类别'],
  ['power_supply','供电方式'],['power_type','供电方式'],['power_mode','供电方式'],['old_model','原型号'],
  ['package_longest_edge_mm','包装最长边（mm）'],['longest_edge_mm','包装最长边（mm）'],
  ['audit_date','审核基准日'],['reference_date','审核基准日'],['net_weight_g','申报净重（g）'],['weight','申报净重'],
  ['gross_weight_g','申报毛重（g）'],['declared_weight_g','申报重量（g）'],['declared_net_weight_g','申报净重（g）'],
  ['declared_gross_weight_g','申报毛重（g）'],['required_document_version','要求证明版本'],['declared_capacity_ml','申报容量（mL）'],
  ['declared_component_models','申报组件型号'],['declared_components','申报组件'],['declared_height_cm','申报高度（cm）'],
  ['declared_material_number','申报材料编号'],['expected_page_count','要求页数'],['image_color_mode','照片色彩要求'],
  ['language_mode','语言要求'],['required_faces','要求检查面'],['target_field','需要核对的字段'],
  ['withdrawal_date','撤销日期'],['declared_batch','申报批次'],['production_batch','生产批次'],
]);
const verdictWords = new Map([['ambiguous','待确认'],['reject','驳回'],['pass','通过'],['not_applicable','不适用'],['applicable','适用']]);
const technicalAssignments = new Set(['label','applicability','passed','execution_status','reason_code','error_code']);
const assignment = /\b([a-z][a-z0-9_]*)\s*=\s*(“[^”]*”|「[^」]*」|"[^"]*"|'[^']*'|[^\s，,。；;）)]+)/gu;

function readableAssignments(text) {
  return text.replace(/[(（]([^()（）]*)[)）]/gu,(all,content)=>{
    const fields=[...content.matchAll(assignment)];
    if (!fields.length || content.replace(assignment,'').replace(/[\s、，,；;]+/gu,'').length) return all;
    const readable=fields.filter(([,key])=>declarationLabels.has(key))
      .map(([,key,value])=>declarationLabels.get(key)+'为'+value).join('，');
    return readable ? '，'+readable : '';
  }).replace(assignment,(all,key,value)=>technicalAssignments.has(key) ? ''
    : (declarationLabels.get(key) ?? '该项')+'为'+value);
}

export function readableRuleReferences(text, { verdicts = false } = {}) {
  const readable = text.replace(/\b([A-Z][A-Z0-9-]{0,31})\s*@\s*(\d+(?:\.\d+)*)\b/g, (_, code, version) => ruleVersionLabel(code, version));
  if (!verdicts) return readable;
  return readableAssignments(readable)
    .replace(/[(（]\s*[QOVC]\d+(?:[\s、，,/]+[QOVC]\d+)*\s*[)）]/gu,'')
    .replace(/(?:根据|依据|按照|按|依)\s*\bQ\d+\b(?:\s*的(?:明确)?(?:约定|规定|要求))?\s*[、,，]?/gu,'按规则要求，')
    .replace(/\bQ\d+\b\s*(?:规定|要求|指出|明确)/gu,'规则要求')
    .replace(/\bC\d+\b\s*(?:确认|核对|校验|检查|复核)?\s*/gu,'核对后')
    .replace(/(?:\b[QOV]\d+\b|\bB001\b(?!\s*·))\s*/gu,'')
    .replace(/\b[a-z][a-z0-9_]*\b/g,value=>verdictWords.get(value) ?? declarationLabels.get(value) ??
      (value==='applicability' ? '适用范围' : value==='label' ? '结论' : undefined) ??
      (value.includes('_') ? '相关字段' : value))
    .replace(/[，、][ \t]*(?=[，。；、])/gu,'')
    .replace(/(?<=\p{Script=Han})[ \t]+(?=\p{Script=Han})/gu,'');
}

export async function api(path, body, method = body ? 'POST' : 'GET', format = 'json', retry = true) {
  let response;
  const signal = method === 'GET' ? AbortSignal.timeout(12000) : undefined;
  try {
    response = await fetch(apiPath(path), { method, signal, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  } catch {
    if (signal?.aborted) throw Object.assign(new Error('读取超时，请重新加载。'), { code: 'request_timeout' });
    throw Object.assign(new Error('连接暂时断开，请检查网络或稍后重试。'), { code: 'network_unavailable' });
  }
  if (response.ok && format === 'blob') return response.blob();
  const data = await response.json().catch(() => undefined);
  if (data?.code === 'auth_required' && !sessionEndpoint.test(path)) {
    if (retry && await refreshSession()) return api(path, body, method, format, false);
    window.dispatchEvent(new Event('workbench:sign-in-required'));
  }
  if (data === undefined && signal?.aborted) throw Object.assign(new Error('读取超时，请重新加载。'), { code: 'request_timeout' });
  if (!response.ok || data === undefined) {
    const code = data?.code ?? (response.ok ? 'invalid_response' : `HTTP ${response.status}`);
    const message = response.status === 404 ? '找不到这条记录。'
      : response.status >= 500 || data === undefined ? '服务响应异常，请稍后重试。' : data?.message || '暂时无法完成，请稍后重试。';
    throw Object.assign(new Error(message), {
      status: response.status, code, traceId: data?.trace_id,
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
    if (code && adminPortal) {
      const details = element('details', '', 'state-diagnostics');
      details.setAttribute('data-optional-detail','');
      details.append(element('summary', '排查信息'), element('code', code, 'state-code'));
      content.append(details);
    }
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

export function errorView(target, error, { retry, retryLabel = '重新加载', trace, compact = false, missingTitle } = {}) {
  const missing = error.status === 404;
  const actions = [];
  if (adminPortal && error.traceId && trace) actions.push({ label: '查看运行详情', run: () => trace(error.traceId) });
  if (document.body.dataset.role === 'operator' && ['postgres_unavailable', 'model_key_missing', 'model_not_configured', 'model_not_found', 'model_access_denied'].includes(error.code)) {
    actions.push({ label: '打开服务配置', href: '#profile?tab=settings' });
  }
  if (!missing && retry) actions.push({ label: retryLabel, run: retry });
  stateView(target, missing ? 'missing' : 'error', { title: missing ? missingTitle || '未找到记录' : '操作未完成',
    detail: error.message,
    code: error.code, compact, actions });
}
