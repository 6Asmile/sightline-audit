import { installSelects, installTextSizing, installTooltips, formatTools } from './controls.js';
import { markOpeningLines, materialPageInput } from './material-input.js';
import { auditActivity, dismissDialog, installBackdropDismiss, installFileDrop, installPaneResizer, installSegmentIndicators, animateDamped, motionReduced, updateMetricValue } from './motion.js';
import { api, apiPath, element, errorView, readableRuleReferences, refreshSession, ruleVersionLabel, stateView } from './states.js';
import { dissolveFor } from './dissolve.js';
import { beginPageLoad, clientPage, pageControls, pageQuery } from './pagination.js';
import { installSupplier, profileWork } from './supplier.js';
import { installChat } from './chat.js';
import { installModelSettings } from './model-settings.js';
import { installReleases } from './releases.js';
import { capabilities, definitionList, entryNames, inspectWorkflow, ruleExecution } from './inspection.js';
import { matchAuditItem, parseAuditList } from './audit-list.js';
import { auditAlignment, auditCredential, auditEvidence, auditFeedback, auditFeedbackEvidence, auditMaterialNames as materialNames, auditMeta, auditNextAction, auditPresentation, auditSummary, displayVerdict, feedbackActionRegistry, materialCaptions } from './audit-result.js';
import { auditSourceContent } from './audit-source.js';
import { agentPaneRoutes, installAgentDesk } from './agent-desk.js';
import { icon, installIcons } from './icons.js';
import { recoveryNotice } from './error-recovery.js';

const $ = (id) => document.getElementById(id);
const views = new Set(['overview', 'workflow', 'releases', 'chat', 'supplier', 'audit', 'rules', 'history', 'traces', 'logs', 'employees', 'profile', 'not-found']);
const chat = installChat({ preferences: employeePreferences, getTemplate: employeeTemplate, onReply: playReplySound, isOperator: () => operator });
const supplierPage = installSupplier({ sourceImage, openEvidenceViewer, completeRuleLink, button, panel, notify, isOperator: () => operator });
const agentDesk = installAgentDesk({ renderProof:renderRun, activate:activateRoute, openAudit(action) {
  const target = '#audit?' + qs({ action });
  activateRoute(target);
} });
const labels = { running: '进行中', completed: '已完成', error: '执行失败', info: '信息', warn: '告警', pass: '通过', reject: '驳回', ambiguous: '待确认', draft: '草稿', review: '待审' };
const actionNames = { 'audit.start': '商品审核', 'audit.finish': '审核结果', 'preflight.start': '核对规则和材料', 'preflight.finish': '材料核对结果', 'analysis.start': '规则分析', 'analysis.finish': '分析结果', 'model.start': '开始调用模型', 'model.end': '模型调用结束', 'ocr.start': '启动 OCR', 'ocr.end': 'OCR 完成', 'artifact.verify': '校验规则', 'material.verify': '读取源材料' };
const number = new Intl.NumberFormat('zh-CN');
const date = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
let operator = false;
let area = 'agent';
let page = 'audit';
const operationsPages = new Set(['overview', 'workflow', 'releases', 'rules', 'traces', 'logs', 'employees']);
const inOperations = () => operator && area === 'operations';
let tasks = [];
let status;
let metrics;
let metricsRequest = 0;
let ruleTab = 'published';
let operatorRuleSelection;
let auditBusy = false;
let multiSelect = false;
const selectedUnits = new Set();
let selectedAudit;
let taskRead = 0;
let activeTaskId = '';
let requestedRerun;
let employeeSidebarOpen = true;
let employeeScope;
let employeeWorkspace = {};
let workspaceWrites = Promise.resolve();
const pendingPreferences = new Map();
let importedProducts = [];
let catalogFailed = false;
let batchTimer;
let historyVerdict = '';
let selectedRule;
let favoriteRulesOnly = false;
let employeeRuleRequest = 0;
let replyAudio;
const employeePages = { chat:'审单助手', audit:'商品清单', supplier:'供应商补拍', rules:'合规规则库', history:'审单记录', profile:'设置', settings:'设置' };
let lastAuditRun;
let approvalRead = 0;
let drawerRequest = 0;
let toastTimer;
const renderRequests = new Map();
let actionSource;

function set(id, value) { $(id).textContent = value; }
function button(text, onClick, className = 'text-link') {
  const node = element('button', text, className);
  node.type = 'button';
  node.addEventListener('click', event => {
    const previous = actionSource;
    actionSource = node;
    try { onClick(event); }
    finally { actionSource = previous; }
  });
  return node;
}
function pill(kind, label = labels[kind] || kind || '—') {
  return element('span', label, ['pill', kind].filter(Boolean).join(' '));
}
function productName(row) {
  const id = row.audit_unit_id || '';
  return row.product_name || row.sku || (/^(?:u?[a-f0-9]{20,}|chat-[a-f0-9-]{20,}|[a-f0-9-]{36})$/i.test(id) ? '商品 ' + id.slice(-8).toUpperCase() : id) || '待审商品';
}
function time(value) { return value ? date.format(new Date(value)) : '—'; }
function duration(value) {
  if (value == null || value === '') return '—';
  const ms = Number(value);
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}
function qs(values) { return new URLSearchParams(values).toString(); }
function short(value) { return value?.slice(0, 12) || '—'; }
function legacyEmployeeStorage(name, fallback) {
  try { return JSON.parse(localStorage.getItem('o2:' + employeeScope + ':' + name)) ?? fallback; }
  catch { return fallback; }
}

function employeeStorage(name, fallback) {
  return employeeWorkspace[name] ?? fallback;
}

function saveEmployeeStorage(name, value) {
  employeeWorkspace[name] = value;
  workspaceWrites = workspaceWrites.then(() => api('/api/preferences', { [name]: value }, 'PATCH'))
    .catch(error => notify('设置未保存。' + error.message, 'error'));
}

async function loadEmployeeWorkspace() {
  const initial = await api('/api/preferences');
  employeeWorkspace = initial;
  const migration = {};
  for (const name of ['preferences','templates','favorite-rules']) {
    if (Object.hasOwn(initial, name)) continue;
    const value = legacyEmployeeStorage(name, undefined);
    if (value !== undefined) migration[name] = name === 'preferences'
      ? { model: 'vision', mode: 'llm', dot: true, sound: false, ...value } : value;
  }
  if (Object.keys(migration).length) employeeWorkspace = await api('/api/preferences', { ...migration, migrate: true }, 'PATCH');
  const key = 'o2-inbox:' + employeeScope;
  let previous = [];
  try {
    const saved = JSON.parse(localStorage.getItem(key) || '[]');
    if (Array.isArray(saved)) previous = saved.filter(value => typeof value === 'string');
  } catch {}
  if (previous.length) {
    const { inbox } = await api('/api/inbox/read', { keys: previous });
    employeeWorkspace.inbox = inbox;
  }
  localStorage.removeItem(key);
  for (const name of ['preferences','templates','favorite-rules']) localStorage.removeItem('o2:' + employeeScope + ':' + name);
}
function confirmedPreferences() {
  return { model: 'vision', mode: 'llm', dot: true, sound: false, ...employeeStorage('preferences', {}) };
}

function employeePreferences() {
  const prefs = confirmedPreferences();
  for (const [key, change] of pendingPreferences) prefs[key] = change.value;
  return prefs;
}

function renderEmployeeSettings() {
  const prefs = employeePreferences();
  $('employee-default-model').value = prefs.model;
  $('employee-default-approval').value = prefs.mode;
  $('employee-notice-dot').checked = prefs.dot;
  $('employee-notice-sound').checked = prefs.sound;
}
function prepareReplySound() {
  if (!employeePreferences().sound || !window.AudioContext) return;
  replyAudio ??= new AudioContext();
  if (replyAudio.state === 'suspended') void replyAudio.resume().catch(() => {});
}
function playReplySound() {
  if (document.hidden && window.o2Desktop?.notify) {
    void window.o2Desktop.notify('审单助手', '本轮审单回复已完成。').catch(() => {});
  }
  if (!employeePreferences().sound || replyAudio?.state !== 'running') return;
  const note = replyAudio.createOscillator();
  const level = replyAudio.createGain();
  const now = replyAudio.currentTime;
  note.frequency.setValueAtTime(620, now);
  note.frequency.setValueAtTime(800, now + .07);
  level.gain.setValueAtTime(.0001, now);
  level.gain.exponentialRampToValueAtTime(.042, now + .025);
  level.gain.exponentialRampToValueAtTime(.0001, now + .20);
  note.connect(level).connect(replyAudio.destination);
  note.start(now);
  note.stop(now + .21);
}
for (const [id, key] of Object.entries({
  'employee-default-model': 'model', 'employee-default-approval': 'mode',
  'employee-notice-dot': 'dot', 'employee-notice-sound': 'sound',
})) {
  $(id).addEventListener('change', ({ target }) => {
    const feedback = $(id + '-feedback');
    feedback.replaceChildren();
    delete feedback.dataset.saved;
    const change = { value: target.type === 'checkbox' ? target.checked : target.value };
    pendingPreferences.set(key, change);
    if (key === 'dot') paintInbox();
    if (key === 'sound') prepareReplySound();
    workspaceWrites = workspaceWrites.then(async () => {
      try {
        const saved = await api('/api/preferences', { preferences: { ...confirmedPreferences(), [key]: change.value } }, 'PATCH');
        employeeWorkspace.preferences = saved.preferences;
        if (pendingPreferences.get(key) === change) {
          feedback.dataset.saved = 'true';
          feedback.replaceChildren(icon('check'),'已保存');
        }
      } catch {
        if (pendingPreferences.get(key) === change) feedback.textContent = '未保存，请重试。';
      } finally {
        if (pendingPreferences.get(key) === change) {
          pendingPreferences.delete(key);
          renderEmployeeSettings();
          if (key === 'dot') paintInbox();
        }
      }
    });
  });
}
$('chat-compose').addEventListener('submit', prepareReplySound, { capture: true });
$('chat-prompt').addEventListener('keydown', event => { if (event.key === 'Enter') prepareReplySound(); });

function employeeTemplate(id) {
  return employeeStorage('templates', []).find(item => item.id === id)?.prompt || '';
}
function renderEmployeeTemplates() {
  const items = employeeStorage('templates', []);
  const target = $('employee-template-list');
  target.replaceChildren();
  if (!items.length) {
    target.append(element('p', '收藏常用的核对要求，开启会话时直接带入。', 'muted'));
    return;
  }
  for (const item of items) {
    const row = element('div', '', 'employee-template');
    const use = element('a', item.title, 'text-link');
    use.href = '#chat?' + qs({ new: '1', template: item.id });
    use.title = item.prompt;
    const remove = button('移除', async () => {
      remove.disabled=true;
      await dissolveFor('template',row);
      saveEmployeeStorage('templates', employeeStorage('templates', []).filter(value => value.id !== item.id));
      renderEmployeeTemplates();
      $('employee-template-add').focus();
    });
    remove.setAttribute('aria-label', '移除收藏 ' + item.title);
    row.append(use, remove);
    target.append(row);
  }
}
$('employee-template-add').addEventListener('click', () => {
  drawer('收藏审单指令')(target => {
    const form = element('form', '', 'form-stack');
    const title = field(form, '名称', 'template-title', 'text', '', 60);
    const prompt = field(form, '核对要求', 'template-prompt', 'textarea', '', 2000);
    prompt.rows = 4;
    const save = element('button', '保存收藏', 'button primary');
    save.type = 'submit';
    form.append(save);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const items = employeeStorage('templates', []);
      if (!title.value.trim() || !prompt.value.trim()) return;
      if (items.length >= 30) { notify('最多收藏 30 条指令，可先移除不再使用的指令。', 'error'); return; }
      saveEmployeeStorage('templates', [{ id: crypto.randomUUID(), title: title.value.trim(), prompt: prompt.value.trim() }, ...items]);
      closeDrawer();
      renderEmployeeTemplates();
    });
    target.replaceChildren(form);
  });
});
function renderEmployeeStats(summary, pending, sessions) {
  const target = $('employee-stats-body');
  const grid = element('div', '', 'employee-stats-grid');
  for (const [label, value] of [['累计初审商品', summary?.products], ['待处理补拍', pending], ['进行中会话', sessions]]) {
    const stat = element('div');
    stat.append(element('span', label), element('strong', value == null ? '—' : number.format(value)));
    grid.append(stat);
  }
  target.replaceChildren(grid);
  const total = (summary?.pass || 0) + (summary?.reject || 0) + (summary?.ambiguous || 0);
  if (!total) return;
  const verdicts = element('div', '', 'employee-verdict-breakdown');
  for (const [key, label] of [['pass','通过'], ['reject','驳回'], ['ambiguous','待确认']]) {
    const value = summary[key] || 0;
    const item = element('div');
    const bar = element('progress');
    bar.max = total;
    bar.value = value;
    bar.setAttribute('aria-label', label + '占比');
    item.dataset.verdict = key;
    item.append(element('span', label + ' ' + new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 }).format(value / total)), bar);
    verdicts.append(item);
  }
  target.append(verdicts);
}

function notify(text, tone = 'info', undo) {
  clearTimeout(toastTimer);
  const toast = element('div', text, 'toast');
  toast.dataset.tone = tone;
  if (undo) toast.append(button('撤销', () => { toast.remove(); undo(); }, 'toast-action'));
  const surface = [...document.querySelectorAll('dialog:modal')].at(-1) || document.body;
  const toasts = $('toasts');
  if (toasts.parentElement !== surface) surface.append(toasts);
  toasts.replaceChildren(toast);
  toastTimer = setTimeout(() => {
    if (motionReduced()) { toast.remove(); return; }
    toast.animate([{ opacity: 1 }, { opacity: 0, translate: '0 4px' }], { duration: 180, easing: 'ease-in' })
      .finished.then(() => toast.remove()).catch(() => {});
  }, undo ? 5000 : 2500);
}
function busy(control, active) {
  if (active) control.setAttribute('aria-busy', 'true');
  else control.removeAttribute('aria-busy');
  control.disabled = active;
}

function showFailure(target, error) {
  errorView(target, error, { trace: inOperations() ? traceDetail : undefined, compact: true });
}
async function panel(id, load, render) {
  const ticket = (renderRequests.get(id) ?? 0) + 1;
  renderRequests.set(id, ticket);
  const target = $(id);
  target.setAttribute('aria-busy', 'true');
  const finish = beginPageLoad(target);
  const loading = finish ? undefined : setTimeout(() => {
    if (ticket === renderRequests.get(id)) stateView(target, 'loading');
  }, 125);
  let changed = false;
  try {
    const data = await load();
    if (ticket === renderRequests.get(id)) {
      render(data);
      changed = true;
    }
  } catch (error) {
    if (ticket === renderRequests.get(id)) {
      errorView(target, error, { retry: () => panel(id, load, render) });
      changed = true;
    }
  } finally {
    clearTimeout(loading);
    finish?.(changed);
    if (ticket === renderRequests.get(id)) target.setAttribute('aria-busy', 'false');
  }
}
function table(target, headings, rows, empty) {
  const previous = target.querySelector(':scope > .table-wrap > table');
  const stable = previous && [...previous.tHead.rows[0].cells].every((cell,index)=>cell.textContent===headings[index]) &&
    previous.tHead.rows[0].cells.length===headings.length;
  if (!rows.length && !stable) { stateView(target, 'empty', typeof empty === 'string' ? { detail: empty } : empty); return; }
  const grid = stable ? previous : element('table');
  if (!stable) {
    const header = grid.createTHead().insertRow();
    for (const title of headings) { const heading = element('th', title); heading.scope = 'col'; header.append(heading); }
  }
  const body = document.createElement('tbody');
  if (!rows.length) {
    const row = body.insertRow();
    const cell = row.insertCell();
    cell.colSpan=headings.length;
    stateView(cell,'empty',typeof empty==='string'?{detail:empty}:empty);
  }
  for (const values of rows) {
    const row = body.insertRow();
    for (const [index, value] of values.entries()) {
      const cell = row.insertCell();
      if (operator && target.id === 'employees-data') cell.dataset.label = headings[index];
      if (value instanceof Node) cell.append(value);
      else cell.textContent = value ?? '—';
    }
  }
  if (stable) previous.tBodies[0].replaceWith(body);
  else {
    const wrap = element('div', '', 'table-wrap');
    grid.append(body);
    wrap.append(grid);
    target.replaceChildren(wrap);
  }
}

function indicator(id, text, tone) { $(id).dataset.tone = tone; set(id, text); }
async function services() {
  try {
    status = await api('/api/status');
    const health = status.modelHealth;
    const ready = status.postgres.reachable && health.state==='ready';
    const label = {ready:'模型可用',failed:'模型连接异常',unverified:'模型待验证',unconfigured:'未配置模型'};
    indicator('overall-status', ready ? '服务就绪' : '服务需检查', ready ? 'ok' : 'warn');
    indicator('database-status', status.postgres.reachable ? '已连接' : '未连接', status.postgres.reachable ? 'ok' : 'warn');
    indicator('model-status', label[health.state], health.state==='ready' ? 'ok' : 'warn');
    $('model-status').title = health.message ?? '';
    $('configure-model').hidden = health.state==='ready';
    set('task-count', number.format(status.taskCount));
    set('rule-count', number.format(status.ruleCount));
    set('active-count', `${status.active} / ${status.concurrency}`);
    $('new-draft').disabled = !status.postgres.reachable;
    setRunControls();
    return true;
  } catch {
    indicator('overall-status', '连接中断', 'warn');
    return false;
  }
}
// Refresh the badge after calls made in other sessions as well as after this settings page tests a model.
setInterval(() => {
  if (inOperations() && !document.hidden && !document.body.classList.contains('locked')) void services();
}, 15000);

function drawTrend() {
  const canvas = $('trend');
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!metrics || width < 40 || height < 40) return;
  const device = window.devicePixelRatio || 1;
  canvas.width = width * device;
  canvas.height = height * device;
  const context = canvas.getContext('2d');
  if (!context) return;
  const theme = getComputedStyle(document.documentElement);
  context.scale(device, device);
  const left = 28, right = width - 8, top = 13, bottom = height - 25;
  const points = metrics.buckets;
  const max = Math.max(4, Math.ceil(Math.max(...points.map((p) => p.completed + p.errors), 0) / 4) * 4);
  context.font = '11px system-ui';
  context.textBaseline = 'middle';
  for (let line = 0; line <= 4; line++) {
    const y = top + (bottom - top) * line / 4;
    context.strokeStyle = theme.getPropertyValue('--desk-edge').trim();
    context.beginPath(); context.moveTo(left, y); context.lineTo(right, y); context.stroke();
    context.fillStyle = theme.getPropertyValue('--muted').trim();
    context.fillText(String(max * (4 - line) / 4), 3, y);
  }
  const slot = (right - left) / points.length;
  points.forEach((point, index) => {
    const x = left + slot * (index + .22);
    const size = Math.max(1, slot * .56);
    const completed = (bottom - top) * point.completed / max;
    const errors = (bottom - top) * point.errors / max;
    context.fillStyle = theme.getPropertyValue('--chart-ok').trim(); context.fillRect(x, bottom - completed, size, completed);
    context.fillStyle = theme.getPropertyValue('--chart-fail').trim(); context.fillRect(x, bottom - completed - errors, size, errors);
    if (index % Math.max(1, Math.round(points.length / (width > 420 ? 6 : 4))) === 0) {
      context.fillStyle = theme.getPropertyValue('--muted').trim();
      const stamp = new Date(point.time);
      context.fillText($('range').value === '7d' ? `${stamp.getMonth() + 1}/${stamp.getDate()}` : `${String(stamp.getHours()).padStart(2, '0')}:00`, left + slot * index, bottom + 13);
    }
  });
}
new ResizeObserver(drawTrend).observe($('trend'));

async function overview() {
  await Promise.all([
    panel('ops-queue', () => api('/api/overview/queue'), ({ feedback, ready, failed, supplierReview = 0 }) => {
      $('ops-queue').replaceChildren(...[
        ['待处理员工反馈', feedback],
        ['待核验补拍', supplierReview],
        ['待确认上线', ready],
        ['近 24 小时异常审单', failed],
      ].map(([label, count]) => {
        const item = element('div');
        item.append(element('span', label), element('strong', number.format(count)));
        return item;
      }));
    }),
    panel('recent-traces', () => api('/api/traces'), (rows) => renderTraces($('recent-traces'), rows.slice(0, 4))),
    loadMetrics(),
  ]);
}

function usageCost(costs={},currencies={}) {
  const entries=Object.entries(costs).filter(([,amount])=>Number.isFinite(amount));
  if (!entries.length) return '—';
  const totals=new Map();
  for (const [version,amount] of entries) {
    const currency=currencies[version] ?? (/(?:^|-)cny$/i.test(version)?'CNY':null);
    totals.set(currency,(totals.get(currency)??0)+amount);
  }
  const display=[...totals].map(([currency,amount])=>currency ? new Intl.NumberFormat('zh-CN',{
    style:'currency',currency,minimumFractionDigits:6,maximumFractionDigits:6,
  }).format(amount):amount.toFixed(6)).join(' / ');
  const span=element('span',display,'usage-cost');
  span.title=entries.map(([version,amount])=>version+'  '+amount.toFixed(6)).join('\n');
  return span;
}

async function loadMetrics() {
  const range = $('range').value;
  const ticket = ++metricsRequest;
  const target = $('chart-empty');
  $('metrics').setAttribute('aria-busy', 'true');
  const pending = setTimeout(() => {
    if (ticket !== metricsRequest) return;
    target.hidden = false;
    stateView(target, 'loading', { title: '正在读取运行指标', compact: true });
  }, 125);
  try {
    const next = await api(`/api/metrics?range=${range}`);
    if (ticket !== metricsRequest) return;
    metrics = next;
    updateMetricValue($('metric-total'), number.format(next.total));
    updateMetricValue($('metric-errors'), next.total ? `${(next.failed * 100 / next.total).toFixed(1)}%` : '—');
    updateMetricValue($('metric-p95'), duration(next.p95_ms));
    updateMetricValue($('metric-models'), number.format(next.model_calls+next.ocr_calls));
    target.hidden = next.total > 0;
    if (!next.total) stateView(target, 'empty', { title: '暂无运行记录', compact: true });
    else target.setAttribute('aria-busy', 'false');
    const usage = $('trend-note');
    usage.hidden = !next.model_calls && !next.ocr_calls;
    if (!usage.hidden) {
      usage.textContent=`视觉与语言模型 ${next.model_calls} 次 · 文字识别 ${next.ocr_calls} 次 · 输入用量 ${next.usage.input ?? '—'} / 输出 ${next.usage.output ?? '—'}`;
      const cost=usageCost(next.usage.costs,next.usage.currencies);
      if (typeof cost!=='string') usage.append(' · 估算成本 ',cost);
    }
    let split=$('metrics-by-entrypoint');
    if (!split) {
      const disclosure=element('details','','operations-detail');
      disclosure.setAttribute('data-optional-detail','');
      disclosure.append(element('summary','查看运行详情'));
      split=element('div','','inspection-table');
      split.id='metrics-by-entrypoint';
      usage.before(disclosure);
      disclosure.append(usage,split);
    }
    table(split,['运行入口','执行数','异常率','95% 完成时间','模型 / 文字识别','输入 / 输出用量','估算成本'],
      next.sources.map(row=>[entryNames[row.entrypoint] ?? row.entrypoint,row.total,(row.failed*100/row.total).toFixed(1)+'%',
        duration(row.p95_ms),row.model_calls+' / '+row.ocr_calls,(row.input??'—')+' / '+(row.output??'—'),
        usageCost(row.costs,row.currencies)]),
      {title:'暂无各入口运行记录'});
    drawTrend();
  } catch (error) {
    if (ticket === metricsRequest) {
      target.hidden = false;
      errorView(target, error, { retry: loadMetrics, compact: true });
    }
  } finally {
    clearTimeout(pending);
    if (ticket === metricsRequest) $('metrics').setAttribute('aria-busy', 'false');
  }
}

