import { api, apiPath, element, errorView, readableRuleReferences, ruleVersionLabel, stateView } from './states.js';
import { beginPageLoad, pageControls, pageQuery } from './pagination.js';
import { installBackdropDismiss, installFileDrop, installSwipeDismiss } from './motion.js';
import { dissolveFor } from './dissolve.js';
import { recoveryNotice } from './error-recovery.js';
import { definitionList, familyMetrics, imageEvidence, percent } from './inspection.js';

const $ = (id) => document.getElementById(id);
const pluginLabels = { quality: '结论质量', evidence: '证据依据' };
const tabs = ['versions', 'compare', 'plugins', 'benchmarks'];
const pluginMetricLabels = {
  all: '评估商品数', correct: '判定正确数', label_only_correct: '结论正确数', applicability_correct: '规则适用判断正确数',
  binary_correct: '通过或驳回判定正确数', binary_truth: '标注为通过或驳回的商品数',
  pass: '通过', reject: '驳回', ambiguous: '待确认', error: '执行异常', invalid: '结果格式有误', missing: '缺少结果',
  extraneous: '清单外结果', unidentified_invalid_records: '无法匹配商品的结果',
  accuracy: '审单准确率', label_only_accuracy: '结论准确率', applicability_accuracy: '规则适用判断准确率',
  machine_review_rate: '可自动判定比例', machine_accuracy: '自动判定准确率', correct_decisive_coverage: '正确判定覆盖率', quality: '结论质量得分',
  valid_structure_count: '结果格式通过数', completed_structure_count: '已完成的审核数', structural_issue_rows: '格式问题数',
  claims: '证据条数', boxed_claims: '带坐标的证据数', judged: '已核验证据数', supported: '证据支持条数', unsupported: '证据不足条数',
  unverified: '未能核验条数', grounded_rate: '证据支持率', judged_grounded_rate: '已核验证据支持率',
  model_calls: '模型调用次数', ocr_calls: 'OCR 调用次数', format_retries: '格式重试次数',
};
const ratioMetrics = new Set(['accuracy', 'label_only_accuracy', 'applicability_accuracy', 'machine_review_rate', 'machine_accuracy',
  'correct_decisive_coverage', 'quality', 'grounded_rate', 'judged_grounded_rate']);
const metricNumber = value => Number.isFinite(value) ? value.toLocaleString('zh-CN') : '—';
const issueText = (code) => ({
  plugin_timeout: '评估超时，请重新运行', plugin_input_unreadable: '评估材料无法读取', plugin_input_changed: '评估材料在运行时更新',
  plugin_exit: '评估服务意外退出', plugin_failed: '评估未完成，请重新运行', plugin_invalid_output: '评估结果格式有误',
  cancelled: '评估已取消', model_rate_limited: '模型请求太频繁，请稍后重试', model_timeout: '模型响应超时',
  model_key_missing: '请先设置模型密钥', model_access_denied: '模型暂未授权', model_json_invalid: '模型结果格式有误',
  evidence_response_invalid: '证据核验结果格式有误', evidence_evaluation_failed: '证据核验未完成',
  duplicate_output: '商品有重复结果', unknown_audit_unit: '结果无法对应商品', rule_artifact_not_built: '找不到对应的规则版本',
}[code] ?? (/429|rate_limit/.test(code) ? '模型服务请求受限，请稍后重试' : '该项未完成核验'));
const statusLabel = { accept: '已采纳', reject: '已拒绝', defer: '待补充' };
const decisionTone = { accept: 'completed', reject: 'reject', defer: 'review' };
const changeLabels = { fixed: '新版本判对（原判错）', error: '新版本判错（需排查）', unchanged: '结论一致', changed: '两次判定不同' };
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const versionTitle = version => version.source?.title || (version.correction && version.feedback_id)
  || (version.changes.length ? '规则修订 · ' + version.changes.map(change => change.rule_id).join('、') : '商品规则纠偏');
const outcomes = { pass: ['通过', 'pass'], reject: ['驳回', 'reject'], ambiguous: ['待确认', 'review'],
  error: ['异常', 'error'], invalid: ['结果格式有误', 'error'], missing: ['缺少结果', 'warn'] };
function outcomePill(value) {
  const [text, tone] = outcomes[value] ?? ['异常', 'error'];
  return element('span', text, 'pill ' + tone);
}
const ratio = (metric) => Number.isFinite(metric) ? `${(metric * 100).toFixed(1)}%` : '—';
const taskName = row => row.product_name || row.sku || '商品 ' + row.audit_unit_id.slice(-8).toUpperCase();
const link = (label, href, className = 'button') => {
  const item = element('a', label, className);
  item.href = apiPath(href);
  return item;
};

