import { dismissDialog, installFileDrop, installMotion, transitionView, updateMetricValue } from './motion.js';
import { api, apiPath, element, errorView, refreshSession, stateView } from './states.js';
import { installThemes } from './theme.js';
import { installAccount } from './account.js';
import { installSupplier, profileWork } from './supplier.js';
import { installChat } from './chat.js';
import { installReleases } from './releases.js';

const $ = (id) => document.getElementById(id);
const views = new Set(['overview', 'workflow', 'releases', 'chat', 'supplier', 'audit', 'rules', 'history', 'traces', 'logs', 'analysis', 'employees', 'profile', 'not-found']);
const chat = installChat();
const supplierPage = installSupplier({ sourceImage, button, panel });
const labels = { running: '运行中', completed: '已完成', error: '执行错误', info: '信息', warn: '告警', pass: '通过', reject: '驳回', ambiguous: '不确定', draft: '草稿', review: '待审' };
const actionNames = { 'audit.start': '商品审核', 'audit.finish': '审核结果', 'preflight.start': '材料预检', 'preflight.finish': '预检结果', 'analysis.start': '规则分析', 'analysis.finish': '分析结果', 'model.start': '开始调用模型', 'model.end': '模型调用结束', 'ocr.start': '启动 OCR', 'ocr.end': 'OCR 完成', 'artifact.verify': '校验规则', 'material.verify': '读取源材料' };
const materialNames = { package_photos: '包装照片', product_photos: '商品照片', tag_photos: '附签照片', certificate_pages: '证明文件' };
const number = new Intl.NumberFormat('zh-CN');
const date = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
let sessionId;
let sessionKey;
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
let auditBusy = false;
let lastAuditRun;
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