function setRunControls(busy = auditBusy) {
  auditBusy = busy;
  const selected = Boolean(activeTaskId);
  $('task-filter').disabled = busy;
  $('employee-status-filter').disabled = busy;
  $('run').disabled = busy || !selected || (inOperations() && status?.postgres?.reachable === false);
  $('preflight').disabled = busy || !selected;
  for (const choice of $('employee-task-list').querySelectorAll('button,input')) choice.disabled = busy;
  for (const id of ['employee-import','employee-multi','employee-batch']) $(id).disabled = busy;
}
function resetFilters(ids, render) {
  for (const id of ids) $(id).value = '';
  void render();
}
function auditCatalog() {
  if (operator) return tasks;
  const combined = new Map(tasks.map(task => [task.audit_unit_id, task]));
  for (const row of importedProducts) {
    const task = row.task ?? matchAuditItem(row, tasks);
    if (task) combined.set(task.audit_unit_id, { ...task, ...(row.product_name && {product_name:row.product_name}) });
  }
  return [...combined.values()];
}
function batchButton() {
  $('employee-multi').setAttribute('aria-pressed', String(multiSelect));
  set('employee-multi', multiSelect ? '退出多选' : '多选');
  set('employee-batch', '批量初审' + (selectedUnits.size ? ' · ' + selectedUnits.size : ''));
}
function populateTasks() {
  if (catalogFailed) {
    activeTaskId = '';
    $('employee-task-list').replaceChildren();
    $('employee-import-pending').hidden = true;
    stateView($('audit-status'), 'error', { title: '商品清单暂时加载失败', compact: true,
      actions: [{ label: '重试', run: auditPage }] });
    setRunControls();
    return;
  }
  const query = $('task-filter').value.trim().toLowerCase();
  const previous = activeTaskId;
  const filter = operator ? '' : $('employee-status-filter').value;
  const matchesState = task => !filter || filter === (task.audit_state || task.workflow_status || 'pending') ||
    filter === task.supplier_state || filter === task.last_verdict || filter === 'supplier' && Boolean(task.supplier_state);
  const filtered = auditCatalog().filter(matchesState).filter(task => [productName(task), task.sku, task.rule_id, task.rule_version, task.audit_unit_id].join(' ').toLowerCase().includes(query));
  activeTaskId = filtered.some((task) => task.audit_unit_id === previous) ? previous : filtered[0]?.audit_unit_id || '';
  {
    clientPage($('employee-task-list'),filtered,[query,filter],visible=>$('employee-task-list').replaceChildren(...visible.map(task => {
      const row = element('div', '', 'employee-task-line');
      const choice = button('', () => {
        activeTaskId = task.audit_unit_id;
        void selectedTask();
      }, 'employee-task');
      choice.dataset.unit = task.audit_unit_id;
      choice.setAttribute('aria-pressed', String(task.audit_unit_id === activeTaskId));
      const sub = element('span', '', 'employee-task-meta');
      sub.append(element('small', task.rule_id + ' · ' + task.rule_version));
      if (task.material_pages != null) sub.append(element('span', task.material_pages + ' 页', 'pill info'));
      if (!operator) {
        const stages = {pending:'待审',running:'审单中',done:'已审',error:'审单中断',need_send_supplier:'待发补拍',waiting_supplier:'等供应商回件',need_review_receipt:'回件待复核'};
        if (task.material_state === 'awaiting_materials') sub.append(element('span','待补材料','pill info'));
        sub.append(element('span', stages[task.audit_state || task.workflow_status] || '待审', 'pill info'));
        if (task.supplier_state) sub.append(element('span',stages[task.supplier_state],'pill info'));
        if (task.last_verdict) sub.append(pill(task.last_verdict));
      }
      choice.append(element('strong', productName(task)), sub);
      if (!operator && multiSelect) {
        const check = element('input');
        check.type = 'checkbox';
        check.checked = selectedUnits.has(task.audit_unit_id);
        check.setAttribute('aria-label', '选择 ' + productName(task));
        check.addEventListener('change', () => {
          if (check.checked) selectedUnits.add(task.audit_unit_id);
          else selectedUnits.delete(task.audit_unit_id);
          batchButton();
        });
        row.append(check);
      }
      row.append(choice);
      return row;
    })));
    const pendingRows = (operator ? [] : importedProducts).filter(row => !row.task && !matchAuditItem(row, tasks) && (!filter || filter === 'pending')
      && [row.audit_unit_id, row.sku, row.product_name, row.rule_id].join(' ').toLowerCase().includes(query));
    const pending = $('employee-import-pending');
    pending.hidden = !pendingRows.length;
    clientPage(pending,pendingRows,[query,filter],visible=>pending.replaceChildren(...visible.map(row => {
      const item = element('div', '', 'employee-import-pending-row');
      item.append(element('strong', row.product_name || row.sku || row.audit_unit_id), button('添加原件', () => void prepareProduct(row), 'button small'),
        button('移除',()=>confirmAction(item,'移除待补原件商品？',async()=>{
          await api('/api/catalog/'+encodeURIComponent(row.id),{},'DELETE');
          await dissolveFor('pending',item);
          importedProducts=importedProducts.filter(product=>product.id!==row.id);
          populateTasks(); notify('已移除');
        }),'text-link'));
      return item;
    })));
  }
  setRunControls();
  if (filtered.length) { $('audit-status').replaceChildren(); $('audit-status').setAttribute('aria-busy', 'false'); }
  else stateView($('audit-status'), 'empty', { title: '没有匹配的商品', compact: true,
    actions: query ? [{ label: '清除筛选', run: () => resetFilters(['task-filter'], () => { populateTasks(); return selectedTask(); }) }] : [] });
}
function sourceImage(unit, materialId, caption, box, canExpand = true, pageIndex, thumbnail = false, runId, filename) {
  const figure = element('figure', '', 'figure');
  const frame = element('div', '', 'image-frame');
  const image = element('img', '', 'evidence-img');
  const imageUrl = apiPath(`/api/material?${qs({ unit, id: materialId, ...(runId ? {run:runId} : {}), ...(pageIndex == null ? {} : {page:pageIndex}) })}`);
  let retryAccess = true;
  image.alt = caption;
  image.loading = 'lazy';
  image.addEventListener('load', () => {
    frame.querySelector('.view-state')?.remove();
    frame.setAttribute('aria-busy', 'false');
    frame.dataset.image = 'ready';
  });
  image.addEventListener('error', async () => {
    let httpStatus;
    try { httpStatus = (await fetch(imageUrl, { method: 'HEAD' })).status; } catch { /* fallback */ }
    if (httpStatus === 401 && retryAccess) {
      retryAccess = false;
      if (await refreshSession().catch(() => null)) {
        image.removeAttribute('src');
        image.src = imageUrl;
        return;
      }
    }
    errorView(frame, Object.assign(new Error(httpStatus === 404 ? '所选材料或源页不存在。' : '图片加载失败。'), { status: httpStatus }), {
      compact: true, missingTitle: '材料不存在', retry: () => figure.replaceWith(sourceImage(unit, materialId, caption, box, canExpand, pageIndex, thumbnail, runId, filename)),
    });
  });
  stateView(frame, 'loading', { title: '正在读取源图', compact: true });
  frame.append(image);
  image.src = imageUrl;
  const markers=Array.isArray(box?.[0])?box:[box];
  for (const [index, bounds] of markers.entries()) {
    if (!Array.isArray(bounds) || bounds.length!==4) continue;
    const [x1, y1, x2, y2] = bounds;
    const marker = element('span', '', 'evidence-box');
    Object.assign(marker.style, { left: `${x1 * 100}%`, top: `${y1 * 100}%`, width: `${(x2 - x1) * 100}%`, height: `${(y2 - y1) * 100}%` });
    marker.dataset.evidenceIndex=String(index);
    frame.append(marker);
  }
  const heading = element('figcaption', caption);
  const reference = element('details', '', 'source-details');
  reference.setAttribute('data-optional-detail','');
  reference.append(element('summary','查看详情'),definitionList([
    ['原始文件名',filename], ...(operator ? [['材料编号',materialId]] : []),
  ]));
  if (canExpand) {
    const expand = button(thumbnail ? '' : '放大', () => {
      openEvidenceViewer(sourceImage(unit, materialId, caption, box, false, pageIndex, false, runId, filename));
    }, thumbnail ? 'thumbnail-expand' : 'button small image-expand');
    expand.setAttribute('aria-label', `放大图片 ${caption}`);
    if (thumbnail) frame.append(expand);
    else heading.append(expand);
  }
  figure.append(...(thumbnail ? [frame, heading] : [heading, frame]));
  if (filename || operator) figure.append(reference);
  return figure;
}
const viewer = $('evidence-viewer');
function openEvidenceViewer(content, title = '源材料') {
  set('viewer-title', title);
  const credential=content.classList.contains('proof-credential');
  viewer.toggleAttribute('data-credential',credential);
  $('viewer-close').setAttribute('aria-label',credential?'关闭核验凭证':'关闭图片');
  $('viewer-body').replaceChildren(content);
  if (!viewer.open) viewer.showModal();
}
const closeViewer = () => dismissDialog(viewer, 'floating-out');
$('viewer-close').addEventListener('click', closeViewer);
viewer.addEventListener('cancel', (event) => { event.preventDefault(); closeViewer(); });
installBackdropDismiss(viewer, closeViewer);
viewer.addEventListener('close', () => $('viewer-body').replaceChildren());
function auditReady(detail) {
  if (operator) {
    stateView($('audit-result'), 'empty', { title: '尚未执行审核', compact: true });
    return;
  }
  const summary = element('div', '', 'employee-audit-ready');
  summary.append(element('h3', detail?.title || '选择一件待审商品'));
  if (detail) {
    summary.append(element('p', productName(detail.task) + ' · ' + detail.materials.length + ' 页原件'),
      button('开始审单', () => $('audit').requestSubmit(), 'button primary'));
  }
  $('audit-result').setAttribute('aria-busy', 'false');
  $('audit-result').replaceChildren(summary);
}
async function selectedTask() {
  const request = ++taskRead;
  const unit = activeTaskId;
  selectedAudit = undefined;
  $('operator-audit-rule').disabled = true;
  $('audit-supplier').hidden = operator || !unit;
  const product = auditCatalog().find(task=>task.audit_unit_id===unit);
  const supplement = $('audit-supplier');
  supplement.href = '#supplier?' + qs(product?.supplier_case_id ? {id:product.supplier_case_id} : {new:'1',unit});
  supplement.textContent = product?.supplier_case_id ? '查看正在跟进的补拍' : '发起供应商补拍';
  for (const choice of $('employee-task-list').querySelectorAll('button')) {
    choice.setAttribute('aria-pressed', String(choice.dataset.unit === unit));
  }
  if (lastAuditRun?.prediction?.audit_unit_id !== unit) lastAuditRun = undefined;
  if (!lastAuditRun || !unit) auditReady();
  $('task-detail').hidden = true;
  $('employee-audit-source').hidden = true;
  $('employee-audit-approvals').hidden = true;
  setRunControls();
  if (!unit) return;
  try {
    const detail = await api(`/api/task?${qs({ unit })}`);
    if (request !== taskRead) return;
    selectedAudit = { ...detail, task: auditCatalog().find(task => task.audit_unit_id === unit) };
    set('task-rule-summary', detail.title + ' · ' + ruleVersionLabel(selectedAudit.task.rule_id, selectedAudit.task.rule_version));
    const excerpt = readableRuleReferences(detail.rule,{verdicts:true}).trim().replace(/\s+/g, ' ');
    const letters = Array.from(excerpt);
    set('task-rule-excerpt', letters.length <= 120 ? excerpt : letters.slice(0, 120).join('') + '…');
    $('operator-audit-rule').disabled = false;
    $('task-materials-title').hidden = !detail.materials.length;
    $('materials').replaceChildren(...detail.materials.map((material) => {
      const item = element('li');
      const caption = [materialNames[material.role] || '商品材料','第 '+material.page_index+' 页'].filter(Boolean).join(' · ');
      item.append(sourceImage(unit, material.material_id, caption, undefined, true, material.page_index, true, undefined, material.name));
      return item;
    }));
    $('task-detail').hidden = false;
    $('employee-audit-source').hidden = false;
    if (!operator) {
      void refreshAuditApprovals(unit);
      const runId = product?.last_run_id;
      if (runId) void restoreProductRun(runId,request);
      else if (!auditBusy) auditReady(selectedAudit);
    }
  } catch (error) {
    if (request === taskRead) errorView($('audit-status'), error, { retry: selectedTask, compact: true, missingTitle: '未找到该商品' });
  }
}

async function restoreProductRun(id, request) {
  try {
    const row = await api('/api/runs/'+id);
    if (request!==taskRead || page!=='audit') return;
    renderRun($('audit-result'),row);
    if (row.state==='running') {
      setTimeout(()=>{if (request===taskRead && page==='audit') void restoreProductRun(id,request);},1800);
    } else if (row.state==='error' && row.can_retry && !operator) {
      $('audit-result').append(button('继续上次审单',()=>executeAudit(row.product_unit,id,undefined,true),'button small'));
    }
  } catch (error) {
    if (request===taskRead && page==='audit') errorView($('audit-result'),error,{compact:true,retry:()=>restoreProductRun(id,request)});
  }
}
$('operator-audit-rule').addEventListener('click', () => {
  if (!selectedAudit) return;
  void ruleDetail({ ...selectedAudit.task, artifact_version: selectedAudit.version });
});
const manualDecisionLabels = { pass: '人工终审 · 通过', reject: '人工终审 · 驳回', ambiguous: '人工终审 · 待确认', return_for_supplement: '运营退回 · 要求补正' };
function renderManualReviewSection(target, row, materials) {
  const section = element('section', '', 'employee-rule-checks');
  const reviews = row.manual_reviews ?? [];
  if (reviews.length) {
    section.append(element('h3', '运营人工终审记录'));
    const list = element('ul');
    for (const rev of reviews) {
      const item = element('li');
      const tone = rev.decision === 'return_for_supplement' ? 'review' : rev.decision;
      item.append(pill(tone, manualDecisionLabels[rev.decision] || rev.decision), ' ',
        element('strong', rev.reviewer_name), ' · ', element('time', time(rev.created_at)),
        element('p', rev.note));
      if (rev.supplier_case_id) {
        const caseLink = element('a', '打开关联补证单', 'text-link');
        caseLink.href = '#supplier?id=' + encodeURIComponent(rev.supplier_case_id);
        item.append(caseLink);
      }
      list.append(item);
    }
    section.append(list);
  }
  if (operator && row.run_id && row.state !== 'running') {
    const opsBox = element('div', '', 'actions');
    const reviewPanel = element('details', '', 'inspection-disclosure');
    reviewPanel.append(element('summary', '运营人工终审 / 退回补正'));
    const form = element('form', '', 'form-stack');
    const decision = element('select');
    for (const [val, txt] of [
      ['pass', '人工终审：通过'],
      ['reject', '人工终审：驳回'],
      ['ambiguous', '人工终审：维持待确认'],
      ...(materials.length ? [['return_for_supplement', '退回要求补正（自动建补拍单）']] : []),
    ]) decision.append(new Option(txt, val));
    const supplementFields = element('div', '', 'form-stack');
    supplementFields.hidden = true;
    const matSelect = element('select');
    materials.forEach((m, idx) => matSelect.append(new Option((materialNames[m.role] || '商品材料') + ' · 第 ' + m.page_index + ' 页' + (m.name ? ' · ' + m.name : ''), String(idx))));
    const issueSelect = element('select');
    for (const [v, t] of [['conflict', '两份材料的信息不一致'], ['missing', '缺少材料或字段'], ['blurred', '文字模糊看不清'], ['cropped', '画面被裁切不完整'], ['mismatch', '无法对应到具体商品']])
      issueSelect.append(new Option(t, v));
    const langSelect = element('select');
    langSelect.append(new Option('中英双语', 'bilingual'), new Option('仅中文', 'zh'));
    const wrapField = (text, el) => { const l = element('label', text, 'form-field'); l.append(el); return l; };
    supplementFields.append(wrapField('补拍原页', matSelect), wrapField('补拍原因', issueSelect), wrapField('供应商语言', langSelect));
    decision.addEventListener('change', () => { supplementFields.hidden = decision.value !== 'return_for_supplement'; });
    const note = element('textarea');
    note.rows = 3;
    note.required = true;
    note.maxLength = 1000;
    note.placeholder = '写明人工复核结论依据，或需要员工/供应商补正的具体位置与要求…';
    const save = element('button', '提交运营终审', 'button primary');
    save.type = 'submit';
    const msg = element('p', '', 'response');
    msg.setAttribute('role', 'status');
    form.append(wrapField('终审决定', decision), supplementFields, wrapField('终审说明 / 补正要求', note), save, msg);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled || !note.value.trim()) return;
      busy(save, true);
      msg.textContent = decision.value === 'return_for_supplement' ? '正在提交并生成补证单…' : '正在提交人工终审…';
      try {
        const chosen = materials[Number(matSelect.value)];
        const payload = {
          decision: decision.value, note: note.value.trim(),
          ...(decision.value === 'return_for_supplement' && chosen ? {
            material: chosen.material_id, page: chosen.page_index, issue: issueSelect.value, language: langSelect.value,
          } : {}),
        };
        const result = await api('/api/runs/' + encodeURIComponent(row.run_id) + '/review', payload);
        notify(result.supplier_case_id ? '已退回补正并创建补拍单' : '运营人工终审已保存');
        const refreshed = await api('/api/runs/' + encodeURIComponent(row.run_id));
        renderRun(target, refreshed);
        if (page === 'history') void history();
      } catch (error) { msg.textContent = error.message; }
      finally { busy(save, false); }
    });
    reviewPanel.append(form);
    section.append(reviewPanel);

    if (row.can_correct) {
      const correctPanel = element('details', '', 'inspection-disclosure');
      correctPanel.append(element('summary', '基于本条记录发起规则纠偏'));
      const cForm = element('form', '', 'form-stack');
      const author = element('input');
      author.maxLength = 200;
      author.required = true;
      author.value = $('employee-menu-name')?.textContent || '';
      const proposal = element('textarea');
      proposal.rows = 3;
      proposal.maxLength = 2000;
      proposal.required = true;
      proposal.placeholder = '说明本次 AI 误判原因及规则正确判法，系统将基于当前规则生成待发布修订版本…';
      const cSave = element('button', '生成规则修订版本', 'button primary');
      cSave.type = 'submit';
      const cMsg = element('p', '', 'response');
      cMsg.setAttribute('role', 'status');
      cForm.append(wrapField('提出人', author), wrapField('纠偏说明', proposal), cSave, cMsg);
      cForm.addEventListener('submit', async event => {
        event.preventDefault();
        if (cSave.disabled) return;
        busy(cSave, true);
        cMsg.textContent = '正在核对规则并生成修订候选…';
        try {
          const version = await api('/api/releases/corrections', {
            run_id: row.run_id, unit: row.audit_unit_id, author: author.value.trim(), description: proposal.value.trim(),
          });
          notify(version.action === 'changed' ? '已生成规则修订版本，可在版本发布页验证上线' : '已核对纠偏说明，当前规则未改动');
          if (drawerPanel.open) closeDrawer();
          location.hash = '#releases?candidate=' + encodeURIComponent(version.id);
        } catch (error) { cMsg.textContent = error.message; }
        finally { busy(cSave, false); }
      });
      correctPanel.append(cForm);
      section.append(correctPanel);
    }
    if (opsBox.childElementCount) section.append(opsBox);
  }
  if (section.childElementCount) target.append(section);
}

