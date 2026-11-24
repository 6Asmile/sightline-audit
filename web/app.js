import { dismissDrawer, installMotion } from './motion.js';
import { api, element, errorView, stateView } from './states.js';
import { installThemes } from './theme.js';
import { installAccount } from './account.js';
import { installReleases } from './releases.js';

const $ = (id) => document.getElementById(id);
const views = new Set(['overview', 'workflow', 'releases', 'audit', 'rules', 'history', 'traces', 'logs', 'analysis', 'profile', 'not-found']);
const labels = { running: '运行中', completed: '已完成', error: '执行错误', info: '信息', warn: '告警', pass: '通过', reject: '驳回', ambiguous: '不确定', draft: '草稿', review: '待审' };
const actionNames = { 'audit.start': '商品审核', 'audit.finish': '审核结果', 'preflight.start': '材料预检', 'preflight.finish': '预检结果', 'analysis.start': '规则分析', 'analysis.finish': '分析结果', 'model.end': '模型调用', 'ocr.start': '启动 OCR', 'ocr.end': 'OCR 完成', 'artifact.verify': '校验规则', 'material.verify': '读取源材料' };
const number = new Intl.NumberFormat('zh-CN');
const date = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
let sessionId = localStorage.getItem('analysis-session');
let page = 'overview';
let tasks = [];
let status;
let metrics;
let metricsRequest = 0;
let ruleTab = 'published';
let auditBusy = false;
let drawerRequest = 0;
let toastTimer;
const renderRequests = new Map();

function set(id, value) { $(id).textContent = value; }
function button(text, onClick, className = 'text-link') {
  const node = element('button', text, className);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}
function pill(kind) { return element('span', labels[kind] || kind || '—', ['pill', kind].filter(Boolean).join(' ')); }
function time(value) { return value ? date.format(new Date(value)) : '—'; }
function duration(value) {
  if (value == null || value === '') return '—';
  const ms = Number(value);
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}
function qs(values) { return new URLSearchParams(values).toString(); }
function short(value) { return value?.slice(0, 12) || '—'; }

function notify(text, tone = 'info') {
  clearTimeout(toastTimer);
  const toast = element('div', text, 'toast');
  toast.dataset.tone = tone;
  $('toasts').replaceChildren(toast);
  toastTimer = setTimeout(() => toast.remove(), 3800);
}
function busy(control, active) {
  if (active) control.setAttribute('aria-busy', 'true');
  else control.removeAttribute('aria-busy');
  control.disabled = active;
}

function showFailure(target, error) {
  errorView(target, error, { trace: traceDetail, compact: true });
}
async function panel(id, load, render) {
  const ticket = (renderRequests.get(id) ?? 0) + 1;
  renderRequests.set(id, ticket);
  const target = $(id);
  target.setAttribute('aria-busy', 'true');
  const loading = setTimeout(() => {
    if (ticket === renderRequests.get(id)) stateView(target, 'loading');
  }, 125);
  try {
    const data = await load();
    if (ticket === renderRequests.get(id)) render(data);
  } catch (error) {
    if (ticket === renderRequests.get(id)) errorView(target, error, { retry: () => panel(id, load, render) });
  } finally {
    clearTimeout(loading);
    if (ticket === renderRequests.get(id)) target.setAttribute('aria-busy', 'false');
  }
}
function table(target, headings, rows, empty) {
  if (!rows.length) { stateView(target, 'empty', typeof empty === 'string' ? { detail: empty } : empty); return; }
  const grid = element('table');
  const header = grid.createTHead().insertRow();
  for (const title of headings) { const heading = element('th', title); heading.scope = 'col'; header.append(heading); }
  const body = grid.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) {
      const cell = row.insertCell();
      if (value instanceof Node) cell.append(value);
      else cell.textContent = value ?? '—';
    }
  }
  const wrap = element('div', '', 'table-wrap');
  wrap.append(grid);
  target.replaceChildren(wrap);
}

function indicator(id, text, tone) { $(id).dataset.tone = tone; set(id, text); }
async function services() {
  try {
    status = await api('/api/status');
    const ready = status.postgres.reachable && status.modelReady;
    indicator('overall-status', ready ? '服务就绪' : '依赖待配置', ready ? 'ok' : 'warn');
    indicator('database-status', status.postgres.reachable ? '已连接' : '未连接', status.postgres.reachable ? 'ok' : 'warn');
    indicator('model-status', status.modelReady ? '密钥已配置' : '待填密钥', status.modelReady ? 'ok' : 'warn');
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
    context.strokeStyle = '#e9eef5';
    context.beginPath(); context.moveTo(left, y); context.lineTo(right, y); context.stroke();
    context.fillStyle = '#657285';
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
      context.fillStyle = '#657285';
      const stamp = new Date(point.time);
      context.fillText($('range').value === '7d' ? `${stamp.getMonth() + 1}/${stamp.getDate()}` : `${String(stamp.getHours()).padStart(2, '0')}:00`, left + slot * index, bottom + 13);
    }
  });
}
new ResizeObserver(drawTrend).observe($('trend'));

