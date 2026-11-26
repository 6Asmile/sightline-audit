import { api, apiPath, element, errorView, stateView } from './states.js';
import { installFileDrop, installSwipeDismiss } from './motion.js';

const $ = (id) => document.getElementById(id);
const pluginLabels = { quality: '结论质量', evidence: '证据依据' };
const tabs = ['versions', 'compare', 'plugins'];
const statusLabel = { accept: '采纳', reject: '拒绝', defer: '待澄清' };
const ratio = (metric) => Number.isFinite(metric) ? `${(metric * 100).toFixed(1)}%` : '—';
const short = (id) => id.slice(0, 12);
const link = (label, href, className = 'button') => {
  const item = element('a', label, className);
  item.href = apiPath(href);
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
  let pendingFeedback;
  let feedbackRead = 0;

  const confirm = $('release-confirm');
  const slider = $('confirm-range');
  function sliderFill() { slider.style.setProperty('--confirm-progress', slider.value + '%'); }
  slider.addEventListener('input', sliderFill);
  slider.addEventListener('change', () => { if (Number(slider.value) === 100) confirm.close('confirmed'); });
  slider.addEventListener('pointercancel', () => { slider.value = '0'; sliderFill(); });
  confirm.addEventListener('click', (event) => { if (event.target === confirm) confirm.close('cancel'); });
  function confirmRelease(title, version) {
    if (confirm.open) return Promise.resolve(false);
    $('confirm-title').textContent = title;
    const current = cachedState?.candidates.find((item) => item.id === cachedState.active);
    const previous = current ? `候选 ${short(current.id)}` : '基线';
    $('confirm-versions').replaceChildren(element('span', previous), element('span', '→'), element('strong', version));
    confirm.returnValue = 'cancel';
    slider.value = '0';
    sliderFill();
    return new Promise((resolve) => {
      confirm.addEventListener('close', () => resolve(confirm.returnValue === 'confirmed'), { once: true });
      confirm.showModal();
    });
  }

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
    if (version.source) {
      const show = drawer('变更来源 · ' + version.source.title);
      show(target => {
        const origin = version.source.kind === 'draft' ? '规则草稿 · 修订 ' + version.source.revision : '规则构建产物';
        target.replaceChildren(element('p', origin), element('code', version.source.id, 'mono'), element('p', '对照版本摘要'),
          element('code', version.parent, 'mono'));
        for (const change of version.changes) {
          const section = element('section', '', 'release-decision');
          section.append(element('h3', change.rule_id + '@' + change.rule_version),
            element('p', '此前产物 ' + (change.before_sha256 || '新增规则')),
            element('p', '候选产物 ' + change.after_sha256));
          const view = button('读取候选原文', async () => {
            try {
              const q = new URLSearchParams({ id:change.rule_id, version:change.rule_version, artifact:'pi-' + change.after_sha256.slice(0,20) });
              const result = await api('/api/rule?' + q);
              section.append(element('pre',result.body));
              view.remove();
            } catch (error) { errorView(section,error,{compact:true}); }
          });
          section.append(view);
          target.append(section);
        }
      });
      return;
    }
    const show = drawer('教师反馈 · ' + version.feedback_id);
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
    const candidates = $('candidate-data');
    if (!state.candidates.length) { stateView(candidates, 'empty', { title: '暂无候选版本', compact: true }); return; }
    const cards = element('div', '', 'release-cards');
    const selectedCandidate = new URLSearchParams(location.hash.split('?')[1]).get('candidate');
    for (const version of state.candidates.slice().reverse()) {
      const card = element('article', '', 'release-card');
      const active = version.id === state.active;
      card.toggleAttribute('data-active', active);
      card.toggleAttribute('data-selected', version.id === selectedCandidate);
      const head = element('div', '', 'release-card-head');
      head.append(element('h3', version.feedback_id));
      if (active) head.append(element('span', '活动', 'pill completed'));
      const sha = element('code', short(version.digest), 'mono');
      sha.title = version.digest;
      const identity = element('div', '', 'release-card-identity');
      identity.append(element('span', short(version.id), 'mono'), sha);
      const actions = element('footer', '', 'actions');
      actions.append(button(version.source ? '查看变更' : '反馈记录', () => detail(version)));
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
        const activate = button('激活候选', async (event) => {
          const control = event.currentTarget;
          if (await confirmRelease('激活候选', `候选 ${short(version.id)}`)) await act(control, async () => {
            await api('/api/releases/active', { id: version.id }, 'PATCH');
            notify('候选已激活');
            await load();
          });
        }, 'button small');
        activate.disabled = checking;
        actions.append(activate);
      }
      const summary = element('div', '', 'release-card-status');
      summary.append(version.check ? link(status, reportLink(version.check.id), 'text-link') : element('span', status),
        element('span', version.changes.length ? `${version.changes.length} 条规则` : '无变更'));
      card.append(head, identity, summary, actions);
      cards.append(card);
    }
    candidates.setAttribute('aria-busy', 'false');
    candidates.replaceChildren(cards);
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
    download.href = apiPath(`/api/releases/report/${report.id}?download=1`);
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
  const draft = $('feedback-draft');
  function showDraft(next) {
    pendingFeedback = next;
    draft.hidden = !next;
    draft.replaceChildren();
    if (!next) return;
    const card = element('div', '', 'feedback-card');
    const info = element('div', '', 'feedback-card-title');
    info.append(element('strong', next.name), element('span', `${next.payload.items.length} 条反馈`));
    const remove = () => {
      if (actionActive || pendingFeedback !== next) return;
      showDraft(undefined);
      notify('已移除反馈草稿', 'info', () => { if (!pendingFeedback) showDraft(next); });
      $('upload-feedback').focus();
    };
    const controls = element('div', '', 'actions');
    controls.append(button('移除', remove, 'button small'), button('完成反馈', (event) => void finishFeedback(event.currentTarget, next), 'button small primary'));
    card.append(info, controls);
    const preview = element('details', '', 'feedback-preview');
    preview.append(element('summary', '查看内容'));
    const list = element('ul');
    list.append(...next.payload.items.map((item) => element('li', item?.teacher_proposal || '未填写反馈内容')));
    preview.append(list);
    draft.append(card, preview);
    installSwipeDismiss(card, remove);
  }
  async function finishFeedback(control, next) {
    await act(control, async () => {
      const created = await api('/api/releases/candidate', { feedback: next.payload });
      if (pendingFeedback === next) showDraft(undefined);
      notify(created.action === 'changed' ? '反馈已发布，候选已生成' : '反馈已发布，规则产物无变更');
      await load();
    });
  }
  const showFileError = (error) => errorView(feedback, error, { compact: true });
  async function stageFile(files) {
    if (actionActive) return;
    const ticket = ++feedbackRead;
    try {
      if (files.length !== 1) throw new Error('请选择一份反馈 JSON。');
      const file = files[0];
      if (file.size > 96 * 1024) throw new Error('反馈文件超过 96 KB');
      let payload;
      try { payload = JSON.parse(await file.text()); } catch { throw new Error('反馈 JSON 格式错误'); }
      if (!Array.isArray(payload?.items) || !payload.items.length) throw new Error('反馈文件没有可用条目。');
      if (ticket !== feedbackRead || actionActive) return;
      feedback.replaceChildren();
      showDraft({ name: file.name, payload });
    } catch (error) { if (ticket === feedbackRead) showFileError(error); }
  }
  $('upload-feedback').addEventListener('click', () => $('feedback-file').click());
  $('feedback-file').addEventListener('change', (event) => {
    const files = [...event.currentTarget.files];
    event.currentTarget.value = '';
    if (files.length) void stageFile(files);
  });
  installFileDrop($('feedback-drop'), stageFile, showFileError);
  const feedbackForm = $('feedback-form');
  const compose = $('compose-feedback');
  const unit = $('feedback-unit');
  const closeForm = () => { feedbackForm.hidden = true; compose.setAttribute('aria-expanded', 'false'); };
  $('close-feedback').addEventListener('click', () => { closeForm(); compose.focus(); });
  compose.addEventListener('click', async () => {
    if (!feedbackForm.hidden) { closeForm(); return; }
    busy(compose, true);
    try {
      const units = await api('/api/tasks');
      if (!units.length) throw new Error('没有可选的审核单元。');
      if (!isVisible()) return;
      const current = unit.value;
      unit.replaceChildren(...units.map((item) => new Option(`${item.rule_id}@${item.rule_version} · ${short(item.audit_unit_id)}`, item.audit_unit_id)));
      if (units.some((item) => item.audit_unit_id === current)) unit.value = current;
      feedbackForm.hidden = false;
      compose.setAttribute('aria-expanded', 'true');
      unit.focus();
    } catch (error) { showFileError(error); }
    finally { busy(compose, false); }
  });
  feedbackForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (actionActive) return;
    const teacher_proposal = $('feedback-proposal').value.trim();
    const teacher_source = $('feedback-source').value.trim();
    if (!cachedState?.baseline || !teacher_proposal || !teacher_source || !unit.value) {
      showFileError(new Error('请填写反馈来源和内容，并选择审核单元。'));
      return;
    }
    feedbackRead++;
    const id = crypto.randomUUID();
    showDraft({ name: teacher_source, payload: {
      schema_version: '1.3.1', feedback_id: `${teacher_source} · ${id.slice(0, 8)}`, base_artifact_sha256: cachedState.baseline,
      items: [{ packet_id: id, audit_unit_id: unit.value, teacher_proposal, teacher_source }],
    } });
    feedback.replaceChildren();
    feedbackForm.reset();
    closeForm();
    draft.querySelector('summary')?.focus();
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
  $('rollback-release').addEventListener('click', async (event) => {
    const control = event.currentTarget;
    if (await confirmRelease('回滚至基线', '基线')) await act(control, async () => {
      await api('/api/releases/active', { id: 'baseline' }, 'PATCH');
      notify('已回滚至基线');
      await load();
    });
  });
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