function renderRun(target, row) {
  const prediction = row?.prediction;
  target.toggleAttribute('data-has-evidence', Boolean(prediction?.evidence?.length && prediction.execution_status==='completed'));
  if (!prediction) {
    stateView(target, row?.state === 'running' ? 'loading' : 'empty', { title: row?.state === 'running' ? '审核执行中' : '暂无审核结果', compact: true });
    return;
  }
  const { label, reason, evidence, audit_unit_id: unit, rule_id, rule_version, artifact_version } = prediction;
  if (prediction.execution_status === 'error') {
    const product = row.product_unit ?? unit;
    const retry = target.id==='audit-result' && product===activeTaskId ? ()=>{if (activeTaskId===product) $('audit').requestSubmit();} : undefined;
    errorView(target,Object.assign(new Error(reason),{code:prediction.error_code,traceId:row.trace?.trace_id}),
      {trace:inOperations()?traceDetail:undefined,compact:true,...(retry && {retry,retryLabel:'重新审单'})});
    if (!operator && row.approval && target.id !== 'audit-result') target.append(auditApprovalEntry(row.approval));
    return;
  }
  target.setAttribute('aria-busy', 'false');
  const materials = row.materials ?? (selectedAudit?.task?.audit_unit_id === unit ? selectedAudit.materials : []) ?? [];
  const roleOf = proof => materials.find(m => m.material_id === proof.material_id && m.page_index === proof.page_index)?.role;
  const compact = target.id === 'agent-proof';
  const links = element('div', '', 'actions audit-result-actions');
  const primaryActions = element('div', '', 'actions audit-result-primary');
  const inspect = inOperations();
  const ruleLink = completeRuleLink(prediction);
  const heading = element('div', '', 'audit-verdict-heading');
  const status=displayVerdict(prediction);
  heading.dataset.verdict = status;
  const badge = element('strong', auditPresentation.get(status)?.title ?? '审核结果', 'result-verdict');
  const caption=materialCaptions(materials,materialNames);
  let locateEvidence;
  const alignment=auditAlignment(row,prediction,evidence,caption,{
    onOpenRule:openAuditRuleSource,onEvidence:(index,focus)=>locateEvidence?.(index,focus),
  });
  heading.append(badge,alignment.headline,primaryActions);
  if (operator) {
    primaryActions.append(ruleLink);
    links.append(button('导出审单报告', () => downloadAuditReport(row), 'button small'));
    if (inspect && row.trace?.trace_id) links.append(button('查看运行链路', () => traceDetail(row.trace.trace_id)));
    if (row.submitted_by) {
      links.append(element('span', '提交人 · ' + row.submitted_by, 'muted'));
    }
    if (row.test_run && row.run_id && row.state !== 'running') links.append(button('清理验证记录', () => confirmAction(links, '移除这条验证记录？', async () => {
      await api('/api/runs/' + row.run_id, {}, 'DELETE');
      await dissolveFor('verification',heading);
      if (drawerPanel.contains(target)) closeDrawer();
      else if (target.id==='audit-result' && lastAuditRun?.run_id===row.run_id) {
        lastAuditRun = null;
        stateView(target,'empty',{title:'暂无审核结果',compact:true});
      }
      notify('验证记录已移除');
      if (page === 'history') await history();
    }), 'button small'));
  } else {
    const follow = element('a', '在对话中追问');
    follow.href = '#chat?' + qs({ unit, run: row.run_id ?? '' });
    const supplement = element('a', '发起补证');
    const action = auditNextAction(prediction);
    const conflict = action!=='feedback' && (/conflict|mismatch/.test(prediction.reason_code) || /不一致|对不上/.test(reason));
    const issue = conflict ? 'conflict' : /missing|absent/.test(prediction.reason_code) ? 'missing' :
      /unreadable|blur/.test(prediction.reason_code) ? 'blurred' : '';
    const first = (conflict && evidence.find(item=>roleOf(item)==='certificate_pages')) || evidence[0];
    const note=label==='pass' ? '' : (auditSummary(prediction) || readableRuleReferences(reason,{verdicts:true})).slice(0,500);
    supplement.href = '#supplier?' + qs({ new: '1', unit, issue, note, ...(first ? { material: first.material_id, page: first.page_index } : {}) });
    const actions = new Map([['supplier',supplement],['conversation',follow]]);
    if (action==='feedback') actions.set('feedback',button('反馈规则冲突',()=>showRuleFeedback(prediction,auditSummary(prediction))));
    const primary = actions.get(action) ?? follow;
    const secondary = [...actions.values()].filter(link=>link!==primary);
    primary.className = 'button primary';
    for (const link of secondary) link.className = 'text-link';
    primaryActions.append(primary);
    const report = button('下载审单报告', () => downloadAuditReport(row), 'button small');
    if (compact) {
      const rerun = button('重新审单', () => {
        requestedRerun = row.product_unit ?? unit;
        activateRoute('#audit?' + qs({ unit:requestedRerun }));
      },'result-menu-item');
      const credential = button('核验凭证',()=>openEvidenceViewer(
        auditCredential(prediction,row.artifact_sha256 ?? row.trace?.artifact_sha256),'核验凭证'),'result-menu-item');
      const menu = element('div','','result-action-menu');
      menu.popover = 'auto';
      menu.setAttribute('aria-label','审单操作');
      const more = button('', () => {});
      more.className = 'button small result-more';
      more.setAttribute('aria-label','更多操作');
      more.popoverTargetElement = menu;
      more.append(icon('more'));
      for (const action of [...secondary,ruleLink,report]) action.className = 'result-menu-item';
      menu.append(...secondary,credential,rerun,ruleLink,report);
      menu.addEventListener('click',event=>{ if(event.target.closest('button,a')) menu.hidePopover(); });
      primaryActions.append(more,menu);
    } else links.append(...secondary,ruleLink,report);
    if (target.id === 'audit-result') {
      links.append(button('重新审单', () => {
        if (activeTaskId === (row.product_unit ?? unit)) $('audit').requestSubmit();
      }));
    }
  }
  const hero=element('section','','result-overview proof-overview');
  hero.append(heading,alignment.grid);
  if (!compact) hero.append(auditMeta(prediction,row.artifact_sha256 ?? row.trace?.artifact_sha256));
  target.replaceChildren(hero);
  const proof=element('section','','proof-stage');
  if (alignment.proofs.length) {
    const {stage,select}=auditEvidence(alignment.proofs,{
      url:item=>apiPath('/api/material?'+qs({unit,id:item.material_id,page:item.page_index,...(row.run_id&&{run:row.run_id})})),
      caption,focusValues:alignment.focusValues,tone:status,onExpand:openEvidenceViewer,onSelect:alignment.markSelected,
    });
    locateEvidence=select;
    proof.append(stage);
  }
  if (!operator && row.run_id) proof.append(auditFeedback(row.run_id,prediction,{compact:true,grouped:true}));
  if (proof.childElementCount) target.append(proof);
  if (links.childElementCount) target.append(links);
  renderManualReviewSection(target, row, materials);
  if (!operator && row.approval && target.id !== 'audit-result') target.append(auditApprovalEntry(row.approval));
  const meta=element('details','','inspection-disclosure audit-execution-details');
  meta.setAttribute('data-optional-detail','');
  meta.append(element('summary','查看审单详情'),definitionList([
    ['耗时',duration(prediction.latency_ms)],['估算成本',prediction.cost_units==null?null:Number(prediction.cost_units).toFixed(6)],
  ]));
  if (!compact) target.append(meta);
  if (inspect) {
    const raw = element('details');
    raw.setAttribute('data-optional-detail','');
    raw.append(element('summary', '技术详情'), element('div', `规则版本识别码 ${artifact_version}`, 'mono'));
    if (row.trace?.artifact_sha256) raw.append(element('div', `SHA-256 ${row.trace.artifact_sha256}`, 'mono'));
    raw.append(element('pre', JSON.stringify(prediction, null, 2), 'mono'));
    target.append(raw);
  }
}
async function auditPage() {
  if (auditBusy) return;
  setRunControls(true);
  const wait = setTimeout(() => stateView($('audit-status'), 'loading', { title: '正在读取待审商品', compact: true }), 125);
  try {
    if (!operator) {
      try { await loadCatalog(); }
      catch {
        catalogFailed = true;
        tasks = [];
        populateTasks();
        void selectedTask();
        return;
      }
      catalogFailed = false;
    }
    tasks = await api('/api/tasks');
    const loaded = new Set(auditCatalog().map(task => task.audit_unit_id));
    for (const unit of selectedUnits) if (!loaded.has(unit)) selectedUnits.delete(unit);
    batchButton();
    const requestedUnit = new URLSearchParams(location.hash.split('?')[1]).get('unit');
    if (requestedUnit && loaded.has(requestedUnit)) activeTaskId = requestedUnit;
    populateTasks();
    await selectedTask();
    if (!operator) void watchBatch();
  } catch (error) {
    tasks = []; activeTaskId = ''; $('employee-task-list').replaceChildren();
    errorView($('audit-status'), error, { retry: auditPage, compact: true });
  } finally {
    clearTimeout(wait);
    setRunControls(false);
  }
}

async function loadCatalog() {
  const previous = legacyEmployeeStorage('audit-import', []);
  if (!previous.length) { importedProducts = await api('/api/catalog'); return; }
  for (let index=0;index<previous.length;index+=500)
    importedProducts = await api('/api/catalog', {rows:previous.slice(index,index+500)});
  localStorage.removeItem('o2:' + employeeScope + ':audit-import');
}

async function prepareProduct(row) {
  const show = drawer('补齐商品材料');
  try {
    const rules = await api('/api/memory');
    if (!rules.length) throw new Error('请先发布这件商品适用的规则。');
    show(target => {
      const form = element('form','','form-stack');
      const rulesByVersion = new Map(rules.map(item=>[item.rule_id+'@'+item.rule_version,item]));
      const rule = element('select');
      for (const [key,item] of rulesByVersion)
        rule.append(new Option(item.rule_id + ' · ' + item.rule_version + ' · ' + item.title,key));
      const match = [...rulesByVersion].find(([key,item]) => row.rule_id === key || row.rule_id === item.rule_id);
      if (match) rule.value = match[0];
      const dateField = element('input');
      dateField.type = 'date';
      dateField.required = true;
      dateField.value = new Date().toISOString().slice(0,10);
      const declarations = element('div','','form-stack');
      let fields = [];
      let materialFields = [];
      let request = 0;
      let loadingFields = true;
      let uploading = 0;
      const submit = element('button','保存商品材料','button primary');
      submit.type = 'submit';
      const message = element('p','','response');
      message.setAttribute('role','status');
      const label = (text,input) => { const node=element('label',text,'form-field'); node.append(input); return node; };
      const syncSubmit = () => {submit.disabled=loadingFields || uploading>0;};
      function makeInput(field) {
        const input = element(['boolean','choice'].includes(field.type)?'select':'input');
        if (field.type==='boolean') input.append(new Option('请选择',''),new Option('是','true'),new Option('否','false'));
        else if (field.type==='choice') input.append(new Option('请选择',''),...field.choices.map(([value,text])=>new Option(text,value)));
        else if (field.type==='number') {input.type='number';input.step='any';}
        else if (field.type==='date') input.type='date';
        else if (field.type==='list') input.placeholder='多项之间用逗号分隔';
        return input;
      }
      function readField({type,input}) {
        const value=input.value.trim();
        if (!value) return;
        if (type==='number') return Number(value);
        if (type==='boolean') return value==='true';
        if (type==='list') return value.split(/[,，、]+/).map(item=>item.trim()).filter(Boolean);
        return value;
      }
      async function loadFields() {
        const expected = ++request;
        const item = rulesByVersion.get(rule.value);
        loadingFields = true;
        syncSubmit();
        try {
          const detail = await api('/api/rule?' + qs({id:item.rule_id,version:item.rule_version}));
          if (expected!==request) return;
          const requirements = detail.requirements ?? [];
          fields = requirements.filter(field=>field.scope!=='material' && field.key!=='review_date').map(field=>{
            const input = makeInput(field);
            const existing = field.key.split('.').reduce((value,key)=>value?.[key],row.declaration);
            if (existing != null) input.value = String(existing);
            return {...field,input};
          });
          materialFields = requirements.filter(field=>field.scope==='material');
          declarations.replaceChildren(...fields.map(field=>label(field.label,field.input)));
          for (const group of groups) for (const entry of group.files) showDetails(entry);
          loadingFields = false;
          syncSubmit();
        } catch (error) { if (expected===request) message.textContent=error.message; }
      }
      rule.addEventListener('change',()=>void loadFields());
      form.append(label('适用规则',rule),label('审核日期',dateField),declarations);
      const endpoint = '/api/catalog/' + row.id;
      const cache = new WeakMap();
      function showDetails(entry) {
        entry.details.replaceChildren();
        for (const field of materialFields) {
          if (field.type==='line') {
            if (entry.role!=='package_photos' || !entry.file.media_type.startsWith('image/')) continue;
            entry.marking ??= markOpeningLines(entry.file.name,apiPath('/api/chat/files/'+entry.file.id+'?preview=1'));
            entry.details.append(entry.marking.field);
          } else {
            if (!entry.inputs.has(field.key)) entry.inputs.set(field.key,{...field,input:makeInput(field)});
            entry.details.append(label(field.label,entry.inputs.get(field.key).input));
          }
        }
      }
      const groups = [['package_photos','包装照片'],['product_photos','商品照片'],['tag_photos','附签照片'],
        ['label_photos','标签照片'],['certificate_pages','证明文件']].map(([role,title])=>{
        const input = element('input');
        input.type='file';
        input.multiple=true;
        input.accept='.png,.jpg,.jpeg,.webp,.bmp,.pdf,.zip,.7z,.rar,.tar,.tgz,.gz,.bz2,.xz';
        const entries=element('div','','form-stack');
        const group={files:[]};
        input.addEventListener('change',async()=>{
          input.disabled=true;
          uploading++;
          syncSubmit();
          message.textContent='正在保存材料和读取页数…';
          try {
            const selected=[];
            for (const file of input.files) {
              let saved=cache.get(file);
              if (!saved) {
                const path=apiPath(endpoint+'/upload?'+qs({name:file.name}));
                let response=await fetch(path,{method:'POST',body:file});
                if (response.status===401 && await refreshSession()) response=await fetch(path,{method:'POST',body:file});
                const body=await response.json();
                if (!response.ok) throw new Error(body.message || '这份材料没有保存，请重试。');
                saved=body.files.filter(item=>item.media_type.startsWith('image/') || item.media_type==='application/pdf');
                cache.set(file,saved);
              }
              for (const item of saved) {
                const pages=item.media_type==='application/pdf' ? materialPageInput(item) : undefined;
                const panel=element('section','','form-stack');
                const details=element('div','','form-stack');
                panel.append(pages?.label ?? element('strong',item.name),details);
                const entry={file:item,role,pages,panel,details,inputs:new Map()};
                showDetails(entry);
                selected.push(entry);
              }
            }
            group.files=selected;
            entries.replaceChildren(...selected.map(entry=>entry.panel));
            message.textContent=selected.length ? '材料已保存。' : '请选择照片或 PDF。';
          } catch (error) {message.textContent=error.message;}
          finally {input.disabled=false;uploading--;syncSubmit();}
        });
        form.append(label(title,input),entries);
        return group;
      });
      void loadFields();
      form.append(submit,message);
      form.addEventListener('submit',async event => {
        event.preventDefault();
        submit.disabled = true;
        try {
          const values = Object.create(null);
          for (const field of fields) {
            const value=readField(field);
            if (value===undefined) continue;
            const parts=field.key.split('.');
            const parent=parts.slice(0,-1).reduce((object,name)=>object[name]??=Object.create(null),values);
            parent[parts.at(-1)]=value;
          }
          const materials=[], context=Object.create(null), lines=[];
          for (const entry of groups.flatMap(group=>group.files)) {
            const {file,role,marking}=entry;
            const picked=entry.pages?.pages() ?? [];
            if (picked.length) materials.push(...picked.map(page=>({id:file.id,role,page})));
            else materials.push({id:file.id,role});
            const declaration=Object.create(null);
            for (const field of materialFields) {
              const input=entry.inputs.get(field.key);
              if (!input) continue;
              const value=readField(input);
              if (value!==undefined) declaration[field.key.split('.').at(-1)]=value;
            }
            if (Object.keys(declaration).length) context[file.id]=declaration;
            if (marking && materialFields.some(field=>field.type==='line')) {
              if (marking.hasUnfinished()) throw new Error('请在《'+file.name+'》上点选开封线的另一端。');
              lines.push(...marking.lines.map(line=>({...line,material_id:file.id,page_index:1})));
            }
          }
          if (Object.keys(context).length) values.material_context=context;
          if (lines.length) values.opening_cut_lines=lines;
          if (!materials.length) throw new Error('请添加至少一份原件。');
          const item = rulesByVersion.get(rule.value);
          importedProducts = await api(endpoint,{rule:item.rule_id,version:item.rule_version,review_date:dateField.value,metadata:values,materials,revision:row.revision},'PATCH');
          closeDrawer();
          activeTaskId = 'product-'+row.id;
          populateTasks();
          await selectedTask();
        } catch (error) {
          message.textContent = error.message;
          if (error.code === 'revision_conflict') {
            message.append(' ', button('重新打开', async () => {
              try {
                await loadCatalog();
                const updated = importedProducts.find(product => product.id === row.id);
                if (!updated) throw new Error('找不到这件商品。');
                prepareProduct(updated);
              } catch (refreshError) { message.textContent = refreshError.message; }
            }, 'button small'));
          }
        } finally { submit.disabled = false; }
      });
      target.replaceChildren(form);
    });
  } catch (error) { show(target=>errorView(target,error,{retry:()=>prepareProduct(row)})); }
}

function importAuditList() {
  const scope = employeeScope;
  drawer('批量导入商品')(target => {
    const form = element('form', '', 'form-stack');
    const drop = element('div', '', 'employee-import-drop');
    const input = element('input');
    input.id = 'employee-import-file';
    input.type = 'file';
    input.accept = '.csv,.jsonl,.txt';
    const name = element('label', '拖入或选择 CSV、JSONL、TXT 清单');
    name.htmlFor = input.id;
    drop.append(name, input, element('small', '清单需包含 SKU 或商品编号，也可填写商品名称和规则编号。'));
    const message = element('p', '', 'response');
    message.setAttribute('aria-live', 'polite');
    const preview = element('div', '', 'employee-import-preview');
    const confirm = element('button', '确认导入', 'button primary');
    confirm.type = 'submit';
    confirm.disabled = true;
    const actions = element('div', '', 'actions');
    actions.append(confirm, button('取消', closeDrawer, 'button'));
    let rows = [];
    let request = 0;
    function rejected(error) {
      rows = [];
      confirm.disabled = true;
      preview.replaceChildren();
      message.dataset.tone = 'error';
      message.textContent = error.message;
    }
    async function read(files) {
      const ticket = ++request;
      confirm.disabled = true;
      preview.replaceChildren();
      delete message.dataset.tone;
      if (!files.length) { message.textContent = ''; return; }
      try {
        if (files.length !== 1) throw new Error('请每次导入一份清单。');
        const [file] = files;
        if (file.size > 2 * 1024 * 1024) throw new Error('清单大小不能超过 2 MB。');
        const contents = await file.text();
        if (ticket !== request) return;
        rows = parseAuditList(contents, file.name);
        const matched = rows.map(row => matchAuditItem(row, tasks));
        const count = matched.filter(Boolean).length;
        message.textContent = rows.length + ' 件商品 · ' + count + ' 件可初审 · ' + (rows.length - count) + ' 件待关联原件';
        table(preview, ['SKU / 商品编号', '商品名称', '匹配规则', '状态'], rows.map((row, index) => [
          row.sku || row.audit_unit_id, row.product_name || (matched[index] && productName(matched[index])),
          matched[index] ? matched[index].rule_id + ' · ' + matched[index].rule_version : row.rule_id || '—',
          pill(matched[index] ? 'completed' : 'info', matched[index] ? '可初审' : '待关联原件'),
        ]));
        confirm.disabled = false;
      } catch (error) { if (ticket === request) rejected(error); }
    }
    installFileDrop(drop, read, rejected);
    input.addEventListener('change', () => void read([...input.files]));
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!rows.length || confirm.disabled || scope !== employeeScope) return;
      confirm.disabled = true;
      try {
        importedProducts = await api('/api/catalog',{rows});
        catalogFailed = false;
        closeDrawer();
        populateTasks();
        if (!lastAuditRun) void selectedTask();
        notify('已导入 ' + rows.length + ' 件商品');
      } catch (error) { message.textContent = error.message; }
      finally { confirm.disabled = false; }
    });
    form.append(drop, message, preview, actions);
    target.replaceChildren(form);
  });
}
$('employee-import').addEventListener('click', importAuditList);
function setMultiSelect(enabled) {
  multiSelect = enabled;
  if (!enabled) selectedUnits.clear();
  batchButton();
  populateTasks();
}
$('employee-multi').addEventListener('click', () => setMultiSelect(!multiSelect));
let batchFetch = 0;
const batchHistory = $('employee-batch-history');
batchHistory.addEventListener('change', () => { if (batchHistory.value) void watchBatch(batchHistory.value); });
async function batchAction(id, action, control) {
  control.disabled = true;
  try { const result = await api('/api/audit-batches/' + id + '/' + action,{}); await watchBatch(result.id); }
  catch (error) { notify(error.message,'error'); }
  finally { control.disabled = false; }
}

async function watchBatch(id) {
  clearTimeout(batchTimer);
  const ticket = ++batchFetch;
  try {
    const [batch, history] = await Promise.all([
      api('/api/audit-batches' + (id ? '/' + id : '?latest=1')),
      api('/api/audit-batches'),
    ]);
    if (ticket !== batchFetch || page !== 'audit') return;
    $('employee-batch-panel').hidden = !batch;
    if (!batch) return;
    batchHistory.replaceChildren(...history.map(row => {
      const option = element('option',new Date(row.created_at).toLocaleString('zh-CN')+' · '+row.finished+'/'+row.total);
      option.value = row.id;
      return option;
    }));
    batchHistory.value = batch.id;
    const done = batch.items.filter(item=>['completed','error','cancelled'].includes(item.state)).length;
    const controls = $('employee-batch-actions');
    controls.replaceChildren();
    const exportedCount = batch.items.filter(item => item.prediction).length;
    if (exportedCount) {
      const link = element('a','导出本批结果','button small');
      link.href = apiPath('/api/audit-batches/' + batch.id + '/export');
      controls.append(link);
      if (exportedCount < batch.items.length) controls.append(element('span',`可导出 ${exportedCount} / ${batch.items.length} 件`,'muted'));
    }
    if (done < batch.items.length) controls.append(button('取消批次', event => void batchAction(batch.id,'cancel',event.currentTarget),'button small'));
    if (done === batch.items.length && batch.items.some(row=>['error','cancelled'].includes(row.state)))
      controls.append(button('重试未完成', event => void batchAction(batch.id,'retry',event.currentTarget),'button small'));
    clientPage($('employee-batch-results'),batch.items,batch.id,visible=>{
    const list = element('ol','','employee-batch-list');
    for (const row of visible) {
      const item = element('li');
      const state = row.state === 'running' ? '审单中' : row.state === 'queued' ? '排队中'
        : row.state === 'cancelled' ? '已取消' : row.state === 'error' ? '执行失败' : labels[row.prediction?.label] ?? '已完成';
      item.append(element('strong',productName(auditCatalog().find(item=>item.audit_unit_id===row.audit_unit_id) || row)),
        pill(row.prediction?.label || row.state,state));
      const actions = element('div','','actions');
      if (row.prediction) actions.append(button('查看结论',()=>runDetail(row.run_id)));
      if (row.prediction?.execution_status === 'completed') actions.append(button('导出报告',()=>downloadAuditReport(row)));
      item.append(actions);
      list.append(item);
    }
    $('employee-batch-results').replaceChildren(list);
    });
    set('employee-batch-progress',done+' / '+batch.items.length);
    if (done<batch.items.length) batchTimer=setTimeout(()=>void watchBatch(batch.id),1400);
    else window.dispatchEvent(new Event('o2:agent-refresh'));
  } catch (error) {
    if (ticket !== batchFetch || page !== 'audit') return;
    $('employee-batch-panel').hidden = false;
    errorView($('employee-batch-results'),error,{retry:()=>watchBatch(id),compact:true});
  }
}

$('employee-batch').addEventListener('click', async () => {
  if (auditBusy) return;
  if (!selectedUnits.size) {
    setMultiSelect(true);
    $('employee-task-list').querySelector('input[type=checkbox]')?.focus();
    return;
  }
  setRunControls(true);
  try {
    const {id} = await api('/api/audit-batches',{units:[...selectedUnits]});
    await watchBatch(id);
  } catch (error) { notify(error.message,'error'); }
  finally { setRunControls(false); }
});