async function overview() {
  await Promise.all([
    panel('recent-traces', () => api('/api/traces'), (rows) => renderTraces($('recent-traces'), rows.slice(0, 4))),
    loadMetrics(),
  ]);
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
    set('metric-total', number.format(next.total - next.failed));
    set('metric-errors', next.total ? `${(next.failed * 100 / next.total).toFixed(1)}%` : '—');
    set('metric-p95', duration(next.p95_ms));
    set('metric-models', number.format(next.model_calls));
    target.hidden = next.total > 0;
    if (!next.total) stateView(target, 'empty', { title: '此时间范围暂无审核', compact: true });
    else target.setAttribute('aria-busy', 'false');
    const usage = $('trend-note');
    usage.hidden = next.usage.input === null && next.usage.output === null;
    if (!usage.hidden) usage.textContent = `Token 输入 ${next.usage.input ?? '—'} / 输出 ${next.usage.output ?? '—'}`;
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
  const selected = Boolean($('task').value);
  $('task-filter').disabled = busy;
  $('task').disabled = busy;
  $('run').disabled = busy || !selected || !status?.postgres.reachable;
  $('preflight').disabled = busy || !selected;
}
function resetFilters(ids, render) {
  for (const id of ids) $(id).value = '';
  void render();
}
function populateTasks() {
  const query = $('task-filter').value.trim().toLowerCase();
  const previous = $('task').value;
  const filtered = tasks.filter((task) => `${task.rule_id} ${task.rule_version} ${task.audit_unit_id}`.toLowerCase().includes(query));
  $('task').replaceChildren(...filtered.map((task) => new Option(`${task.rule_id}@${task.rule_version}  ·  ${task.audit_unit_id}`, task.audit_unit_id)));
  $('task').value = filtered.some((task) => task.audit_unit_id === previous) ? previous : filtered[0]?.audit_unit_id || '';
  setRunControls();
  if (filtered.length) { $('audit-status').replaceChildren(); $('audit-status').setAttribute('aria-busy', 'false'); }
  else stateView($('audit-status'), 'empty', { title: '没有匹配的审核单元', compact: true,
    actions: query ? [{ label: '清除筛选', run: () => resetFilters(['task-filter'], () => { populateTasks(); return selectedTask(); }) }] : [] });
}
function sourceImage(unit, materialId, caption, box) {
  const figure = element('figure', '', 'figure');
  const frame = element('div', '', 'image-frame');
  const image = element('img', '', 'evidence-img');
  const imageUrl = `/api/material?${qs({ unit, id: materialId })}`;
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
    errorView(frame, Object.assign(new Error(httpStatus === 404 ? '所选材料或源页不存在。' : '未能读取源图。'), { status: httpStatus }), {
      compact: true, missingTitle: '材料不存在', retry: () => figure.replaceWith(sourceImage(unit, materialId, caption, box)),
    });
  });
  stateView(frame, 'loading', { title: '正在读取源图', compact: true });
  frame.append(image);
  image.src = imageUrl;
  if (box) {
    const [x1, y1, x2, y2] = box;
    const marker = element('span', '', 'evidence-box');
    Object.assign(marker.style, { left: `${x1 * 100}%`, top: `${y1 * 100}%`, width: `${(x2 - x1) * 100}%`, height: `${(y2 - y1) * 100}%` });
    frame.append(marker);
  }
  figure.append(element('figcaption', caption), frame);
  return figure;
}
async function selectedTask() {
  const unit = $('task').value;
  $('task-detail').hidden = true;
  setRunControls();
  if (!unit) return;
  try {
    const detail = await api(`/api/task?${qs({ unit })}`);
    if ($('task').value !== unit) return;
    set('rule-text', `${detail.title} · ${detail.version}\n\n${detail.rule}`);
    $('materials').replaceChildren(...detail.materials.map((material) => {
      const item = element('li');
      const caption = `${material.role} · 第 ${material.page_index} 页`;
      item.append(button(caption, () => {
        const open = item.querySelector('figure');
        if (open) open.remove();
        else item.append(sourceImage(unit, material.material_id, caption));
      }));
      return item;
    }));
    $('task-detail').hidden = false;
  } catch (error) { if ($('task').value === unit) errorView($('audit-status'), error, { retry: selectedTask, compact: true, missingTitle: '未找到审核单元' }); }
}
function renderRun(target, row) {
  const prediction = row?.prediction;
  if (!prediction) {
    stateView(target, row?.state === 'running' ? 'loading' : 'empty', { title: row?.state === 'running' ? '审核执行中' : '暂无审核结果', compact: true });
    return;
  }
  const { label, reason, evidence, audit_unit_id: unit, rule_id, rule_version, artifact_version } = prediction;
  if (prediction.execution_status === 'error') {
    errorView(target, Object.assign(new Error(reason), { code: prediction.error_code, traceId: row.trace?.trace_id }), { trace: traceDetail, compact: true });
    return;
  }
  target.setAttribute('aria-busy', 'false');
  const links = element('div', '', 'actions');
  links.append(button(`${rule_id} · ${rule_version} 原文`, () => ruleDetail(prediction)));
  if (row.trace?.trace_id) links.append(button('查看运行 Trace', () => traceDetail(row.trace.trace_id)));
  target.replaceChildren(pill(label || 'error'), element('p', reason, 'response'),
    element('div', `产物版本 ${artifact_version}`, 'mono'), links);
  if (row.trace?.artifact_sha256) target.append(element('div', `SHA-256 ${row.trace.artifact_sha256}`, 'mono'));
  for (const item of evidence) target.append(sourceImage(unit, item.material_id, `${item.material_id} · 第 ${item.page_index} 页 · ${item.fact}`, item.bbox));
  const raw = element('details');
  raw.append(element('summary', '查看结构化输出'), element('pre', JSON.stringify(prediction, null, 2), 'mono'));
  target.append(raw);
}
async function auditPage() {
  if (auditBusy) return;
  setRunControls(true);
  const wait = setTimeout(() => stateView($('audit-status'), 'loading', { title: '正在加载审核单元', compact: true }), 125);
  try {
    tasks = await api('/api/tasks');
    populateTasks();
    void selectedTask();
  } catch (error) {
    tasks = []; $('task').replaceChildren();
    errorView($('audit-status'), error, { retry: auditPage, compact: true });
  } finally {
    clearTimeout(wait);
    setRunControls(false);
  }
}
$('task').addEventListener('change', selectedTask);
$('task-filter').addEventListener('input', () => { populateTasks(); void selectedTask(); });
$('audit').addEventListener('submit', async (event) => {
  event.preventDefault();
  setRunControls(true); busy($('run'), true); set('audit-status', '正在审核…');
  stateView($('audit-result'), 'loading', { title: '正在执行审核' });
  try {
    const row = await api('/api/runs', { run_id: crypto.randomUUID(), audit_unit_id: $('task').value });
    renderRun($('audit-result'), row); set('audit-status', '');
  } catch (error) { set('audit-status', ''); showFailure($('audit-result'), error); }
  finally { busy($('run'), false); setRunControls(false); }
});
$('preflight').addEventListener('click', async () => {
  setRunControls(true); busy($('preflight'), true); set('audit-status', '正在核对源材料和依赖…');
  try {
    const result = await api('/api/preflight', { audit_unit_id: $('task').value });
    set('audit-status', `已核对 ${result.materials} 份材料。PostgreSQL ${result.postgres ? '已连接' : '未连接'}，百炼 ${result.modelConfigured ? '已配置' : '待填密钥'}。`);
    $('audit-status').append(' ', button('查看预检链路', () => traceDetail(result.trace_id)));
    notify('预检完成，已记录执行链路');
  } catch (error) { showFailure($('audit-status'), error); }
  finally { busy($('preflight'), false); setRunControls(false); }
});

