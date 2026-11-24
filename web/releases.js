import { api, element, errorView, stateView } from './states.js';

const $ = (id) => document.getElementById(id);
const pluginLabels = { quality: '结论质量', evidence: '证据依据' };
const tabs = ['versions', 'compare', 'plugins'];
const statusLabel = { accept: '采纳', reject: '拒绝', defer: '待澄清' };
const ratio = (metric) => Number.isFinite(metric) ? `${(metric * 100).toFixed(1)}%` : '—';
const short = (id) => id.slice(0, 12);
const link = (label, href, className = 'button') => {
  const item = element('a', label, className);
  item.href = href;
  return item;
};

export function installReleases({ table, button, drawer, notify, busy, isVisible }) {
  const feedback = $('release-feedback');
  const controls = [...document.querySelectorAll('[data-plugin]')];
  const activeView = () => new URLSearchParams(location.hash.split('?')[1]).get('tab');
  const reportLink = (reportId) => `#releases?tab=compare&report=${encodeURIComponent(reportId)}`;
  let cachedState;
  let poll;
  let request = 0;
  let reportId = '';
  let lastPluginReport;
  let loading;
  let actionActive = false;

  async function act(control, task) {
    if (actionActive) return;
    actionActive = true;
    busy(control, true);
    feedback.replaceChildren();
    try { await task(); }
    catch (error) { errorView(feedback, error, { compact: true }); }
    finally { actionActive = false; busy(control, false); }
  }

  async function detail(version) {
    const show = drawer(`教师反馈 · ${version.feedback_id}`);
    try {
      const result = await api(`/api/releases/feedback/${version.id}`);
      show((target) => {
        target.replaceChildren(element('code', result.base_artifact_sha256, 'mono'));
        for (const item of result.decisions) {
          const section = element('section', '', 'release-decision');
          section.append(element('h3', `${statusLabel[item.decision]} · ${item.packet_id}`),
            element('p', item.teacher_proposal), element('p', item.reason));
          for (const quote of item.rule_citations) section.append(element('blockquote', quote));
          target.append(section);
        }
        target.append(link('导出反馈记录', `/api/releases/feedback/${version.id}?download=1`));
      });
    } catch (error) { show((target) => errorView(target, error)); }
  }

  const scopeLabel = (scope) => scope === 'full' ? '公开全量' : '公开对照组';
  function renderState(state) {
    const current = state.candidates.find((item) => item.id === state.active);
    $('active-release').replaceChildren(element('strong', current ? `候选 · ${short(current.id)}` : '基线'),
      element('code', current?.digest ?? state.baseline, 'mono'));
    const checking = state.job?.state === 'running';
    $('rollback-release').disabled = !current || checking;
    for (const control of controls) control.checked = state.plugins[control.dataset.plugin];
    const job = $('release-job');
    job.replaceChildren();
    if (checking) stateView(job, 'loading', { title: '正在运行公开回归', compact: true });
    else if (state.job?.state === 'error') stateView(job, 'error', { title: '回归未完成', detail: state.job.message, code: state.job.code, compact: true });
    else if (state.job?.state === 'done') job.append(link('最近回归结果', reportLink(state.job.id), 'text-link'));
    table($('candidate-data'), ['候选与反馈', '产物摘要', '变更', '回归', '操作'], state.candidates.slice().reverse().map((version) => {
      const versionCell = element('div', version.feedback_id);
      versionCell.append(element('div', short(version.id), 'mono'));
      const sha = element('code', short(version.digest), 'mono'); sha.title = version.digest;
      const actions = element('div', '', 'actions');
      actions.append(button('反馈记录', () => detail(version)));
      const status = version.check ? `${version.check.eligible ? '通过' : '未通过'} · ${scopeLabel(version.check.scope)}` : '待校验';
      if (version.action === 'changed') {
        const start = button('回归校验', (event) => act(event.currentTarget, async () => {
          await api('/api/releases/check', { id: version.id, scope: $('regression-scope').value });
          await load();
        }));
        start.disabled = checking;
        actions.append(start);
      }
      if (version.check?.eligible && version.id !== state.active) {
        const activate = button('激活候选', (event) => act(event.currentTarget, async () => {
          await api('/api/releases/active', { id: version.id }, 'PATCH');
          notify('候选已激活');
          await load();
        }), 'button small');
        activate.disabled = checking;
        actions.append(activate);
      }
      return [versionCell, sha, version.changes.length ? `${version.changes.length} 条规则` : '无变更',
        version.check ? link(status, reportLink(version.check.id), 'text-link') : status, actions];
    }), { title: '暂无候选版本' });
  }

  function renderComparison(report) {
    const data = $('comparison-data');
    const compare = report.comparison;
    const strip = element('div', '', 'comparison-strip');
    for (const [name, ids] of [['修复', compare.fixed_ids], ['新增错误', compare.new_error_ids], ['未变化', compare.unchanged_ids]]) {
      const metric = element('div');
      metric.append(element('span', name), element('strong', String(ids.length)));
      strip.append(metric);
    }
    const meta = element('div', '', 'comparison-meta');
    if (report.samples) {
      meta.append(element('span', scopeLabel(report.scope)), element('span', `反馈 ${report.samples.repair}`),
        element('span', `保护 ${report.samples.protected}`), element('strong', compare.gate?.promotion_eligible ? '回归通过' : '回归未通过'));
      const hashes = element('details');
      hashes.append(element('summary', '产物摘要'), element('code', `基线 ${report.baseline}\n候选 ${report.candidate}`, 'mono'));
      meta.append(hashes);
    } else meta.append(element('span', `公开开发集 · ${compare.baseline.all} 个单元`));
    const counts = element('div', '', 'comparison-metrics');
    table(counts, ['指标', '基线', '候选'], [
      ['准确率', ratio(compare.baseline.accuracy), ratio(compare.candidate.accuracy)],
      ['质量 Q', ratio(compare.baseline.quality), ratio(compare.candidate.quality)],
      ...[['执行错误', 'error'], ['无效', 'invalid'], ['缺失', 'missing'], ['额外', 'extraneous']].map(([label, key]) =>
        [label, String(compare.baseline[key]), String(compare.candidate[key])]),
    ]);
    const changes = element('details', '', 'section-body');
    changes.append(element('summary', '单元比对'));
    const results = element('div');
    const labels = { fixed_ids: '修复', new_error_ids: '新增错误', unchanged_ids: '未变化' };
    table(results, ['审核单元', '变化', '基线', '候选'], Object.entries(labels).flatMap(([key, name]) => compare[key].map((id) =>
      [id, name, compare.baseline.outcomes[id], compare.candidate.outcomes[id]])));
    changes.append(results);
    data.setAttribute('aria-busy', 'false');
    data.replaceChildren(strip, meta, counts, changes);
    const download = $('download-comparison');
    download.href = `/api/releases/report/${report.id}?download=1`;
    download.hidden = false;
  }

  async function loadReport(id, tabsName, ticket) {
    const comparison = $('comparison-data');
    const plugins = $('plugin-results');
    if (tabsName === 'compare') {
      if (!id) { $('download-comparison').hidden = true; stateView(comparison, 'empty', { title: '暂无对比报告' }); return; }
      if (reportId === id && $('download-comparison').hidden === false) return;
      stateView(comparison, 'loading', { compact: true });
      try {
        const report = await api(`/api/releases/report/${id}`);
        if (ticket !== request) return;
        renderComparison(report);
        reportId = id;
      } catch (error) { if (ticket === request) errorView(comparison, error, { retry: load }); }
    } else if (tabsName === 'plugins') {
      if (!id) { stateView(plugins, 'empty', { title: '暂无插件报告' }); return; }
      if (lastPluginReport === id) return;
      stateView(plugins, 'loading', { compact: true });
      try {
        const report = await api(`/api/releases/report/${id}`);
        if (ticket !== request) return;
        plugins.setAttribute('aria-busy', 'false');
        table(plugins, ['插件', '状态', '版本', '错误'], (report.plugins ?? []).map((entry) => [pluginLabels[entry.id],
          !entry.enabled ? '已停用' : entry.report.errors.length ? '执行失败' : '已完成', entry.report?.plugin_version ?? '—',
          entry.report?.errors.map((item) => item.code).join(' · ') || '—']), { title: '暂无插件报告' });
        lastPluginReport = id;
      } catch (error) { if (ticket === request) errorView(plugins, error, { retry: load }); }
    }
  }

  async function load() {
    clearTimeout(poll);
    clearTimeout(loading);
    const ticket = ++request;
    const tab = tabs.includes(activeView()) ? activeView() : 'versions';
    for (const button of document.querySelectorAll('[data-release-tab]')) button.setAttribute('aria-pressed', String(button.dataset.releaseTab === tab));
    for (const name of tabs) $(`release-${name}`).hidden = name !== tab;
    if (!cachedState) loading = setTimeout(() => stateView($('active-release'), 'loading', { compact: true }), 120);
    try {
      const state = await api('/api/releases');
      if (ticket !== request || !isVisible()) return;
      $('active-release').setAttribute('aria-busy', 'false');
      if (JSON.stringify(cachedState) !== JSON.stringify(state)) renderState(state);
      cachedState = state;
      const requested = new URLSearchParams(location.hash.split('?')[1]).get('report');
      await loadReport(tab === 'plugins' ? state.candidates.filter((item) => item.check).at(-1)?.check.id : requested ?? state.last_comparison, tab, ticket);
      if (state.job?.state === 'running') poll = setTimeout(() => { if (isVisible()) void load(); }, 1400);
    } catch (error) { if (ticket === request) errorView(feedback, error, { retry: load, compact: true }); }
    finally { if (ticket === request) clearTimeout(loading); }
  }

  for (const item of document.querySelectorAll('[data-release-tab]')) item.addEventListener('click', () => { feedback.replaceChildren(); location.hash = `releases?tab=${item.dataset.releaseTab}`; });
  $('upload-feedback').addEventListener('click', () => $('feedback-file').click());
  $('feedback-file').addEventListener('change', (event) => {
    const file = event.currentTarget.files[0];
    event.currentTarget.value = '';
    if (file) void act($('upload-feedback'), async () => {
      if (file.size > 96 * 1024) throw new Error('反馈文件超过 96 KB');
      let payload;
      try { payload = JSON.parse(await file.text()); } catch { throw new Error('反馈 JSON 格式错误'); }
      const created = await api('/api/releases/candidate', { feedback: payload });
      notify(created.action === 'changed' ? '候选已生成' : '反馈已记录，产物无变更');
      await load();
    });
  });
  $('compare-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void act($('compare-submit'), async () => {
      const files = [$('baseline-file').files[0], $('prediction-file').files[0]];
      if (files.some((file) => file.size > 750 * 1024)) throw new Error('每份预测文件最多 750 KB');
      const [baseline, candidate] = await Promise.all(files.map((file) => file.text()));
      const result = await api('/api/releases/compare', { baseline, candidate });
      location.hash = reportLink(result.id);
    });
  });
  $('rollback-release').addEventListener('click', (event) => void act(event.currentTarget, async () => {
    await api('/api/releases/active', { id: 'baseline' }, 'PATCH');
    notify('已回滚至基线');
    await load();
  }));
  for (const control of controls) control.addEventListener('change', async () => {
    if (actionActive) { if (cachedState) control.checked = cachedState.plugins[control.dataset.plugin]; return; }
    for (const toggle of controls) toggle.disabled = true;
    await act(control, async () => {
      await api('/api/releases/plugins', { id: control.dataset.plugin, enabled: control.checked }, 'PATCH');
      await load();
    });
    for (const toggle of controls) {
      toggle.disabled = false;
      if (cachedState) toggle.checked = cachedState.plugins[toggle.dataset.plugin];
    }
  });
  return load;
}