function downloadAuditReport(row) {
  const prediction = row.prediction;
  const title = productName(auditCatalog().find(item => item.audit_unit_id === prediction.audit_unit_id) || { ...prediction, ...row });
  const literal = value => String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/[\\`*_\[\]<>]/g, '\\$&');
  const evidence = (prediction.evidence || []).map(proof => {
    const source = new URL('/api/material?' + qs({ unit: prediction.audit_unit_id, id: proof.material_id, page: proof.page_index, ...(row.run_id ? {run:row.run_id} : {}) }), location.origin);
    const material = row.materials?.find(item=>item.material_id===proof.material_id && item.page_index===proof.page_index);
    return '- ' + literal(materialNames[material?.role] || '商品材料') + ' · ' + (material?.name ? literal(material.name) + ' · ' : '') + '第 ' + proof.page_index + ' 页 · ' + literal(proof.fact) + ' · [查看原件](' + source.href + ')';
  });
  const report = [
    '# 商品审单报告', '', '- 商品：' + literal(title), '- 规则：' + literal(ruleVersionLabel(prediction.rule_id, prediction.rule_version)),
    '- 结论：' + literal(auditPresentation.get(displayVerdict(prediction))?.title || '待确认'), ...(row.created_at ? ['- 审核时间：' + time(row.created_at)] : []),
    '', '## 审核依据', '', literal(readableRuleReferences(prediction.reason,{verdicts:true})), '', '## 原页证据', '', ...(evidence.length ? evidence : ['暂无原页引用。']), '',
  ].join('\n');
  const url = URL.createObjectURL(new Blob([report], { type: 'text/markdown;charset=utf-8' }));
  const link = element('a');
  link.href = url;
  link.download = '审单报告-' + title.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').slice(0, 60) + '.md';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
$('employee-status-filter').addEventListener('change', () => { populateTasks(); void selectedTask(); });
$('task-filter').addEventListener('input', () => { populateTasks(); void selectedTask(); });
function approvalMaterials(materials) {
  const groups = new Map();
  for (const { role, page_index } of materials) {
    if (!groups.has(role)) groups.set(role, []);
    groups.get(role).push(page_index);
  }
  return [...groups.entries()].map(([role, pages]) => (materialNames[role] || '原件') + ' · 第 ' + [...new Set(pages)].join('、') + ' 页');
}
function auditApprovalEntry(approval) {
  const item = element('div', '', 'audit-approval-entry');
  const head = element('div', '', 'audit-approval-heading');
  head.append(element('strong', '执行商品初审'), pill(approval.decision === 'allowed' ? 'completed' : 'info', approval.decision === 'allowed' ? '已允许' : '已跳过'),
    element('time', time(approval.created_at)));
  item.append(head);
  const pages = approvalMaterials(approval.materials);
  if (pages.length) item.append(element('p', pages.join('；'), 'muted'));
  return item;
}
async function refreshAuditApprovals(unit) {
  const ticket = ++approvalRead;
  const target = $('employee-audit-approval-list');
  const valid = () => ticket === approvalRead && activeTaskId === unit;
  try {
    const approvals = await api('/api/audit-approvals?' + qs({ unit }));
    if (!valid()) return;
    $('employee-audit-approvals').hidden = !approvals.length;
    target.replaceChildren(...approvals.map(auditApprovalEntry));
  } catch {
    if (!valid()) return;
    $('employee-audit-approvals').hidden = false;
    target.replaceChildren(button('重试读取审批记录', () => refreshAuditApprovals(unit)));
  }
}
$('audit').addEventListener('submit', event => {
  event.preventDefault();
  const unit = activeTaskId;
  if (auditBusy || !unit || selectedAudit?.task?.audit_unit_id !== unit) return;
  void executeAudit(unit,crypto.randomUUID());
});
async function executeAudit(unit, id, approval, resume = false) {
  if (auditBusy) return;
  setRunControls(true); busy($('run'), true);
  const result = $('audit-result');
  const started = Date.now();
  const activity = operator ? null : auditActivity();
  const clock = activity ? setInterval(() => activity.time(duration(Date.now() - started)), 1000) : null;
  if (activity) {
    const source = selectedAudit;
    activity.update(2, 'running', source ? source.materials.length + ' 页材料 · 正在核对原件' : '正在读取规则与原件');
    activity.time(duration(0));
    const inChat = element('a', '在会话中逐步审单', 'text-link');
    inChat.href = '#chat?' + qs({ unit, approval: 'manual' });
    activity.body.append(inChat);
    result.setAttribute('aria-busy', 'true');
    result.replaceChildren(activity.region);
  } else {
    set('audit-status', '正在审核…');
    stateView(result, 'loading', { title: '正在执行审核' });
  }
  const stop = button('取消审单', async event => {
    const control = event.currentTarget;
    control.disabled = true;
    try {
      await api('/api/runs/' + id + '/cancel', {});
      control.textContent = '正在取消';
    } catch (error) {
      notify(error.message, 'error');
      control.disabled = false;
    }
  }, 'button small');
  if (!resume) (activity?.body ?? result).append(stop);
  lastAuditRun = undefined;
  const retry = () => executeAudit(unit,id,approval,resume);
  try {
    const row = resume ? await api('/api/runs/'+id+'/retry',{}) :
      await api('/api/runs', { run_id:id,audit_unit_id:unit,...(approval ? {confirmed:true} : {}),...(operator && $('operator-test-run')?.checked ? {test_run:true} : {}) });
    if (row.state==='running') {
      await restoreProductRun(row.run_id,taskRead);
      return;
    }
    lastAuditRun = row;
    if (!operator && row.run_id) window.dispatchEvent(new CustomEvent('o2:agent-result',{detail:{runId:row.run_id}}));
    const current = tasks.find(t => t.audit_unit_id === unit) ?? importedProducts.find(t => t.task?.audit_unit_id === unit)?.task;
    if (current) {
      current.audit_state = row.state === 'error' ? 'error' : 'done';
      if (!current.supplier_case_id) current.workflow_status = current.audit_state;
      current.last_verdict = row.prediction?.label;
      current.last_run_id = row.run_id;
      populateTasks();
      if (activeTaskId !== unit || page !== 'audit') {
        if (page === 'audit') void selectedTask();
        return;
      }
    }
    renderRun(result, row);
    if (row.state==='error' && row.can_retry && !operator) result.append(button('继续这次审单',()=>executeAudit(unit,row.run_id,undefined,true),'button small'));
    if (activity) {
      const failed = row.prediction?.execution_status === 'error';
      activity.update(failed ? 2 : 4, failed ? 'error' : 'done',
        failed ? '可以重新提交这件商品。' : '从下方结论打开原页证据。', failed ? '审单中断' : '审单完成');
      activity.time(duration(Date.now() - started));
      result.prepend(activity.region);

    }
    set('audit-status', '');
  } catch (error) {
    set('audit-status', '');
    if (operator) showFailure(result, error);
    else {
      errorView(result, error, { title: '审单中断', retry, compact: true });
      activity.update(2, 'error', '', '审单中断');
      result.prepend(activity.region);
    }
  } finally {
    clearInterval(clock);
    busy($('run'), false);
    setRunControls(false);
  }
}
$('preflight').addEventListener('click', async () => {
  setRunControls(true); busy($('preflight'), true); set('audit-status', '正在核对源材料和依赖…');
  try {
    const result = await api('/api/preflight', { audit_unit_id: activeTaskId });
    set('audit-status', `已核对 ${result.materials} 份材料。PostgreSQL ${result.postgres ? '已连接' : '未连接'}，百炼 ${result.modelConfigured ? '已配置' : '未配置模型密钥'}。`);
    $('audit-status').append(' ', button('查看预检链路', () => traceDetail(result.trace_id)));
    notify('预检完成，已记录执行链路');
  } catch (error) { showFailure($('audit-status'), error); }
  finally { busy($('preflight'), false); setRunControls(false); }
});

function drawer(title, opener = actionSource ?? document.activeElement, wide = false) {
  const body = $('drawer-body');
  if (drawerPanel.open && body.contains(opener) && $('drawer-title').textContent !== title) {
    drawerFrames.push({
      title: $('drawer-title').textContent,
      content: [...body.childNodes],
      scroll: (drawerPanel.hasAttribute('data-audit-drawer') ? body : drawerPanel).scrollTop,
      wide: drawerPanel.hasAttribute('data-audit-drawer'),
      opener,
    });
    pushDrawerLayer('detail');
  } else openWorkbenchDrawer(drawerPanel, 'detail', opener);
  drawerPanel.toggleAttribute('data-audit-drawer',wide);
  const ticket = ++drawerRequest;
  set('drawer-title', title);
  stateView(body, 'loading');
  (wide ? body : drawerPanel).scrollTop = 0;
  return (render) => {
    if (!drawerPanel.open || drawerPanel.classList.contains('closing') || ticket !== drawerRequest) return;
    body.setAttribute('aria-busy', 'false');
    render(body);
    (wide ? body : drawerPanel).scrollTop = 0;
    animateDamped(body, [{ opacity: .5 }, { opacity: 1 }], 180);
  };
}
const drawerPanel = $('inspector');
const ruleReader = $('rule-reader');
const feedbackDrawer = $('employee-rule-feedback');
const drawerFrames = [];
const drawerOpeners = new WeakMap();
const drawerClosing = new WeakSet();
const drawerStackId = crypto.randomUUID();
let ruleRead = 0;
function drawerLayers() {
  const state = window.history.state;
  return state?.o2DrawerStack === drawerStackId ? state.o2DrawerLayers : [];
}
function pushDrawerLayer(layer, url = location.href) {
  window.history.pushState({
    ...window.history.state, o2DrawerStack: drawerStackId, o2DrawerLayers: [...drawerLayers(), layer],
  }, '', url);
}
function openWorkbenchDrawer(dialog, layer, opener, url) {
  if (dialog.open) return;
  if (opener instanceof HTMLElement) drawerOpeners.set(dialog, opener);
  pushDrawerLayer(layer, url);
  dialog.showModal();
}
const drawerExit = dialog => dialog.classList.contains('floating-card') ? 'floating-out' : 'drawer-out';
function dismissWorkbenchDrawer(dialog, layer) {
  if (!dialog.open || drawerClosing.has(dialog) || dialog.classList.contains('closing')) return;
  if (drawerLayers().at(-1) === layer) {
    drawerClosing.add(dialog);
    window.history.back();
  } else dismissDialog(dialog, drawerExit(dialog));
}
const closeDrawer = () => dismissWorkbenchDrawer(drawerPanel, 'detail');
const closeRuleReader = () => dismissWorkbenchDrawer(ruleReader, 'rule');
const closeRuleFeedback = () => dismissWorkbenchDrawer(feedbackDrawer, 'feedback');
const drawers = [[drawerPanel,'detail'], [ruleReader,'rule'], [feedbackDrawer,'feedback']];
for (const [dialog, layer] of drawers) {
  const close = () => dismissWorkbenchDrawer(dialog, layer);
  for (const control of dialog.querySelectorAll('[data-drawer-back],[data-drawer-close]')) control.addEventListener('click', close);
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  installBackdropDismiss(dialog, close);
  dialog.addEventListener('close', () => {
    drawerClosing.delete(dialog);
    if (dialog === drawerPanel) drawerFrames.length = 0;
    const opener = drawerOpeners.get(dialog);
    if (opener?.isConnected && opener.getClientRects().length) opener.focus({ preventScroll:true });
    drawerOpeners.delete(dialog);
  });
}
window.addEventListener('popstate', () => {
  const layers = drawerLayers();
  for (const [dialog, layer] of [...drawers].reverse()) {
    drawerClosing.delete(dialog);
    if (dialog.open && !layers.includes(layer)) dismissDialog(dialog, drawerExit(dialog));
  }
  const depth = layers.filter(layer => layer === 'detail').length;
  if (drawerPanel.open && depth > 0 && drawerFrames.length >= depth) {
    let frame;
    while (drawerFrames.length >= depth) frame = drawerFrames.pop();
    ++drawerRequest;
    set('drawer-title', frame.title);
    const body = $('drawer-body');
    drawerPanel.toggleAttribute('data-audit-drawer',frame.wide);
    body.replaceChildren(...frame.content);
    (frame.wide ? body : drawerPanel).scrollTop = frame.scroll;
    frame.opener.focus({ preventScroll:true });
  }
});
function readRuleDrawer(opener) {
  const target=$('rule-reader-body');
  const ticket=++ruleRead;
  set('rule-reader-title','完整规则');
  $('rule-reader-version').hidden=true;
  if (!ruleReader.open) {
    const catalog = operator ? '#rules' : '#memory';
    const direct = ['#rules', '#memory'].some(route => location.hash.startsWith(route + '?rule='));
    const ruleUrl = location.href;
    if (direct && !drawerLayers().length) {
      window.history.replaceState(null, '', catalog);
    }
    openWorkbenchDrawer(ruleReader, 'rule', direct ? $('rule-filter') : opener, ruleUrl);
  }
  target.scrollTop=0;
  stateView(target,'loading');
  return render => {
    if (!ruleReader.open || ruleReader.classList.contains('closing') || ticket!==ruleRead) return;
    target.setAttribute('aria-busy','false');
    render(target);
  };
}
function ruleReaderHeading(rule,title) {
  set('rule-reader-title',title || '完整规则');
  const version=$('rule-reader-version');
  version.textContent=ruleVersionLabel(rule.rule_id,rule.rule_version);
  version.hidden=false;
}
function openAuditRuleSource(row,prediction,source,highlighted,selected,opener) {
  readRuleDrawer(opener)(target=>{
    ruleReaderHeading(prediction,row.rule_title);
    const body=auditSourceContent(source,highlighted,selected);
    target.replaceChildren(body);
    requestAnimationFrame(()=>body.querySelector('[data-rule-focus]')?.scrollIntoView({
      block:'center',inline:'nearest',behavior:'instant',container:'nearest',
    }));
  });
}
const traceStateButtons = [...document.querySelectorAll('[data-trace-state]')];
const traceHref = (id) => `#traces?${qs({ trace: id })}`;
const traceName = (action) => actionNames[action] || ({
  'agent.failure': 'Agent 执行失败', 'build.start': '解析规则', 'build.finish': '解析结果',
  'release.check': '回归校验', 'release.activate': '激活版本',
})[action] || action;
let traceRows;
let matchingTraces = [];
let traceState = '';
let traceSelected;
let traceRead = 0;
let traceListRead = 0;
let tracePoll;
let traceSnapshot;
let traceEvents = [];
let traceFailures = 0;
let logsTimer;
let logsRead = 0;
let logFailures = 0;
let logFingerprint;
let traceGroupState = new Map();

function traceDetail(id) { location.hash = traceHref(id); }
function connectionNotice(id, text, retry) {
  const target = $(id);
  target.hidden = !text;
  target.replaceChildren(...(text ? [element('span', text), button('立即重试', retry, 'button small')] : []));
}
function downloadJson(name, value) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = element('a');
  link.href = url; link.download = name + '.json'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function copyValue(text, message) {
  try { await navigator.clipboard.writeText(text); notify(message); }
  catch { notify('复制失败，请重试', 'error'); }
}
function renderTraces(target, rows) {
  table(target, ['开始时间', '操作', '状态', '耗时', '详情'], rows.map((row) => [
    time(row.time), traceName(row.action), pill(row.state), duration(row.duration_ms), button('查看运行详情', () => traceDetail(row.trace_id), 'button small'),
  ]), { title: '暂无链路', actions: [{ label: '查看待审商品', href: '#audit' }] });
}

function traceEvent(row, began) {
  const entry = element('li', '', 'trace-event');
  entry.dataset.level = row.level;
  const head = element('div', '', 'trace-event-head');
  head.append(element('strong', traceName(row.action)), element('time', `+${duration(Date.parse(row.time) - began)}`));
  entry.append(head);
  if (row.message) entry.append(element('p', row.message));
  const meta = element('div', '', 'trace-event-meta');
  if (row.code) {
    const code=element('code',row.code);
    code.setAttribute('data-optional-detail','');
    meta.append(code);
  }
  if (row.duration_ms != null) meta.append(element('span', duration(row.duration_ms)));
  if (row.input_tokens != null || row.output_tokens != null) {
    const usage=element('span',`处理用量 ${row.input_tokens ?? '—'} / ${row.output_tokens ?? '—'}`);
    usage.setAttribute('data-optional-detail','');
    meta.append(usage);
  }
  if (meta.childElementCount) entry.append(meta);
  return entry;
}

function renderTraceThread(events, id) {
  const target = $('trace-detail');
  const start = events[0];
  const finish = events.findLast((row) => row.state && row.state !== 'running');
  const status=finish?.state ?? (events.some(row=>/\.(?:start|queued|running)$/.test(row.action))?'running':start.level==='error'?'error':'completed');
  const previous = traceSnapshot?.id === id ? traceSnapshot : undefined;
  const last = events.at(-1).id;
  if (previous && previous.first === start.id && previous.last === last && previous.count === events.length) return;
  const began = Date.parse(start.time);
  const steps = events.filter((row) => row !== start && row !== finish);
  const usage = events.filter((row) => row.input_tokens != null || row.output_tokens != null);
  const group = (row) => ({ model: '模型核验', ocr: '提取材料文字', artifact: '匹配规则', material: '读取材料', agent: '审核步骤' })[row.action.split('.')[0]] ?? '执行事件';
  const bands = [];
  for (const row of steps) {
    const label = group(row);
    if (bands.at(-1)?.label !== label) bands.push({ label, key: row.id, rows: [] });
    bands.at(-1).rows.push(row);
  }
  const phase = bands.at(-1)?.key;
  traceSnapshot = { id, first: start.id, last, count: events.length, phase, status };
  const advanced = previous?.status === 'running' && previous.phase !== phase;
  const focusedStep = target.contains(document.activeElement) ? document.activeElement.closest('.trace-step')?.dataset.traceGroup : undefined;
  let restoreFocus;
  set('trace-title', entryNames[start.entrypoint] ?? traceName(start.action));
  $('trace-tools').hidden = false;
  $('trace-expand').hidden = !bands.length;
  const displayedHeader = previous?.first === start.id && target.querySelector('.trace-request');
  const header = displayedHeader || element('div', '', 'trace-request');
  if (!displayedHeader) header.append(element('time', time(start.time)), element('strong', start.message || traceName(start.action)),
    Object.assign(element('code',start.unit_id || id,'mono'),{hidden:false}));
  header.querySelector('code')?.setAttribute('data-optional-detail','');
  const summary = element('dl', '', 'trace-metrics');
  const tokens = (field) => usage.some((row) => row[field] != null) ? number.format(usage.reduce((sum, row) => sum + (row[field] ?? 0), 0)) : '—';
  const costs=new Map(), currencies={};
  for (const event of events) if (event.cost_rate_version && Number.isFinite(event.cost_units)) {
    costs.set(event.cost_rate_version,(costs.get(event.cost_rate_version)??0)+event.cost_units);
    if (event.cost_currency) currencies[event.cost_rate_version]=event.cost_currency;
  }
  const counters=events.reduce((counts,event)=>{
    if(event.action==='model.end') counts[0]++;
    if(event.action==='ocr.end') counts[1]++;
    return counts;
  },[0,0]);
  for (const [label, value] of [['状态', pill(status)], ['耗时', duration(finish?.duration_ms)], ['事件', number.format(events.length)],
    ['模型 / 文字识别',counters.join(' / ')],
    ['处理用量', `${tokens('input_tokens')} / ${tokens('output_tokens')}`],
    ['估算成本',usageCost(Object.fromEntries(costs),currencies)]]) {
    const stat = element('div');
    if (!['状态', '耗时', '事件'].includes(label)) stat.setAttribute('data-optional-detail', '');
    const detail = element('dd');
    detail.append(value);
    stat.append(element('dt', label), detail);
    summary.append(stat);
  }
  const flow = element('div', '', 'trace-flow');
  for (const { label, key, rows } of bands) {
    const hasError = rows.some((row) => row.level === 'error');
    const card = element('details', '', 'trace-step');
    card.dataset.traceGroup = key;
    if (!finish && key === phase) {
      card.setAttribute('aria-current', 'step');
      card.toggleAttribute('data-trace-pulse', advanced);
    }
    card.open = traceGroupState.get(key) ?? hasError;
    card.addEventListener('toggle', () => {
      if (target.contains(card)) { traceGroupState.set(key, card.open); updateTraceExpand(); }
    });
    const head = element('summary');
    if (key === focusedStep) restoreFocus = head;
    head.append(element('strong', label), element('span', `${rows.length} 个事件`));
    if (hasError) head.append(pill('error'));
    const timeline = element('ol', '', 'trace-events');
    timeline.append(...rows.map((row) => traceEvent(row, began)));
    card.append(head, timeline);
    flow.append(card);
  }
  const result = element('div', '', 'trace-result');
  result.dataset.state = status;
  result.toggleAttribute('data-trace-pulse', Boolean(finish) && previous?.status === 'running');
  result.append(pill(status), element('strong', finish?.message || (status==='running'?'执行中':start.message)));
  if (finish?.code) {
    const diagnostic = element('details');
    diagnostic.append(element('summary', '排查信息'), element('code', finish.code));
    result.append(diagnostic);
  }
  const related = element('div', '', 'actions ops-related');
  const link = (title, href) => Object.assign(element('a', title, 'button small'), { href });
  related.append(link('查看相关日志', '#logs?' + qs({ trace: id })));
  if (start.action.startsWith('audit.')) related.append(link('打开审单记录', '#history?' + qs({ run: id })));
  if (start.action.startsWith('build.')) related.append(link('打开解析任务', '#workflow?' + qs({ rule: start.unit_id || '' })));
  if (start.action.startsWith('release.')) related.append(link('打开版本发布', '#releases'));
  target.setAttribute('aria-busy', 'false');
  target.replaceChildren(header, related, summary, flow, result);
  restoreFocus?.focus({ preventScroll: true });
  updateTraceExpand();
  if (finish) {
    const row = traceRows?.find((item) => item.trace_id === id);
    if (row && row.state !== status) {
      Object.assign(row, { state: status, count: events.length, duration_ms: finish.duration_ms });
      renderTraceList();
    }
  }
}

function updateTraceExpand() {
  const groups = [...$('trace-detail').querySelectorAll('.trace-step')];
  set('trace-expand', groups.every((item) => item.open) ? '收起步骤' : '展开步骤');
}
$('trace-expand').addEventListener('click', () => {
  const groups = [...$('trace-detail').querySelectorAll('.trace-step')];
  const expanded = !groups.every((item) => item.open);
  groups.forEach((item) => { item.open = expanded; });
  updateTraceExpand();
});
$('trace-copy').addEventListener('click', async () => {
  if (!traceSelected) return;
  try { await navigator.clipboard.writeText(new URL(traceHref(traceSelected), location.href).href); notify('链路链接已复制'); }
  catch { notify('未能复制链接', 'error'); }
});
$('trace-id-copy').addEventListener('click', () => { if (traceSelected) void copyValue(traceSelected, '链路编号已复制'); });
$('trace-export').addEventListener('click', () => { if (traceSelected && traceEvents.length) downloadJson('运行链路-' + traceSelected, traceEvents); });

function scheduleTrace(id) {
  if (!id || page !== 'traces' || document.hidden || !$('trace-live').checked) return;
  tracePoll = setTimeout(() => { tracePoll = undefined; void showTrace(id, false); },
    traceFailures ? Math.min(30_000, 2000 * 2 ** traceFailures) : traceSnapshot?.status === 'running' ? 2300 : 6000);
}
$('trace-live').addEventListener('change', () => {
  clearTimeout(tracePoll); tracePoll = undefined;
  if ($('trace-live').checked && traceSelected) void showTrace(traceSelected, false);
});

async function showTrace(id, loading = true) {
  const ticket = ++traceRead;
  clearTimeout(tracePoll);
  tracePoll = undefined;
  const target = $('trace-detail');
  if (loading) {
    traceSnapshot = undefined;
    traceEvents = [];
    traceFailures = 0;
    connectionNotice('trace-connection','');
    set('trace-title', '执行详情');
    $('trace-tools').hidden = true;
    if (id) stateView(target, 'loading', { title: '正在读取链路' });
  }
  if (!id) { stateView(target, 'empty', { title: '选择一条运行记录' }); return; }
  try {
    const events = await api(`/api/traces/${encodeURIComponent(id)}`);
    if (ticket === traceRead && page === 'traces') {
      traceEvents = events;
      traceFailures = 0;
      connectionNotice('trace-connection','');
      renderTraceThread(events, id);
      scheduleTrace(id);
    }
  } catch (error) {
    if (ticket === traceRead && page === 'traces') {
      traceFailures++;
      connectionNotice('trace-connection','链路连接中断，正在准备重连。', () => showTrace(id, false));
      if (!traceEvents.length) errorView(target, error, { retry: () => showTrace(id, false), missingTitle: '链路不存在' });
      if (error.status !== 404) scheduleTrace(id);
    }
  }
}

function requestedTrace() { return new URLSearchParams(location.hash.split('?')[1]).get('trace'); }
function selectTrace(force = false) {
  const requested = requestedTrace();
  const id = requested || matchingTraces[0]?.trace_id;
  $('trace-layout').toggleAttribute('data-detail', Boolean(requested));
  for (const card of $('traces-data').querySelectorAll('[data-trace]')) {
    if (card.dataset.trace === id) card.setAttribute('aria-current', 'true');
    else card.removeAttribute('aria-current');
  }
  if (id !== traceSelected || force) {
    if (id !== traceSelected) traceGroupState = new Map();
    traceSelected = id;
    void showTrace(id);
  } else if (!tracePoll && $('trace-live').checked) {
    void showTrace(id, false);
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { clearTimeout(tracePoll); tracePoll = undefined; clearTimeout(logsTimer); return; }
  if (page === 'traces' && traceSelected && !tracePoll && $('trace-live').checked) {
    void showTrace(traceSelected, false);
  }
  if (page === 'logs' && $('log-live').checked) void logs(true);
});
function renderTraceList(force = false) {
  const query = $('trace-filter').value.trim();
  const kind = $('trace-kind').value;
  matchingTraces = traceRows ?? [];
  const list = $('traces-data');
  if (!matchingTraces.length) {
    const filtered = Boolean(traceState || kind || query);
    stateView(list, 'empty', { title: filtered ? '没有匹配的链路' : '暂无链路', compact: true,
      actions: filtered ? [{ label: '清除筛选', run: resetTraceFilters }] : [{ label: '查看待审商品', href: '#audit' }] });
  } else {
    const cards = matchingTraces.map((row) => {
      const card = element('a', '', 'trace-card');
      card.href = traceHref(row.trace_id);
      card.dataset.trace = row.trace_id;
      card.dataset.state = row.state;
      const marker = element('span', '⌁', 'trace-card-icon');
      marker.setAttribute('aria-hidden', 'true');
      const main = element('div', '', 'trace-card-main');
      main.append(element('strong', traceName(row.action)), element('code', short(row.trace_id), 'mono'));
      const side = element('div', '', 'trace-card-meta');
      side.append(pill(row.state), element('time', time(row.time)));
      card.append(marker, main, side);
      return card;
    });
    const scroll = list.scrollTop;
    list.replaceChildren(...cards);
    list.scrollTop = scroll;
    list.removeAttribute('aria-busy');
  }
  selectTrace(force);
}
function resetTraceFilters() {
  $('trace-filter').value = '';
  $('trace-kind').value = '';
  setTraceState('');
}
function setTraceState(state) {
  traceState = state;
  for (const control of traceStateButtons) control.setAttribute('aria-pressed', String(control.dataset.traceState === state));
  traceStateButtons[0].parentElement.style.setProperty('--trace-preset', traceStateButtons.findIndex((control) => control.dataset.traceState === state));
  filterTraces();
}
function filterTraces() {
  if (page !== 'traces') return;
  if (requestedTrace()) window.history.replaceState(window.history.state, '', '#traces');
  void traces(true);
}
async function traces(force = false) {
  if (traceRows && !force) { selectTrace(); return; }
  const ticket = ++traceListRead;
  const list = $('traces-data');
  const finish = beginPageLoad(list);
  let changed = false;
  try {
    const query = pageQuery('traces-data', { q: $('trace-filter').value.trim(), state: traceState, kind: $('trace-kind').value, order: $('trace-order').value });
    list.setAttribute('aria-busy','true');
    const result = await api('/api/traces?' + query);
    if (ticket !== traceListRead || page !== 'traces') return;
    traceRows = result.items;
    set('trace-count', number.format(result.total));
    renderTraceList(!traceSelected);
    pageControls(list, result, filterTraces);
    changed = true;
    connectionNotice('trace-connection', '');
  } catch (error) {
    if (ticket === traceListRead && page === 'traces') {
      if (!traceRows) {
        errorView(list, error, { retry: () => traces(true), compact: true });
        changed = true;
      }
      else connectionNotice('trace-connection','链路列表未能更新。', () => traces(true));
    }
  } finally {
    finish?.(changed);
    if (ticket === traceListRead) list.setAttribute('aria-busy','false');
  }
}
async function runDetail(id, opener) {
  if (!operator && $('main').hasAttribute('data-agent')) return agentDesk.inspect(id);
  const show = drawer(inOperations() ? '审核执行详情' : '审单详情', opener, true);
  try { const run = await api(`/api/runs/${id}`); show((target) => renderRun(target, run)); }
  catch (error) { show((target) => errorView(target, error, { retry: () => runDetail(id), missingTitle: '审核记录不存在' })); }
}
async function history() {
  const inspect = inOperations();
  set('history-title', inspect ? '审单台账' : '审单记录');
  const verdict = historyVerdict;
  const filtered = Boolean($('history-filter').value || $('history-state').value || verdict || $('history-employee').value || $('history-rule').value);
  const params = new URLSearchParams(location.hash.split('?')[1]);
  const filters = { q: $('history-filter').value, state: $('history-state').value, mine: inspect ? '0' : '1', label: verdict,
    ...(inspect && { employee: $('history-employee').value.trim().toLowerCase(),
      rule: $('history-rule').value.trim().toUpperCase(), range: params.get('range') || '' }) };
  const query = pageQuery('history-data', filters);
  if (inspect) for (const format of ['csv','jsonl']) $('export-history-' + format).href = apiPath('/api/runs?' + qs({ ...filters, format }));
  await panel('history-data', () => api(`/api/runs?${query}`), result => {
    const rows = result.items;
    const target = $('history-data');
    table(target,
      ['审单时间', '规则版本', '商品', '状态', '审核结果', ...(inspect ? ['提交人','耗时'] : []), '详情'],
      rows.map(row => {
        const name = element('span', productName(row));
        if (inspect && row.test_run) name.append(' ',pill('info','验证'));
        name.title = row.audit_unit_id;
        return [
          time(row.created_at), ruleVersionLabel(row.rule_id, row.rule_version), name,
          pill(row.state, { running: '进行中', completed: '已完成', error: '执行失败' }[row.state] || '—'),
          (() => {
            const box = element('span');
            const status=displayVerdict(row);
            if (status) box.append(pill(status,auditPresentation.get(status)?.title ?? labels[status]));
            else box.textContent = '—';
            if (row.manual_decision) {
              const tone = row.manual_decision === 'return_for_supplement' ? 'review' : row.manual_decision;
              box.append(' ', pill(tone, manualDecisionLabels[row.manual_decision] || row.manual_decision));
            }
            return box;
          })(),
          ...(inspect ? [row.submitted_by ?? '—', duration(row.latency_ms)] : []), (() => {
            const actions = element('div', '', 'actions');
            actions.append(button('查看', () => runDetail(row.run_id)));
            if (inspect && row.test_run && row.state !== 'running') actions.append(button('清理', () => confirmAction(actions, '移除这条验证记录？', async () => {
              await api('/api/runs/' + row.run_id, {}, 'DELETE');
              await dissolveFor('verification',actions);
              notify('验证记录已移除'); await history();
            })));
            return actions;
          })(),
        ];
      }),
      filtered ? { title: '没有匹配的审单记录', actions: [{ label: '清除筛选', run: () => {
        selectHistoryVerdict('');
        resetFilters(['history-filter', 'history-state', 'history-employee', 'history-rule'], () => {
          if (location.hash !== '#history') location.hash = '#history';
          else return history();
        });
      } }] } : { title: '暂无审单记录', actions: [{ label: '去待审商品', href: '#audit' }] });
    pageControls(target, result, history);
    if (!operator && rows.length) [...target.querySelectorAll('tbody tr')].forEach((line, index) => {
      line.classList.add('history-row');
      line.addEventListener('click', event => {
        if (!event.target.closest('button,a') && !window.getSelection()?.toString()) {
          void runDetail(rows[index].run_id, line.querySelector('button'));
        }
      });
    });
  });
}
function selectHistoryVerdict(verdict) {
  historyVerdict = verdict;
  for (const choice of $('history-verdicts').querySelectorAll('button')) {
    choice.setAttribute('aria-pressed', String(choice.dataset.verdict === verdict));
  }
}
$('history-verdicts').addEventListener('click', event => {
  const choice = event.target.closest('button[data-verdict]');
  if (!choice || choice.dataset.verdict === historyVerdict) return;
  selectHistoryVerdict(choice.dataset.verdict);
  void history();
});
function logDetail(row) {
  const show = drawer(traceName(row.action));
  show(target => {
    const meta = element('p', time(row.time), 'muted');
    const actions = element('div', '', 'actions');
    actions.append(button('复制事件', () => copyValue(JSON.stringify(row, null, 2), '事件已复制')));
    if (row.trace_id) actions.append(button('查看运行链路', () => traceDetail(row.trace_id)));
    const technical = element('details');
    technical.setAttribute('data-optional-detail', '');
    technical.append(element('summary', '完整事件'), element('pre', JSON.stringify(row, null, 2)));
    target.replaceChildren(meta, pill(row.level), element('p', row.message || '—'), actions, technical);
  });
}
async function logs(refreshing = false) {
  clearTimeout(logsTimer);
  const ticket = ++logsRead;
  const filter = $('log-filter').value.trim();
  const level = $('log-level').value;
  const target = $('logs-data');
  const trace = new URLSearchParams(location.hash.split('?')[1]).get('trace') || '';
  $('clear-log-trace').hidden = !trace;
  const finish = !refreshing || !target.querySelector('table') ? beginPageLoad(target) : undefined;
  let changed = false;
  if (!refreshing) target.setAttribute('aria-busy','true');
  try {
    const result = await api('/api/logs?' + pageQuery('logs-data', { q: filter, level, trace }));
    const rows = result.items;
    if (ticket !== logsRead || page !== 'logs') return;
    logFailures = 0;
    connectionNotice('logs-connection', '');
    const fingerprint = JSON.stringify([filter,level,trace,result]);
    if (refreshing && fingerprint === logFingerprint && target.querySelector('table')) return;
    logFingerprint = fingerprint;
    table(target, ['时间', '级别', '操作', '事件', '运行记录', '详情'], rows.map(row => [
      time(row.time), pill(row.level), traceName(row.action), row.message || '—',
      row.trace_id ? button('查看运行记录', () => traceDetail(row.trace_id), 'button small') : '—',
      button('查看详情', () => logDetail(row)),
     ]), { title: filter || level || trace ? '没有匹配的日志' : '暂无系统日志' });
    pageControls(target, result, logs);
    changed = true;
  } catch (error) {
    if (ticket !== logsRead || page !== 'logs') return;
    logFailures++;
    connectionNotice('logs-connection', '日志未能更新。', () => logs(true));
    if (!target.querySelector('table')) {
      errorView(target, error, { retry: () => logs(true), compact: true });
      changed = true;
    }
  } finally {
    finish?.(changed);
    if (ticket === logsRead) target.setAttribute('aria-busy','false');
    if (ticket === logsRead && page === 'logs' && $('log-live').checked && !document.hidden)
      logsTimer = setTimeout(() => void logs(true), logFailures ? Math.min(30_000, 2000 * 2 ** logFailures) : 4000);
  }
}
$('log-live').addEventListener('change', () => {
  clearTimeout(logsTimer);
  if ($('log-live').checked) void logs(true);
});
window.addEventListener('online', () => {
  if (page === 'traces' && $('trace-live').checked && traceSelected) void showTrace(traceSelected, false);
  if (page === 'logs' && $('log-live').checked) void logs(true);
});


let staffState = '';
function staffDetail(row) {
  const show = drawer(row.display_name);
  void api('/api/employees/' + encodeURIComponent(row.username)).then(detail => show(target => {
    const tools = element('div', '', 'actions');
    const historyLink = element('a', '查看全部审单', 'button');
    historyLink.href = '#history?' + qs({ employee: row.username });
    tools.append(button('编辑资料', () => staffForm(detail), 'button primary'), historyLink,
      button(detail.enabled ? '停用账号' : '恢复账号', async event => {
        const control = event.currentTarget;
        busy(control, true);
        try {
          await api('/api/employees', { username: row.username, enabled: !detail.enabled }, 'PATCH');
          notify(detail.enabled ? '账号已停用' : '账号已恢复');
          void employees();
          staffDetail(row);
        } catch (error) { notify(error.message, 'error'); }
        finally { busy(control, false); }
      }, 'button'));
    const runs = element('div');
    table(runs, ['商品', '规则', '结论', '审单时间'], detail.runs.map(run => [
      button(productName(run), () => runDetail(run.run_id)), ruleVersionLabel(run.rule_id, run.rule_version), run.label ? pill(run.label) : pill(run.state), time(run.created_at),
    ]), { title: '暂无审单记录', compact: true });
    const notes = element('ul', '', 'operator-feedback-list');
    for (const item of detail.feedback) {
      const note = element('li');
      const link = element('a', ruleVersionLabel(item.rule_id, item.rule_version), 'text-link');
      link.href = '#rules?' + qs({ tab: 'feedback', feedback: item.id, state: item.status });
      note.append(link, element('p', item.note));
      notes.append(note);
    }
    target.replaceChildren(element('p', detail.username + ' · ' + (detail.enabled ? '正常' : '已停用'), 'muted'), tools,
      element('h3', '最近审单'), runs, element('h3', '规则反馈'), notes.childElementCount ? notes : element('p', '暂无规则反馈', 'muted'));
    const removal = element('div', '', 'actions');
    removal.append(button('删除员工账号', () => {
      const confirm = button('确认删除', async () => {
        busy(confirm, true);
        try {
          await api('/api/employees', { username: row.username }, 'DELETE');
          const listed = [...$('employees-data').querySelectorAll('tbody tr')].find(entry => entry.cells[1]?.textContent === row.username);
          await dissolveFor('employee', listed);
          closeDrawer();
          notify('账号已删除');
          await employees();
        } catch (error) { notify(error.message, 'error'); busy(confirm, false); }
      }, 'button danger');
      removal.replaceChildren(element('span', '删除账号 ' + row.username + '？'), button('取消', () => staffDetail(row), 'button'), confirm);
      confirm.focus();
    }, 'button danger'));
    target.append(removal);
  })).catch(error => show(target => errorView(target, error, { retry: () => staffDetail(row) })));
}
function staffForm(row) {
  drawer(row ? '编辑员工' : '新增员工')(target => {
    const form = element('form', '', 'form-stack');
    const username = field(form, '员工账号', 'staff-name', 'text', row?.username ?? '', 32);
    username.readOnly = Boolean(row);
    username.pattern = String.raw`[A-Za-z0-9][A-Za-z0-9_.\-]{2,31}`;
    username.autocomplete = 'off';
    const name = field(form, '显示名称', 'staff-display', 'text', row?.display_name ?? '', 40);
    const password = field(form, row ? '新密码（选填）' : '初始密码', 'staff-password', 'password', '', 64);
    const confirmation = field(form, '确认密码', 'staff-confirm', 'password', '', 64);
    for (const input of [password, confirmation]) { input.type = 'password'; input.autocomplete = 'new-password'; input.minLength = 8; input.required = !row; }
    password.addEventListener('input', () => { confirmation.required = Boolean(password.value) || !row; });
    const save = element('button', row ? '保存修改' : '创建员工', 'button primary');
    save.type = 'submit';
    const message = element('p', '', 'response');
    message.setAttribute('role', 'alert');
    form.append(save, message);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      busy(save, true);
      try {
        const employee = await api('/api/employees', { username: username.value, display_name: name.value,
          ...(password.value && { password: password.value, password_confirm: confirmation.value }) }, row ? 'PATCH' : 'POST');
        notify(row ? '员工资料已更新' : '员工账号已创建');
        void employees();
        staffDetail(employee);
      } catch (error) { message.textContent = error.message; }
      finally { busy(save, false); }
    });
    target.replaceChildren(form);
  });
}
async function employees() {
  const query = $('employee-filter').value.trim();
  const target = $('employees-data');
  await panel('employees-data', () => api('/api/employees?' + pageQuery('employees-data', { q: query, state: staffState })), result => {
    table(target,
    ['员工', '账号', '状态', '累计审单', '最近活跃'], result.items.map(row => [
      button(row.display_name, () => staffDetail(row)), row.username,
      pill(row.enabled ? 'completed' : 'warn', row.enabled ? '正常' : '已停用'), number.format(row.runs ?? 0), time(row.last_active),
    ]), query || staffState ? { title: '没有匹配的员工' } : { title: '暂无员工账号' });
    pageControls(target, result, employees);
  });
  for (const row of $('employees-data').querySelectorAll('tbody tr')) row.addEventListener('click', event => {
    if (!event.target.closest('button,a')) row.querySelector('button')?.click();
  });
}
$('add-employee').addEventListener('click', () => staffForm());
$('employee-states').addEventListener('click', event => {
  const control = event.target.closest('[data-staff-state]');
  if (!control) return;
  staffState = control.dataset.staffState;
  for (const choice of $('employee-states').querySelectorAll('button')) choice.setAttribute('aria-pressed', String(choice === control));
  void employees();
});