function drawer(title) {
  const ticket = ++drawerRequest;
  set('drawer-title', title);
  stateView($('drawer-body'), 'loading');
  if (!$('inspector').open) $('inspector').showModal();
  return (render) => { if ($('inspector').open && ticket === drawerRequest) { $('drawer-body').setAttribute('aria-busy', 'false'); render($('drawer-body')); } };
}
const drawerPanel = $('inspector');
const closeDrawer = () => dismissDrawer(drawerPanel);
$('close-drawer').addEventListener('click', closeDrawer);
drawerPanel.addEventListener('cancel', (event) => { event.preventDefault(); closeDrawer(); });
drawerPanel.addEventListener('click', (event) => { if (event.target === drawerPanel) closeDrawer(); });
async function traceDetail(id) {
  const show = drawer('执行链路');
  try {
    const events = await api(`/api/traces/${id}`);
    const timeline = element('ol', '', 'timeline');
    const began = Date.parse(events[0].time);
    for (const event of events) {
      const item = element('li');
      item.dataset.level = event.level;
      item.append(element('strong', actionNames[event.action] || event.action),
        element('span', `+${duration(Date.parse(event.time) - began)} · ${labels[event.level] || event.level}${event.duration_ms == null ? '' : ` · 耗时 ${duration(event.duration_ms)}`}`, 'mono'),
        element('p', [event.message, event.code, event.input_tokens == null && event.output_tokens == null ? '' : `Token ${event.input_tokens ?? '—'} / ${event.output_tokens ?? '—'}`].filter(Boolean).join(' · ')));
      timeline.append(item);
    }
    show((target) => target.replaceChildren(element('p', id, 'mono muted'), timeline));
  } catch (error) { show((target) => errorView(target, error, { retry: () => traceDetail(id), missingTitle: 'Trace 不存在' })); }
}
function renderTraces(target, rows, filtered = false) {
  table(target, ['开始时间', '操作', '状态', '耗时', 'Trace'], rows.map((row) => [
    time(row.time), actionNames[row.action] || row.action, pill(row.state), duration(row.duration_ms), button(short(row.trace_id), () => traceDetail(row.trace_id)),
  ]), filtered ? { title: '没有匹配的链路', actions: [{ label: '清除筛选', run: () => resetFilters(['trace-state', 'trace-filter'], traces) }] }
    : { title: '暂无链路', detail: '发起材料预检后可查看首条链路。', actions: [{ label: '进入审核单元', href: '#audit' }] });
}
async function traces() {
  const state = $('trace-state').value;
  const query = $('trace-filter').value.trim().toLowerCase();
  await panel('traces-data', () => api('/api/traces'), (rows) => renderTraces($('traces-data'), rows.filter((row) => (!state || row.state === state) &&
    (!query || `${row.trace_id} ${row.unit_id || ''} ${row.action}`.toLowerCase().includes(query))), Boolean(state || query)));
}
async function runDetail(id) {
  const show = drawer('审核执行详情');
  try { const run = await api(`/api/runs/${id}`); show((target) => renderRun(target, run)); }
  catch (error) { show((target) => errorView(target, error, { retry: () => runDetail(id), missingTitle: '审核记录不存在' })); }
}
async function history() {
  const filtered = Boolean($('history-filter').value || $('history-state').value);
  const query = qs({ q: $('history-filter').value, state: $('history-state').value });
  await panel('history-data', () => api(`/api/runs?${query}`), (rows) => table($('history-data'),
    ['创建时间', '规则版本', '单元', '状态', '审核结果', '耗时', '详情'], rows.map((row) => [
      time(row.created_at), `${row.rule_id}@${row.rule_version}`, element('span', short(row.audit_unit_id), 'mono'),
      pill(row.state), row.label ? labels[row.label] : '—', duration(row.latency_ms),
      button('查看', () => runDetail(row.run_id)),
    ]), filtered ? { title: '没有匹配的运行记录', actions: [{ label: '清除筛选', run: () => resetFilters(['history-filter', 'history-state'], history) }] }
      : { title: '暂无运行记录', actions: [{ label: '进入审核单元', href: '#audit' }] }));
}
async function logs() {
  const filtered = Boolean($('log-filter').value || $('log-level').value);
  const query = qs({ q: $('log-filter').value, level: $('log-level').value });
  await panel('logs-data', () => api(`/api/logs?${query}`), (rows) => table($('logs-data'), ['时间', '级别', '操作', '事件', 'Trace'],
    rows.map((row) => [time(row.time), pill(row.level), element('span', row.action, 'mono'), [row.message, row.code].filter(Boolean).join(' · '),
      row.trace_id ? button(short(row.trace_id), () => traceDetail(row.trace_id)) : '—']), filtered
    ? { title: '没有符合筛选条件的日志', actions: [{ label: '清除筛选', run: () => resetFilters(['log-filter', 'log-level'], logs) }] }
    : { title: '暂无后台日志' }));
}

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
function draftForm(target, entry = {}) {
  const form = element('form', '', 'form-stack');
  const code = field(form, '规则编号', 'rule-code', 'text', entry.rule_code || '', 32);
  code.pattern = String.raw`[A-Za-z][A-Za-z0-9\-]{0,31}`;
  const title = field(form, '标题', 'title', 'text', entry.title || '', 100);
  const body = field(form, '规则正文', 'body', 'textarea', entry.body || '', 20000);
  const label = element('label', '状态'); label.htmlFor = 'draft-status';
  const state = element('select'); state.id = 'draft-status';
  state.append(new Option('草稿', 'draft'), new Option('待审', 'review'));
  state.value = entry.status || 'draft';
  const feedback = element('p', '', 'response'); feedback.setAttribute('role', 'status');
  const actions = element('div', '', 'actions');
  const save = element('button', '保存草稿', 'button primary'); save.type = 'submit';
  actions.append(save);
  const remove = entry.id ? button('删除草稿', () => {
    const confirm = button('确认删除', async () => {
      confirm.disabled = true; cancel.disabled = true;
      try {
        await api(`/api/drafts/${entry.id}`, { revision: entry.revision }, 'DELETE');
        closeDrawer();
        notify('草稿已删除');
        await rulesPage();
      } catch (error) {
        feedback.textContent = error.message;
        confirm.disabled = false; cancel.disabled = false;
      }
    }, 'button danger');
    const cancel = button('取消', () => { actions.replaceChildren(save, remove); remove.focus(); }, 'button');
    actions.replaceChildren(cancel, confirm);
    cancel.focus();
  }, 'button danger') : null;
  if (remove) actions.append(remove);
  form.append(label, state, actions, feedback);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!save.isConnected || save.disabled) return;
    save.disabled = true; if (remove) remove.disabled = true;
    try {
      await api(entry.id ? `/api/drafts/${entry.id}` : '/api/drafts', {
        rule_code: code.value, title: title.value, body: body.value, status: state.value, revision: entry.revision,
      }, entry.id ? 'PATCH' : 'POST');
      ruleTab = 'draft'; closeDrawer(); await rulesPage();
    } catch (error) { feedback.textContent = error.message; }
    finally { save.disabled = false; if (remove) remove.disabled = false; }
  });
  target.replaceChildren(form);
}
async function ruleDetail(rule) {
  const show = drawer(`${rule.rule_id} · 版本 ${rule.rule_version}`);
  try {
    const item = await api(`/api/rule?${qs({ id: rule.rule_id, version: rule.rule_version, ...(rule.artifact_version ? { artifact: rule.artifact_version } : {}) })}`);
    show((target) => target.replaceChildren(element('h2', item.title), element('p', `SHA-256 · ${item.sha256}`, 'mono muted'),
      element('pre', item.body)));
  } catch (error) { show((target) => errorView(target, error, { retry: () => ruleDetail(rule), missingTitle: '规则版本不存在' })); }
}
async function rulesPage() {
  const published = ruleTab === 'published';
  const deleted = ruleTab === 'deleted';
  $('published-tab').setAttribute('aria-pressed', String(published));
  $('draft-tab').setAttribute('aria-pressed', String(ruleTab === 'draft'));
  $('deleted-tab').setAttribute('aria-pressed', String(deleted));
  const q = $('rule-filter').value.trim().toLowerCase();
  await panel('rules-data', () => published ? api('/api/rules') : api(`/api/drafts?${qs({ q, deleted: deleted ? 1 : 0 })}`), (entries) => {
    if (published) {
      table($('rules-data'), ['规则 ID', '规则版本', '产物版本', 'SHA-256', '详情'], entries.filter((rule) => `${rule.rule_id} ${rule.rule_version}`.toLowerCase().includes(q)).map((rule) => [
        rule.rule_id, rule.rule_version, element('span', rule.artifact_version, 'mono'), element('span', short(rule.sha256), 'mono'),
        button('查看原文', () => ruleDetail(rule)),
    ]), q ? { title: '没有匹配的规则产物', actions: [{ label: '清除筛选', run: () => resetFilters(['rule-filter'], rulesPage) }] }
      : { title: '暂无规则产物', detail: '请先构建规则包。' });
    } else {
      table($('rules-data'), ['规则编号', '标题', '状态', '更新时间', '管理'], entries.map((entry) => [
        entry.rule_code, entry.title, deleted ? '已删除' : pill(entry.status), time(entry.updated_at), deleted ? button('恢复', async (event) => {
          const control = event.currentTarget;
          control.disabled = true;
          try {
            await api(`/api/drafts/${entry.id}/restore`, { revision: entry.revision });
            notify('草稿已恢复');
            await rulesPage();
          } catch (error) { notify(error.message, 'error'); }
          finally { control.disabled = false; }
        }) : button('编辑', async () => {
          const show = drawer('编辑规则草稿');
          try { const draft = await api(`/api/drafts/${entry.id}`); show((target) => draftForm(target, draft)); }
          catch (error) { show((target) => errorView(target, error, { missingTitle: '规则草稿不存在' })); }
        }),
      ]), q ? { title: '没有匹配的规则草稿', actions: [{ label: '清除筛选', run: () => resetFilters(['rule-filter'], rulesPage) }] }
        : deleted ? { title: '暂无已删除草稿' } : { title: '暂无规则草稿', actions: [{ label: '新建草稿', run: () => $('new-draft').click() }] });
    }
  });
}
$('new-draft').addEventListener('click', () => drawer('新建规则草稿')((target) => draftForm(target)));
$('published-tab').addEventListener('click', () => { ruleTab = 'published'; void rulesPage(); });
$('draft-tab').addEventListener('click', () => { ruleTab = 'draft'; void rulesPage(); });
$('deleted-tab').addEventListener('click', () => { ruleTab = 'deleted'; void rulesPage(); });