function notify(text, tone = 'info', undo) {
  clearTimeout(toastTimer);
  const toast = element('div', text, 'toast');
  toast.dataset.tone = tone;
  if (undo) toast.append(button('撤销', () => { toast.remove(); undo(); }, 'toast-action'));
  $('toasts').replaceChildren(toast);
  toastTimer = setTimeout(() => toast.remove(), undo ? 5000 : tone === 'error' ? 5000 : 2500);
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
    updateMetricValue($('metric-total'), number.format(next.total - next.failed));
    updateMetricValue($('metric-errors'), next.total ? `${(next.failed * 100 / next.total).toFixed(1)}%` : '—');
    updateMetricValue($('metric-p95'), duration(next.p95_ms));
    updateMetricValue($('metric-models'), number.format(next.model_calls));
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
  $('run').disabled = busy || !selected || (inOperations() && status?.postgres?.reachable === false);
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
function sourceImage(unit, materialId, caption, box, canExpand = true, pageIndex) {
  const figure = element('figure', '', 'figure');
  const frame = element('div', '', 'image-frame');
  const image = element('img', '', 'evidence-img');
  const imageUrl = apiPath(`/api/material?${qs({ unit, id: materialId, ...(pageIndex == null ? {} : {page:pageIndex}) })}`);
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
    errorView(frame, Object.assign(new Error(httpStatus === 404 ? '所选材料或源页不存在。' : '未能读取源图。'), { status: httpStatus }), {
      compact: true, missingTitle: '材料不存在', retry: () => figure.replaceWith(sourceImage(unit, materialId, caption, box, canExpand, pageIndex)),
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
  const heading = element('figcaption', caption);
  const reference = element('code', short(materialId), 'image-ref');
  reference.title = materialId;
  heading.append(reference);
  if (canExpand) {
    const expand = button('放大', () => {
      const viewer = $('evidence-viewer');
      $('viewer-body').replaceChildren(sourceImage(unit, materialId, caption, box, false, pageIndex));
      viewer.showModal();
    }, 'button small image-expand');
    expand.setAttribute('aria-label', `放大图片 ${caption}`);
    heading.append(expand);
  }
  figure.append(heading, frame);
  return figure;
}
const viewer = $('evidence-viewer');
const closeViewer = () => dismissDialog(viewer, 'viewer-out');
$('viewer-close').addEventListener('click', closeViewer);
viewer.addEventListener('cancel', (event) => { event.preventDefault(); closeViewer(); });
viewer.addEventListener('click', (event) => { if (event.target === viewer) closeViewer(); });
viewer.addEventListener('close', () => $('viewer-body').replaceChildren());
async function selectedTask() {
  const unit = $('task').value;
  $('audit-supplier').hidden = operator || !unit;
  $('audit-supplier').href = '#supplier?' + qs({new:'1',unit});
  if (lastAuditRun && lastAuditRun.prediction?.audit_unit_id !== unit) {
    lastAuditRun = undefined;
    stateView($('audit-result'), 'empty', { title: '尚未执行审核', compact: true });
  }
  $('task-detail').hidden = true;
  setRunControls();
  if (!unit) return;
  try {
    const detail = await api(`/api/task?${qs({ unit })}`);
    if ($('task').value !== unit) return;
    set('rule-text', `${detail.title} · ${detail.version}\n\n${detail.rule}`);
    $('materials').replaceChildren(...detail.materials.map((material) => {
      const item = element('li');
      const caption = `${materialNames[material.role] || material.role} · 第 ${material.page_index} 页`;
      const card = element('details', '', 'material-card');
      card.append(element('summary', caption));
      card.addEventListener('toggle', () => {
        if (card.open && !card.querySelector('figure')) card.append(sourceImage(unit, material.material_id, caption, undefined, true, material.page_index));
      });
      item.append(card);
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
    errorView(target, Object.assign(new Error(reason), { code: prediction.error_code, traceId: row.trace?.trace_id }), { trace: inOperations() ? traceDetail : undefined, compact: true });
    return;
  }
  target.setAttribute('aria-busy', 'false');
  const links = element('div', '', 'actions');
  if (!operator && evidence.length) {
    const link = element('a','由此开补证单','button small');
    link.href = '#supplier?' + qs({new:'1',unit,material:evidence[0].material_id, page:evidence[0].page_index});
    links.append(link);
  }
  links.append(button('查看应用规则', () => ruleDetail(prediction)));
  const inspect = inOperations();
  if (inspect && row.trace?.trace_id) links.append(button('查看运行链路', () => traceDetail(row.trace.trace_id)));
  target.replaceChildren(pill(label || 'error'), element('p', reason, 'response'), links);
  if (inspect) {
    target.append(element('div', `产物版本 ${artifact_version}`, 'mono'));
    if (row.trace?.artifact_sha256) target.append(element('div', `SHA-256 ${row.trace.artifact_sha256}`, 'mono'));
  }
  if (evidence.length) {
    const gallery = element('div', '', 'evidence-gallery');
    gallery.append(...evidence.map((item) => sourceImage(unit, item.material_id, `第 ${item.page_index} 页 · ${item.fact}`, item.bbox, true, item.page_index)));
    target.append(gallery);
  }
  if (inspect) {
    const raw = element('details');
    raw.append(element('summary', '查看结构化输出'), element('pre', JSON.stringify(prediction, null, 2), 'mono'));
    target.append(raw);
  }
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
  lastAuditRun = undefined;
  try {
    const row = await api('/api/runs', { run_id: crypto.randomUUID(), audit_unit_id: $('task').value });
    lastAuditRun = row;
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
const closeDrawer = () => dismissDialog(drawerPanel, 'drawer-out');
$('close-drawer').addEventListener('click', closeDrawer);
drawerPanel.addEventListener('cancel', (event) => { event.preventDefault(); closeDrawer(); });
drawerPanel.addEventListener('click', (event) => { if (event.target === drawerPanel) closeDrawer(); });
const traceStateButtons = [...document.querySelectorAll('[data-trace-state]')];
const traceHref = (id) => `#traces?${qs({ trace: id })}`;
const traceName = (action) => actionNames[action] || ({
  'agent.failure': 'Agent 执行失败', 'build.start': '规则构建', 'build.finish': '构建结果',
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
let traceGroupState = new Map();

function traceDetail(id) { location.hash = traceHref(id); }
function renderTraces(target, rows) {
  table(target, ['开始时间', '操作', '状态', '耗时', 'Trace'], rows.map((row) => [
    time(row.time), traceName(row.action), pill(row.state), duration(row.duration_ms), button(short(row.trace_id), () => traceDetail(row.trace_id)),
  ]), { title: '暂无链路', actions: [{ label: '进入审核单元', href: '#audit' }] });
}

function traceEvent(row, began) {
  const entry = element('li', '', 'trace-event');
  entry.dataset.level = row.level;
  const head = element('div', '', 'trace-event-head');
  head.append(element('strong', traceName(row.action)), element('time', `+${duration(Date.parse(row.time) - began)}`));
  entry.append(head);
  if (row.message) entry.append(element('p', row.message));
  const meta = element('div', '', 'trace-event-meta');
  if (row.code) meta.append(element('code', row.code));
  if (row.duration_ms != null) meta.append(element('span', duration(row.duration_ms)));
  if (row.input_tokens != null || row.output_tokens != null) meta.append(element('span', `Token ${row.input_tokens ?? '—'} / ${row.output_tokens ?? '—'}`));
  if (meta.childElementCount) entry.append(meta);
  return entry;
}

function renderTraceThread(events, id) {
  const target = $('trace-detail');
  const start = events[0];
  const finish = events.findLast((row) => row.state && row.state !== 'running');
  const status = finish?.state ?? 'running';
  if (!finish) tracePoll = setTimeout(() => {
    tracePoll = undefined;
    if (page === 'traces' && traceSelected === id && !document.hidden) void showTrace(id, false);
  }, 2500);
  const previous = traceSnapshot?.id === id ? traceSnapshot : undefined;
  const last = events.at(-1).id;
  if (previous && previous.first === start.id && previous.last === last && previous.count === events.length) return;
  const began = Date.parse(start.time);
  const steps = events.filter((row) => row !== start && row !== finish);
  const usage = events.filter((row) => row.input_tokens != null || row.output_tokens != null);
  const group = (row) => ({ model: '模型调用', ocr: 'OCR 取证', artifact: '规则与材料', material: '规则与材料', agent: 'Agent 运行' })[row.action.split('.')[0]] ?? '执行事件';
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
  set('trace-title', traceName(start.action));
  $('trace-tools').hidden = false;
  $('trace-expand').hidden = !bands.length;
  const displayedHeader = previous?.first === start.id && target.querySelector('.trace-request');
  const header = displayedHeader || element('div', '', 'trace-request');
  if (!displayedHeader) header.append(element('time', time(start.time)), element('strong', start.message || traceName(start.action)),
    element('code', start.unit_id || id, 'mono'));
  const summary = element('dl', '', 'trace-metrics');
  const tokens = (field) => usage.some((row) => row[field] != null) ? number.format(usage.reduce((sum, row) => sum + (row[field] ?? 0), 0)) : '—';
  for (const [label, value] of [['状态', pill(status)], ['耗时', duration(finish?.duration_ms)], ['事件', number.format(events.length)], ['Token', `${tokens('input_tokens')} / ${tokens('output_tokens')}`]]) {
    const stat = element('div');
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
  result.append(pill(status), element('strong', finish?.message || '执行中'));
  if (finish?.code) result.append(element('code', finish.code));
  target.setAttribute('aria-busy', 'false');
  target.replaceChildren(header, summary, flow, result);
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

async function showTrace(id, loading = true) {
  const ticket = ++traceRead;
  clearTimeout(tracePoll);
  tracePoll = undefined;
  const target = $('trace-detail');
  if (loading) {
    traceSnapshot = undefined;
    set('trace-title', '执行详情');
    $('trace-tools').hidden = true;
    if (id) stateView(target, 'loading', { title: '正在读取链路' });
  }
  if (!id) { stateView(target, 'empty', { title: '选择一条运行记录' }); return; }
  try {
    const events = await api(`/api/traces/${encodeURIComponent(id)}`);
    if (ticket === traceRead && page === 'traces') renderTraceThread(events, id);
  } catch (error) {
    if (ticket === traceRead && page === 'traces') {
      traceSnapshot = undefined;
      errorView(target, error, { retry: () => showTrace(id), missingTitle: '链路不存在' });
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
  } else if (!tracePoll && traceSnapshot?.status === 'running') {
    void showTrace(id, false);
  }
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && page === 'traces' && traceSelected && !tracePoll && traceSnapshot?.status === 'running') {
    void showTrace(traceSelected, false);
  }
});
function renderTraceList(force = false, followFilter = false) {
  const query = $('trace-filter').value.trim().toLowerCase();
  const kind = $('trace-kind').value;
  const order = $('trace-order').value;
  matchingTraces = (traceRows ?? []).filter((row) => (!traceState || row.state === traceState) &&
    (!kind || row.action.startsWith(kind + '.')) &&
    (!query || `${row.trace_id} ${row.unit_id ?? ''} ${row.action} ${traceName(row.action)}`.toLowerCase().includes(query)));
  if (order === 'oldest') matchingTraces.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  if (order === 'duration') matchingTraces.sort((a, b) => (b.duration_ms ?? -1) - (a.duration_ms ?? -1));
  const requested = requestedTrace();
  if (followFilter && requested && !matchingTraces.some((row) => row.trace_id === requested)) {
    window.history.replaceState(window.history.state, '', '#traces');
  }
  set('trace-count', number.format(matchingTraces.length));
  const list = $('traces-data');
  if (!matchingTraces.length) {
    const filtered = Boolean(traceState || kind || query);
    stateView(list, 'empty', { title: filtered ? '没有匹配的链路' : '暂无链路', compact: true,
      actions: filtered ? [{ label: '清除筛选', run: resetTraceFilters }] : [{ label: '进入审核单元', href: '#audit' }] });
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
function filterTraces() { renderTraceList(false, true); }
async function traces(force = false) {
  if (traceRows && !force) { selectTrace(); return; }
  const ticket = ++traceListRead;
  const list = $('traces-data');
  if (!traceRows) stateView(list, 'loading');
  try {
    const rows = await api('/api/traces');
    if (ticket !== traceListRead || page !== 'traces') return;
    traceRows = rows;
    renderTraceList(force || !traceSelected);
  } catch (error) {
    if (ticket === traceListRead && page === 'traces') errorView(list, error, { retry: () => traces(true), compact: true });
  }
}
async function runDetail(id) {
  const show = drawer('审核执行详情');
  try { const run = await api(`/api/runs/${id}`); show((target) => renderRun(target, run)); }
  catch (error) { show((target) => errorView(target, error, { retry: () => runDetail(id), missingTitle: '审核记录不存在' })); }
}
async function history() {
  const inspect = inOperations();
  set('history-title', inspect ? '运行历史' : '我的记录');
  const filtered = Boolean($('history-filter').value || $('history-state').value);
  const query = qs({ q: $('history-filter').value, state: $('history-state').value, mine: inspect ? '0' : '1' });
  await panel('history-data', () => api(`/api/runs?${query}`), (rows) => table($('history-data'),
    ['创建时间', '规则版本', '单元', '状态', '审核结果', ...(inspect ? ['耗时'] : []), '详情'], rows.map((row) => [
      time(row.created_at), `${row.rule_id}@${row.rule_version}`, element('span', short(row.audit_unit_id), 'mono'),
      pill(row.state), row.label ? labels[row.label] : '—', ...(inspect ? [duration(row.latency_ms)] : []),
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

async function setEmployeeEnabled(control, row) {
  busy(control, true);
  try {
    const updated = await api('/api/employees', { username: row.username, enabled: !row.enabled }, 'PATCH');
    notify(updated.enabled ? '员工账号已恢复' : '员工账号已停用');
    if (page === 'employees') await employees();
  } catch (error) { notify(error.message, 'error'); }
  finally { busy(control, false); }
}
async function employees() {
  const query = $('employee-filter').value.trim();
  await panel('employees-data', () => api(`/api/employees?${qs({ q: query })}`), (rows) => table($('employees-data'),
    ['账号', '显示名称', '状态', '操作'], rows.map((row) => [
      row.username, row.display_name,
      element('span', row.enabled ? '正常' : '已停用', `pill ${row.enabled ? 'completed' : 'warn'}`),
      button(row.enabled ? '停用' : '恢复', (event) => void setEmployeeEnabled(event.currentTarget, row), 'button small'),
    ]), query ? { title: '没有匹配的员工', actions: [{ label: '清除搜索', run: () => resetFilters(['employee-filter'], employees) }] }
      : { title: '暂无员工账号' }));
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
  code.readOnly = Boolean(entry.source);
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
  if (remove) actions.append(remove, button('草稿历史', () => draftHistory(entry)));
  const source = entry.source ? element('p', '来源版本 ' + entry.source.version + ' · ' + entry.source.artifact, 'muted') : null;
  if (source) form.prepend(source);
  form.append(label, state, actions, feedback);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!save.isConnected || save.disabled) return;
    save.disabled = true; if (remove) remove.disabled = true;
    try {
      await api(entry.id ? `/api/drafts/${entry.id}` : '/api/drafts', {
        rule_code: code.value, title: title.value, body: body.value, status: state.value, revision: entry.revision, ...(!entry.id && entry.source ? { source: entry.source } : {}),
      }, entry.id ? 'PATCH' : 'POST');
      ruleTab = 'draft'; $('rule-filter').value = ''; closeDrawer(); notify('已保存更新草稿'); await rulesPage();
    } catch (error) { feedback.textContent = error.message; }
    finally { save.disabled = false; if (remove) remove.disabled = false; }
  });
  target.replaceChildren(form);
}
async function stageCandidate(control, kind, source) {
  busy(control, true);
  try {
    const result = await api('/api/releases/' + kind + '-candidate', { id: source.id, revision: source.revision });
    notify('已生成候选版本，进入回归评估');
    location.hash = '#releases?candidate=' + encodeURIComponent(result.id);
  } catch (error) { notify(error.message, 'error'); }
  finally { busy(control, false); }
}

function draftRowActions(entry) {
  const actions = element('div', '', 'actions');
  actions.append(button('编辑', async () => {
    const show = drawer('编辑规则草稿');
    try { const draft = await api('/api/drafts/' + entry.id); show(target => draftForm(target, draft)); }
    catch (error) { show(target => errorView(target, error, { missingTitle: '规则草稿不存在' })); }
  }));
  if (entry.status === 'review') actions.append(button('生成候选', event => stageCandidate(event.currentTarget, 'draft', entry), 'button small'));
  return actions;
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

async function ruleDetail(rule) {
  const show = drawer(rule.rule_id + ' · 版本 ' + rule.rule_version);
  try {
    const [item, versions] = await Promise.all([
      api('/api/rule?' + qs({ id: rule.rule_id, version: rule.rule_version, artifact: rule.artifact_version })),
      api('/api/memory/history?' + qs({ rule: rule.rule_id })),
    ]);
    show(target => {
      const selected = versions.find(version => version.artifact_version === item.artifactVersion);
      const current = selected?.active ?? true;
      const actions = element('div', '', 'actions');
      if (operator) {
        actions.append(button('起草更新', () => {
          const edit = drawer('起草规则更新');
          edit(body => draftForm(body, { rule_code: rule.rule_id, title: item.title, body: item.body,
            source: { version: rule.rule_version, artifact: item.artifactVersion } }));
        }, 'button primary'));
      } else if (current) {
        const inChat = element('a', '在会话中使用', 'button primary');
        inChat.href = '#chat?' + qs({ rule: rule.rule_id + '@' + rule.rule_version });
        actions.append(inChat);
      }
      target.replaceChildren(element('h2', item.title), element('p', item.artifactVersion + (current ? ' · 生效' : ' · 历史版本'), 'mono muted'),
        actions, element('pre', item.body));
      if (item.checks?.length) {
        const list = element('ul');
        for (const check of item.checks) list.append(element('li', check.text));
        target.append(element('h3', '复核动作'), list);
      }
      if (versions.length) {
        const list = element('div', '', 'memory-history');
        for (const version of versions) {
          const row = element('div', '', 'memory-version');
          const name = version.rule_id + '@' + version.rule_version;
          const currentVersion = version.artifact_version === item.artifactVersion;
          const caption = element('small', version.artifact_version +
            (version.applied_at ? ' · ' + time(version.applied_at) : ' · 基线'), 'muted');
          const summary = element('span');
          summary.append(element('strong', name + (version.active ? ' · 生效' : ' · 历史')), caption);
          if (version.feedback_id) summary.append(element('small', '反馈来源 ' + version.feedback_id, 'muted'));
          row.append(summary, currentVersion ? element('span', '正在查看', 'muted') : button('查看版本', () => ruleDetail(version)));
          list.append(row);
        }
        target.append(element('h3', '规则版本记录'), list);
      }
    });
  } catch (error) { show(target => errorView(target, error, { retry: () => ruleDetail(rule), missingTitle: '规则版本不存在' })); }
}

async function rulesPage() {
  const published = !operator || ruleTab === 'published';
  const deleted = ruleTab === 'deleted';
  $('published-tab').setAttribute('aria-pressed', String(published));
  $('draft-tab').setAttribute('aria-pressed', String(ruleTab === 'draft'));
  $('deleted-tab').setAttribute('aria-pressed', String(deleted));
  const q = $('rule-filter').value.trim();
  $('memory-count').textContent = '';
  await panel('rules-data', () => published ? api('/api/memory?' + qs({ q })) : api('/api/drafts?' + qs({ q, deleted: deleted ? 1 : 0 })), (entries) => {
    $('memory-count').textContent = entries.length + ' 条';
    if (published) {
      const target = $('rules-data');
      if (!entries.length) {
        stateView(target, 'empty', q ? { title: '没有匹配的规则', actions: [{ label: '清除搜索', run: () => resetFilters(['rule-filter'], rulesPage) }] }
          : { title: '暂无生效规则', detail: '规则工作区加载后，Pi 可在此查询规则。' });
        return;
      }
      const list = element('ul', '', 'memory-list');
      for (const rule of entries) {
        const row = element('li');
        const link = button('', () => ruleDetail(rule), 'memory-rule');
        const catalog = element('span');
        catalog.append(element('strong', rule.title), element('small', rule.rule_id + ' · 版本 ' + rule.rule_version, 'muted'));
        link.append(catalog, element('span', '查看原文 ›', 'memory-open'));
        row.append(link);
        list.append(row);
      }
      target.replaceChildren(list);
    } else {
      table($('rules-data'), ['规则编号', '标题', '状态', '更新时间', '管理'], entries.map((entry) => [
        entry.rule_code, entry.title, deleted ? '已删除' : pill(entry.status), time(entry.updated_at), deleted ? draftTrashActions(entry, async (event) => {
          const control = event.currentTarget;
          control.disabled = true;
          try {
            await api(`/api/drafts/${entry.id}/restore`, { revision: entry.revision });
            notify('草稿已恢复');
            await rulesPage();
          } catch (error) { notify(error.message, 'error'); }
          finally { control.disabled = false; }
        }) : draftRowActions(entry),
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
        if (row.state === 'built') actions.append(button('纳入候选', event => stageCandidate(event.currentTarget, 'build', row), 'button small'));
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
      const issues = element('ul');
      issues.append(...result.errors.map((issue) => {
        const source = ranges.find((item) => item.start <= issue.line && issue.line <= item.end);
        const position = source ? `${source.name} · 第 ${issue.line - source.start + 1} 行` : `第 ${issue.line} 行`;
        return element('li', `${position} · ${issue.rule_id ? issue.rule_id + ' · ' : ''}${issue.message} · ${issue.code}`);
      }));
      report.append(issues);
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
$('export-predictions').addEventListener('click', (event) => void workflowAction(event.currentTarget, async () => {
  const blob = await api('/api/predictions/export', undefined, 'GET', 'blob');
  const url = URL.createObjectURL(blob);
  const link = element('a');
  link.href = url; link.download = 'o2-predictions.jsonl'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}));

function showSession() { $('session').hidden = !sessionId || !inOperations(); set('session', sessionId ? `会话 ${sessionId}` : ''); }
$('new-session').addEventListener('click', () => {
  sessionId = null; localStorage.removeItem(sessionKey); $('answer').replaceChildren(); showSession();
});
$('analysis').addEventListener('submit', async (event) => {
  event.preventDefault(); busy($('send'), true); $('new-session').disabled = true;
  stateView($('answer'), 'loading', { title: '正在分析规则', compact: true });
  try {
    const result = await api('/api/analyze', { prompt: $('question').value, session: sessionId || undefined });
    sessionId = result.sessionId; localStorage.setItem(sessionKey, sessionId); showSession();
    $('answer').setAttribute('aria-busy', 'false');
    set('answer', result.text);
    if (inOperations() && result.trace_id) $('answer').append(' ', button('查看分析链路', () => traceDetail(result.trace_id)));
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
  const query = new URLSearchParams(location.hash.split('?')[1]);
  const requested = location.hash === '#settings' ? 'settings' : query.get('tab');
  const selected = requested === 'settings' && operator ? 'settings' : requested === 'security' ? 'security' : requested === 'info' ? 'info' : 'activity';
  for (const [tab, content] of [['activity','profile-activity'], ['info', 'profile-info'], ['security', 'profile-security'], ['settings', 'env-settings']]) {
    $(content).hidden = tab !== selected;
    const link = $(`profile-${tab}-tab`);
    if (tab === selected) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (selected === 'security' && query.get('focus') === 'email') $('profile-recovery-detail').open = true;
  if (selected === 'activity') return profileWork({operator, panel, runDetail, button, time});
  if (selected === 'settings') return settingsPage();
}
const handlers = { supplier: supplierPage, overview, workflow: workflowPage, releases: releasePage, chat: chat.enter, audit: auditPage, rules: rulesPage, history, traces, logs, analysis: showSession, employees, profile: profilePage,
  'not-found': () => stateView($('missing-page'), 'missing', { title: '这个页面不存在', actions: [{ label: '返回商品审核', href: '#audit' }] }) };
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
for (const [id, callback] of [['log-filter', logs], ['trace-filter', filterTraces], ['history-filter', history], ['rule-filter', rulesPage], ['employee-filter', employees]]) {
  $(id).addEventListener('input', debounce(callback));
}
for (const control of traceStateButtons) control.addEventListener('click', () => setTraceState(control.dataset.traceState));
for (const [id, callback] of [['log-level', logs], ['trace-kind', filterTraces], ['trace-order', () => renderTraceList()], ['history-state', history], ['range', overview]]) $(id).addEventListener('change', callback);
async function refresh() {
  const connected = !inOperations() || await services();
  if (page === 'traces') await traces(true);
  else await handlers[page]();
  return connected;
}
$('refresh').addEventListener('click', async () => {
  busy($('refresh'), true);
  try { if (await refresh()) notify('Agent 状态已刷新'); else notify('Agent 连接中断', 'error'); }
  catch (error) { notify(error.message, 'error'); }
  finally { busy($('refresh'), false); }
});
function navigate(event) {
  if (document.body.classList.contains('locked')) return;
  const [route, query] = location.hash.slice(1).split('?');
  const requested = route === 'memory' ? 'rules' : route;
  const params = new URLSearchParams(query);
  const previousPage = page;
  const previousArea = area;
  const focus = document.activeElement;
  const wantsSettings = requested === 'settings' || requested === 'profile' && params.get('tab') === 'settings';
  const wantsOperations = (operator && !requested) || (operationsPages.has(requested) && (route !== 'memory' || operator)) || wantsSettings || params.get('area') === 'operations';
  page = requested === 'settings' ? 'profile' : !requested ? operator ? 'overview' : 'chat' : views.has(requested) ? requested : 'not-found';
  if (!operator && wantsOperations) {
    page = wantsSettings ? 'profile' : 'chat';
    window.history.replaceState(window.history.state, '', '#' + page);
  }
  if (operator && ['chat','supplier'].includes(page)) page = 'audit';
  if (previousPage === 'chat' && page !== 'chat') chat.leave();
  document.body.dataset.page = page;
  $('workspace-role').textContent = operator ? '管理端' : '员工端';
  if (page !== 'profile' || wantsSettings) area = operator && wantsOperations ? 'operations' : 'agent';
  document.body.dataset.area = area;
  for (const group of document.querySelectorAll('[data-view-area]')) group.hidden = group.dataset.viewArea !== area;
  for (const link of $('area-switch').querySelectorAll('[data-switch]')) {
    if (link.dataset.switch === area) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('preflight').hidden = !inOperations();
  $('overall-status').hidden = !inOperations();
  $('refresh').hidden = !inOperations();
  if (previousArea !== area && page === 'audit' && lastAuditRun) renderRun($('audit-result'), lastAuditRun);
  closeDrawer();
  if (viewer.open) viewer.close();
  if (page !== 'releases' && $('release-confirm').open) $('release-confirm').close('cancel');
  if (previousPage === 'traces' && page !== 'traces') {
    clearTimeout(tracePoll);
    tracePoll = undefined;
    traceRead++;
  }
  for (const view of views) $('view-' + view).hidden = view !== page;
  for (const link of document.querySelectorAll('.sidebar nav a')) {
    const group = link.closest('details');
    if ((link.hash.split('?')[0] === '#' + page || page === 'rules' && link.hash === '#memory') && !group.hidden) {
      link.setAttribute('aria-current', 'page');
      if (event && (previousPage !== page || previousArea !== area)) group.open = true;
    }
    else link.removeAttribute('aria-current');
  }
  if (page === 'profile') $('profile-link').setAttribute('aria-current', 'page');
  else $('profile-link').removeAttribute('aria-current');
  if (mobile.matches) menuState(false);
  if (previousPage !== 'traces' || page !== 'traces' || mobile.matches) window.scrollTo(0, 0);
  if (event && (previousPage !== page || previousArea !== area) && !drawerPanel.open && (mobile.matches || !focus?.matches('[aria-current=page]'))) {
    const heading = $('view-' + page).querySelector('h1');
    if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  }
  void Promise.resolve(page === 'traces' ? traces(previousPage !== 'traces') : handlers[page]()).catch((error) => {
    if (page === 'audit') set('audit-status', error.message);
  });
  if (inOperations() && (previousArea !== area || !event)) void services();
}
let routeTransition;
window.addEventListener('hashchange', (event) => {
  routeTransition?.skipTransition();
  const target = location.hash.slice(1).split('?')[0];
  if (!operator && page !== target && (page === 'chat' || target === 'chat') && !document.body.classList.contains('locked')) {
    const destination = location.href;
    const transition = transitionView(() => {
      if (location.href === destination) navigate(event);
    });
    routeTransition = transition;
    transition?.finished.finally(() => { if (routeTransition === transition) routeTransition = undefined; });
  } else navigate(event);
});
if (location.pathname === '/' && !location.hash) {
  location.replace('/product' + location.search);
} else {
  installMotion();
  installThemes(drawTrend);
  stateView($('audit-result'), 'empty', { title: '尚未执行审核' });
  updateSettingsControls();
  menuState(!mobile.matches);
  installAccount((user, scope) => {
    operator = user.role === 'operator';
    document.body.dataset.role = user.role;
    $('employee-chat-nav').hidden = operator;
    $('employee-supplier-nav').hidden = operator;
    $('employee-memory-nav').hidden = operator;
    if (!operator) $('employee-chat-nav').closest('.nav-items').querySelector('a[href="#analysis"]').hidden = true;
    const brand = document.querySelector('.topbar .brand');
    brand.href = operator ? '#overview' : '#chat';
    if (operator) brand.lastElementChild.textContent = 'O2 运营工作台';
    $('area-switch').hidden = !operator;
    for (const element of document.querySelectorAll('[data-operator]')) element.hidden = !operator;
    sessionKey = `analysis-session:${scope ?? `${user.role}:${user.username}`}`;
    const legacyAdmin = operator && scope === user.username;
    sessionId = localStorage.getItem(sessionKey) ?? (legacyAdmin ? localStorage.getItem('analysis-session') : null);
    if (legacyAdmin) localStorage.removeItem('analysis-session');
    if (sessionId) localStorage.setItem(sessionKey, sessionId);
    navigate();
    setInterval(() => { if (!document.hidden && inOperations() && page === 'overview') void refresh(); }, 18000);
  });
}