function field(form, label, name, type, value, max) {
  const id = `draft-${name}`;
  const title = element('label', label);
  title.htmlFor = id;
  const input = element(type === 'textarea' ? 'textarea' : 'input');
  input.id = id; input.name = name; input.value = value; input.required = true; input.maxLength = max;
  if (type === 'textarea') input.rows = 10;
  form.append(title, input);
  return input;
}
function confirmAction(target, prompt, task) {
  if (target.querySelector('.inline-confirm')) return;
  const actions = element('div', '', 'inline-confirm actions');
  const confirm = button('确认', async () => {
    busy(confirm, true);
    try { await task(); actions.remove(); }
    catch (error) { notify(error.message, 'error'); busy(confirm, false); }
  }, 'button danger');
  actions.append(element('span', prompt), button('取消', () => actions.remove(), 'button small'), confirm);
  target.append(actions);
  confirm.focus();
}
function draftForm(target, entry = {}) {
  const inline = target.id === 'employee-rule-detail';
  const returnToList = async (saved) => {
    if (inline) {
      operatorRuleSelection = saved?.id ?? undefined;
      ruleTab = 'draft';
    } else closeDrawer();
    $('rule-filter').value = '';
    await rulesPage();
  };
  const form = element('form', '', 'form-stack');
  const submitted = operator && Boolean(entry.employee_owner);
  const code = field(form, '规则编号', 'rule-code', 'text', entry.rule_code || '', 32);
  code.readOnly = Boolean(entry.source) || submitted;
  code.pattern = String.raw`[A-Za-z][A-Za-z0-9\-]{0,31}`;
  const title = field(form, '标题', 'title', 'text', entry.title || '', 100);
  const body = field(form, '规则正文', 'body', 'textarea', entry.body || '', 20000);
  if (submitted) title.readOnly = body.readOnly = true;
  else body.before(formatTools(body,ruleBody));
  const executorLabel = element('label', '审核执行器');
  executorLabel.htmlFor = 'draft-executor';
  const executor = element('select');
  executor.id = 'draft-executor';
  executor.disabled = submitted;
  for (const [value,label] of [['','按规则版本默认选择'],['pi-agent-1','通用 Agent（pi-agent-1）'],['pi-agent-2','通用 Agent 候选（pi-agent-2）'],['pi-visual-18','历史执行器（pi-visual-18）']]) {
    const option = element('option',label);
    option.value = value;
    executor.append(option);
  }
  executor.value = entry.executor ?? (entry.id || entry.source ? '' : 'pi-agent-1');
  form.append(executorLabel,executor);
  const feedback = element('p', '', 'response'); feedback.setAttribute('role', 'status');
  const actions = element('div', '', 'actions');
  const save = element('button', '暂存草稿', 'button');
  save.type = 'submit';
  save.dataset.saveStatus = 'draft';
  const review = element('button', entry.status === 'review' ? '保存修改并提交待审' : '保存并提交待审', entry.status === 'review' ? 'button' : 'button primary');
  review.type = 'submit';
  review.dataset.saveStatus = 'review';
  if (!submitted) actions.append(review, save);
  const remove = entry.id && !submitted ? button('删除草稿', () => {
    const confirm = button('确认删除', async () => {
      confirm.disabled = true; cancel.disabled = true;
      try {
        await api(`/api/drafts/${entry.id}`, { revision: entry.revision }, 'DELETE');
        if (inline) await dissolveFor('draft',[...$('rules-data').querySelectorAll('[data-draft-id]')].find(item=>item.dataset.draftId===entry.id));
        else await dissolveFor('draft',form);
        notify('草稿已删除');
        await returnToList();
      } catch (error) {
        feedback.textContent = draftError(error);
        confirm.disabled = false; cancel.disabled = false;
      }
    }, 'button danger');
    const cancel = button('取消', () => { actions.replaceChildren(...previous); remove.focus(); }, 'button');
    const previous = [...actions.childNodes];
    actions.replaceChildren(cancel, confirm);
    cancel.focus();
  }, 'text-link draft-remove') : null;
  if (remove) actions.append(button('草稿历史', () => draftHistory(entry)), remove);
  if (operator && entry.status === 'review') {
    const candidate = button('提交到版本发布', event => stageCandidate(event.currentTarget, 'draft', entry), 'button primary');
    actions.prepend(candidate);
    form.addEventListener('input', () => { candidate.disabled = true; });
  }
  const source = entry.source ? element('p', '来源规则 ' + ruleVersionLabel(entry.rule_code, entry.source.version), 'muted') : null;
  if (source) form.prepend(source);
  if (entry.feedback_note) {
    const note = element('aside', '', 'employee-rule-checks');
    note.append(element('strong', '员工反馈'), element('p', entry.feedback_note, 'operator-feedback-note'));
    form.prepend(note);
  }
  form.append(actions, feedback);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitted || !save.isConnected || save.disabled) return;
    const status = event.submitter?.dataset.saveStatus ?? 'review';
    save.disabled = review.disabled = true; if (remove) remove.disabled = true;
    try {
      const saved = await api(entry.id ? `/api/drafts/${entry.id}` : '/api/drafts', {
        rule_code: code.value, title: title.value, body: body.value, status, revision: entry.revision, executor:executor.value || null,
        ...(!entry.id && entry.source ? { source: entry.source } : {}),
      }, entry.id ? 'PATCH' : 'POST');
      ruleTab = 'draft';
      notify(status === 'review' ? '已提交待审' : '草稿已保存');
      await returnToList(saved);
    } catch (error) { feedback.textContent = draftError(error); }
    finally { save.disabled = review.disabled = false; if (remove) remove.disabled = false; }
  });
  target.replaceChildren(...(inline ? [element('h2', entry.id ? '编辑规则草稿' : '新建规则草稿'), form] : [form]));
}
function draftError(error) {
  return error.message;
}
function ruleKey(rule) { return [rule.rule_id, rule.rule_version, rule.artifact_version].join(':'); }
function ruleAction(label, icon, run) {
  const control = button('', run, 'button rule-action');
  const glyph = element('span', '', 'rule-action-icon');
  glyph.dataset.icon = icon;
  glyph.setAttribute('aria-hidden', 'true');
  control.append(glyph, element('span', label));
  return control;
}
function ruleFavorite(rule) {
  const control = ruleAction('收藏', 'favorite', () => {
    const saved = new Set(employeeStorage('favorite-rules', []));
    if (saved.has(rule.rule_id)) saved.delete(rule.rule_id);
    else saved.add(rule.rule_id);
    saveEmployeeStorage('favorite-rules', [...saved]);
    paint(saved.has(rule.rule_id));
    if (favoriteRulesOnly && page === 'rules' && !saved.has(rule.rule_id)) {
      $('favorite-rules-tab').focus();
      void rulesPage();
    }
  });
  function paint(saved) {
    control.setAttribute('aria-pressed', String(saved));
    control.lastElementChild.textContent = saved ? '已收藏' : '收藏';
  }
  paint(employeeStorage('favorite-rules', []).includes(rule.rule_id));
  return control;
}
async function stageCandidate(control, kind, source) {
  busy(control, true);
  try {
    const result = await api('/api/releases/' + kind + '-candidate', { id: source.id, revision: source.revision });
    notify('已提交到版本发布，可开始验证');
    location.hash = '#releases?candidate=' + encodeURIComponent(result.id);
  } catch (error) { notify(error.message, 'error'); }
  finally { busy(control, false); }
}

function draftTrashActions(entry, restore) {
  const actions = element('div', '', 'actions');
  actions.append(button('查看历史', () => draftHistory(entry)), button('恢复', restore));
  return actions;
}

async function draftHistory(entry) {
  const show = drawer('草稿历史');
  try {
    const versions = await api('/api/drafts/' + entry.id + '/history');
    show(target => {
      const timeline = element('div', '', 'memory-history');
      for (const version of versions) {
        const details = element('details');
        details.append(element('summary', '修订 ' + version.revision + ' · ' + time(version.updated_at) +
          (version.archived_at ? ' · 已删除' : '')));
        details.append(element('h3', version.title), element('pre', version.body));
        if (!versions[0].archived_at && version.revision !== versions[0].revision) {
          details.append(button('用此版本编辑', () => {
            const edit = drawer('编辑更新草稿');
            edit(body => draftForm(body, { ...versions[0], rule_code: version.rule_code, title: version.title, body: version.body, status: version.status }));
          }));
        }
        timeline.append(details);
      }
      target.replaceChildren(timeline);
    });
  } catch (error) { show(target => errorView(target, error, { retry: () => draftHistory(entry) })); }
}