const buildStates = { not_built: '未构建', queued: '等待中', running: '构建中', built: '已构建', error: '构建失败' };
let buildPoll;
let lastBuildRows = '';
let workflowRequest = 0;
async function workflowSource(row) {
  const show = drawer(`${row.rule_id} · ${row.version}`);
  try {
    const source = await api(`/api/workflow/source?${qs({ id: row.rule_id })}`);
    show((target) => {
      target.replaceChildren(element('h2', source.title), element('pre', source.rule_text));
      if (row.result) target.append(element('p', row.result.artifact_version, 'mono'), element('code', row.result.sha256, 'mono'));
    });
  } catch (error) { show((target) => errorView(target, error)); }
}
async function workflowAction(control, action) {
  busy(control, true);
  const feedback = $('workflow-feedback');
  feedback.replaceChildren();
  try { await action(feedback); }
  catch (error) { errorView(feedback, error, { compact: true }); }
  finally { busy(control, false); }
}
function queueRules(control, ruleId) {
  return workflowAction(control, async () => {
    const result = await api('/api/workflow/build', ruleId ? { rule_id: ruleId } : {});
    notify(result.queued ? `已加入 ${result.queued} 项构建` : '已有对应构建任务');
    await workflowPage(true);
  });
}
async function workflowPage(force = false) {
  clearTimeout(buildPoll);
  const ticket = ++workflowRequest;
  const target = $('workflow-data');
  const loading = lastBuildRows ? undefined : setTimeout(() => stateView(target, 'loading'), 125);
  try {
    const state = $('build-state').value;
    const [rows, imports] = await Promise.all([api('/api/workflow'), state === 'import_error' ? api('/api/workflow/imports') : null]);
    if (ticket !== workflowRequest || page !== 'workflow') return;
    target.setAttribute('aria-busy', 'false');
    const fingerprint = JSON.stringify([state, rows, imports]);
    $('build-all').disabled = !rows.length;
    if (fingerprint !== lastBuildRows || force) {
      lastBuildRows = fingerprint;
      const counts = { not_built: 0, queued: 0, running: 0, built: 0, error: 0 };
      for (const row of rows) counts[row.state ?? 'not_built'] += 1;
      $('workflow-counts').replaceChildren(...(rows.length ? [
        element('span', `全部 ${rows.length}`),
        ...Object.entries(counts).map(([key, count]) => element('span', `${buildStates[key]} ${count}`)),
      ] : []));
      if (state === 'import_error') {
        table(target, ['行号', '规则', '错误码', '原因'], (imports?.report.errors ?? []).map((issue) => [
          issue.line, issue.rule_id ?? '—', issue.code, issue.message,
        ]), { title: '最近导入无异常' });
      } else table(target, ['规则', '版本', '状态', '任务', '操作'], rows.filter((row) => !state || (row.state ?? 'not_built') === state).map((row) => {
        const actions = element('div', '', 'actions');
        actions.append(button('查看原文', () => workflowSource(row)));
        if (!row.state || row.state === 'error') actions.append(button(row.state === 'error' ? '重试' : '构建', (event) => queueRules(event.currentTarget, row.rule_id)));
        const stateCell = element('div', row.resumed && ['queued', 'running'].includes(row.state) ? '恢复中' : buildStates[row.state ?? 'not_built']);
        if (row.error_code) stateCell.append(element('div', `${row.error_code} · ${row.error_message}`));
        const attempts = element('div', '', 'actions');
        if (row.id) attempts.append(button(short(row.id), () => traceDetail(row.id)));
        if (row.retry_of) attempts.append(button('上次失败', () => traceDetail(row.retry_of)));
        return [`${row.rule_id} · ${row.title}`, row.version, stateCell, attempts.childNodes.length ? attempts : '—', actions];
      }), { title: rows.length ? '此状态下没有任务' : '尚未导入规则' });
    }
    if (rows.some((row) => row.state === 'running' || row.state === 'queued')) buildPoll = setTimeout(workflowPage, 1000);
  } catch (error) {
    if (ticket !== workflowRequest) return;
    lastBuildRows = '';
    $('workflow-counts').replaceChildren();
    $('build-all').disabled = true;
    errorView(target, error, { retry: workflowPage });
  } finally { clearTimeout(loading); }
}
function importRules(control, file) {
  return workflowAction(control, async (target) => {
    if (file?.size > 64 * 1024) throw new Error('JSONL 文件不能超过 64 KB。');
    const result = await api('/api/workflow/import', file ? { rules: await file.text() } : {});
    const report = element('div', '', 'surface');
    report.append(element('strong', `新增 ${result.imported} · 已有 ${result.reused} · 错误 ${result.errors.length}`));
    if (result.errors.length) {
      const issues = element('ul');
      issues.append(...result.errors.map((issue) => element('li', `第 ${issue.line} 行 · ${issue.rule_id ? issue.rule_id + ' · ' : ''}${issue.message} · ${issue.code}`)));
      report.append(issues);
    }
    target.replaceChildren(report);
    await workflowPage(true);
  });
}
$('import-public').addEventListener('click', (event) => void importRules(event.currentTarget));
$('import-file').addEventListener('click', () => $('rule-import-file').click());
$('rule-import-file').addEventListener('change', (event) => {
  const file = event.currentTarget.files[0];
  if (file) void importRules($('import-file'), file);
  event.currentTarget.value = '';
});
$('build-all').addEventListener('click', (event) => void queueRules(event.currentTarget));
$('build-state').addEventListener('change', () => void workflowPage(true));
$('export-predictions').addEventListener('click', (event) => void workflowAction(event.currentTarget, async () => {
  const blob = await api('/api/predictions/export', undefined, 'GET', 'blob');
  const url = URL.createObjectURL(blob);
  const link = element('a');
  link.href = url; link.download = 'o2-predictions.jsonl'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}));

