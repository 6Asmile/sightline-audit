import { api, element, errorView, readableRuleReferences, stateView } from './states.js';
import { auditPresentation, coreAuditReason, displayVerdict } from './audit-result.js';
import { icon } from './icons.js';
import { animateDamped, installSegmentIndicators, motionReduced } from './motion.js';

const lanes = new Map([
  ['reject', { title: '驳回', icon: 'close' }],
  ['ambiguous', { title: '待确认', icon: 'search' }],
  ['pass', { title: '已放行', icon: 'check' }],
  ['supplier', { title: '补证跟进', icon: 'upload' }],
]);
const supplierStates = new Map([['to_send', '等待发出补件要求'], ['waiting', '等待补件'], ['review', '回件待核验']]);
export const agentPaneRoutes = new Map([
  ['chat', 'board'], ['audit', 'intake'], ['supplier', 'proof'], ['history', 'history'], ['rules', 'rules'],
]);
const time = new Intl.DateTimeFormat('zh-CN', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false });
const perPage = 6;

function control(name, action, glyph) {
  const button = element('button', name, 'button small');
  button.type = 'button';
  if (glyph) button.append(icon(glyph));
  button.setAttribute('aria-label', name);
  button.addEventListener('click', action);
  return button;
}

export function installAgentDesk({ renderProof, openAudit, activate }) {
  const lookup = id => document.getElementById(id);
  const desk = lookup('agent-desk');
  const main = lookup('main');
  let exitMotion;
  const board = lookup('agent-board');
  const cards = lookup('agent-lanes');
  const scroll = desk.querySelector('.agent-desk-scroll');
  const proof = lookup('agent-proof');
  const search = lookup('agent-board-search');
  const surfaces = new Map([
    ['board', board], ['proof', lookup('agent-proof-pane')], ['intake', lookup('view-audit')],
    ['history', lookup('view-history')], ['rules', lookup('view-rules')],
  ]);
  const results = new Map();
  const pages = new Map();
  let rows = [], cases = [], current = 'board', currentRun, selection = 0, read = 0, loaded = false;
  let filteredLane = '';
  const filter = lookup('agent-lane-tabs');
  for (const [key, lane] of [['', {title:'全部'}], ...lanes]) {
    const tab = control(lane.title, () => {
      filteredLane = key;
      cards.dataset.laneFilter = key;
      for (const item of filter.querySelectorAll('button')) item.setAttribute('aria-pressed', String(item === tab));
    });
    tab.dataset.lane = key;
    tab.setAttribute('aria-pressed', String(!key));
    filter.append(tab);
  }

  function mount() {
    installSegmentIndicators([desk.querySelector('.agent-desk-tabs'), filter]);
    for (const key of ['intake', 'history', 'rules']) lookup('agent-legacy').append(surfaces.get(key));
    lookup('agent-inline-supplier').append(lookup('view-supplier'));
  }

  function show(mode, { supplier = false } = {}) {
    const pane = surfaces.get(mode);
    if (!pane) return;
    const changed = current !== mode;
    const opening = main.dataset.agentPanel === 'closed' || desk.hidden;
    exitMotion?.cancel();
    exitMotion = undefined;
    desk.inert = false;
    desk.hidden = false;
    if (opening) { desk.getBoundingClientRect(); }
    if (mode !== 'proof') selection++;
    current = mode;
    desk.dataset.pane = mode;
    main.dataset.agentPanel = mode;
    if (opening) animateDamped(desk, [{ opacity:0, translate:'16px 0' }, { opacity:1, translate:'0 0' }], 340, 'cubic-bezier(.2,.92,.26,1.03)');
    for (const [key, surface] of surfaces) surface.hidden = key !== mode;
    lookup('view-supplier').hidden = !supplier;
    if (supplier && !currentRun) proof.hidden = true;
    else proof.hidden = false;
    for (const tab of desk.querySelectorAll('[data-agent-pane]')) tab.setAttribute('aria-pressed', String(tab.dataset.agentPane === mode));
    if (supplier) lookup('agent-inline-supplier').scrollIntoView({behavior:motionReduced()?'auto':'smooth',block:'start',container:'nearest'});
    else if (changed) scroll.scrollTop = 0;
  }

  function collapse() {
    if (desk.hidden || exitMotion) return;
    selection++;
    main.dataset.agentPanel = 'closed';
    const finish = () => { desk.hidden = true; desk.inert = true; exitMotion = undefined; };
    if (!main.hasAttribute('data-agent') || motionReduced()) { finish(); return; }
    exitMotion = animateDamped(desk, [{ opacity:1, translate:'0 0' }, { opacity:0, translate:'24px 0' }],
      240, 'cubic-bezier(.32,0,.67,0)');
    exitMotion?.finished.then(finish, () => {});
  }

  function details(id) {
    if (!results.has(id)) {
      results.set(id, api('/api/runs/' + encodeURIComponent(id)).catch(error => {
        results.delete(id);
        throw error;
      }));
    }
    return results.get(id);
  }

  function inspect(id) {
    const params = new URLSearchParams(location.hash.startsWith('#chat?') ? location.hash.split('?')[1] : '');
    params.set('pane','proof');
    params.delete('lane');
    if (id) params.set('run',id);
    else params.delete('run');
    activate('#chat?' + params, {replace:true,paneOnly:true});
  }

  async function loadProof(id) {
    currentRun = id;
    show('proof');
    const expected = ++selection;
    if (!id) {
      stateView(proof, 'empty', { title:'还未选择审单', description:'从看板打开一件商品查看原图与证据。', compact:true });
      return;
    }
    stateView(proof, 'loading', { title:'正在读取审单证据', compact:true });
    try {
      const row = await details(id);
      if (expected === selection && current === 'proof') renderProof(proof, row);
    } catch (error) {
      if (expected === selection) errorView(proof, error, { compact:true, retry:() => inspect(id) });
    }
  }

  function caseHref(row) { return '#supplier?id=' + encodeURIComponent(row.id); }
  function title(row) { return row.product_name || row.sku || row.audit_unit_id || '商品补证'; }
  function renderCard(row, key) {
    const action = key === 'supplier'
      ? Object.assign(element('a', '', 'agent-lane-card'), { href:caseHref(row) })
      : control('', () => inspect(row.run_id));
    action.className = 'agent-lane-card';
    action.removeAttribute('aria-label');
    const stamp = Date.parse(row.created_at ?? row.updated_at ?? '');
    const metadata = [row.rule_id, row.rule_version, Number.isFinite(stamp) ? time.format(stamp) : ''].filter(Boolean).join(' · ');
    const state=displayVerdict(row);
    const reason = element('span', readableRuleReferences(row.reason || (key === 'supplier' ? supplierStates.get(row.state) : '') || '',{verdicts:true}), 'agent-lane-reason');
    action.append(element('strong', title(row)), element('small', metadata));
    if (state==='not_applicable') {
      action.append(element('span',auditPresentation.get(state).title,'pill not_applicable'));
      reason.textContent='非本规则适用范围';
    } else if (row.run_id && !row.reason) {
      void details(row.run_id).then(detail => { reason.textContent = coreAuditReason(detail.prediction?.reason, row.label); }).catch(() => {});
    }
    action.append(reason);
    return action;
  }

  function renderBoard() {
    const query = search.value.trim().toLocaleLowerCase();
    const byUnit = new Map();
    for (const row of rows) {
      if (row.state === 'completed' && lanes.has(row.manual_decision || row.label) && !byUnit.has(row.audit_unit_id)) byUnit.set(row.audit_unit_id, row);
    }
    const byLane = Map.groupBy([...byUnit.values()], row => row.manual_decision || row.label);
    const matching = row => !query || [title(row), row.sku, row.audit_unit_id, row.rule_id, row.rule_version, row.reason]
      .some(value => String(value ?? '').toLocaleLowerCase().includes(query));
    const caseRows = cases.filter(row => supplierStates.has(row.state)).map(item => {
      const brief = item.brief ?? {};
      const unit = brief.unit ?? brief.audit_unit_id;
      const row = byUnit.get(unit);
      return { id:item.id, state:item.state, created_at:item.updated_at, audit_unit_id:unit,
        product_name:row?.product_name || brief.product, sku:row?.sku, rule_id:brief.rule, rule_version:brief.version, reason:brief.note };
    });
    byLane.set('supplier', caseRows);
    const shown = [...lanes].map(([key, lane]) => {
      const items = (byLane.get(key) ?? []).filter(matching);
      const count = Math.max(1, Math.ceil(items.length / perPage));
      const page = Math.min(pages.get(key) ?? 1, count);
      const column = element('section', '', 'agent-lane');
      column.dataset.lane = key;
      const heading = element('h3');
      heading.append(icon(lane.icon), document.createTextNode(lane.title), element('span', String(items.length)));
      const list = element('div', '', 'agent-lane-list');
      const visible = items.slice((page - 1) * perPage, page * perPage);
      list.append(...(visible.length ? visible.map(row => renderCard(row, key)) : [element('p', '暂无记录', 'agent-lane-empty')]));
      column.append(heading, list);
      if (count > 1) {
        const jump = to => { pages.set(key, to); renderBoard(); cards.querySelector(`[data-lane="${key}"] [data-step="${to > page ? 'next' : 'previous'}"]`)?.focus(); };
        const previous = control('上一页', () => jump(page - 1), 'left');
        const next = control('下一页', () => jump(page + 1), 'right');
        previous.dataset.step = 'previous';
        next.dataset.step = 'next';
        previous.textContent = '';
        next.textContent = '';
        previous.append(icon('left')); next.append(icon('right'));
        previous.disabled = page === 1; next.disabled = page === count;
        const footer = element('div', '', 'agent-lane-pages');
        footer.append(previous, element('span', page + ' / ' + count), next);
        column.append(footer);
      }
      return column;
    });
    cards.replaceChildren(...shown);
  }

  async function refresh() {
    const request = ++read;
    try {
      const runPage = page => api('/api/runs?' + new URLSearchParams({mine:1,page,pageSize:50}));
      const [first, suppliers] = await Promise.all([runPage(1), api('/api/chat/supplier')]);
      const runs = first.items;
      const last = Math.ceil(first.total / first.pageSize);
      for (let start = 2; start <= last && read === request; start += 4) {
        const wave = Array.from({length:Math.min(4,last-start+1)}, (_, offset) => runPage(start + offset));
        for (const response of await Promise.all(wave)) runs.push(...response.items);
      }
      if (read !== request) return;
      rows = [...new Map(runs.map(row => [row.run_id,row])).values()];
      cases = suppliers;
      loaded = true;
      renderBoard();
      lookup('agent-board-error').hidden = true;
    } catch {
      if (read === request) lookup('agent-board-error').hidden = false;
    }
  }

  function route(page, params) {
    const mode = page === 'chat' && params.get('pane') === 'proof' ? 'proof' : agentPaneRoutes.get(page);
    if (!mode) return;
    show(mode, { supplier:page === 'supplier' });
    if (!loaded || mode === 'board') void refresh();
    if (mode === 'proof' && page !== 'supplier') void loadProof(params.get('run') || currentRun);
    if (mode === 'board') {
      const lane = params.get('lane');
      if (lanes.has(lane)) {
        filter.querySelector(`[data-lane="${lane}"]`)?.click();
        cards.querySelector(`[data-lane="${lane}"]`)?.scrollIntoView({ block:'nearest', behavior:motionReduced()?'auto':'smooth' });
      }
    }
  }

  function boardHome() {
    const params = new URLSearchParams(location.hash.startsWith('#chat?') ? location.hash.split('?')[1] : '');
    params.delete('pane'); params.delete('run');
    activate('#chat' + (params.size ? '?' + params : ''), {replace:true,paneOnly:true});
  }

  const tabRoutes = new Map([['board',boardHome],['proof',()=>inspect(currentRun)],['history',()=>activate('#history')]]);
  for (const tab of desk.querySelectorAll('[data-agent-pane]')) tab.addEventListener('click',tabRoutes.get(tab.dataset.agentPane));
  lookup('agent-close-pane').addEventListener('click', () => { collapse(); lookup('agent-show-pane').focus(); });
  lookup('agent-show-pane').addEventListener('click', () => { boardHome(); lookup('agent-board-tab').focus(); });
  const pin = lookup('agent-pin-pane');
  pin.addEventListener('click', () => {
    const pinned = pin.getAttribute('aria-pressed') !== 'true';
    pin.setAttribute('aria-pressed',String(pinned));
    pin.title = pinned ? '取消固定看板' : '固定看板';
  });
  const dismissible = () => main.hasAttribute('data-agent') && !desk.hidden && !exitMotion &&
    pin.getAttribute('aria-pressed') !== 'true' && !document.querySelector('dialog[open], :popover-open');
  document.addEventListener('click', event => {
    if (event.button !== 0 || !dismissible() || !event.target.closest('#navigation,#view-chat')) return;
    if (event.target.closest('a[href^="#"],#agent-show-pane,[data-agent-action],[data-chat-start],[data-reveal-agent],[popovertarget],.pane-sash')) return;
    collapse();
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || !dismissible()) return;
    const restore = desk.contains(document.activeElement);
    collapse();
    if (restore) lookup('agent-show-pane').focus();
  });
  lookup('agent-width').addEventListener('click', event => {
    const expanded = !desk.toggleAttribute('data-compact');
    main.toggleAttribute('data-agent-compact', !expanded);
    event.currentTarget.setAttribute('aria-pressed', String(!expanded));
  });
  lookup('agent-board-retry').addEventListener('click', refresh);
  search.addEventListener('input', () => { pages.clear(); renderBoard(); });
  document.querySelectorAll('[data-agent-action]').forEach(button => {
    const actions = new Map([
      ['import', () => lookup('employee-import').click()],
      ['batch', () => openAudit('batch')],
      ['rules', () => activate('#memory')],
      ['supplier', () => activate('#supplier')],
    ]);
    button.addEventListener('click', () => actions.get(button.dataset.agentAction)?.());
  });
  window.addEventListener('o2:agent-result', ({ detail }) => {
    if (document.body.dataset.role !== 'employee') return;
    void refresh();
    const caseId = detail?.caseId;
    if (caseId) {
      const href = caseHref({id:caseId});
      activate(href);
    } else if (detail?.runId) void inspect(detail.runId);
  });
  window.addEventListener('o2:agent-refresh', () => { if (!desk.hidden) void refresh(); });
  setInterval(() => { if (!document.hidden && !desk.hidden && current === 'board') void refresh(); }, 30000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !desk.hidden) void refresh(); });
  return { mount, route, collapse, inspect, refresh, show };
}