const readableRuleText = text => readableRuleReferences(text,{verdicts:true});

function ruleBody(body) {
  const section = element('section', '', 'employee-rule-body');
  section.append(element('h3', '规则细则'));
  function addText(node,text) {
    const copy=readableRuleText(text);
    let start=0;
    for (const bold of copy.matchAll(/\*\*([^*]+)\*\*/g)) {
      node.append(copy.slice(start,bold.index),element('strong',bold[1]));
      start=bold.index+bold[0].length;
    }
    node.append(copy.slice(start));
  }
  let list;
  for (const line of body.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
    const numbered = /^(\d{1,2})(?:[、．]|\.(?!\d))\s*(.+)$/.exec(line);
    const unordered=/^[-*]\s+(.+)$/.exec(line);
    if (!numbered && !unordered) {
      list = undefined;
      const quote=/^>\s*(.+)$/.exec(line);
      const lineBlock=element(quote ? 'blockquote' : 'p');
      addText(lineBlock,quote?.[1] ?? line);
      section.append(lineBlock);
      continue;
    }
    const tag=numbered ? 'OL' : 'UL';
    if (list?.tagName!==tag) {
      list=element(tag.toLowerCase());
      if (numbered) list.start=Number(numbered[1]);
      section.append(list);
    }
    const clause=element('li');
    if (numbered) clause.value=Number(numbered[1]);
    addText(clause,numbered?.[2] ?? unordered[1]);
    list.append(clause);
  }
  const bodyText = element('div','','rule-clauses');
  bodyText.append(...Array.from(section.children).slice(1));
  const toggle = button('展开完整细则', () => {
    const open = section.toggleAttribute('data-expanded');
    toggle.setAttribute('aria-expanded',String(open));
    toggle.textContent = open ? '收起细则' : '展开完整细则';
  },'button small rule-clause-toggle');
  toggle.hidden = true;
  toggle.setAttribute('aria-expanded','false');
  section.append(bodyText,toggle);
  const resize = new ResizeObserver(() => {
    if (!section.isConnected) { resize.disconnect(); return; }
    toggle.hidden = !section.hasAttribute('data-expanded') && bodyText.scrollHeight <= Math.round(bodyText.clientHeight)+1;
  });
  resize.observe(bodyText);
  return section;
}

function employeeRuleView(rule, item, versions, current, openHistory, openVersion) {
  const content = element('article', '', 'employee-rule-content');
  const head = element('header', '', 'employee-rule-head');
  const title = element('h2', item.title, 'employee-rule-title');
  title.title = item.title;
  const identity = element('div', '', 'employee-rule-identity');
  const meta = element('div', '', 'employee-rule-meta');
  meta.append(element('span', ruleVersionLabel(rule.rule_id, rule.rule_version), 'employee-rule-id'),
    pill(current ? 'completed' : 'history', current ? '当前生效' : '历史归档'));
  identity.append(title, meta);
  head.append(identity);
  if (operator && current) {
    head.append(button('起草更新', () => {
      const entry = { rule_code: rule.rule_id, title: item.title, body: item.body, source: { version: rule.rule_version, artifact: item.artifactVersion } };
      if (page === 'rules' && !drawerPanel.open) draftForm($('employee-rule-detail'), entry);
      else drawer('起草更新')(target => draftForm(target, entry));
    }, 'button primary'));
  } else if (current) {
    const inChat = element('a', '用此规则审单', 'button primary employee-rule-start');
    inChat.href = '#chat?' + qs({ new: '1', rule: rule.rule_id, version: rule.rule_version });
    head.append(inChat);
  }
  const actions = element('div', '', 'employee-rule-actions');
  if (!operator) actions.append(ruleFavorite(rule), ruleAction('反馈问题', 'feedback', () => showRuleFeedback({ ...rule, artifact_version: item.artifactVersion })));
  content.append(head);
  if (!operator) content.append(actions);
  if (item.requirements?.length) {
    const section = element('section','','employee-rule-checks');
    const list = element('ul');
    for (const field of item.requirements) list.append(element('li',field.label));
    section.append(element('h3','需要准备的商品信息'),list);
    content.append(section);
  }
  if (item.checks?.length) {
    const checks = element('section', '', 'employee-rule-checks');
    const list = element('ul');
    for (const check of item.checks) list.append(element('li', readableRuleText(check.text)));
    checks.append(element('h3', '审核核对要点'), list);
    content.append(checks);
  }
  content.append(ruleBody(item.body));
  if (versions.length > 1) {
    const history = element('details', '', 'employee-rule-versions');
    history.open = openHistory;
    history.append(element('summary', '历史版本（' + (versions.length - 1) + '）'));
    const list = element('ul');
    for (const version of versions) {
      const row = element('li');
      const isSelected = version.artifact_version === item.artifactVersion;
      const text = element('div', '', 'employee-version-name');
      text.append(element('strong', version.rule_version + ' 版'), pill(version.active ? 'completed' : 'history', version.active ? '当前生效' : '历史归档'));
      if (version.applied_at) {
        const published = element('time', time(version.applied_at));
        published.dateTime = version.applied_at;
        text.append(published);
      }
      row.append(text, isSelected ? pill('info', '当前查看') : button('查看', () => openVersion(version), 'button small'));
      list.append(row);
    }
    history.append(list);
    if (operator) {
      const alternatives = versions.filter(version => version.artifact_version !== item.artifactVersion);
      const picker = element('select');
      picker.setAttribute('aria-label', '选择对比版本');
      picker.append(...alternatives.map((version, index) => new Option(
        `${version.rule_version} 版 · ${version.active ? '当前生效' : version.applied_at ? time(version.applied_at) : '初始规则'}`, String(index))));
      const controls = element('div', '', 'actions');
      controls.append(picker, button('对比版本', async event => {
        const alternate = alternatives[Number(picker.value)];
        const control = event.currentTarget;
        busy(control, true);
        try {
          const comparison = await api('/api/rule?' + qs({ id: alternate.rule_id, version: alternate.rule_version, artifact: alternate.artifact_version }));
          const box = element('div', '', 'operator-rule-compare');
          for (const [version, body] of [[alternate.rule_version, comparison.body], [rule.rule_version, item.body]]) {
            const column = element('section');
            column.append(element('h3', version + ' 版'), ruleBody(body));
            box.append(column);
          }
          history.querySelector('.operator-rule-compare')?.remove();
          history.append(box);
        } catch (error) { notify(error.message, 'error'); }
        finally { busy(control, false); }
      }, 'button small'));
      history.append(controls);
    }
    content.append(history);
  }
  return content;
}

function completeRuleLink(rule) {
  const action = element('a', '查看完整规则', 'button small');
  const params = new URLSearchParams({ rule: rule.rule_id, version: rule.rule_version });
  if (rule.artifact_version) params.set('artifact', rule.artifact_version);
  action.href = (operator ? '#rules?' : '#memory?') + params;
  action.addEventListener('click', event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void ruleDetail(rule, false, false, event.currentTarget);
  });
  return action;
}

async function ruleDetail(rule, inline = false, openHistory = false, opener = actionSource ?? document.activeElement) {
  const detail = $('employee-rule-detail');
  const ticket = inline ? ++employeeRuleRequest : 0;
  const show = inline ? render => {
    if (ticket !== employeeRuleRequest || page !== 'rules') return;
    detail.setAttribute('aria-busy', 'false');
    render(detail);
  } : readRuleDrawer(opener);
  if (inline) stateView(detail, 'loading');
  const lookup = new URLSearchParams({ id: rule.rule_id, version: rule.rule_version });
  if (rule.artifact_version) lookup.set('artifact', rule.artifact_version);
  try {
    const [item, versions] = await Promise.all([
      api('/api/rule?' + lookup),
      api('/api/memory/history?' + qs({ rule: rule.rule_id })),
    ]);
    show(target => {
      if (!inline) ruleReaderHeading(rule,item.title);
      const selected = versions.find(version => version.artifact_version === item.artifactVersion);
      const current = selected?.active ?? true;
      const execution=operator && ruleExecution(rule,item.execution,button,true);
      if (execution) execution.setAttribute('data-optional-detail','');
      if (!operator || inline || page === 'audit') {
        target.replaceChildren(employeeRuleView(rule, item, versions, current, openHistory, version => ruleDetail(version, inline, true)));
        if (execution) target.append(execution);
        if (openHistory) target.querySelector('.employee-rule-versions summary')?.focus({ preventScroll: true });
        return;
      }
      const actions = element('div', '', 'actions');
      actions.append(button('起草更新', () => {
        ruleReader.addEventListener('close', () => drawer('起草规则更新')(body => draftForm(body, {
          rule_code:rule.rule_id,title:item.title,body:item.body,source:{version:rule.rule_version,artifact:item.artifactVersion},
        })), { once:true });
        closeRuleReader();
      }, 'button primary'));
      target.replaceChildren(element('h2', item.title), element('p', ruleVersionLabel(rule.rule_id,rule.rule_version) + (current ? ' · 生效' : ' · 历史版本'), 'muted'),
        actions,ruleBody(item.body));
      if (execution) target.append(execution);
      if (item.checks?.length) {
        const list = element('ul');
        for (const check of item.checks) list.append(element('li', check.text));
        target.append(element('h3', '复核动作'), list);
      }
      if (versions.length) {
        const list = element('div', '', 'memory-history');
        for (const version of versions) {
          const row = element('div', '', 'memory-version');
          const summary = element('span');
          summary.append(element('strong', ruleVersionLabel(version.rule_id, version.rule_version) + (version.active ? ' · 生效' : ' · 历史')),
            element('small', version.artifact_version + ' · ' + (version.applied_at ? time(version.applied_at) : '初始版本'), 'muted'));
          if (version.feedback_id) summary.append(element('small', '反馈来源 ' + version.feedback_id, 'muted'));
          row.append(summary, version.artifact_version === item.artifactVersion ? element('span', '当前查看', 'muted') :
            button('查看版本', () => ruleDetail(version)));
          list.append(row);
        }
        target.append(element('h3', '规则版本记录'), list);
      }
    });
  } catch (error) { show(target => errorView(target, error, { retry: () => ruleDetail(rule, inline, openHistory), missingTitle: '找不到这版规则' })); }
}


const feedbackStates = { pending: '待处理', accepted: '已采纳', resolved: '已处理', ignored: '已忽略' };
const feedbackKindLabels = new Map([['accurate','结论准确'], ...[...feedbackActionRegistry].map(([id,action])=>[id,action.title])]);
function changeRuleTab(tab, selection) {
  ruleTab = tab;
  operatorRuleSelection = selection;
  if (page === 'rules') window.history.replaceState(window.history.state, '', '#rules?' + qs({ tab, ...(selection && selection !== ':new' && tab === 'draft' && { draft: selection }) }));
  $('rule-filter').value = '';
  void rulesPage();
}
function operatorFeedbackDetail(target, item) {
  const main = element('article', '', 'employee-rule-content operator-feedback-detail');
  const heading=element('header');
  heading.append(element('h2', item.title),pill(item.status === 'pending' ? 'info' : 'completed', feedbackStates[item.status]));
  main.append(heading,element('p', ruleVersionLabel(item.rule_id, item.rule_version) + ' · ' + item.author, 'muted operator-feedback-byline'));
  if (item.audit_feedback) {
    const { run_id, sku, kind, note, evidence = [] } = item.audit_feedback;
    const verdict=element('span','正在读取');
    const evidenceList = element('ul', '', 'operator-feedback-list');
    const evidenceIds=element('span');
    const paintEvidence=claims=>{
      evidenceIds.textContent=claims.map(claim=>claim.number).join('、') || '未指定';
      evidenceList.replaceChildren(...claims.map(claim=>{
        const row=element('li');
        row.append(element('span',String(claim.number),'result-claim-number'),' '+claim.text);
        return row;
      }));
      evidenceList.hidden=!claims.length;
    };
    paintEvidence(evidence.map(claim=>({number:claim.index+1,text:readableRuleReferences(claim.fact,{verdicts:true})})));
    const facts=element('dl','','operator-feedback-facts');
    for (const [label,value] of [['反馈类型',feedbackKindLabels.get(kind)],['原审单结论',verdict],
      ['涉及证据',evidenceIds],['提交时间',time(item.created_at)],['商品编号',sku]]) {
      if (!value) continue;
      const row=element('div'), data=element('dd');
      data.append(value); row.append(element('dt',label),data); facts.append(row);
    }
    const tools=element('div','','actions');
    tools.append(button('打开该次审核', () => runDetail(run_id), 'button small primary'));
    main.append(facts,element('p',note || '无补充说明','operator-feedback-note'));
    main.append(evidenceList,tools);
    void api('/api/runs/'+encodeURIComponent(run_id)).then(({prediction})=>{
      verdict.textContent=auditPresentation.get(displayVerdict(prediction))?.title ?? '暂无结论';
      if (prediction?.evidence && evidence.length) paintEvidence(auditFeedbackEvidence(prediction.evidence,evidence.map(claim=>claim.index)));
    }).catch(()=>{verdict.textContent='暂未读取到结论';});
  } else main.append(element('p',time(item.created_at),'muted'),element('p',item.note,'operator-feedback-note'));
  if (item.resolution) main.append(element('p', item.resolution));
  if (item.draft_id) main.append(button('打开关联草稿', () => changeRuleTab('draft', item.draft_id), 'button primary'));
  if (item.status === 'pending') {
    const actions = element('div', '', 'actions');
    async function submit(control, action, note = '') {
      busy(control, true);
      try {
        const result = await api('/api/rule-feedback/' + item.id, { action, note }, 'PATCH');
        if (result.draft) {
          changeRuleTab('draft', result.draft.id);
          notify('反馈已采纳，草稿已创建');
        } else {
          notify(action === 'ignored' ? '反馈已忽略' : '反馈已处理');
          await rulesPage();
        }
      } catch (error) { notify(error.message, 'error'); }
      finally { busy(control, false); }
    }
    actions.append(button('采纳并起草新版本', event => submit(event.currentTarget, 'accept'), 'button primary'),
      button('标记已处理', event => submit(event.currentTarget, 'resolved'), 'button'),
      button('忽略反馈', () => {
        const form = element('form', '', 'form-stack');
        const note = field(form, '忽略原因', 'feedback-resolution', 'textarea', '', 1200);
        note.rows = 3;
        const save = element('button', '确认忽略', 'button danger');
        save.type = 'submit';
        form.append(save, button('取消', () => form.remove(), 'button'));
        form.addEventListener('submit', event => {
          event.preventDefault();
          if (!save.disabled && note.value.trim()) void submit(save, 'ignored', note.value);
        });
        main.querySelector('form')?.remove();
        main.append(form);
        note.focus();
      }, 'button'));
    main.append(actions);
  }
  target.replaceChildren(main);
}

function batchDraftControls(entries, list) {
  const selected = new Map();
  const tools = element('div', '', 'actions operator-draft-batch');
  async function apply(control, archive) {
    busy(control,true);
    const items = [...selected.values()];
    const outcomes = await Promise.allSettled(items.map(async row => {
      const path = '/api/drafts/' + row.id;
      if (archive) return api(path, {revision:row.revision},'DELETE');
      const draft = await api(path);
      return api(path,{...draft,status:'review',revision:row.revision},'PATCH');
    }));
    if (archive) {
      const rows = new Map([...list.children].map(item=>[item.dataset.draftId,item]));
      await Promise.all(items.map((row,index)=>outcomes[index].status==='fulfilled' && dissolveFor('draft',rows.get(row.id))));
    }
    const success = outcomes.filter(outcome => outcome.status === 'fulfilled').length;
    notify('已处理 ' + success + ' 条' + (success < items.length ? '，' + (items.length-success) + ' 条需重试' : ''), success < items.length ? 'error' : 'info');
    await rulesPage();
  }
  const submit = button('批量提交待审', event => apply(event.currentTarget,false),'button small');
  const remove = button('批量移入回收站', () => confirmAction(tools, '移入所选草稿？', () => apply(remove,true)), 'button small');
  const count = element('output');
  function paint() {
    submit.disabled = !selected.size || [...selected.values()].every(row => row.status === 'review');
    remove.disabled = !selected.size;
    count.textContent = selected.size ? '已选 ' + selected.size + ' 条' : '';
  }
  for (const [index,item] of [...list.children].entries()) {
    const row = entries[index];
    if (row.employee_submission) continue;
    const check = element('input');
    check.type = 'checkbox';
    check.setAttribute('aria-label','选择草稿 ' + row.title);
    check.addEventListener('change', () => {
      if (check.checked) selected.set(row.id,row); else selected.delete(row.id);
      paint();
    });
    item.classList.add('operator-draft-row');
    item.prepend(check);
  }
  paint();
  tools.append(submit,remove,count);
  return tools;
}

async function operatorRulesPage() {
  const tab = ruleTab;
  const view = $('employee-rule-detail');
  const q = $('rule-filter').value.trim();
  $('employee-rule-panel').hidden = false;
  $('operator-feedback-state').hidden = tab !== 'feedback';
  for (const [key,id] of [['published','published-tab'],['draft','draft-tab'],['deleted','deleted-tab'],['feedback','operator-rule-feedback']])
    $(id).setAttribute('aria-pressed', String(tab === key));
  void api('/api/rule-feedback?summary=1').then(({ pending }) => {
    $('rule-feedback-count').hidden = !pending;
    set('rule-feedback-count', pending ?? '');
  }).catch(() => {});
  const query = pageQuery('rules-data', { q, tab, ...(tab === 'feedback' ? { status: $('operator-feedback-state').value } : { deleted: tab === 'deleted' ? 1 : 0 }) });
  const endpoint = { published: '/api/memory', feedback: '/api/rule-feedback' }[tab] || '/api/drafts';
  await panel('rules-data', () => api(endpoint + '?' + query), result => {
    const rows = result.items;
    if (page !== 'rules' || ruleTab !== tab) return;
    const key = row => tab === 'published' ? ruleKey(row) : row.id;
    const first = rows.find(row => key(row) === operatorRuleSelection) ?? rows[0];
    const list = element('ul', '', 'memory-list');
    const editNew = tab === 'draft' && operatorRuleSelection === ':new';
    function show(row) {
      ++employeeRuleRequest;
      if (tab === 'published') { void ruleDetail(row, true); return; }
      if (tab === 'feedback') { operatorFeedbackDetail(view, row); return; }
      if (tab === 'deleted') {
        view.replaceChildren(element('h2', row.title), element('p', row.rule_code, 'muted'), draftTrashActions(row, async event => {
          const control = event.currentTarget;
          busy(control, true);
          try {
            await api('/api/drafts/' + row.id + '/restore', { revision: row.revision });
            notify('草稿已恢复');
            changeRuleTab('draft', row.id);
          } catch (error) { notify(error.message, 'error'); }
          finally { busy(control, false); }
        }));
        return;
      }
      const request = employeeRuleRequest;
      stateView(view, 'loading', { title: '正在读取草稿' });
      void api('/api/drafts/' + row.id).then(draft => {
        if (request === employeeRuleRequest && page === 'rules' && ruleTab === tab) draftForm(view, draft);
      }).catch(error => { if (request === employeeRuleRequest) errorView(view,error,{retry:()=>show(row)}); });
    }
    for (const row of rows) {
      const item = element('li');
      const control = button('', () => {
        operatorRuleSelection = key(row);
        for (const choice of control.closest('.memory-list').querySelectorAll('button')) choice.setAttribute('aria-pressed', String(choice === control));
        show(row);
        if (matchMedia('(max-width: 820px)').matches) $('employee-rule-panel').scrollIntoView({ block: 'start' });
      }, 'memory-rule');
      control.setAttribute('aria-pressed', String(row === first && !editNew));
      const text = element('span');
      text.append(element('strong', row.title), element('small', tab === 'draft' || tab === 'deleted' ?
        row.rule_code + ' · ' + (row.status === 'review' ? '待审' : '草稿') : ruleVersionLabel(row.rule_id, row.rule_version), 'muted'));
      if (tab === 'feedback') text.append(element('small', row.author + ' · ' + feedbackStates[row.status], 'muted'));
      control.append(text);
      if (tab === 'draft') item.dataset.draftId = row.id;
      item.append(control);
      list.append(item);
    }
    set('memory-count', result.total + ' 条');
    if (rows.length) drawRuleList($('rules-data'),list,operator && tab==='draft' ? batchDraftControls(rows,list) : null);
    else stateView($('rules-data'), 'empty', { title: q ? '没有匹配的内容' : '暂无记录', compact: true });
    pageControls($('rules-data'), result, operatorRulesPage);
    if (editNew) draftForm(view);
    else if (first) { operatorRuleSelection = key(first); show(first); }
    else stateView(view, 'empty', { title: tab === 'feedback' ? '暂无符合条件的反馈' : '选择一条规则', compact: true });
  });
}

function drawRuleList(target,list,toolbar) {
  // The surrounding catalog and pagination stay mounted while filters change.
  const old = target.querySelector(':scope > .memory-list');
  if (old && !toolbar && target.children.length === 1) {
    const entries = [...list.children];
    old.replaceChildren(...entries);
    // Selection handlers use the same mounted list.
    return old;
  }
  target.replaceChildren(...(toolbar ? [toolbar,list] : [list]));
  return list;
}