function showSession() { $('session').hidden = !sessionId; set('session', sessionId ? `会话 ${sessionId}` : ''); }
$('new-session').addEventListener('click', () => {
  sessionId = null; localStorage.removeItem('analysis-session'); $('answer').replaceChildren(); showSession();
});
$('analysis').addEventListener('submit', async (event) => {
  event.preventDefault(); busy($('send'), true); $('new-session').disabled = true;
  stateView($('answer'), 'loading', { title: '正在分析规则', compact: true });
  try {
    const result = await api('/api/analyze', { prompt: $('question').value, session: sessionId || undefined });
    sessionId = result.sessionId; localStorage.setItem('analysis-session', sessionId); showSession();
    $('answer').setAttribute('aria-busy', 'false');
    set('answer', result.text); $('answer').append(' ', button('查看分析链路', () => traceDetail(result.trace_id)));
  } catch (error) { showFailure($('answer'), error); }
  finally { busy($('send'), false); $('new-session').disabled = false; }
});

const settingsForm = $('env-settings');
const settingInputs = [...settingsForm.querySelectorAll('input[name]')];
const modelPickers = [...settingsForm.querySelectorAll('select[data-model]')];
const modelRegion = $('model-region');
const regions = { beijing: 'https://dashscope.aliyuncs.com', singapore: 'https://dashscope-intl.aliyuncs.com' };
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
  for (const input of [...settingInputs, ...modelPickers, modelRegion]) input.disabled = !savedSettings || savingSettings || readingSettings;
  return dirty;
}