export function installReleases({ table, button, drawer, notify, busy, openEvidenceViewer, isVisible }) {
  const feedback = $('release-feedback');
  const switches = $('plugin-switches');
  const controls = () => [...switches.querySelectorAll('[data-plugin]')];
  const activeView = () => new URLSearchParams(location.hash.split('?')[1]).get('tab');
  const reportLink = (reportId) => `#releases?tab=compare&report=${encodeURIComponent(reportId)}`;
  let cachedState;
  let lastCandidateLink;
  let loadedReportQuery;
  let comparisonSearch = '';
  let comparisonState = '';
  let poll;
  let request = 0;
  let reportId = '';
  let lastPluginReport;
  let loading;
  let actionActive = false;
  let pendingFeedback;
  let removingCandidate = false;
  let feedbackRead = 0;

  const confirm = $('release-confirm');
  const slider = $('confirm-range');
  function sliderFill() { slider.style.setProperty('--confirm-progress', slider.value + '%'); }
  slider.addEventListener('input', sliderFill);
  slider.addEventListener('change', () => { if (Number(slider.value) === 100) confirm.close('confirmed'); });
  slider.addEventListener('pointercancel', () => { slider.value = '0'; sliderFill(); });
  installBackdropDismiss(confirm, () => confirm.close('cancel'));
  function confirmRelease(title, version, formalEligible = false, showFormal = false) {
    if (confirm.open) return Promise.resolve(false);
    $('confirm-title').textContent = title;
    $('confirm-versions').replaceChildren(element('span', cachedState?.currentRelease.title || '初始上线版本'),
      element('span', '至'), element('strong', version));
    confirm.returnValue = 'cancel';
    slider.value = '0';
    $('confirm-notify').checked = false;
    $('confirm-formal-label').hidden = !showFormal;
    $('confirm-formal').checked = Boolean(showFormal && formalEligible);
    sliderFill();
    return new Promise((resolve) => {
      confirm.addEventListener('close', () => resolve(confirm.returnValue === 'confirmed'), { once: true });
      confirm.showModal();
    });
  }

  async function publish(control, id, name, label, message, formalEligible = false) {
    const showFormal = id !== 'baseline';
    if (!(await confirmRelease(label, name, formalEligible, showFormal))) return;
    await act(control, async () => {
      await api('/api/releases/active', { id, notify: $('confirm-notify').checked, ...(showFormal && { formal: $('confirm-formal').checked }) }, 'PATCH');
      notify(message);
      await load();
    });
  }

  async function act(control, task) {
    if (actionActive) return;
    actionActive = true;
    busy(control, true);
    feedback.replaceChildren();
    try { await task(); }
    catch (error) {
      errorView(feedback, error, { compact: true });
      notify(error.message, 'error');
    }
    finally { actionActive = false; busy(control, false); }
  }

  async function detail(version) {
    if (version.action === 'changed') {
      const show = drawer('对比规则变更');
      try {
        const rows = await api('/api/releases/candidate/' + version.id + '/diff');
        show(target => {
          target.replaceChildren();
          if (version.source?.kind === 'draft') target.append(link('打开来源草稿', '#rules?draft=' + version.source.id, 'button small'));
          if (version.source?.kind === 'build') target.append(link('打开规则解析任务', '#workflow?rule=' + encodeURIComponent(rows[0]?.rule_id ?? ''), 'button small'));
          for (const change of rows) {
          const section = element('section', '', 'release-decision');
          section.append(element('h3', ruleVersionLabel(change.rule_id, change.rule_version)));
          const columns = element('div', '', 'operator-rule-compare');
          for (const [label, title, body] of [['上一版本',change.before_title,change.before], ['待发布版本',change.title,change.after]]) {
            const column = element('div');
            column.append(element('h4', label), element('p', title), element('p', body || '新增规则', 'operator-feedback-note'));
            columns.append(column);
          }
          section.append(columns);
          target.append(section);
          }
          if (!version.source || version.correction) target.append(button('查看纠偏记录', () => feedbackDetail(version), 'button small'));
        });
      } catch (error) { show(target => errorView(target,error,{retry:()=>detail(version)})); }
      return;
    }
    return feedbackDetail(version);
  }
  async function feedbackDetail(version) {
    const show = drawer('纠偏记录');
    try {
      const records = await api(`/api/releases/corrections/${version.id}`);
      show((target) => {
        const fragment = document.createDocumentFragment();
        for (const item of records) {
          const section = element('section', '', 'release-decision');
          section.append(element('h3', item.product), element('span', statusLabel[item.status], 'pill ' + decisionTone[item.status]),
            element('p', [item.rule_title, item.rule_id && ruleVersionLabel(item.rule_id, item.rule_version)].filter(Boolean).join(' · '), 'muted'),
            element('p', item.description), element('p', item.reason));
          if (item.quotations.length) {
            section.append(element('h4', '规则依据'));
            for (const quote of item.quotations) section.append(element('blockquote', quote));
          }
          section.append(element('small', '提出人 · ' + item.author, 'muted'));
          fragment.append(section);
        }
        target.replaceChildren(fragment);
      });
    } catch (error) { show(target => errorView(target, error, { retry: () => feedbackDetail(version) })); }
  }

  function manageCandidate(version, discard = false) {
    const show = drawer(discard ? '废弃待发布版本' : '编辑版本备注');
    show(target => {
      const form = element('form', '', 'form-stack');
      const note = element('textarea');
      note.id = 'candidate-note'; note.maxLength = 1000; note.value = version.note || '';
      const label = element('label', '版本备注'); label.htmlFor = note.id;
      const save = element('button', discard ? '确认废弃' : '保存备注', discard ? 'button danger' : 'button primary');
      save.type = 'submit';
      if (discard) form.append(element('p', '废弃「' + versionTitle(version) + '」？'));
      else form.append(label, note);
      const message = element('p', '', 'response'); message.setAttribute('role','alert');
      form.append(save, message);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (save.disabled) return;
        busy(save,true);
        try {
          await api('/api/releases/candidate/' + version.id, discard ? {} : {note:note.value}, discard ? 'DELETE' : 'PATCH');
          const close = $('close-drawer');
          if (discard) {
            removingCandidate = true;
            const dialog = form.closest('dialog');
            try {
              if (dialog?.open) {
                const closed = new Promise(resolve=>dialog.addEventListener('close',resolve,{once:true}));
                close.click();
                await closed;
              }
              await dissolveFor('candidate',$('candidate-'+version.id));
            } finally { removingCandidate = false; }
          } else close.click();
          notify(discard ? '版本已废弃' : '备注已保存');
          await load();
        } catch (error) { message.textContent = error.message; }
        finally { busy(save,false); }
      });
      target.replaceChildren(form);
    });
  }

  const scopeLabel = (scope) => scope === 'full' ? '全部已标注商品' : '改动规则及其他规则抽检';
  function renderState(state) {
    const current = state.currentRelease;
    const facts = element('dl', '', 'release-live-facts');
    for (const [label, value] of [['生效时间', current.since ? dateTime.format(new Date(current.since)) : '系统初始化时'],
      ['生效规则', `${current.ruleCount} 条`]]) {
      const fact = element('div');
      fact.append(element('dt', label), element('dd', value));
      facts.append(fact);
    }
    $('active-release').replaceChildren(element('strong', current.title), facts);
    const checking = state.job?.state === 'running';
    $('rollback-release').disabled = state.active === 'baseline' || checking;
    $('rollback-previous').disabled = !state.rollback || checking;
    const catalog = state.plugin_catalog ?? [];
    switches.replaceChildren(...catalog.map(({ id, title }) => {
      const input = element('input');
      input.type = 'checkbox';
      input.setAttribute('role', 'switch');
      input.dataset.plugin = id;
      input.checked = state.plugins[id] === true;
      const label = element('label', title);
      label.append(input);
      return label;
    }));
    const job = $('release-job');
    job.replaceChildren();
    if (checking) stateView(job, 'loading', { title: '正在验证规则与商品', compact: true });
    if (state.job?.id && checking) job.append(button('取消验证', event => act(event.currentTarget, async () => {
      await api('/api/releases/cancel',{id:state.job.id}); await load();
    }),'button small'));
    if (['interrupted','cancelled','error'].includes(state.job?.state)) {
      const status={interrupted:'验证已中断',cancelled:'验证已取消',error:'验证未完成'}[state.job.state];
      job.append(element('p',state.job.message || status));
      if (state.job.state === 'interrupted') job.append(button('结束本次检查',event=>act(event.currentTarget,async()=>{
        await api('/api/releases/cancel',{id:state.job.id}); await load();
      }),'button small'));
      if (state.job.mode) job.append(button('继续验证',event => act(event.currentTarget,async()=>{
        await api('/api/releases/resume',{id:state.job.id}); await load();
      }),'button small'));
    } else if (state.job?.state === 'done') job.append(link('查看最近验证结果', reportLink(state.job.id), 'text-link'));
    const candidates = $('candidate-data');
    const cards = element('div', '', 'release-cards');
    const selectedCandidate = new URLSearchParams(location.hash.split('?')[1]).get('candidate');
    for (const version of state.candidates.items) {
      const card = element('article', '', 'release-card');
      card.id = 'candidate-'+version.id;
      const active = version.id === state.active;
      const title = versionTitle(version);
      const needsRecheck = version.check?.mode === 'trial' && !version.check.coverage_checked;
      const canPublish = version.check?.eligible && !needsRecheck;
      card.toggleAttribute('data-active', active);
      card.toggleAttribute('data-selected', version.id === selectedCandidate);
      const head = element('div', '', 'release-card-head');
      head.append(element('h3', title));
      if (active) head.append(element('span', '线上生效', 'pill completed'));
      const actions = element('footer', '', 'actions');
      actions.append(button(version.action === 'changed' ? '查看规则改动' : '纠偏记录', () => detail(version), 'button small'));
      const more = element('details', '', 'candidate-options');
      more.append(element('summary', '更多操作'), button('编辑备注', () => manageCandidate(version), 'button small'));
      if (version.removable) more.append(button('废弃版本', () => manageCandidate(version, true), 'button small'));
      const accuracy = Number.isFinite(version.check?.accuracy) ? ' · 准确率 ' + ratio(version.check.accuracy) : '';
      const status = needsRecheck ? '请重新检查商品结论' : version.check ? (version.check.eligible ? (version.check.mode === 'trial' ? '试审完成，可查看结论核对' : '结论核对通过') : '检查未通过') + accuracy
        : version.action === 'changed' ? '未验证' : '本次纠偏未改动规则';
      if (version.action === 'changed' && !active) {
        const start = button(version.check ? '重新验证' : '发布前验证', event => act(event.currentTarget, async () => {
          const result = await api('/api/releases/verify', { id: version.id, scope: $('regression-scope').value });
          if (result.mode === 'trial') notify('已开始验证规则和关联商品');
          await load();
        }), canPublish ? 'button small' : 'button small primary');
        start.disabled = checking;
        actions.append(start);
      }
      if (canPublish && !active) {
        const label = version.historical ? '回滚到此版本' : '确认上线';
        const activate = button(label, event => publish(event.currentTarget, version.id, title, label,
          version.historical ? '已回滚' : '版本已上线', version.check?.formal_eligible === true), 'button small primary');
        activate.disabled = checking;
        actions.append(activate);
      }
      const summary = element('div', '', 'release-card-status');
      const report = version.check?.id;
      summary.append(report ? link(status, reportLink(report), 'text-link') : element('span', status));
      if (version.created_at) summary.append(element('time', dateTime.format(new Date(version.created_at)), 'release-submitted'));
      const changes = version.changes.map(change => ruleVersionLabel(change.rule_id, change.rule_version));
      if (changes.length) card.append(head, element('p', '改动规则 · ' + changes.join('、'), 'release-change-rules'), summary);
      else card.append(head, summary);
      if (version.note) card.append(element('p', version.note, 'release-note'));
      actions.append(more);
      card.append(actions);
      cards.append(card);
    }
    candidates.setAttribute('aria-busy', 'false');
    if (state.candidates.items.length) candidates.replaceChildren(cards);
    else stateView(candidates, 'empty', { title: '没有符合条件的版本', compact: true });
    pageControls(candidates, state.candidates, load);
  }

  function renderTrial(report) {
    const section = element('section', '', 'section-body integrity-result');
    const rows = report.samples ?? [];
    const label = value => ({pass:'通过',reject:'驳回',ambiguous:'待确认'})[value] ?? '—';
    section.append(element('h3', '商品试审结果'));
    if (report.coverage) {
      const {labeled,trial,mismatch_ids,blocking_ids} = report.coverage;
      if (labeled) section.append(element('p','已核对 '+labeled+' 件有人工结论的商品，其中 '+mismatch_ids.length+' 件结论不符。'));
      if (trial) section.append(element('p','另有 '+trial+' 件没有人工结论，已检查是否能完成审单。'));
      if (report.formal_eligible === false) section.append(element('p','正式发布需要人工结论和保护样本。','muted'));
      if (blocking_ids?.length) section.append(element('p','请先查看结论不符的商品并修正规则。'));
    }
    if (rows.length) {
      const results = element('div');
      results.id='trial-comparison-rows';
      section.append(results);
      clientPage(results,rows,report.id,visible=>table(results, ['商品','规则','当前版本','待发布版本','人工结论','核对结果'], visible.map(row =>
        [row.unit,row.rule,label(row.before),label(row.after),label(row.expected),row.state === 'error' ? '试审未完成' : row.matches_answer === false ? '结论不符' : row.matches_answer === true ? '结论一致' : '试审完成'])));
    }
    section.append(link('返回待发布版本', '#releases?candidate=' + encodeURIComponent(report.version_id)));
    $('comparison-data').replaceChildren(section);
    $('download-comparison').hidden = true;
    $('comparison-plugin-link').hidden = true;
  }

  const materialURL=(base,item,annotation=false)=>base+'/material?'+new URLSearchParams({
    unit:item.audit_unit_id,id:item.material_id,page:item.page_index,...(annotation && {annotation:annotation==='custom'?'custom':'1'}),
  });
  function compareItem(report,row) {
    const show=drawer('商品结论对比');
    return api('/api/releases/report/'+report+'/item?'+new URLSearchParams({unit:row.id})).then(data=>show(target=>{
      const columns=element('div','','comparison-evidence');
      for (const [heading,prediction] of [['当前版本',data.baseline],['待发布版本',data.candidate]]) {
        const section=element('section','','inspection-group');section.append(element('h3',heading));
        if (!prediction) stateView(section,'empty',{title:heading+'暂无这件商品的结论',compact:true});
        else {
          section.append(outcomePill(prediction.label ?? prediction.execution_status),
            definitionList([['规则适用性',({ applicable:'适用',not_applicable:'不适用',unknown:'待确认' })[prediction.applicability]],
              ['产物版本',prediction.artifact_version],['耗时',Number.isFinite(prediction.latency_ms)?Math.round(prediction.latency_ms)+' ms':null]]),
            element('p',readableRuleReferences(prediction.reason,{verdicts:true})));
          for (const proof of prediction.evidence??[]) section.append(imageEvidence(materialURL('/api/releases/report/'+report,
            {...proof,audit_unit_id:row.id}),proof,'第 '+proof.page_index+' 页 · '+proof.fact));
        }
        columns.append(section);
      }
      target.replaceChildren(columns);
    })).catch(error=>show(target=>errorView(target,error)));
  }

  function benchmarkItem(id, unit) {
    const base = '/api/benchmarks/'+id;
    const show = drawer('商品结论与证据');
    return api(base+'/item?'+new URLSearchParams({unit})).then(prediction=>show(target=>{
      if (!prediction) return stateView(target,'empty',{title:'暂无审核结论'});
      target.replaceChildren(outcomePill(prediction.label ?? prediction.execution_status),element('p',readableRuleReferences(prediction.reason,{verdicts:true})));
      for (const proof of prediction.evidence ?? []) target.append(imageEvidence(
        materialURL(base,{...proof,audit_unit_id:unit}),proof,'第 '+proof.page_index+' 页 · '+proof.fact),
        element('blockquote',proof.rule_quote));
    })).catch(error=>show(target=>errorView(target,error)));
  }

  function renderComparison(report) {
    const data = $('comparison-data');
    const compare = report.comparison;
    const strip = element('div', '', 'comparison-strip');
    for (const [code, name] of Object.entries(changeLabels)) {
      if (code === 'changed' && !compare.counts.changed) continue;
      const metric = element('div');
      metric.append(element('span', name), element('strong', String(compare.counts[code] ?? 0)));
      strip.append(metric);
    }
    const meta = element('div', '', 'comparison-meta');
    if (report.samples) {
      meta.append(element('span', scopeLabel(report.scope)),
        element('span', `改动规则样本 ${report.samples.repair} 件`),
        element('span', `防改坏抽检 ${report.samples.protected} 件`),
        element('strong', compare.gate?.promotion_eligible ? (compare.formal_eligible === false ? '审核验证通过' : '发布验证通过') : '发布前验证未通过'));
    } else meta.append(element('span', `本次比较 ${compare.baseline.all} 件已标注商品`));
    const counts = element('div', '', 'comparison-metrics');
    table(counts, ['指标', '当前版本', '待发布版本'], [
      ['A 准确率', percent(compare.baseline.accuracy), percent(compare.candidate.accuracy)],
      ['U 正确覆盖', percent(compare.baseline.correct_decisive_coverage), percent(compare.candidate.correct_decisive_coverage)],
      ['Q 结论质量', percent(compare.baseline.quality), percent(compare.candidate.quality)],
      ['M 机审率', percent(compare.baseline.machine_review_rate), percent(compare.candidate.machine_review_rate)],
      ...[['执行错误', 'error'], ['格式异常', 'invalid'], ['漏判', 'missing'], ['清单外结果', 'extraneous']].map(([label, key]) =>
        [label, String(compare.baseline[key]), String(compare.candidate[key])]),
    ]);
    if (reportId !== report.id || !$('comparison-results')) {
      const changes = element('section', '', 'section-body comparison-results-region');
      const filters = element('div', '', 'filters');
      const search = element('input');
      search.type = 'search';
      search.placeholder = '查找商品或规则';
      search.setAttribute('aria-label','查找对比商品');
      search.value = comparisonSearch;
      const state = element('select');
      state.setAttribute('aria-label','商品对比结果');
      state.append(new Option('全部结果', ''), ...Object.entries(changeLabels).map(([value, label]) => new Option(label, value)));
      state.value = comparisonState;
      search.addEventListener('input', () => { comparisonSearch = search.value; queueLoad(); });
      state.addEventListener('change', () => { comparisonState = state.value; void load(); });
      filters.append(element('h3', '商品结果对比'), search, state);
      const results = element('div');
      results.id = 'comparison-results';
      changes.append(filters, results);
      data.replaceChildren(strip, meta, counts, ...(compare.families?.length ? [familyMetrics(compare.families,table,true)] : []), changes);
    }
    const results = $('comparison-results');
    table(results, ['商品', '规则', '变化', '当前版本', '待发布版本'], report.results.items.map((row, index) =>
      [button(row.product_label || '商品 ' + ((report.results.page - 1) * report.results.pageSize + index + 1),
        ()=>compareItem(report.id,row),'text-link'), row.rule_id,
        changeLabels[row.change], outcomePill(row.baseline), outcomePill(row.candidate)]), { title: '没有匹配的商品' });
    pageControls(results, report.results, load);
    data.setAttribute('aria-busy', 'false');
    const download = $('download-comparison');
    download.href = apiPath(`/api/releases/report/${report.id}?download=1`);
    download.hidden = false;
    const indicators = $('comparison-plugin-link');
    indicators.hidden = !report.plugins?.length;
    if (!indicators.hidden) indicators.href = '#releases?tab=plugins&report=' + encodeURIComponent(report.id);
  }

  function renderPluginReport(target, report, base) {
    if (!report.plugins.length) {
      stateView(target, 'empty', { title: '该次检查没有生成评估指标', detail: '完成一次评估后即可查看结果。' });
      return;
    }
    const reports = report.plugins.map(entry => {
      const section = element('section', '', 'plugin-report');
      const body = entry.report;
      const heading = element('header', '', 'plugin-report-heading');
      const title = cachedState?.plugin_catalog?.find(plugin => plugin.id === entry.id)?.title || pluginLabels[entry.id] || entry.id;
      heading.append(element('h3', title),
        element('span', !entry.enabled ? '本次关闭' : body?.errors?.length ? '评估失败' : '评估完成',
          'pill ' + (!entry.enabled ? 'history' : body?.errors?.length ? 'warn' : 'completed')));
      section.append(heading);
      if (!entry.enabled || !body) return section;
      if (body.errors?.length) section.append(recoveryNotice('plugin', {
        subject: title, errors: body.errors.map(error => ({ ...error, message: error.message || issueText(error.code) })),
        retry: async () => {
          entry.report = await api(base+'/retry-plugin',{plugin:entry.id});
          if (section.isConnected) renderPluginReport(target,report,base);
        },
      }));
      const metrics = body.metrics ?? {};
      const featured = entry.id === 'quality'
        ? [['结论质量得分', ratio(metrics.quality)], ['审单准确率', ratio(metrics.accuracy)], ['可自动判定比例', ratio(metrics.machine_review_rate)]]
        : [['证据支持率', ratio(metrics.grounded_rate)], ['证据坐标覆盖率', ratio(metrics.claims ? metrics.boxed_claims / metrics.claims : null)],
          ['已核验的证据', metricNumber(metrics.judged)]];
      if (Object.keys(metrics).length) {
        const cards = element('dl', '', 'plugin-metric-cards');
        for (const [label, value] of featured) {
          const card = element('div');
          card.append(element('dt', label), element('dd', value));
          cards.append(card);
        }
        section.append(cards);
        const details = element('details', '', 'plugin-breakdown');
        details.setAttribute('data-optional-detail','');
        details.append(element('summary', '查看全部指标'));
        const list = element('dl', '', 'plugin-metric-list');
        for (const [key, label] of Object.entries(pluginMetricLabels)) {
          if (!Object.hasOwn(metrics, key)) continue;
          const row = element('div');
          row.append(element('dt', label), element('dd', ratioMetrics.has(key) ? ratio(metrics[key]) : metricNumber(metrics[key])));
          list.append(row);
        }
        details.append(list);
        section.append(details);
      }
      const rows = [...(body.diagnostics ?? []), ...(body.errors ?? [])];
      for (const [id, issues] of Object.entries(metrics.issues ?? {})) rows.push({ audit_unit_id: id, issues });
      if (entry.id === 'quality' && Array.isArray(metrics.correct_ids)) {
        const correct = new Set(metrics.correct_ids);
        for (const [id, status] of Object.entries(metrics.outcomes ?? {})) {
          if (!correct.has(id) && !Object.hasOwn(metrics.issues ?? {}, id)) rows.push({
            audit_unit_id: id, reason: ['error', 'missing'].includes(status) ? outcomes[status][0] : '判定或规则适用情况与标注不一致',
          });
        }
      }
      if (rows.length) {
        const details = element('details', '', 'plugin-breakdown');
        details.append(element('summary', `查看 ${rows.length} 条核验明细`));
        const list = element('div','','inspection-table');
        list.id = 'plugin-'+entry.id+'-rows';
        const select = element('select');
        select.setAttribute('aria-label','筛选证据判定');
        select.append(new Option('全部证据',''),new Option('证据不足','unsupported'),new Option('未能核验','unverified'));
        const filtered = () => rows.filter(item => !select.value || (select.value === 'unsupported' ? item.grounded === false : item.grounded === undefined));
        const draw = () => clientPage(list, filtered(), [base,entry.id,select.value], visible => table(list, ['商品 / 规则', '位置', '核验结果'], visible.map(item => {
          const product = report.products[item.audit_unit_id];
          const location = element('div');
          if (item.page_index != null) location.append(element('span', `第 ${item.page_index} 页`));
          if (item.material_id && item.audit_unit_id && item.page_index != null) {
            const inspect=button('查看原页',()=>{
              const body=element('div','','inspection-proof');
              body.append(definitionList([['证据原文',item.fact],['判定',item.grounded===undefined?null:item.grounded?'证据支持':'证据不足'],
                ['判定依据',item.reason],['原图坐标',item.bbox?.join('、')]]),imageEvidence(materialURL(base,item),item));
              openEvidenceViewer(body,'证据核验');
            },'text-link');
            location.append(' ',inspect);
          }
          const message = item.code ? [issueText(item.code)] : (item.issues ?? []).map(issueText);
          if (item.reason) message.push(item.reason);
          if (typeof item.grounded === 'boolean') message.unshift(item.grounded ? '证据支持' : '证据不足');
          return [[product?.name, product?.rule].filter(Boolean).join(' · ') || item.audit_unit_id || '本次评估',
            location.childElementCount ? location : '—', [...new Set(message)].join(' · ') || '核验未完成'];
        }),{title:'当前筛选下没有证据'}));
        if (rows.some(item=>typeof item.grounded==='boolean')) {
          select.addEventListener('change',draw);
          const controls=element('div','','inspection-toolbar');
          controls.append(select);details.append(controls);
        }
        details.append(list);
        section.append(details);
        draw();
      }
      return section;
    });
    target.replaceChildren(...reports);
  }

  let benchmarkRequest=0;
  let annotationPoll;
  const benchmarkControl=$('benchmark-run');
  async function loadBenchmark(benchmarkId) {
    const data=$('benchmark-summary');
    const ticket=++benchmarkRequest;
    clearTimeout(annotationPoll);
    if (!benchmarkId) { stateView(data,'empty',{title:'暂无可读取的评估批次'});return; }
    stateView(data,'loading',{compact:true});
    try {
      const report=await api('/api/benchmarks/'+benchmarkId);
      if (ticket!==benchmarkRequest || activeView()!=='benchmarks') return;
      const metrics=report.quality;
      const cards=definitionList([['已判对商品',metrics.correct+' / '+metrics.all],['A 准确率',percent(metrics.accuracy)],
        ['U 正确覆盖',percent(metrics.correct_decisive_coverage)],['Q 结论质量',percent(metrics.quality)],
        ['M 机审率',percent(metrics.machine_review_rate)],['证据支持率',percent(report.evidence?.grounded_rate)],
        ['标注得分',report.annotation ? report.annotation.score7+' / 7' : null]]);
      const top=element('div','','section-body inspection-group');
      const actions=element('div','','actions');
      const evidenceLink=element('a','查看插件评估','button small');
      evidenceLink.href='#releases?tab=plugins&benchmark='+encodeURIComponent(benchmarkId);
      actions.append(evidenceLink);
      const decisions = element('section','','section-body inspection-group');
      const resultRows = element('div','','inspection-table');
      resultRows.id = 'benchmark-result-rows';
      decisions.append(element('h3','逐件审核结果'),resultRows);
      clientPage(resultRows,report.predictions ?? [],benchmarkId,visible=>table(resultRows,['商品编号','规则','审核结论','证据'],visible.map(item=>[
        item.audit_unit_id,ruleVersionLabel(item.rule_id,item.rule_version),outcomePill(item.label ?? item.execution_status),
        button('查看结论与证据',()=>benchmarkItem(benchmarkId,item.audit_unit_id),'text-link'),
      ]),{title:'暂无审核结果'}));
      const section=element('section','','section-body inspection-group');
      const head=element('div','','inspection-toolbar');
      const start=button(report.annotationRunning?'正在提取标注':'重新提取标注',async event=>{
        await act(event.currentTarget,async()=>{
          await api('/api/benchmarks/'+benchmarkId+'/annotations',{},'POST');
          notify('已启动标注提取');await loadBenchmark(benchmarkId);
        });
      },'button small');
      start.disabled=report.annotationRunning;
      head.append(element('h3','标注提取'),start);
      const list=element('div','','inspection-table');
      list.id='benchmark-annotation-rows';
      section.append(head,list);
      clientPage(list,report.annotations,benchmarkId,visible=>table(list,['标注项目','页码','提取内容','读取状态','审单结论','原图'],visible.map(item=>[
        item.annotation_id,item.page_index,item.value ?? '—',
        {value:'已提取',unreadable:'无法读清',invalid_value:'内容不合规'}[item.status] ?? item.status,
        outcomePill(item.label),button('查看标注区域',()=>openEvidenceViewer(
          imageEvidence(materialURL('/api/benchmarks/'+benchmarkId,item,true),item,item.value ?? '遮挡或不可读范围'),'标注原图'),'text-link'),
      ]),{title:'暂无标注结果'}));
      const targets=element('input');
      targets.type='file';
      targets.accept='.jsonl,application/x-ndjson';
      targets.setAttribute('aria-label','自定义标注目标');
      const custom=button('提取自定义目标',async event=>{
        await act(event.currentTarget,async()=>{
          const file=targets.files[0];
          if (!file) { targets.click();return; }
          if (file.size>500*1024) throw new Error('标注目标文件最多 500 KiB。');
          await api('/api/benchmarks/'+benchmarkId+'/annotations',{targets:await file.text()},'POST');
          notify('正在从当前验证材料提取标注');await loadBenchmark(benchmarkId);
        });
      },'button small');
      custom.disabled=report.annotationRunning;
      const upload=element('div','','inspection-toolbar');
      const targetLabel=element('label','当前验证材料的目标 JSONL');
      targetLabel.append(targets);
      upload.append(targetLabel,custom);
      section.append(upload);
      if (report.customAnnotation) {
        const result=report.customAnnotation;
        const results=element('div','','inspection-table');
        results.id='benchmark-custom-rows';
        section.append(element('h4',`自定义标注 · ${result.rows.length} / ${result.count}`),results);
        clientPage(results,result.rows,benchmarkId,visible=>table(results,['目标','页码','提取内容','原图'],visible.map(item=>[
          item.annotation_id,item.page_index,item.value ?? '无法读清',button('查看标注区域',()=>openEvidenceViewer(
            imageEvidence(materialURL('/api/benchmarks/'+benchmarkId,item,'custom'),item,item.value ?? '遮挡或不可读范围'),'自定义标注原图'),'text-link'),
        ]),{title:'本轮没有成功提取的标注'}));
        if (result.errors.length) {
          const failures=element('ul');
          for (const failure of result.errors) failures.append(element('li',failure.annotation_id+'：'+(failure.message ?? '提取失败')));
          section.append(failures);
        }
      }
      top.append(cards,actions);
      if (report.evidenceStatus === 'error') top.append(element('p', `证据评估失败（${report.evidenceErrors} 项异常）`, 'muted'));
      if (report.evidenceStatus === 'missing') top.append(element('p', '本轮尚无证据评估结果。', 'muted'));
      data.replaceChildren(top,familyMetrics(report.families,table),decisions,section);
      data.setAttribute('aria-busy','false');
      if (report.annotationRunning) annotationPoll=setTimeout(()=>loadBenchmark(benchmarkId),2000);
    } catch(error) { if(ticket===benchmarkRequest)errorView(data,error,{retry:()=>loadBenchmark(benchmarkId)}); }
  }
  async function benchmarkPicker(requested) {
    const runs=await api('/api/benchmarks');
    const selected=runs.find(row=>row.id===requested)??runs.find(row=>!row.annotationErrors)??runs[0];
    benchmarkControl.replaceChildren(...runs.map(row=>new Option(dateTime.format(new Date(row.at))+' · '+row.id.replace('public-benchmark-','')+
      (row.annotationErrors ? ' · 标注有异常' : '') + (row.evidenceStatus === 'error' ? ' · 证据评估失败' : ''),row.id)));
    if (selected) benchmarkControl.value=selected.id;
    await loadBenchmark(selected?.id);
  }
  benchmarkControl.addEventListener('change',()=>{
    history.replaceState(history.state,'','#releases?tab=benchmarks&benchmark='+encodeURIComponent(benchmarkControl.value));
    void loadBenchmark(benchmarkControl.value);
  });

  async function loadReport(id, tabsName, ticket) {
    const benchmarkId=new URLSearchParams(location.hash.split('?')[1]).get('benchmark');
    if (tabsName==='benchmarks') {
      try { await benchmarkPicker(benchmarkId); }
      catch(error){ if(ticket===request)errorView($('benchmark-summary'),error); }
      return;
    }
    clearTimeout(annotationPoll);
    const comparison = $('comparison-data');
    const plugins = $('plugin-results');
    if (tabsName === 'compare') {
      if (!id) { $('download-comparison').hidden = true; $('comparison-plugin-link').hidden = true; stateView(comparison, 'empty', { title: '暂无对比报告' }); return; }
      if (reportId !== id) { comparisonSearch = ''; comparisonState = ''; }
      const query = pageQuery('comparison-results', { id, q: comparisonSearch.trim(), state: comparisonState }).toString();
      if (reportId === id && loadedReportQuery === query && ($('comparison-results') || comparison.querySelector('.integrity-result'))) return;
      if (reportId !== id) stateView(comparison, 'loading', { compact: true });
      const results = $('comparison-results');
      results?.setAttribute('aria-busy', 'true');
      const finish = beginPageLoad(results);
      let changed = false;
      try {
        const report = await api(`/api/releases/report/${id}?${query}`);
        if (ticket !== request) return;
        if (['rule_integrity','rule_validation'].includes(report.source)) renderTrial(report);
        else renderComparison(report);
        reportId = id;
        loadedReportQuery = query;
        changed = true;
      } catch (error) {
        if (ticket === request) {
          errorView(results ?? comparison, error, { retry: load });
          changed = true;
        }
      } finally {
        finish?.(changed);
        if (ticket === request) results?.setAttribute('aria-busy', 'false');
      }
    } else if (tabsName === 'plugins') {
      if (!id && !benchmarkId) { stateView(plugins, 'empty', { title: '暂无插件报告' }); return; }
      const base=benchmarkId ? '/api/benchmarks/'+benchmarkId : '/api/releases/report/'+id;
      if (lastPluginReport === base) return;
      stateView(plugins, 'loading', { compact: true });
      try {
        const report = await api(benchmarkId ? base+'/plugins' : base+'?view=plugins');
        if (ticket !== request) return;
        plugins.setAttribute('aria-busy', 'false');
        renderPluginReport(plugins, report, base);
        lastPluginReport = base;
      } catch (error) { if (ticket === request) errorView(plugins, error, { retry: load }); }
    }
  }

  async function load(refreshing = false) {
    if (removingCandidate) return;
    clearTimeout(poll);
    clearTimeout(loading);
    const ticket = ++request;
    const tab = tabs.includes(activeView()) ? activeView() : 'versions';
    for (const button of document.querySelectorAll('[data-release-tab]')) button.setAttribute('aria-pressed', String(button.dataset.releaseTab === tab));
    for (const name of tabs) $(`release-${name}`).hidden = name !== tab;
    if (!cachedState) loading = setTimeout(() => stateView($('active-release'), 'loading', { compact: true }), 120);
    const candidates = $('candidate-data');
    if (tab==='versions') void refreshDataset();
    candidates.setAttribute('aria-busy', 'true');
    const finish = tab === 'versions' && !refreshing ? beginPageLoad(candidates) : undefined;
    let changed = false;
    try {
      const params = new URLSearchParams(location.hash.split('?')[1]);
      const candidate = params.get('candidate') || '';
      const query = pageQuery('candidate-data', { key: candidate, q: $('candidate-filter').value.trim(), state: $('candidate-state').value });
      if (candidate && candidate !== lastCandidateLink) query.set('candidate', candidate);
      const state = await api('/api/releases?' + query);
      if (ticket !== request || removingCandidate || !isVisible()) return;
      lastCandidateLink = candidate;
      $('active-release').setAttribute('aria-busy', 'false');
      if (JSON.stringify(cachedState) !== JSON.stringify(state)) {
        renderState(state);
        changed = true;
      }
      finish?.(changed);
      cachedState = state;
      const requested = new URLSearchParams(location.hash.split('?')[1]).get('report');
      await loadReport(tab === 'plugins' ? requested ?? state.recentPluginReport : requested ?? state.last_comparison, tab, ticket);
      if (state.job?.state === 'running') poll = setTimeout(() => { if (isVisible()) void load(true); }, 1400);
    } catch (error) { if (ticket === request) errorView(feedback, error, { retry: load, compact: true }); }
    finally {
      finish?.(changed);
      if (ticket === request) {
        clearTimeout(loading);
        candidates.setAttribute('aria-busy', 'false');
      }
    }
  }

  let filterTimer;
  function queueLoad() { clearTimeout(filterTimer); filterTimer = setTimeout(load, 160); }
  $('candidate-filter').addEventListener('input', queueLoad);
  $('candidate-state').addEventListener('change', () => {
    if (new URLSearchParams(location.hash.split('?')[1]).has('state')) {
      const params = new URLSearchParams(location.hash.split('?')[1]);
      params.delete('state');
      history.replaceState(history.state, '', '#releases?' + params);
    }
    void load();
  });
  function routeLoad() {
    const params = new URLSearchParams(location.hash.split('?')[1]);
    $('candidate-state').value = params.get('state') || '';
    if (params.has('candidate') && params.get('candidate') !== lastCandidateLink) $('candidate-filter').value = '';
    return load();
  }
  const tabButtons = [...document.querySelectorAll('[data-release-tab]')];
  for (const item of tabButtons) item.addEventListener('click', () => {
    for (const tab of tabButtons) tab.setAttribute('aria-pressed',String(tab===item));
    feedback.replaceChildren();
    location.hash = 'releases?tab=' + item.dataset.releaseTab;
  });
  const importSet = $('validation-set-form');
  $('toggle-validation-set').addEventListener('click', event => {
    importSet.hidden = !importSet.hidden;
    event.currentTarget.setAttribute('aria-expanded', String(!importSet.hidden));
  });
  importSet.addEventListener('submit', event => {
    event.preventDefault();
    void act(event.submitter,async () => {
      const tasksFile=importSet.elements.inputs.files[0];
      const labelsFile=importSet.elements.labels.files[0];
      const assetsFiles=[...importSet.elements.assets.files];
      const archive=importSet.elements.archive.files[0];
      const inputs=await tasksFile.text();
      const encode=async file=>{
        const bytes=new Uint8Array(await file.arrayBuffer());
        let raw='';
        for (let part=0;part<bytes.length;part+=8192) raw+=String.fromCharCode(...bytes.subarray(part,part+8192));
        return btoa(raw);
      };
      if (archive) {
        if (archive.size>44*1024*1024) throw new Error('ZIP 材料包最多 44 MiB。');
        const result=await api('/api/releases/validation-set',{inputs,zip:await encode(archive),...(labelsFile && {labels:await labelsFile.text()})});
        notify('已保存 '+result.tasks+' 件验证商品');
        importSet.reset();importSet.hidden=true;
        $('toggle-validation-set').setAttribute('aria-expanded','false');
        await refreshDataset();
        return;
      }
      const names=new Set(inputs.split(/\r?\n/).filter(line=>line.trim()).flatMap(line=>(JSON.parse(line).materials ?? []).map(row=>row.relative_path)));
      const selected=new Map();
      for (const file of assetsFiles) {
        const raw=file.webkitRelativePath || file.name;
        const rel=raw.split('/').slice(1).join('/');
        const name=[raw,rel].find(path=>names.has(path));
        if (name) selected.set(name,file);
      }
      if (selected.size!==names.size) throw new Error('所选目录缺少 '+(names.size-selected.size)+' 份验证材料。');
      if ([...selected.values()].reduce((sum,file)=>sum+file.size,0)>44*1024*1024) throw new Error('每批验证材料最多 44 MiB。');
      const assets=await Promise.all([...selected].map(async ([path,file])=>({path,data:await encode(file)})));
      const result=await api('/api/releases/validation-set',{inputs,assets,...(labelsFile && {labels:await labelsFile.text()})});
      notify('已保存 '+result.tasks+' 件验证商品');
      await refreshDataset();
      importSet.reset();
      importSet.hidden=true;
      $('toggle-validation-set').setAttribute('aria-expanded','false');
    });
  });
  const datasetChoice=$('validation-source');
  let changingDataset=false;
  async function refreshDataset() {
    if (changingDataset) return;
    try {
      const status=await api('/api/releases/validation-set');
      datasetChoice.options[1].disabled=!status.uploaded;
      datasetChoice.value=status.current;
      $('validation-description').textContent=status.task_count+' 件商品 · '+(status.has_labels?'含验证标注':'未添加验证标注');
    }catch(error){$('validation-description').textContent=error.message;}
  }
  datasetChoice.addEventListener('change',async()=>{
    changingDataset=true;
    datasetChoice.disabled=true;
    try{await api('/api/releases/validation-set',{source:datasetChoice.value},'PATCH');}
    catch(error){notify(error.message,'error');}
    finally{changingDataset=false;datasetChoice.disabled=false;void refreshDataset();}
  });
  $('choose-validation-labels').addEventListener('click', () => $('validation-labels').click());
  $('validation-labels').addEventListener('change', async event => {
    const [file] = event.target.files;
    event.target.value = '';
    if (!file) return;
    await act($('choose-validation-labels'), async () => {
      if (file.size > 3 * 1024 * 1024) throw new Error('验证标注文件最多 3 MB。');
      const result = await api('/api/releases/validation-set', { labels: await file.text() });
      notify('已导入 ' + result.count + ' 条验证标注');
      await refreshDataset();
    });
  });
  const draft = $('feedback-draft');
  const filesPanel = $('correction-files');
  const toggleFiles = $('toggle-feedback-files');
  toggleFiles.addEventListener('click', () => {
    filesPanel.hidden = !filesPanel.hidden;
    toggleFiles.setAttribute('aria-expanded', String(!filesPanel.hidden));
  });
  function showDraft(next) {
    pendingFeedback = next;
    draft.hidden = !next;
    draft.replaceChildren();
    if (!next) return;
    const card = element('div', '', 'feedback-card');
    const info = element('div', '', 'feedback-card-title');
    info.append(element('strong', next.name), element('span', `${next.payload.items.length} 条反馈`));
    const remove = async () => {
      if (actionActive || pendingFeedback !== next || card.inert) return;
      await dissolveFor('candidate',card);
      if (pendingFeedback===next) showDraft(undefined);
      notify('已清除预览', 'info', () => { if (!pendingFeedback) showDraft(next); });
      $('upload-feedback').focus();
    };
    const controls = element('div', '', 'actions');
    controls.append(button('移除', remove, 'button small'), button('生成修订版本', (event) => void finishFeedback(event.currentTarget, next), 'button small primary'));
    card.append(info, controls);
    const preview = element('details', '', 'feedback-preview');
    preview.append(element('summary', '查看内容'));
    const list = element('ul');
    list.append(...next.payload.items.map((item) => element('li', item?.teacher_proposal || '未填写反馈内容')));
    preview.append(list);
    draft.append(card, preview);
    installSwipeDismiss(card, remove);
  }
  function correctionComplete(version) {
    const changed = version.action === 'changed';
    const status = $('correction-status');
    status.hidden = false;
    status.replaceChildren(element('span', changed ? '修订已提交到待发布列表。' : '已核对纠偏说明，规则正文和核验要求保持原状。'),
      button('查看纠偏记录', () => feedbackDetail(version), 'text-link'));
    if (changed) {
      $('candidate-state').value = '';
      $('candidate-filter').value = '';
      location.hash = '#releases?candidate=' + encodeURIComponent(version.id);
    }
    return load();
  }

  async function finishFeedback(control, next) {
    await act(control, async () => {
      const created = await api('/api/releases/corrections', { feedback: next.payload });
      if (pendingFeedback === next) showDraft(undefined);
      await correctionComplete(created);
    });
  }
  const showFileError = (error) => errorView(feedback, error, { compact: true });
  async function stageFile(files) {
    if (actionActive) return;
    const ticket = ++feedbackRead;
    try {
      if (files.length !== 1) throw new Error('请选择一份纠偏文件。');
      const file = files[0];
      if (file.size > 96 * 1024) throw new Error('纠偏文件须小于 96 KB。');
      let payload;
      try { payload = JSON.parse(await file.text()); } catch { throw new Error('纠偏文件格式有误，请使用下载的模板。'); }
      if (!Array.isArray(payload?.items) || !payload.items.length) throw new Error('纠偏文件中至少需要一条说明。');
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
      if (!units.length) throw new Error('没有可选的商品样本。');
      if (!isVisible()) return;
      const current = unit.value;
      unit.replaceChildren(...units.map(item => new Option(taskName(item) + ' · ' + ruleVersionLabel(item.rule_id, item.rule_version), item.audit_unit_id)));
      if (units.some((item) => item.audit_unit_id === current)) unit.value = current;
      $('feedback-source').value ||= $('employee-menu-name').textContent;
      feedbackForm.hidden = false;
      compose.setAttribute('aria-expanded', 'true');
      unit.focus();
    } catch (error) { showFileError(error); }
    finally { busy(compose, false); }
  });
  feedbackForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (actionActive) return;
    void act($('stage-feedback'), async () => {
      const version = await api('/api/releases/corrections', { unit: unit.value,
        author: $('feedback-source').value, description: $('feedback-proposal').value });
      feedbackForm.reset();
      closeForm();
      await correctionComplete(version);
    });
  });
  $('compare-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void act($('compare-submit'), async () => {
      const files = [$('baseline-file').files[0], $('prediction-file').files[0]];
      if (files.some((file) => file.size > 750 * 1024)) throw new Error('每份结果文件最多 750 KB');
      const [baseline, candidate] = await Promise.all(files.map((file) => file.text()));
      const result = await api('/api/releases/compare', { baseline, candidate });
      location.hash = reportLink(result.id);
    });
  });
  $('rollback-release').addEventListener('click', event =>
    publish(event.currentTarget, 'baseline', '初始上线版本', '回滚到初始版本', '已回滚到初始版本'));
  $('rollback-previous').addEventListener('click', event => {
    const previous = cachedState?.rollback;
    if (previous) return publish(event.currentTarget, previous.id, previous.title, '回滚到上一版本', '已回滚到上一版本');
  });
  switches.addEventListener('change', async ({ target: control }) => {
    if (!control.matches('[data-plugin]')) return;
    if (actionActive) { if (cachedState) control.checked = cachedState.plugins[control.dataset.plugin]; return; }
    for (const toggle of controls()) toggle.disabled = true;
    await act(control, async () => {
      await api('/api/releases/plugins', { id: control.dataset.plugin, enabled: control.checked }, 'PATCH');
      await load();
    });
    for (const toggle of controls()) {
      toggle.disabled = false;
      if (cachedState) toggle.checked = cachedState.plugins[toggle.dataset.plugin];
    }
  });
  return routeLoad;
}
import { clientPage } from './pagination.js';