async function rulesPage() {
  if (operator) return operatorRulesPage();
  const drafts=ruleTab==='draft';
  const q = $('rule-filter').value.trim();
  $('all-rules-tab').setAttribute('aria-pressed', String(!drafts && !favoriteRulesOnly));
  $('favorite-rules-tab').setAttribute('aria-pressed', String(!drafts && favoriteRulesOnly));
  $('employee-drafts-tab').setAttribute('aria-pressed', String(drafts));
  if (drafts) return operatorRulesPage();
  const saved = favoriteRulesOnly ? employeeStorage('favorite-rules', []).join(',') : undefined;
  const query = pageQuery('rules-data', { q, latest: 1, ...(saved !== undefined && { favorites: saved }) });
  await panel('rules-data', () => api('/api/memory?' + query), result => {
    const entries = result.items;
    set('memory-count', result.total + ' 条');
    const target = $('rules-data'), detail = $('employee-rule-detail');
    if (!entries.length) {
      employeeRuleRequest++;
      selectedRule = undefined;
      stateView(detail, 'empty', { title: '选择一条规则查看详情', compact: true });
      stateView(target, 'empty', q ? { title: '没有匹配的规则', actions: [{ label: '清除搜索', run: () => resetFilters(['rule-filter'],rulesPage) }] } :
        favoriteRulesOnly ? { title:'还没有收藏的规则', actions:[{ label: '查看全部规则', run: () => $('all-rules-tab').click() }] } : { title: '暂无生效规则' });
      pageControls(target, result, rulesPage);
      return;
    }
    const list = element('ul','', 'memory-list');
    const first = entries.find(rule => ruleKey(rule) === selectedRule) ?? entries[0];
    for (const rule of entries) {
      const item = element('li');
      const control = button('', () => {
        selectedRule = ruleKey(rule);
        for (const choice of control.closest('.memory-list').querySelectorAll('button')) choice.setAttribute('aria-pressed', String(choice === control));
        void ruleDetail(rule,true);
        if (matchMedia('(max-width: 820px)').matches) $('employee-rule-panel').scrollIntoView({ block: 'start' });
      }, 'memory-rule');
      control.setAttribute('aria-pressed', String(rule === first));
      const text = element('span');
      text.append(element('strong',rule.title),element('small',ruleVersionLabel(rule.rule_id,rule.rule_version),'muted'));
      control.append(text);
      item.append(control);
      list.append(item);
    }
    drawRuleList(target,list);
    pageControls(target, result, rulesPage);
    if (page === 'rules') { selectedRule = ruleKey(first); void ruleDetail(first,true); }
  });
}
$('employee-my-feedback').addEventListener('click', () => {
  const show = drawer('我的规则反馈');
  void api('/api/rule-feedback').then(rows => show(target => {
    if (!rows.length) {
      stateView(target, 'empty', { title: '还没有提交过规则反馈', detail: '在规则详情或审单结果中点击「反馈问题」即可提交。', compact: true });
      return;
    }
    const list = element('ul', '', 'operator-feedback-list');
    for (const item of rows) {
      const li = element('li');
      li.append(
        element('strong', item.title + ' · ' + ruleVersionLabel(item.rule_id, item.rule_version)), ' ',
        pill(item.status === 'pending' ? 'info' : 'completed', feedbackStates[item.status] || item.status),
        element('p', item.note),
        ...(item.resolution ? [element('p', '运营回复：' + item.resolution, 'muted')] : []),
        element('small', time(item.created_at), 'muted'),
      );
      list.append(li);
    }
    target.replaceChildren(list);
  })).catch(error => show(target => errorView(target, error, { compact: true })));
});
$('new-draft').addEventListener('click', () => changeRuleTab('draft', ':new'));
$('employee-new-draft').addEventListener('click', () => changeRuleTab('draft', ':new'));
$('employee-drafts-tab').addEventListener('click', () => changeRuleTab('draft'));
for (const [id, only] of [['all-rules-tab', false], ['favorite-rules-tab', true]]) {
  $(id).addEventListener('click', () => { favoriteRulesOnly = only; changeRuleTab('published'); });
}
for (const [id, tab] of [['published-tab','published'],['draft-tab','draft'],['deleted-tab','deleted'],['operator-rule-feedback','feedback']])
  $(id).addEventListener('click', () => changeRuleTab(tab));
$('operator-feedback-state').addEventListener('change', () => { operatorRuleSelection = undefined; void rulesPage(); });


const parsedCheckNames = { primary_model:'主型号对照', batch_date:'批次编号和日期', weight_tolerance:'重量差核对',
  withdrawal:'有效期与撤回日期', component_pairs:'组件和型号匹配', language_phrase:'包装声明文字', threshold_carrier:'包装与附签对照' };
const buildStates = { not_built: '待解析', queued: '等待解析', running: '解析中', built: '已就绪', error: '解析失败' };
let buildPoll;
let lastBuildRows = '';
let workflowRequest = 0;
async function workflowSource(row) {
  const show = drawer(`${row.rule_id} · ${row.version}`);
  try {
    const source = await api(`/api/workflow/source?${qs({ id: row.rule_id })}`);
    show((target) => {
      const form = element('form', '', 'form-stack');
      const version = field(form, '规则版本', 'build-version', 'text', source.version, 32);
      const title = field(form, '规则标题', 'build-title', 'text', source.title, 100);
      const body = field(form, '规则正文', 'build-body', 'textarea', source.rule_text, 20000);
      body.before(formatTools(body,ruleBody));
      const save = element('button', '保存规则', 'button primary');
      const tools = element('div', '', 'actions');
      save.type = 'submit';
      tools.append(save, button('移除规则', () => confirmAction(tools, '移除这条导入的规则？', async () => {
        await api('/api/workflow/source', { id: row.rule_id }, 'DELETE');
        closeDrawer(); notify('规则已移除'); await workflowPage(true);
      }), 'button'));
      form.append(tools);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (save.disabled) return;
        busy(save,true);
        try {
          await api('/api/workflow/source', { id: row.rule_id, expected: source.signature, version: version.value, title: title.value, body: body.value }, 'PATCH');
          closeDrawer(); notify('规则已保存'); await workflowPage(true);
        } catch (error) { notify(error.message,'error'); }
        finally { busy(save,false); }
      });
      target.replaceChildren(form);
    });
  } catch (error) { show((target) => errorView(target, error)); }
}
async function workflowAction(control, action) {
  busy(control, true);
  const feedback = $('workflow-feedback');
  feedback.replaceChildren();
  try { await action(feedback); }
  catch (error) { errorView(feedback, error, { compact: true }); }
  finally { busy(control, false); paintBuildSelection(); }
}
function queueRules(control, ruleId) {
  return workflowAction(control, async () => {
    const result = await api('/api/workflow/build', { ...(ruleId && {rule_id:ruleId}),executor:$('workflow-executor').value });
    const skipped = result.errors?.length;
    notify(skipped ? `已安排 ${result.queued} 条规则，${skipped} 条申报字段无效` : result.queued ? `已安排 ${result.queued} 条规则解析` : '这些规则已在解析列表中');
    await workflowPage(true);
  });
}
const buildSelection = new Map();
let removingBuilds = false;
function paintBuildSelection() {
  $('build-selected').disabled = $('build-selected').hasAttribute('aria-busy') || ![...buildSelection.values()].some(row => !row.state || row.state === 'error');
  $('clear-selected-builds').disabled = ![...buildSelection.values()].some(row => ['error','built'].includes(row.state));
}
$('build-selected').addEventListener('click', (event) => workflowAction(event.currentTarget, async () => {
  const ids = [...buildSelection.values()].filter(row => !row.state || row.state === 'error').map(row => row.rule_id);
  const result = await api('/api/workflow/build', { rule_ids: ids,executor:$('workflow-executor').value });
  buildSelection.clear();
  paintBuildSelection();
  const skipped = result.errors?.length;
  notify(skipped ? `已安排 ${result.queued} 条规则，${skipped} 条申报字段无效` : result.queued ? `已安排 ${result.queued} 条规则解析` : '所选规则已在解析列表中');
  await workflowPage(true);
}));
$('clear-selected-builds').addEventListener('click', () => {
  const selected = [...buildSelection.values()].filter(row => ['error','built'].includes(row.state));
  confirmAction($('workflow-feedback'), `删除 ${selected.length} 项已结束的解析任务？`, async () => {
    await removeBuilds(selected);
  });
});

async function removeBuilds(selected) {
  if (removingBuilds) return;
  removingBuilds = true;
  try {
    const result = await Promise.allSettled(selected.map(row => api('/api/workflow/build', { id: row.id }, 'DELETE')));
    const visible = new Map([...$('workflow-data').querySelectorAll('[data-build-id]')].map(item => [item.dataset.buildId, item]));
    await Promise.all(selected.map((row,index)=>result[index].status === 'fulfilled' && dissolveFor('build',visible.get(row.id))));
    result.forEach((item,index)=>{if(item.status==='fulfilled') buildSelection.delete(selected[index].rule_id);});
    const done = result.filter(item=>item.status==='fulfilled').length;
    notify(`已清理 ${done} 项`+(done<selected.length?`，${selected.length-done} 项需重试`:''),done<selected.length?'error':'info');
  } finally {
    removingBuilds = false;
    await workflowPage(true);
  }
}

async function workflowPage(force = false) {
  clearTimeout(buildPoll);
  if (removingBuilds) return;
  const ticket = ++workflowRequest;
  const target = $('workflow-data');
  const finish = force || !lastBuildRows ? beginPageLoad(target) : undefined;
  let changed = false;
  try {
    const state = $('build-state').value;
    const filter = $('build-filter').value.trim().toLowerCase();
    target.setAttribute('aria-busy', 'true');
    const query = pageQuery('workflow-data', {q: filter, state});
    const result = await api('/api/workflow?' + query);
    const rows = result.items;
    if (ticket !== workflowRequest || page !== 'workflow' || removingBuilds) return;
    target.setAttribute('aria-busy', 'false');
    const fingerprint = JSON.stringify([state, filter, result]);
    const total = Object.values(result.counts).reduce((sum, count) => sum + count, 0);
    $('build-all').disabled = !total;
    if (state !== 'import_error') for (const row of rows) {
      const selection = buildSelection.get(row.rule_id);
      if (selection && (selection.id !== row.id || selection.state !== row.state)) buildSelection.delete(row.rule_id);
    }
    paintBuildSelection();
    if (fingerprint !== lastBuildRows || force) {
      lastBuildRows = fingerprint;
      $('workflow-counts').replaceChildren(...(total ? [
        element('span', `全部 ${total}`),
        ...Object.entries(result.counts).map(([key, count]) => element('span', `${buildStates[key]} ${count}`)),
      ] : []));
      if (state === 'import_error') {
        table(target, ['行号', '规则', '原因'], rows.map(issue => [issue.line, issue.rule_id ?? '—', issue.message]), { title: '没有匹配的导入问题' });
      } else table(target, ['选择', '规则', '状态', '构建产物', '运行链路', '操作'], rows.map((row) => {
        const selection = element('input');
        selection.type = 'checkbox';
        selection.checked = buildSelection.has(row.rule_id);
        selection.disabled = ![undefined, null, 'error', 'built'].includes(row.state);
        selection.setAttribute('aria-label', '选择 ' + row.title);
        selection.addEventListener('change', () => {
          if (selection.checked) buildSelection.set(row.rule_id, row);
          else buildSelection.delete(row.rule_id);
          paintBuildSelection();
        });
        const actions = element('div', '', 'actions');
        if (row.id) actions.dataset.buildId = row.id;
        if (!row.state) actions.append(button('开始解析', (event) => queueRules(event.currentTarget, row.rule_id)));
        if (row.state === 'built') actions.append(button('提交到版本发布', event => stageCandidate(event.currentTarget, 'build', row), 'button small'));
        actions.append(button('编辑规则', () => workflowSource(row), 'text-link'));
        if (row.id && row.state !== 'running') actions.append(button(row.state === 'queued' ? '取消排队' : '删除任务', () =>
          confirmAction(actions, '删除这条解析任务？', () => removeBuilds([row])), 'text-link'));
        const stateCell = element('div', row.resumed && ['queued', 'running'].includes(row.state) ? '恢复中' : buildStates[row.state ?? 'not_built']);
        if (row.state === 'error') stateCell.append(recoveryNotice('build', {
          subject: row.title, errors: [{ message: row.error_message || '解析未完成', code: row.error_code }],
          retry: control => queueRules(control, row.rule_id),
        }));
        if (row.state === 'built' && row.result?.summary) {
          const parsed = row.result.summary;
          const steps = row.rule_id === 'B001' ? (parsed.has_steps ? '已识别 B001 专用条款' : '未识别 B001 专用条款') : parsed.has_steps && '分步核验';
          const dimensions = [parsedCheckNames[parsed.structured_check], steps,
            parsed.guidance_count && `已提取 ${parsed.guidance_count} 项核验要点`, parsed.has_visual_model && '已准备视觉核验'].filter(Boolean);
          if (dimensions.length) {
            const details = element('small', dimensions.join(' · '), 'muted build-dimensions');
            details.setAttribute('data-optional-detail', '');
            stateCell.append(details);
          }
        } else if (row.result?.summary_unavailable) stateCell.append(element('small','解析详情暂时无法读取', 'muted'));
        const attempts = element('div', '', 'actions');
        if (row.id) attempts.append(button('查看链路', () => traceDetail(row.id), 'text-link'));
        if (row.retry_of) attempts.append(button('上次失败', () => traceDetail(row.retry_of)));
        const artifact=element('div','','build-artifact');
        const result=row.result;
        if (result?.sha256) {
          const hash=element('code',result.sha256.slice(0,12));hash.title=result.sha256;
          artifact.append(hash);
          if (result.summary?.build_seconds != null) artifact.append(element('small',Number(result.summary.build_seconds).toFixed(3)+' s','muted'));
          if (result.summary?.capabilities?.length) artifact.append(element('small',result.summary.capabilities.map(code=>capabilities[code]??code).join('、'),'muted'));
        }
        return [selection, ruleVersionLabel(row.rule_id,row.version) + ' · ' + row.title, stateCell, result?.sha256 ? artifact : '—', attempts.childNodes.length ? attempts : '—', actions];
      }), { title: total ? '当前筛选下没有解析任务' : '尚未导入规则' });
      pageControls(target, result, () => workflowPage(true));
      changed = true;
    }
    if (!document.hidden && result.active) buildPoll = setTimeout(workflowPage, 1500);
  } catch (error) {
    if (ticket !== workflowRequest) return;
    lastBuildRows = '';
    $('workflow-counts').replaceChildren();
    $('build-all').disabled = true;
    errorView(target, error, { retry: workflowPage });
    changed = true;
  } finally {
    finish?.(changed);
    if (ticket === workflowRequest) target.setAttribute('aria-busy','false');
  }
}
let importActive = false;
function importRules(control, files, directory = false) {
  if (importActive) return;
  importActive = true;
  return workflowAction(control, async (target) => {
    const ranges = [];
    let payload = {};
    if (files) {
      const candidates = files.filter((file) => /\.(?:jsonl|ndjson)$/i.test(file.name));
      if (candidates.length > 60) throw new Error('一次可导入最多 60 个规则文件。');
      candidates.sort((a, b) => (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name));
      const limit = 64 * 1024;
      for (const file of candidates) if (file.size > limit && !directory) throw new Error('单个规则文件不能超过 64 KB。');
      const documents = [];
      let start = 1;
      for (const file of candidates) {
        if (file.size > limit) continue;
        const source = (await file.text()).replace(/^\uFEFF/, '').trimEnd();
        const lines = source.split(/\r?\n/);
        if (directory && !lines.some((line) => {
          try { const row = JSON.parse(line); return row?.rule_id && row?.version && row?.rule_text; }
          catch { return false; }
        })) continue;
        documents.push(source);
        ranges.push({ name: file.name, start, end: start + lines.length - 1 });
        start += lines.length;
      }
      if (!documents.length) throw new Error('未找到可导入的规则文件。');
      const rules = documents.join('\n');
      if (new TextEncoder().encode(rules).length > limit) throw new Error('本次规则文件合计不能超过 64 KB。');
      payload = { rules };
    }
    const result = await api('/api/workflow/import', payload);
    const report = element('div', '', 'surface');
    report.append(element('strong', `新增 ${result.imported} · 已有 ${result.reused} · 错误 ${result.errors.length}`));
    if (result.errors.length) {
      const issues = result.errors.map((issue) => {
        const source = ranges.find((item) => item.start <= issue.line && issue.line <= item.end);
        const position = source ? `${source.name} · 第 ${issue.line - source.start + 1} 行` : `第 ${issue.line} 行`;
        return { ...issue, subject: [position, issue.rule_id].filter(Boolean).join(' · ') };
      });
      report.append(recoveryNotice('import', { errors: issues, retry: () => $('rule-import-file').click() }));
    }
    target.replaceChildren(report);
    await workflowPage(true);
  }).finally(() => { importActive = false; });
}
$('import-public').addEventListener('click', (event) => void importRules(event.currentTarget));
$('import-file').addEventListener('click', () => $('rule-import-file').click());
$('import-folder').addEventListener('click', () => $('rule-import-folder').click());
for (const [input, control, directory] of [['rule-import-file', 'import-file', false], ['rule-import-folder', 'import-folder', true]]) {
  $(input).addEventListener('change', (event) => {
    const files = [...event.currentTarget.files];
    event.currentTarget.value = '';
    if (files.length) void importRules($(control), files, directory);
  });
}
installFileDrop($('rule-drop'), (files, directory) => importRules($('import-folder'), files, directory),
  (error) => errorView($('workflow-feedback'), error, { compact: true }), { folders: true });
$('build-all').addEventListener('click', (event) => void queueRules(event.currentTarget));
$('build-state').addEventListener('change', () => void workflowPage(true));

const settingsForm = $('service-settings');
settingsForm.dataset.selected='settings-model';
const settingInputs = [...settingsForm.querySelectorAll('input[name],textarea[name]')];
const supplierFields = $('model-suppliers');
const settingsTabs = [...settingsForm.querySelectorAll('[role=tab]')];
let savedSettings;
let savingSettings = false;
let readingSettings = false;

function settingsChanges() {
  if (!savedSettings) return {};
  return Object.fromEntries(settingInputs.filter((input) => input.type === 'password' ? Boolean(input.value) : input.value !== savedSettings.values[input.name])
    .map((input) => [input.name, input.value]));
}

function settingsMessage(message, tone = 'info') {
  $('settings-state').dataset.tone = tone;
  set('settings-state', message);
}

function updateSettingsControls() {
  const dirty = Object.keys(settingsChanges()).length > 0;
  $('save-settings').disabled = !savedSettings || !dirty || savingSettings || readingSettings;
  $('reload-settings').disabled = savingSettings || readingSettings;
  const blocked = !savedSettings || savingSettings || readingSettings;
  for (const input of settingInputs) input.disabled = blocked;
  supplierFields.disabled = blocked;
  return dirty;
}

function settingsEdited() {
  settingsMessage(updateSettingsControls() ? '有未保存的更改。' : '');
}

const modelSettings=installModelSettings({
  updateHealth: services,
  async save(suppliers, beforeRender) {
    if (!savedSettings || savingSettings || readingSettings) throw new Error('配置正在更新，请稍后再试。');
    savingSettings=true;
    updateSettingsControls();
    try {
      const result=await api('/api/settings',{revision:savedSettings.revision,values:{},suppliers},'PATCH');
      savedSettings=result;
      await beforeRender?.();
      modelSettings.render(result);
      localStorage.setItem('o2-model-settings',result.revision);
      void chat.reloadModels();
      void services();
      settingsEdited();
      return result;
    } finally {
      savingSettings=false;
      updateSettingsControls();
    }
  },
});

function showSavedSettings(result, message) {
  savedSettings = result;
  for (const input of settingInputs) input.value = input.type === 'password' ? '' : result.values[input.name] ?? '';
  modelSettings.render(result);
  $('settings-load').replaceChildren();
  $('settings-load').setAttribute('aria-busy', 'false');
  for (const [id, key] of [['settings-db-secret', 'PGPASSWORD'], ['settings-mail-secret','AUDIT_SMTP_PASSWORD']]) {
    const configured = result.configured[key];
    indicator(id, configured ? '已保存' : '待配置', configured ? 'ok' : 'warn');
  }
  settingsMessage(message || '');
}

async function settingsPage(reload = false) {
  if (savingSettings || readingSettings || (!reload && Object.keys(settingsChanges()).length)) return;
  readingSettings = true;
  updateSettingsControls();
  busy($('reload-settings'), true);
  const loading = setTimeout(() => stateView($('settings-load'), 'loading', { title: '加载配置', compact: true }), 125);
  try { showSavedSettings(await api('/api/settings')); }
  catch (error) {
    errorView($('settings-load'), error, { retry: () => settingsPage(true), compact: true });
    settingsMessage('无法读取配置。', 'error');
  } finally { clearTimeout(loading); readingSettings = false; busy($('reload-settings'), false); updateSettingsControls(); }
}

function revealSettingsPanel(panel, visible, duration) {
  const entering = visible && panel.hidden;
  panel.hidden = !visible;
  if (entering) animateDamped(panel,[{opacity:0,translate:'0 6px'},{opacity:1,translate:'0 0'}],duration,'cubic-bezier(.22,1,.36,1)');
}

function selectSettingsTab(selected) {
  settingsForm.dataset.selected=selected.getAttribute('aria-controls');
  settingsForm.querySelector('.settings-tabs').dataset.index = String(settingsTabs.indexOf(selected));
  for (const tab of settingsTabs) {
    const active = tab === selected;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    revealSettingsPanel($(tab.getAttribute('aria-controls')),active,160);
  }
}

for (const tab of settingsTabs) {
  tab.addEventListener('click', () => selectSettingsTab(tab));
  tab.addEventListener('keydown', (event) => {
    const next = { Home: 0, End: settingsTabs.length - 1, ArrowDown: (settingsTabs.indexOf(tab)+1)%settingsTabs.length,
      ArrowUp:(settingsTabs.indexOf(tab)+settingsTabs.length-1)%settingsTabs.length,ArrowRight: (settingsTabs.indexOf(tab) + 1) % settingsTabs.length,
      ArrowLeft: (settingsTabs.indexOf(tab) + settingsTabs.length - 1) % settingsTabs.length }[event.key];
    if (next === undefined) return;
    event.preventDefault(); selectSettingsTab(settingsTabs[next]); settingsTabs[next].focus();
  });
}

$('reload-settings').addEventListener('click', () => {
  const target = $('settings-reload-confirm');
  if (Object.keys(settingsChanges()).length) {
    confirmAction(target, '放弃未保存的修改并重新加载？', async () => { await settingsPage(true); target.replaceChildren(); });
  } else void settingsPage(true);
});
for (const control of settingsForm.querySelectorAll('[data-test-service]')) control.addEventListener('click', async () => {
  const service = control.dataset.testService;
  const status = $(service + '-test-status');
  busy(control, true);
  status.textContent = '正在测试已生效的配置…';
  status.removeAttribute('data-tone');
  try {
    const prefix = service==='database' ? 'PG' : service==='mail' ? 'AUDIT_SMTP_' : '';
    const values=prefix ? Object.fromEntries(settingInputs.filter(field=>field.name.startsWith(prefix)).map(field=>[field.name,field.value])) : undefined;
    const recipient=service==='mail' ? $('mail-test-recipient').value : undefined;
    const detail = await api('/api/settings/test', { service, values, recipient });
    status.textContent = detail.message;
    status.dataset.tone = detail.ok ? 'ok' : 'error';
  } catch (error) {
    status.textContent = error.message;
    status.dataset.tone = 'error';
  } finally { busy(control, false); }
});
settingsForm.addEventListener('input',settingsEdited);
settingsForm.noValidate = true;
settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const values = settingsChanges();
  if (!Object.keys(values).length || readingSettings || savingSettings) return;
  const invalid = settingInputs.find((input) => Object.hasOwn(values, input.name) && !input.validity.valid);
  if (invalid) {
    selectSettingsTab(settingsTabs.find((tab) => tab.getAttribute('aria-controls') === invalid.closest('[role=tabpanel]').id));
    invalid.reportValidity();
    return;
  }
  savingSettings = true;
  busy($('save-settings'), true);
  updateSettingsControls();
  settingsMessage('正在保存…');
  try {
    const result = await api('/api/settings', { revision: savedSettings.revision, values }, 'PATCH');
    const message = '配置已生效。';
    showSavedSettings(result, message);
    notify(message);
    await services();
  } catch (error) {
    settingsMessage(error.message, 'error');
  } finally {
    savingSettings = false;
    busy($('save-settings'), false);
    updateSettingsControls();
  }
});