function settingsEdited() {
  settingsMessage(updateSettingsControls() ? '有未保存的更改。' : savedSettings?.postgresRestartRequired ? '数据库连接参数将在下次启动时生效。' : '');
}

function syncRegion() {
  const compatible = settingsForm.elements.namedItem('OPENAI_BASE_URL').value;
  const native = settingsForm.elements.namedItem('DASHSCOPE_BASE_URL').value;
  modelRegion.value = Object.keys(regions).find((key) => compatible === `${regions[key]}/compatible-mode/v1` && native === `${regions[key]}/api/v1`) || 'custom';
}

modelRegion.addEventListener('change', () => {
  const endpoint = regions[modelRegion.value];
  if (endpoint) {
    settingsForm.elements.namedItem('OPENAI_BASE_URL').value = `${endpoint}/compatible-mode/v1`;
    settingsForm.elements.namedItem('DASHSCOPE_BASE_URL').value = `${endpoint}/api/v1`;
  } else {
    settingsForm.elements.namedItem('OPENAI_BASE_URL').focus();
  }
  settingsEdited();
});

for (const picker of modelPickers) {
  picker.addEventListener('change', () => {
    const custom = settingsForm.elements.namedItem(picker.dataset.model);
    custom.hidden = picker.value !== 'custom';
    if (custom.hidden) custom.value = picker.value;
    else custom.focus();
    settingsEdited();
  });
}

function showSavedSettings(result, message) {
  savedSettings = result;
  for (const input of settingInputs) input.value = input.type === 'password' ? '' : result.values[input.name] ?? '';
  for (const picker of modelPickers) {
    const custom = settingsForm.elements.namedItem(picker.dataset.model);
    picker.value = [...picker.options].some((choice) => choice.value === custom.value && choice.value !== 'custom') ? custom.value : 'custom';
    custom.hidden = picker.value !== 'custom';
  }
  syncRegion();
  $('settings-load').replaceChildren();
  $('settings-load').setAttribute('aria-busy', 'false');
  for (const [id, key] of [['settings-model-secret', 'DASHSCOPE_API_KEY'], ['settings-db-secret', 'PGPASSWORD']]) {
    const configured = result.configured[key];
    indicator(id, configured ? '已保存' : '待配置', configured ? 'ok' : 'warn');
  }
  settingsMessage(message || (result.postgresRestartRequired ? '数据库连接参数将在下次启动时生效。' : ''));
}

async function settingsPage(reload = false) {
  if (savingSettings || readingSettings || (!reload && Object.keys(settingsChanges()).length)) return;
  readingSettings = true;
  updateSettingsControls();
  busy($('reload-settings'), true);
  const loading = setTimeout(() => stateView($('settings-load'), 'loading', { title: '正在读取配置', compact: true }), 125);
  try { showSavedSettings(await api('/api/settings')); }
  catch (error) {
    errorView($('settings-load'), error, { retry: () => settingsPage(true), compact: true });
    settingsMessage('无法读取配置。', 'error');
  } finally { clearTimeout(loading); readingSettings = false; busy($('reload-settings'), false); updateSettingsControls(); }
}

function selectSettingsTab(selected) {
  settingsForm.querySelector('.settings-tabs').dataset.index = String(settingsTabs.indexOf(selected));
  for (const tab of settingsTabs) {
    const active = tab === selected;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = !active;
  }
}

for (const tab of settingsTabs) {
  tab.addEventListener('click', () => selectSettingsTab(tab));
  tab.addEventListener('keydown', (event) => {
    const next = { Home: 0, End: settingsTabs.length - 1, ArrowRight: (settingsTabs.indexOf(tab) + 1) % settingsTabs.length,
      ArrowLeft: (settingsTabs.indexOf(tab) + settingsTabs.length - 1) % settingsTabs.length }[event.key];
    if (next === undefined) return;
    event.preventDefault(); selectSettingsTab(settingsTabs[next]); settingsTabs[next].focus();
  });
}