const releasePage = installReleases({ table, button, drawer, notify, busy, openEvidenceViewer, isVisible: () => page === 'releases' });
inspectWorkflow({table,button,drawer,notify,busy,refresh:workflowPage});
const detailSwitch=$('show-optional-details');
const detailKey=() => 'o2:details:' + (operator ? 'operator:' : 'employee:') + (employeeScope ?? 'local');
function paintDetails() {
  detailSwitch.checked=localStorage.getItem(detailKey())==='on';
  document.documentElement.dataset.details=detailSwitch.checked ? 'on' : 'off';
  if (!detailSwitch.checked) document.querySelectorAll('details[data-optional-detail][open]').forEach(item=>{item.open=false;});
}
detailSwitch.addEventListener('change',() => {
  localStorage.setItem(detailKey(),detailSwitch.checked ? 'on' : 'off');
  paintDetails();
});
function profilePage() {
  const query = new URLSearchParams(location.hash.split('?')[1]);
  const requested = query.get('tab');
  const allowed=['info','security','appearance',operator ? 'settings' : 'preferences','activity'];
  const selected=allowed.includes(requested) ? requested : 'info';
  const group = selected === 'security' ? 'info'
    : !operator && selected === 'preferences' ? 'appearance' : selected;
  const shown = group === 'info' ? ['info','security']
    : !operator && group === 'appearance' ? ['appearance','preferences'] : [selected];
  $('view-profile').toggleAttribute('data-section',query.has('tab'));
  for (const [tab, content] of [['activity','profile-activity'],['info','profile-info'],['security','profile-security'],
    ['appearance','profile-appearance'],['preferences','profile-preferences'],['settings','service-settings']]) {
    revealSettingsPanel($(content),shown.includes(tab),180);
    if (tab === group) $('profile-'+tab+'-tab').setAttribute('aria-current','page');
    else $('profile-'+tab+'-tab').removeAttribute('aria-current');
  }
  if (selected === 'security') {
    if (query.get('focus') === 'email') $('profile-recovery-detail').open = true;
    $('profile-security').scrollIntoView({block:'nearest'});
  }
  if (shown.includes('preferences')) { renderEmployeeSettings(); renderEmployeeTemplates(); }
  if (selected === 'activity') return profileWork({operator,panel,runDetail,button,time,renderStats:renderEmployeeStats});
  if (selected === 'settings') return settingsPage();
}
const handlers = { supplier: supplierPage, overview, workflow: workflowPage, releases: releasePage, chat: chat.enter, audit: auditPage, rules: rulesPage, history, traces, logs, employees, profile: profilePage,
  'not-found': () => stateView($('missing-page'), 'missing', { title: '这个页面不存在', actions: [{ label: '返回商品审核', href: '#audit' }] }) };
const mobile = matchMedia('(max-width: 820px)');
let sidebarAnimation;
function menuState(open) {
  if (mobile.matches) {
    document.body.classList.remove('nav-collapsed');
    document.body.classList.toggle('nav-mobile-open', open);
    $('nav-scrim').hidden = false;
    $('navigation').inert = !open;
    $('main').inert = open;
    document.body.classList.toggle('nav-lock',open);
  } else {
    document.body.classList.toggle('nav-collapsed', !open);
    $('main').inert = false;
    document.body.classList.remove('nav-lock');
    $('nav-scrim').hidden = true;
    $('navigation').inert = false;
  }
  $('menu').setAttribute('aria-expanded', String(open));
}
$('menu').addEventListener('click', () => {
  const open = $('menu').getAttribute('aria-expanded') !== 'true';
  if (!mobile.matches) { employeeSidebarOpen = open; localStorage.setItem('o2-nav-rail:'+operator, open ? 'open':'closed'); }
  menuState(open);
  if (!mobile.matches) {
    sidebarAnimation?.cancel();
    sidebarAnimation = animateDamped($('navigation'), [{ translate: open ? '-5px' : '-3px' }, { translate: '0px' }], 300);
  }
  if (open && mobile.matches) $('navigation').querySelector('#chat-rail:not([hidden]) button, nav:not([hidden]) a')?.focus();
});
const closeNavigation = () => { menuState(false); $('menu').focus({ preventScroll: true }); };
$('nav-scrim').addEventListener('click', closeNavigation);
$('view-chat').addEventListener('employee-close-navigation', closeNavigation);
document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.key !== 'Escape' || !mobile.matches || !document.body.classList.contains('nav-mobile-open')) return;
  if (document.querySelector('dialog[open], :popover-open')) return;
  closeNavigation();
});
mobile.addEventListener('change', () => {
  sidebarAnimation?.cancel();
  document.body.classList.remove('nav-mobile-open');
  menuState(!mobile.matches && employeeSidebarOpen);
});
for (const link of document.querySelectorAll('.sidebar nav a')) {
  link.setAttribute('aria-label', link.textContent.trim());
  link.title = link.textContent.trim();
  link.addEventListener('click', (event) => {
    if (mobile.matches && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) closeNavigation();
  });
}
for (const group of document.querySelectorAll('[data-nav-group]')) {
  const key = `o2-nav-${group.dataset.navGroup}`;
  group.open = localStorage.getItem(key) !== 'closed';
  group.addEventListener('toggle', () => {
    localStorage.setItem(key, group.open ? 'open' : 'closed');
  });
}
function debounce(callback) {
  let queued;
  return () => { clearTimeout(queued); queued = setTimeout(callback, 170); };
}
for (const [id, callback] of [['log-filter', logs], ['trace-filter', filterTraces], ['history-filter', history], ['history-employee', history], ['history-rule', history], ['rule-filter', rulesPage], ['employee-filter', employees], ['build-filter', () => workflowPage(true)]]) {
  $(id).addEventListener('input', debounce(callback));
}
for (const control of traceStateButtons) control.addEventListener('click', () => setTraceState(control.dataset.traceState));
for (const [id, callback] of [['log-level', () => logs()], ['trace-kind', filterTraces], ['trace-order', filterTraces], ['history-state', history], ['range', overview]]) $(id).addEventListener('change', callback);
async function refresh() {
  const connected = !inOperations() || await services();
  if (page === 'traces') await traces(true);
  else await handlers[page]();
  return connected;
}
function activateRoute(hash, { replace = false, paneOnly = false } = {}) {
  if (hash !== location.hash && !replace) { location.hash = hash; return; }
  if (hash !== location.hash) window.history.replaceState(window.history.state, '', hash);
  navigate({ paneOnly });
}

document.addEventListener('click', event => {
  const link = event.target.closest?.('a[href^="#"]');
  if (!link || !link.hash || link.hash !== location.hash || event.defaultPrevented || event.button !== 0 ||
      event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || link.hasAttribute('download')) return;
  event.preventDefault();
  activateRoute(link.hash);
});

function navigate(event) {
  if (document.body.classList.contains('locked')) return;
  const [route, query] = location.hash.slice(1).split('?');
  let requested = route === 'analysis' ? 'chat' : route === 'memory' ? 'rules' : route;
  const params = new URLSearchParams(query);
  if (route === 'analysis') {
    params.set('mode', 'rule');
    window.history.replaceState(window.history.state, '', '#' + requested + (params.size ? '?' + params : ''));
  }
  if (!operator && requested === 'history' && /^[0-9a-f-]{36}$/i.test(params.get('run') ?? '')) {
    requested = 'chat';
    params.set('pane','proof');
    window.history.replaceState(window.history.state, '', '#chat?'+params);
  }
  const previousPage = page;
  const previousArea = area;
  const focus = document.activeElement;
  const wantsSettings = requested === 'settings' || requested === 'profile' && params.get('tab') === 'settings';
  const wantsOperations = (operator && !requested) || (operationsPages.has(requested) && (requested !== 'rules' || operator)) || operator && wantsSettings || params.get('area') === 'operations';
  page = requested === 'settings' ? 'profile' : !requested ? operator ? 'overview' : 'chat' : views.has(requested) ? requested : 'not-found';
  if (requested === 'profile') {
    if (!operator && params.get('tab') === 'settings') params.delete('tab');
    window.history.replaceState(window.history.state, '', '#settings' + (params.size ? '?' + params : ''));
  }
  if (!operator && wantsOperations) {
    page = 'chat';
    window.history.replaceState(window.history.state, '', '#chat');
  }
  const embedded = !operator && agentPaneRoutes.has(page);
  const main = $('main');
  if (page !== 'audit') requestedRerun = undefined;
  const wasEmbedded = main.hasAttribute('data-agent');
  const wasChat = wasEmbedded || operator && previousPage === 'chat';
  main.toggleAttribute('data-agent', embedded);
  if (wasChat && !embedded && page !== 'chat') chat.leave();
  document.body.dataset.page = embedded ? 'chat' : page;
  $('workspace-role').textContent = operator ? '管理端' : '';
  set('employee-page-title', page==='profile' ? '设置' : employeePages[page] || 'O2 Agent');
  $('chat-rail').hidden = operator && page !== 'chat';
  if (previousPage !== page) {
    for (const id of ['employee-inbox', 'employee-account']) {
      if ($(id).matches(':popover-open')) $(id).hidePopover();
    }
  }
  area = operator ? 'operations' : 'agent';
  document.body.dataset.area = area;
  $('preflight').hidden = !inOperations();
  $('overall-status').hidden = !inOperations();
  if (previousArea !== area && page === 'audit' && lastAuditRun) renderRun($('audit-result'), lastAuditRun);
  if (event) for (const dialog of [ruleReader,drawerPanel,feedbackDrawer,$('model-profile-editor')]) {
    if (dialog.open) dismissDialog(dialog,drawerExit(dialog));
  }
  if (viewer.open) closeViewer();
  if (page !== 'releases' && $('release-confirm').open) $('release-confirm').close('cancel');
  if (previousPage === 'traces' && page !== 'traces') {
    clearTimeout(tracePoll);
    tracePoll = undefined;
    traceRead++;
  }
  for (const view of views) $('view-' + view).hidden = view !== page && !(embedded && view === 'chat');
  if (embedded) {
    agentDesk.route(page, params);
    if (!wasEmbedded && page !== 'chat') void chat.enter({ readRoute:false });
  } else agentDesk.collapse();
  for (const link of document.querySelectorAll('.sidebar nav a')) {
    const group = link.closest('details');
    const active = link.hash.split('?')[0] === '#' + page && page !== 'profile' || page==='profile' && link.hash==='#settings' || page === 'rules' && link.hash === '#memory';
    if (active && !group?.hidden && !link.closest('nav').hidden) {
      link.setAttribute('aria-current', 'page');
      if (group && event && (previousPage !== page || previousArea !== area)) group.open = true;
    }
    else link.removeAttribute('aria-current');
  }
  for (const id of ['profile-link']) {
    if (page === 'profile') $(id).setAttribute('aria-current', 'page');
    else $(id).removeAttribute('aria-current');
  }
  if (mobile.matches) {
    $('view-' + previousPage).inert = false;
    menuState(false);
  }
  if (previousPage !== 'traces' || page !== 'traces' || mobile.matches) window.scrollTo(0, 0);
  if (event && (previousPage !== page || previousArea !== area) && !drawerPanel.open && (mobile.matches || !focus?.matches('[aria-current=page]'))) {
    const heading = [...$('view-' + page).querySelectorAll('h1')].find(node => node.getClientRects().length);
    if (heading) {
      heading.dataset.pageHeading = '';
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  }
  if (operator && page === 'rules') {
    if (params.has('draft')) { ruleTab = 'draft'; operatorRuleSelection = params.get('draft'); }
    else if (params.get('tab') === 'feedback') {
      ruleTab = 'feedback'; operatorRuleSelection = params.get('feedback') || undefined;
      if (params.has('state')) $('operator-feedback-state').value = params.get('state');
    } else if (['published','draft','deleted'].includes(params.get('tab'))) ruleTab = params.get('tab');
  }
  if (!operator && page === 'rules') {
    ruleTab = params.get('tab') === 'draft' || params.has('draft') ? 'draft' : 'published';
    operatorRuleSelection = params.get('draft') ?? undefined;
  }
  if (operator && page === 'workflow' && params.has('rule')) $('build-filter').value = params.get('rule');
  if (previousPage === 'logs' && page !== 'logs') { ++logsRead; clearTimeout(logsTimer); }
  if (operator && page === 'logs' && previousPage !== page) $('log-filter').value = '';
  if (operator && page === 'history') {
    if (params.has('employee')) $('history-employee').value = params.get('employee');
    else if (previousPage !== page) $('history-employee').value = '';
    if (params.has('state')) $('history-state').value = params.get('state');
    else if (previousPage !== page) $('history-state').value = '';
  }
  if (operator && page === 'traces' && params.get('state') === 'error') setTraceState('error');
  const keepConversation = embedded && page === 'chat' && wasEmbedded && event?.paneOnly;
  const loadRoute = () => page === 'traces' ? traces(previousPage !== 'traces') : handlers[page]();
  void Promise.resolve(keepConversation ? undefined : loadRoute()).catch((error) => {
    if (page === 'audit') set('audit-status', error.message);
  }).then(() => {
    if (!embedded || page !== 'audit' || location.hash.slice(1).split('?')[1] !== query) return;
    const actions = new Map([
      ['batch', () => $('employee-batch').click()],
    ]);
    actions.get(params.get('action'))?.();
    const rerun = requestedRerun;
    requestedRerun = undefined;
    if (rerun && activeTaskId === rerun && params.get('unit') === rerun) $('audit').requestSubmit();
  });
  if (!embedded && page === 'history' && /^[0-9a-f-]{36}$/i.test(params.get('run') || '')) void runDetail(params.get('run'));
  if (page === 'rules' && params.has('rule') && params.has('version')) {
    void ruleDetail({ rule_id: params.get('rule'), rule_version: params.get('version'), artifact_version: params.get('artifact') });
  }
  if (inOperations() && (previousArea !== area || !event)) void services();
}

function showRuleFeedback({ rule_id, rule_version, artifact_version }, initialNote='') {
  const form = element('form', '', 'form-stack');
  const input = element('textarea');
  input.id = 'employee-feedback-note';
  input.rows = 4;
  input.required = true;
  input.maxLength = 1200;
  input.value = initialNote.slice(0,input.maxLength);
  input.placeholder = '描述这条规则在实际审单中哪条要求不够清楚，或遇到了什么商品情况…';
  const label = element('label', ruleVersionLabel(rule_id, rule_version));
  label.htmlFor = input.id;
  const save = element('button', '提交反馈', 'button primary');
  save.type = 'submit';
  const message = element('p', '', 'response');
  message.setAttribute('role', 'alert');
  let lastInput, requestId;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const note = input.value.trim();
    if (!note || save.disabled) return;
    if (note !== lastInput) requestId = crypto.randomUUID();
    lastInput = note;
    message.textContent = '';
    busy(save, true);
    input.readOnly = true;
    try {
      await api('/api/rule-feedback', { id: requestId, rule_id, rule_version, artifact_version, note });
      const confirm = () => notify('反馈已提交');
      if (feedbackDrawer.open && form.isConnected) {
        feedbackDrawer.addEventListener('close', confirm, { once: true });
        closeRuleFeedback();
      } else confirm();
    } catch (error) {
      message.textContent = error.status === 404 ? '找不到这版规则，请返回规则库再试。' : '反馈未提交，请重试。';
      input.readOnly = false;
      busy(save, false);
    }
  });
  form.append(label, input, save, message);
  $('employee-feedback-body').replaceChildren(form);
  $('employee-feedback-title').textContent = initialNote ? '反馈规则冲突' : '反馈规则问题';
  openWorkbenchDrawer(feedbackDrawer, 'feedback', actionSource ?? document.activeElement);
}
$('employee-account').addEventListener('click', event => {
  if (event.target.closest('a')) $('employee-account').hidePopover();
});

let inboxItems = [];
let inboxBusy = false;
let inboxStatus = 'loading';
function inboxRead() {
  return new Set(employeeWorkspace.inbox ?? []);
}
function paintInbox() {
  const read = inboxRead();
  const unread = inboxItems.filter(item => !read.has(item.key)).length;
  $('employee-inbox-dot').hidden = !unread || !employeePreferences().dot;
  $('employee-inbox-toggle').setAttribute('aria-label', unread ? '待办通知，' + unread + ' 条未读' : '待办通知');
  $('employee-inbox-read').disabled = !unread;
  const list = $('employee-inbox-list');
  list.replaceChildren(...inboxItems.map(item => {
    const link = element('a', '', 'employee-notice');
    link.href = item.href;
    link.toggleAttribute('data-unread', !read.has(item.key));
    link.append(element('strong', item.title), element('span', item.detail), element('time', time(item.at)));
    link.addEventListener('click', () => {
      markInboxRead([item.key]);
      $('employee-inbox').hidePopover();
    });
    return link;
  }));
  if (inboxStatus === 'partial' || inboxStatus === 'error') {
    const status = element('div', '', 'actions');
    const notice = element('p', inboxStatus === 'partial' ? '部分待办未加载' : '待办暂时无法加载', 'muted');
    notice.setAttribute('role', 'status');
    status.append(notice, button('重试', loadEmployeeNotices, 'button small'));
    list.append(status);
  } else if (!inboxItems.length) {
    list.append(element('p', inboxStatus === 'ready' ? '今天没有新的待办' : '正在读取待办', 'muted'));
  }
}
function markInboxRead(keys) {
  const read = inboxRead();
  keys.forEach(key => read.add(key));
  employeeWorkspace.inbox = [...read].slice(-300);
  paintInbox();
  workspaceWrites = workspaceWrites.then(async () => {
    const { inbox } = await api('/api/inbox/read', { keys });
    employeeWorkspace.inbox = [...new Set([...inbox, ...(employeeWorkspace.inbox ?? [])])].slice(-300);
    paintInbox();
  }).catch(error => notify('已读状态未保存。' + error.message, 'error'));
}
async function loadEmployeeNotices() {
  if (document.hidden || inboxBusy) return;
  inboxBusy = true;
  try {
    const [cases, runs, updates, reviews] = await Promise.allSettled([
      api('/api/chat/supplier'),
      api('/api/runs?mine=1&state=completed'),
      api('/api/rule-updates'),
      api('/api/runs/reviews'),
    ]);
    const since = Date.now() - 7 * 86400000;
    inboxItems = [
      ...(updates.value || []).map(row => ({ key: 'rule:' + row.id, title: '规则已更新', detail: '', at: row.at, href: '#rules' })),
      ...(reviews.value || []).map(row => ({
        key: 'review:' + row.id,
        title: manualDecisionLabels[row.decision] || '运营终审更新',
        detail: [row.reviewer_name, row.note].filter(Boolean).join(' · ').slice(0, 80),
        at: row.created_at,
        href: row.supplier_case_id ? '#supplier?id=' + encodeURIComponent(row.supplier_case_id) : '#history?' + qs({ run: row.run_id }),
      })),
      ...(cases.value || []).filter(row => row.state === 'review').map(row => ({
        key: 'receipt:' + row.id + ':' + row.updated_at, title: '待核验新照片',
        detail: row.brief?.note || '供应商补拍', at: row.updated_at, href: '#supplier?id=' + encodeURIComponent(row.id),
      })),
      ...(runs.value || []).filter(row => row.state === 'completed' && Date.parse(row.created_at) >= since).map(row => ({
        key: 'audit:' + row.run_id, title: '已完成初审', detail: ruleVersionLabel(row.rule_id, row.rule_version),
        at: row.created_at, href: '#history?' + qs({ run: row.run_id }),
      })),
    ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 24);
    const failed = [cases, runs, updates, reviews].filter(result => result.status === 'rejected').length;
    inboxStatus = failed === 4 ? 'error' : failed ? 'partial' : 'ready';
    paintInbox();
  } finally { inboxBusy = false; }
}
function startEmployeeNotices() {
  paintInbox();
  $('employee-inbox-read').addEventListener('click', () => markInboxRead(inboxItems.map(item => item.key)));
  $('employee-inbox').addEventListener('toggle', event => { if (event.newState === 'open') void loadEmployeeNotices(); });
  window.addEventListener('focus', loadEmployeeNotices);
  setInterval(loadEmployeeNotices, 45000);
  void loadEmployeeNotices();
}
$('employee-new-audit').addEventListener('click', () => {
  if (page === 'chat') void chat.newChat();
  else location.hash = '#chat?new=1';
});

function mountPaneResizers() {
  const main = $('main'), desk = $('agent-desk'), navigation = $('navigation');
  const configs = new Map([
    ['employee',[
      {container:document.body,pane:navigation,label:'调整会话栏宽度',key:'agent-left',variable:'--agent-left',min:180,max:()=>360,initial:232},
      {container:main,pane:desk,label:'调整审单侧栏宽度',key:'agent-right',variable:'--agent-right',direction:-1,min:420,max:()=>Math.min(innerWidth*.62,main.clientWidth-420),initial:560},
    ]],
    ['operator',[
      ['#view-rules .rules-workspace','rules','规则列表',360,240],
      ['#view-traces .trace-layout','traces','运行记录',310,220],
      ['#view-supplier .supplier-grid','supplier','补拍记录',250,200],
    ].map(([selector,key,label,initial,min])=>{
      const container = document.querySelector(selector), pane = container.firstElementChild;
      if (!pane.id) pane.id = 'operator-' + key + '-list';
      return {container,pane,key: 'operator-'+key,variable:'--split-width',label:'调整'+label+'栏宽度',
        initial,min,max:()=>Math.min(620,container.clientWidth*.62)};
    })],
  ]);
  for (const config of configs.get(document.body.dataset.role) ?? []) installPaneResizer(config);
}

export async function startWorkbench(user, scope) {
  addEventListener('workbench:theme',drawTrend);
  installIcons();
  if (user.role === 'employee') { $('chat-model').before($('chat-mode')); agentDesk.mount(); }
  installSelects();
  installTooltips();
  installTextSizing();
  $('profile-preferences').append($('employee-templates'));
  stateView($('audit-result'), 'empty', { title: '尚未执行审核' });
  updateSettingsControls();
  menuState(!mobile.matches);
  operator = user.role === 'operator';
  document.body.dataset.role = user.role;
  $('operator-navigation').hidden = !operator;
  document.querySelectorAll('[data-employee]').forEach(control => { control.hidden = operator; });
  employeeScope = scope ?? user.username;
  if (!operator) {
    const guide = $('audit-start-guide');
    const key = 'o2:' + employeeScope + ':audit-guide-dismissed';
    guide.hidden = localStorage.getItem(key) === 'true';
    $('close-audit-guide').addEventListener('click', () => {
      guide.hidden = true;
      localStorage.setItem(key, 'true');
    });
  }
  paintDetails();
  employeeSidebarOpen=localStorage.getItem('o2-nav-rail:'+operator)!=='closed';
  menuState(!mobile.matches && employeeSidebarOpen);
  $('employee-audit-materials').append($('task-detail'));
  if (!operator) {
    $('workspace-role').hidden = true;
    set('profile-info-tab','账号与安全');
    set('profile-appearance-tab','外观与偏好');
    set('audit-pick-title', '商品清单');
    set('audit-result-heading', '审单进度与结论');
    set('rules-title', '合规规则库');
    void loadEmployeeWorkspace().catch(error => notify('设置暂时无法同步。' + error.message, 'error')).finally(startEmployeeNotices);
    if (location.hash.slice(1).split('?')[0] !== 'audit') {
      void loadCatalog().catch(error => notify('商品清单暂时无法同步。' + error.message, 'error'));
    }
    if (!location.hash) window.history.replaceState(window.history.state, '', '#chat');
    else if (!location.hash.startsWith('#chat')) void chat.loadSidebar();
  } else {
    set('run', '开始审核');
    set('audit-pick-label', '选择商品');
    $('task-filter').setAttribute('aria-label', '搜索商品');
    set('audit-pick-title', '商品与材料');
    set('audit-result-heading', '审核结果');
    $('employee-task-list').setAttribute('aria-label', '审核商品');
    set('rules-title', '规则管理');

  }
  installSegmentIndicators(document.querySelectorAll([
    '#history-verdicts','.memory-toolbar .segmented','.chat-library-tabs','#employee-states',
    '.release-tabs','.trace-presets','.settings-tabs','#profile-tabs',
  ].join(',')));
  mountPaneResizers();
  const brand = document.querySelector('.topbar .brand');
  brand.href = operator ? '#overview' : '#chat';
  brand.lastElementChild.textContent = operator ? 'O2 Agent 管理' : 'O2 审核 Agent';
  for (const element of document.querySelectorAll('[data-operator]')) element.hidden = !operator;
  window.addEventListener('hashchange', navigate);
  navigate();
  setInterval(() => { if (!document.hidden && inOperations() && page === 'overview') void refresh(); }, 18000);
}