$('reload-settings').addEventListener('click', () => {
  if (Object.keys(settingsChanges()).length && !window.confirm('放弃未保存的更改并重读文件？')) return;
  void settingsPage(true);
});
settingsForm.addEventListener('input', (event) => {
  if (['OPENAI_BASE_URL', 'DASHSCOPE_BASE_URL'].includes(event.target.name)) syncRegion();
  settingsEdited();
});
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
    const message = result.postgresRestartRequired ? '已保存，数据库连接参数将在重启后生效。' : '已保存到 .env。';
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

const releasePage = installReleases({ table, button, drawer, notify, busy, isVisible: () => page === 'releases' });
function profilePage() {
  const selected = location.hash === '#settings' || new URLSearchParams(location.hash.split('?')[1]).get('tab') === 'settings';
  $('profile-info').hidden = selected;
  $('env-settings').hidden = !selected;
  $('profile-info-tab').toggleAttribute('aria-current', !selected);
  $('profile-settings-tab').toggleAttribute('aria-current', selected);
  $(selected ? 'profile-settings-tab' : 'profile-info-tab').setAttribute('aria-current', 'page');
  if (selected) return settingsPage();
}
const handlers = { overview, workflow: workflowPage, releases: releasePage, audit: auditPage, rules: rulesPage, history, traces, logs, analysis: showSession, profile: profilePage,
  'not-found': () => stateView($('missing-page'), 'missing', { title: '这个页面不存在', actions: [{ label: '回到运行概览', href: '#overview' }] }) };
const mobile = matchMedia('(max-width: 760px)');
function menuState(open) {
  if (mobile.matches) {
    document.body.classList.toggle('nav-mobile-open', open); $('nav-scrim').hidden = false; $('navigation').inert = !open;
  } else {
    document.body.classList.toggle('nav-collapsed', !open); $('nav-scrim').hidden = true; $('navigation').inert = false;
  }
  $('menu').setAttribute('aria-expanded', String(open));
}
$('menu').addEventListener('click', () => menuState($('menu').getAttribute('aria-expanded') !== 'true'));
$('nav-scrim').addEventListener('click', () => { menuState(false); $('menu').focus(); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && mobile.matches && document.body.classList.contains('nav-mobile-open')) { menuState(false); $('menu').focus(); } });
mobile.addEventListener('change', () => { document.body.classList.remove('nav-mobile-open'); menuState(!mobile.matches); });
for (const link of document.querySelectorAll('.sidebar nav a')) {
  link.setAttribute('aria-label', link.textContent.trim());
  link.title = link.textContent.trim();
  link.addEventListener('click', (event) => {
    if (!mobile.matches || link.hash !== location.hash || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    menuState(false);
    $('menu').focus();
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
for (const [id, callback] of [['log-filter', logs], ['trace-filter', traces], ['history-filter', history], ['rule-filter', rulesPage]]) {
  $(id).addEventListener('input', debounce(callback));
}
for (const [id, callback] of [['log-level', logs], ['trace-state', traces], ['history-state', history], ['range', overview]]) $(id).addEventListener('change', callback);
async function refresh() {
  const connected = await services();
  await handlers[page]();
  return connected;
}
$('refresh').addEventListener('click', async () => {
  busy($('refresh'), true);
  try { if (await refresh()) notify('工作台状态已刷新'); else notify('工作台连接中断', 'error'); }
  catch (error) { notify(error.message, 'error'); }
  finally { busy($('refresh'), false); }
});
function navigate(event) {
  if (document.body.classList.contains('locked')) return;
  const [requested, search = ''] = location.hash.slice(1).split('?');
  const previousPage = page;
  const focus = document.activeElement;
  page = requested === 'settings' ? 'profile' : !requested ? 'overview' : views.has(requested) ? requested : 'not-found';
  const trace = new URLSearchParams(search).get('trace');
  if (!(page === 'traces' && trace)) closeDrawer();
  for (const view of views) $('view-' + view).hidden = view !== page;
  for (const link of document.querySelectorAll('.sidebar nav a')) {
    if (link.getAttribute('href') === '#' + page) {
      link.setAttribute('aria-current', 'page');
      if (event && previousPage !== page) link.closest('details').open = true;
    }
    else link.removeAttribute('aria-current');
  }
  if (page === 'profile') $('profile-link').setAttribute('aria-current', 'page');
  else $('profile-link').removeAttribute('aria-current');
  if (mobile.matches) menuState(false);
  window.scrollTo(0, 0);
  if (event && previousPage !== page && !drawerPanel.open && (mobile.matches || !focus?.matches('[aria-current=page]'))) {
    const heading = $('view-' + page).querySelector('h1');
    if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  }
  void Promise.resolve(handlers[page]()).catch((error) => {
    if (page === 'audit') set('audit-status', error.message);
  });
  if (page === 'traces' && trace) void traceDetail(encodeURIComponent(trace));
}
window.addEventListener('hashchange', navigate);
installMotion();
installThemes(drawTrend);
stateView($('audit-result'), 'empty', { title: '尚未执行审核' });
updateSettingsControls();
menuState(!mobile.matches);
installAccount(() => {
  navigate();
  void services();
  setInterval(() => { if (!document.hidden && page === 'overview') void refresh(); }, 18000);
});
