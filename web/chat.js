import { icon } from './icons.js';
import { api, apiPath, element, readableRuleReferences, refreshSession, ruleVersionLabel } from './states.js';
import { annotateImage, conversationCard, proofSource } from './chat-cards.js';
import { paintReply } from './chat-markdown.js';
import { followChat } from './chat-stream.js';
import { dissolveFor } from './dissolve.js';
import { animateDamped, auditActivity, dismissDialog, installBackdropDismiss, motionReduced, updateMetricValue } from './motion.js';

const $ = (id) => document.getElementById(id);
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' });
const toolNames = new Map(Object.entries({
  update_audit_task: '核对当前要求', inspect_audit_draft: '查看审核草稿', commit_audit: '正式提交审核',
  read_context_page: '回看已读资料',
  find_audit_rules: '查询合规规则', audit_uploaded_product: '审核上传商品', read_audit_records: '查看审单记录',
  recheck_supplier_receipt: '用新图重新审单', read_supplier_case: '查看补拍记录', open_supplier_case: '生成中英补拍话术',
  register_supplier_receipt: '关联供应商新图', review_supplier_receipt: '记录补拍核验结果',
  list_supplier_cases: '查看我的补证单', create_audit_batch: '发起批量审单', read_audit_batch: '查看批次进度',
  manage_audit_batch: '取消或重试批次', cancel_audit_run: '取消正在运行的审单', save_catalog_product: '保存到商品清单',
  find_audit_units: '查找待审商品', read_audit_rule: '读取指定规则', run_product_audit: '执行商品审核', read_chat_attachment: '读取会话附件',
  mark_supplier_case_sent: '标记补拍已发出', cancel_supplier_case: '取消补拍',
  submit_rule_feedback: '提交规则反馈', list_my_rule_feedback: '查看我的规则反馈',
  retry_audit_run: '重试中断审单', get_my_workbench_summary: '查看今日待办',
  import_catalog_products: '导入商品清单',
  analyze_rule_text: '深度分析规则条款', list_all_supplier_cases: '查询全员补拍记录',
  operator_recheck_supplier_case: '发起回件重审', operator_review_supplier_case: '运营复核补拍回件',
  operator_remind_supplier_case: '发送补证督办提醒', search_audit_runs: '检索全员审单台账',
  read_audit_run: '查看审单记录详情', operator_submit_manual_review: '提交运营人工终审',
  list_rule_feedback: '查询员工规则反馈', operator_handle_rule_feedback: '处理员工规则反馈',
  list_releases: '查看规则版本与发布状态', operator_propose_rule_correction: '发起规则纠偏候选',
  supplier_progress: '更新补拍进度', OCR: '识别原件文字',
}));
const toolName = tool => toolNames.get(tool) ?? '处理材料';
const eventNames = new Map(Object.entries({ model_start: '开始分析', model_end: '分析完成', tool_start: '开始处理', tool_end: '处理完成',
  approval_wait: '等待授权', approval_decision: '审批决定', finish: '回复完成', failure: '运行中断',
  task_update:'更新核验要求', audit_draft:'生成审核草稿', user_update:'收到补充要求', rule_lookup:'查阅规则', rule_selection:'选用条款',
  audit_progress: '审核进度', audit_result: '审核结论', supplier_case: '关联补拍记录', audit_batch: '批量审单', catalog_product: '保存商品',
  manual_review: '人工终审', rule_correction: '规则纠偏', workbench_summary: '员工待办', rule_feedback: '规则反馈', catalog_import: '商品导入' }));
const labels = new Map([['pass','通过'],['reject','驳回'],['ambiguous','待确认']]);
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/bmp']);
const fileUrl = (id) => apiPath('/api/chat/files/' + encodeURIComponent(id));
const fileKind = (name) => (name.includes('.') ? name.split('.').at(-1).toUpperCase().slice(0, 8) : '文件');
const fileSize = (bytes) => bytes < 1024 ? bytes + ' B' : bytes < 1048576
  ? Math.round(bytes / 1024) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';
const stamp = (value, formatter = time) => value ? formatter.format(new Date(value)) : '';
const elapsed = (start, finish = Date.now()) => {
  const seconds = Math.max(0, Math.floor((new Date(finish) - new Date(start)) / 1000));
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
};
const button = (label, run, name = 'chat-action') => {
  const item = element('button', label, name);
  item.type = 'button';
  item.addEventListener('click', run);
  return item;
};
const deliveryNames = new Map([
  ['registered', '已登记'], ['partial', '部分已登记'], ['unregistered', '尚未登记'],
  ['draft_saved', '草稿已保存'], ['needs_excerpt', '待核对原文'], ['needs_input', '待补充资料'],
  ['pending_update', '草稿待更新'], ['needs_review', '草稿待复核'], ['needs_commit', '草稿待登记']
]);

export function deliveryLabel(steps) {
  const end = steps.findLast(step => step.kind === 'task_ended');
  if (!end?.detail) return '';
  try {
    const { delivery_state, delivery = [], refused = [] } = JSON.parse(end.detail);
    if (delivery_state === 'registered' || delivery_state === 'partial') return deliveryNames.get(delivery_state);
    if (refused.length && delivery_state !== 'draft_saved') return '已跳过授权操作';
    const pending = delivery.find(item => !['answered', 'excerpt', 'draft_saved', 'registered'].includes(item.status));
    return deliveryNames.get(pending?.status) || deliveryNames.get(delivery_state) || '';
  } catch { return ''; }
}

export function installChat({ preferences, getTemplate, onReply, isOperator = () => false }) {
  const layout = $('view-chat');
  const prompt = $('chat-prompt');
  const composer = $('chat-compose');
  const mode = $('chat-mode');
  const model = $('chat-model');
  const modelDefaults = new Map();
  const modelAvailable = value => [...model.options].some(option=>option.value===value && !option.disabled);
  const modelValue = value => modelDefaults.get(value) ?? value;

  function setConversationModel(value) {
    if (model.disabled) return;
    const id = modelValue(value);
    if (![...model.options].some(option=>option.value===id)) {
      const unavailable = new Option('该模型已不可用，请重新选择',id);
      unavailable.disabled = true;
      unavailable.dataset.unavailable = '';
      model.append(unavailable);
    }
    model.value = id;
  }

  function renderModels(choices, defaults, configured) {
    const current = model.value;
    const providers = new Map();
    const items = configured ? (choices.length ? choices : defaults) : [];
    modelDefaults.clear();
    for (const preferred of defaults) {
      const existing = items.find(item=>item.profileId===preferred.profileId && item.modelId===preferred.modelId && item.role===preferred.role) ??
        items.find(item=>item.role===preferred.role);
      if (existing) modelDefaults.set(preferred.id,existing.id);
    }
    for (const item of items) {
      const key = item.profileId ?? item.provider;
      if (!providers.has(key)) {
        const group = document.createElement('optgroup');
        group.label = item.provider;
        providers.set(key,group);
      }
      const option = new Option(item.label===item.modelId || !item.modelId ? item.label : item.label+' · '+item.modelId,item.id);
      option.dataset.subtitle = item.kind;
      option.dataset.search = [item.provider,item.modelId].filter(Boolean).join(' ');
      providers.get(key).append(option);
    }
    const empty=$('chat-model-empty');
    model.disabled=!items.length;
    empty.hidden=Boolean(items.length);
    const placeholder=new Option('未选择模型','',true,true);
    placeholder.disabled=true;
    model.replaceChildren(...(items.length ? providers.values() : [placeholder]));
    if (current && items.length) setConversationModel(current);
    else if (items.length) model.value=modelDefaults.get('vision') ?? items[0].id;
  }
  const scroll = $('chat-scroll');
  const loadStatus = $('chat-load-status');
  const rail = $('chat-rail');
  const menu = $('chat-thread-menu');
  const navToggle = $('menu');
  const jump = $('chat-jump');
  const search = $('chat-search');
  const railStatus = $('chat-rail-feedback');
  let selected;
  let renameId;
  let forkInFlight = false;
  let sessions = [];
  let turns = [];
  let approvals = [];
  let shown = false;
  let sending = false;
  let uploads = 0;
  let liveStream;
  let paintFrame;
  let clock;
  let ticket = 0;
  let detailRequest = 0;
  let creating;
  let sendAttempt;
  let replaceAttempt;
  let editing;
  let archiveView = false;
  let railNoticeTimer;
  let menuAnchor;
  const organizing = new Set();
  const departing = new Set();
  const drafts = new Map();
  const turnNodes = new Map();
  const tracePositions = new Map();
  const draft = (key = selected?.id ?? '') => {
    if (!drafts.has(key)) drafts.set(key, { text: '', files: [] });
    return drafts.get(key);
  };
  const endpoint = (id = selected?.id) => '/api/chat/' + id;
  const runningTurn = () => turns.find(turn => turn.state === 'running');
  const running = () => Boolean(runningTurn());
  const mobile = matchMedia('(max-width: 820px)');
  const sessionKey = () => isOperator() ? 'o2-admin-active-chat' : 'o2-active-chat';
  let operatorConfigured = false;
  let visit = 0;

  function message(text = '', tone = 'plain') {
    const target = $('chat-feedback');
    target.hidden = !text;
    target.textContent = text;
    target.dataset.tone = tone;
  }

  function railNotice(text, tone = 'ok') {
    clearTimeout(railNoticeTimer);
    railStatus.hidden = !text;
    railStatus.textContent = text;
    railStatus.dataset.tone = tone;
    if (text) {
      railStatus.getAnimations().forEach(animation => animation.cancel());
      animateDamped(railStatus, [{ opacity:0 }, { opacity:1 }], 200, 'ease-out');
      railNoticeTimer = setTimeout(async () => {
        await animateDamped(railStatus, [{ opacity:1 }, { opacity:0 }], 180, 'ease-in')?.finished.catch(() => {});
        if (railStatus.textContent === text) railStatus.hidden = true;
      }, 2500);
    }
  }

  function controls() {
    prompt.dispatchEvent(new Event('workbench:resize-text', { bubbles: true }));
    const active = running();
    const files = draft().files;
    $('chat-send').disabled = !loadStatus.hidden || !modelAvailable(model.value) || sending || files.some(file => file.state === 'uploading') || !(prompt.value.trim() || mode.value !== 'dialogue' && files.some(file => file.id));
    $('chat-send').hidden = active && $('chat-send').disabled;
    $('chat-cancel').hidden = !active;
    for (const nodes of turnNodes.values()) {
      nodes.edit.disabled = nodes.fork.disabled = active || sending;
      if (nodes.retry) nodes.retry.disabled = active || sending;
    }
    if (editing) {
      editing.save.disabled = active || sending;
      editing.cancel.disabled = editing.input.readOnly = sending;
    }
    const relation = parentLabel(selected);
    const parent = $('chat-parent');
    parent.hidden = !relation;
    parent.textContent = relation;
    parent.title = relation;
    parent.setAttribute('aria-label',relation || '返回原会话');
    $('chat-restore').hidden = !selected?.archived_at;
    $('chat-restore').disabled = organizing.has(selected?.id);
    $('chat-title').textContent = selected ? readableSessionTitle(selected.title) : '新会话';

  }

  function downloadFile(link, file) {
    link.href = file.previewUrl ?? fileUrl(file.id);
    link.download = file.name;
    link.title = file.name;
  }

  function imageSource(image, file, onError, page) {
    const base = file.previewUrl ?? fileUrl(file.id);
    const source = file.localUrl ?? (base + '?preview=1' + (page ? '&page=' + page : ''));
    let retry = !file.localUrl;
    image.addEventListener('error', async () => {
      if (retry) {
        retry = false;
        if (await refreshSession().catch(() => null) && image.isConnected) {
          image.removeAttribute('src');
          image.src = source;
          return;
        }
      }
      onError();
    });
    image.src = source;
  }

  function attachmentCard(file, remove) {
    const card = element('div', '', 'chat-attachment');
    const picture = Boolean(file.localUrl || imageTypes.has(file.media_type));
    const isPdf = file.media_type === 'application/pdf' && Boolean(file.id);
    card.dataset.kind = picture ? 'image' : 'file';
    if (file.state) card.dataset.state = file.state;
    const info = element('span', '', 'chat-attachment-info');
    info.append(element('strong', file.name), element('small',
      file.state === 'uploading' ? '上传中…' : file.state === 'error' ? file.error || '上传失败' : fileSize(file.size)));
    if (picture) {
      const preview = button('', () => showImage(file), 'chat-image-preview');
      preview.setAttribute('aria-label', '预览 ' + file.name);
      const thumbnail = element('img');
      thumbnail.alt = '';
      thumbnail.loading = 'lazy';
      thumbnail.decoding = 'async';
      preview.append(thumbnail);
      imageSource(thumbnail, file, () => { preview.replaceChildren(element('span', '图片')); });
      card.append(preview, info);
    } else if (isPdf) {
      const preview = button('', () => showImage(file), 'chat-document');
      preview.setAttribute('aria-label', '预览 PDF ' + file.name);
      preview.append(element('span', 'PDF', 'chat-document-kind'), info);
      card.append(preview);
    } else {
      const content = element(file.id ? 'a' : 'span', '', 'chat-document');
      content.append(element('span', fileKind(file.name), 'chat-document-kind'), info);
      if (file.id) downloadFile(content, file);
      card.append(content);
    }
    if (remove) {
      const discard = button('', remove, 'chat-action chat-file-remove');
      discard.append(icon('close'));
      discard.setAttribute('aria-label', '移除 ' + file.name);
      card.append(discard);
    }
    return card;
  }

  function renderUploadNotice(current = draft()) {
    const alert = $('chat-upload-alert');
    const notice = current.uploadNotice;
    alert.hidden = !notice;
    alert.dataset.tone = notice?.tone ?? '';
    $('chat-upload-details').textContent = notice?.text ?? '';
  }

  function uploadNotice(current, text, tone = 'error') {
    current.uploadNotice = { text, tone };
    if (current === draft()) renderUploadNotice(current);
  }

  $('chat-upload-dismiss').addEventListener('click', () => {
    delete draft().uploadNotice;
    renderUploadNotice();
    prompt.focus({ preventScroll: true });
  });

  function composerFiles() {
    const current = draft();
    renderUploadNotice(current);
    const tray = $('chat-files');
    tray.hidden = !current.files.length;
    tray.replaceChildren(...current.files.map((file) => attachmentCard(file, () => {
      current.files = current.files.filter((value) => value !== file);
      if (file.localUrl) URL.revokeObjectURL(file.localUrl);
      composerFiles();
      controls();
    })));
  }

  function readableSessionTitle(title) {
    const suffix = title.match(/(?: · 分支(?: [1-9]\d*)?)+$/u)?.[0];
    if (!suffix) return title;
    const sequence = [...suffix.matchAll(/ · 分支(?: ([1-9]\d*))?/gu)]
      .reduce((last, match) => Math.max(last + 1, Number(match[1] ?? 1)), 0);
    return title.slice(0, -suffix.length) + ' (' + sequence + ')';
  }

  function parentLabel(session) {
    const parent = sessions.find(({ id }) => id === session?.fork_id);
    return parent ? '源自「' + readableSessionTitle(parent.title) + '」' : '';
  }

  function renderRail() {
    if (departing.size) return;
    const list = $('chat-threads');
    const today = new Date().toDateString();
    const term = search.value.trim().toLocaleLowerCase();
    const inGroup = sessions.filter((session) => Boolean(session.archived_at) === archiveView);
    const matching = term ? inGroup.filter(({ title }) => title.toLocaleLowerCase().includes(term)) : inGroup;
    const pinned = !archiveView && !term ? matching.filter((session) => session.pinned_at)
      .sort((a, b) => b.pinned_at.localeCompare(a.pinned_at)) : [];
    const pinnedIds = new Set(pinned.map(({ id }) => id));
    const ordered = matching.filter(({ id }) => !pinnedIds.has(id));
    $('chat-thread-count').textContent = term ? `${matching.length} / ${inGroup.length}` : String(inGroup.length);
    $('chat-recent').setAttribute('aria-pressed', String(!archiveView));
    $('chat-archived').setAttribute('aria-pressed', String(archiveView));
    $('chat-archive-toggle').setAttribute('aria-pressed', String(archiveView));
    function thread(session) {
      const item = element('li', '', 'chat-thread-item');
      const line = element('div', '', 'chat-thread-line');
      line.id = 'chat-row-' + session.id;
      line.dataset.active = String(session.id === selected?.id);
      line.dataset.pinned = String(Boolean(session.pinned_at));
      const glyph = element('span', '', 'chat-thread-stem');
      glyph.append(icon(session.pinned_at && !archiveView ? 'archive' : 'analysis'));
      line.append(glyph);
      const row = button('', () => void select(session.id), 'chat-thread');
      row.title = readableSessionTitle(session.title) + ' · ' + stamp(session.updated_at, day);
      const updated = new Date(session.updated_at);
      const when = element('time', (updated.toDateString() === today ? '今天' : day.format(updated)) + ' ' + time.format(updated));
      when.dateTime = session.updated_at;
      row.append(element('strong', readableSessionTitle(session.title)));
      const metadata = element('div', '', 'chat-thread-meta');
      metadata.append(when);
      const relation = parentLabel(session);
      const parent = relation && button(relation, () => void select(session.fork_id), 'chat-thread-parent');
      if (parent) { parent.title = relation; parent.dataset.chatRelation = ''; }
      if (line.dataset.active === 'true') row.setAttribute('aria-current', 'true');
      const actions = button('', () => openThreadMenu(session, actions), 'chat-action chat-thread-more');
      actions.append(icon('more'));
      actions.setAttribute('aria-haspopup', 'dialog');
      actions.setAttribute('aria-label', readableSessionTitle(session.title) + ' 的会话操作');
      actions.setAttribute('aria-controls', menu.id);
      line.addEventListener('contextmenu', (event) => { event.preventDefault(); openThreadMenu(session, actions); });
      line.append(row, actions);
      if (parent) metadata.append(parent);
      line.append(metadata);
      item.append(line);
      return item;
    }
    if (menu.matches(':popover-open')) menu.hidePopover();
    if (!matching.length) {
      const state = element('div', '', 'chat-thread-empty');
      state.append(element('strong', term ? '没有匹配的会话' : archiveView ? '暂无归档' : '还没有会话'));
      if (term) state.append(button('清除搜索', () => { search.value = ''; renderRail(); search.focus(); }));
      list.replaceChildren(state);
      return;
    }
    const roots = element('ul', '', 'chat-thread-tree');
    roots.append(...ordered.map(thread));
    if (pinned.length) {
      const pinList = element('ul', '', 'chat-thread-tree');
      pinList.append(...pinned.map((session) => thread(session)));
      const contents = [element('h3', '已置顶', 'chat-thread-group'), pinList];
      if (roots.childElementCount) contents.push(element('h3', '最近会话', 'chat-thread-group'), roots);
      list.replaceChildren(...contents);
    } else list.replaceChildren(roots);
  }

  async function loadList() {
    sessions = await api('/api/chat');
    renderRail();
  }

  function openThreadMenu(session, anchor) {
    if (menu.matches(':popover-open')) menu.hidePopover();
    const item = (label, run) => button(label, () => { menu.hidePopover(); run(); }, 'chat-action');
    const items = [
      item('重命名', () => openRename(session)),
      item('创建分支', () => void branch(session)),
    ];
    if (session.id === selected?.id && running()) items[1].disabled = true;
    if (session.fork_id && sessions.some(({ id }) => id === session.fork_id)) {
      items.push(item('打开父会话', () => void select(session.fork_id)));
    }
    if (!session.archived_at) items.push(item(session.pinned_at ? '取消置顶' : '置顶会话', () => void organize(session, { pinned: !session.pinned_at })));
    items.push(item(session.archived_at ? '恢复归档' : '归档会话', () => void organize(session, { archived: !session.archived_at })),
      item('导出 Markdown', () => void exportThread(session)));
    if (session.archived_at) {
      const remove = button('删除会话', () => {
        const cancel = item('取消',()=>{});
        menu.replaceChildren(cancel,item('确认删除',()=>void removeArchived(session)));
        cancel.focus();
      },'chat-action');
      items.push(remove);
    }
    menu.replaceChildren(...items);
    const area = anchor.getBoundingClientRect();
    menuAnchor = anchor;
    menu.style.left = Math.max(8, Math.min(area.right + 6, innerWidth - 184)) + 'px';
    menu.showPopover();
    menu.style.top = Math.max(8, Math.min(area.top, innerHeight - menu.offsetHeight - 8)) + 'px';
    items[0].focus({ preventScroll: true });
  }

  menu.addEventListener('toggle', (event) => {
    if (event.newState === 'closed' && (document.activeElement === document.body || menu.contains(document.activeElement))) {
      menuAnchor?.focus({ preventScroll: true });
    }
  });

  const railRows=()=>[...rail.querySelectorAll('.chat-thread-line')];
  function railPositions() {
    return new Map(motionReduced() ? [] : railRows().map(row=>[row.id,row.getBoundingClientRect().top]));
  }
  function settleRail(positions) {
    renderRail();
    if (!positions?.size) return;
    for (const row of railRows()) {
      const before=positions.get(row.id);
      if (before===undefined) continue;
      const shift=before-row.getBoundingClientRect().top;
      if (Math.abs(shift)>1) animateDamped(row,[{translate:'0 '+shift+'px'},{translate:'0 0'}],210);
    }
  }

  async function organize(session, patch) {
    if (!session || organizing.has(session.id)) return;
    organizing.add(session.id);
    controls();
    try {
      const updated = await api(endpoint(session.id) + '/organize', patch, 'PATCH');
      const line = document.getElementById('chat-row-' + updated.id);
      let positions;
      if (patch.archived===true && !archiveView && line && !rail.hidden && !rail.inert) {
        positions=railPositions();
        departing.add(updated.id);
        try { await dissolveFor('session',line); }
        finally { departing.delete(updated.id); }
      }
      sessions = sessions.map((item) => item.id === updated.id ? updated : item);
      if (selected?.id === updated.id) selected = updated;
      if (selected?.id === updated.id && patch.archived === false) archiveView = false;
      settleRail(positions);
      if (document.activeElement === document.body && !rail.hidden && !rail.inert) search.focus({ preventScroll: true });
      const notice = patch.archived === true ? '已归档' : patch.archived === false ? '已恢复到当前会话。'
        : patch.pinned ? '已置顶。' : '已取消置顶。';
      railNotice(notice);
      if (rail.hidden || rail.inert) message(notice);
    } catch (error) {
      railNotice(error.message, 'error');
      if (rail.hidden || rail.inert) message(error.message, 'error');
    } finally {
      organizing.delete(session.id);
      controls();
    }
  }

  async function removeArchived(session) {
    if (organizing.has(session.id)) return;
    organizing.add(session.id);
    try {
      await api(endpoint(session.id), undefined, 'DELETE');
      const line = document.getElementById('chat-row-' + session.id);
      const positions=railPositions();
      departing.add(session.id);
      try { await dissolveFor('session',line); }
      finally { departing.delete(session.id); }
      sessions = sessions.filter(item=>item.id!==session.id);
      drafts.delete(session.id);
      if (selected?.id===session.id) {
        selected = undefined;
        turns = []; approvals = [];
        ++ticket; closeStream(); closeEditor(); clearCards(); turnNodes.clear();
        $('chat-messages').replaceChildren();
        sessionStorage.removeItem(sessionKey());
        if (location.hash.startsWith('#chat?')) history.replaceState(history.state,'','#chat');
        prompt.value = draft().text;
        composerFiles(); render();
      }
      settleRail(positions);
      railNotice('会话已删除');
      search.focus({preventScroll:true});
    } catch (error) { railNotice(error.message,'error'); }
    finally { organizing.delete(session.id); controls(); }
  }

  async function exportThread(session) {
    try {
      const detail = await api(endpoint(session.id));
      const lines = [`# ${readableSessionTitle(detail.session.title).replace(/[\r\n]+/g, ' ')}`, ''];
      for (const turn of detail.turns) {
        lines.push('## 提问', '', turn.prompt, '');
        if (turn.files.length) lines.push('附件：' + turn.files.map(({ name }) => name.replace(/[\r\n]+/g, ' ')).join('、'), '');
        lines.push('## 审单助手', '', turn.answer || turn.error || '此轮暂无回复。', '');
      }
      if (!detail.turns.length) lines.push('（此会话暂无消息。）');
      const filename = readableSessionTitle(detail.session.title).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 72) || '会话';
      const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' }));
      const link = element('a');
      link.href = url;
      link.download = `${filename}.md`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      railNotice('会话已导出');
    } catch (error) { railNotice(error.message, 'error'); }
  }

  function updateJump() {
    jump.hidden = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 170;
  }

  function traceEvent(step) {
    const row = element('li', '', 'chat-event');
    const top = element('div', '', 'chat-event-meta');
    const event = eventNames.get(step.kind);
    top.append(element('strong', step.tool ? (toolName(step.tool) || event || '审单操作') : event), element('time', stamp(step.at)));
    row.append(top);
    if (step.tool) row.append(element('span', step.kind === 'approval_decision' ? (step.cancelled ? '随会话停止' : step.ok ? '已允许' : '已跳过') : event));
    if (step.ok === false) row.dataset.outcome = 'warning';
    if (step.kind === 'supplier_case') {
      const link = element('a','查看补拍记录','chat-action');
      link.href = '#supplier?id=' + encodeURIComponent(step.detail);
      row.append(link);
    } else if (step.kind === 'task_update' || step.kind === 'audit_draft') {
      try {
        const item = JSON.parse(step.detail);
        const detail = step.kind === 'audit_draft'
          ? [item.rule, '第 ' + item.revision + ' 版', labels.get(item.conclusion)]
          : [item.goal, item.requested_scope, item.review_date];
        row.append(element('span', readableRuleReferences(detail.filter(Boolean).join(' · ')), 'chat-event-detail'));
      } catch { /* An older entry may only have a title. */ }
    } else if (step.kind === 'rule_lookup' || step.kind === 'rule_selection') {
      try {
        const item = JSON.parse(step.detail);
        const detail = step.kind === 'rule_lookup'
          ? (item.read.length ? '已读原文 · ' + item.read.join('、') : '找到 ' + item.candidates.length + ' 条相关规则')
          : [item.rule + ' · ' + item.version, item.basis].filter(Boolean).join('　');
        row.append(element('span', readableRuleReferences(detail), 'chat-event-detail'));
      } catch { /* A historical event may lack a structured detail. */ }
    } else if (step.kind === 'audit_result') {
      try {
        const result = JSON.parse(step.detail);
        row.append(element('strong', labels.get(result.label) ?? (result.error ? '审单未完成' : '审核结束'), 'chat-verdict'));
        if (result.run_id && !isOperator()) row.append(button('查看取证',() => window.dispatchEvent(new CustomEvent('o2:agent-result',{detail:{runId:result.run_id}})),'chat-evidence-link'));
        else if (result.evidence?.[0]) row.append(button('查看取证', () => showProof(result.id,result.evidence[0],result.run_id), 'chat-evidence-link'));
      } catch { /* an unavailable result has no evidence links */ }
    } else if (step.detail && !step.detail.startsWith('model_')) row.append(element('span', readableRuleReferences(step.detail), 'chat-event-detail'));
    return row;
  }

  function syncTrace(nodes) {
    const { turn, trace, requestTrace, responseTrace, requestSlot, responseSlot, activity } = nodes;
    const openActivity = !activity.region.hidden && activity.region.open;
    const position = tracePositions.get(turn.id) ?? (openActivity ? 'activity' : undefined);
    const slot = position === 'request' ? requestSlot : position === 'activity' ? activity.body : responseSlot;
    trace.hidden = !position;
    if (position && trace.parentElement !== slot) slot.append(trace);
    responseTrace.hidden = !activity.region.hidden;
    requestTrace.setAttribute('aria-expanded', String(position === 'request'));
    responseTrace.setAttribute('aria-expanded', String(position === 'response'));
    if (!position) return;
    const events = turn.steps.filter(step => eventNames.has(step.kind));
    const eventKey = JSON.stringify(events);
    if (eventKey !== nodes.traceKey) {
      nodes.traceKey = eventKey;
      trace.replaceChildren(...events.map(traceEvent));
      if (!events.length) trace.append(element('li', '暂无执行详情', 'chat-muted'));
    }
  }

  function updateClock() {
    const latest = runningTurn();
    const timer = $('chat-runtime');
    timer.hidden = true;
    if (!latest) return;
    const nodes = turnNodes.get(latest.id);
    if (!nodes) return;
    nodes.activity.time((isOperator()?'已用 ':'· ') + elapsed(latest.started_at));
    if (nodes.stepTime) updateMetricValue(nodes.stepTime, '本步 ' + elapsed(nodes.stepAt));
  }

  function stageFor(tool = '') {
    if (/find_audit_rules|read_audit_rule|find_audit_units|list_releases|list_rule_feedback|list_my_rule_feedback|get_my_workbench_summary|search_audit_runs|list_all_supplier_cases|查找.*(?:商品|规则)|读取.*规则/.test(tool)) return 0;
    if (/read_chat_attachment|read_supplier_case|read_audit_run|analyze_rule_text|import_catalog_products|OCR|读取.*(?:原件|附件|档案)/.test(tool)) return 1;
    if (/audit_uploaded|run_product_audit|recheck_supplier|retry_audit_run|mark_supplier_case_sent|cancel_supplier_case|submit_rule_feedback|operator_(?:recheck|review|remind|submit_manual|handle_rule|propose_rule)|执行.*审核|重审/.test(tool)) return 2;
    return undefined;
  }

  function updateActivity(nodes, turn) {
    const { activity } = nodes;
    let phase = 0;
    const visited = new Set();
    let verdict = false;
    let current;
    const readFiles = new Set();
    for (const step of turn.steps) {
      if (['tool_start', 'tool_end', 'approval_wait', 'approval_decision'].includes(step.kind)) {
        const stage = stageFor(step.tool);
        if (stage !== undefined) {
          visited.add(stage);
          phase = Math.max(phase, stage);
          if (step.kind === 'tool_end' && step.ok && step.tool === 'OCR' && step.detail) readFiles.add(step.detail);
        }
      }
      if (step.kind === 'audit_progress') { visited.add(2); phase = Math.max(phase, 2); }
      if (step.kind === 'audit_result') { verdict = true; visited.add(3); phase = 3; }
      if (step.kind !== 'finish') current = step;
    }
    const audited = visited.size > 0;
    const running = turn.state === 'running';
    const compact = !isOperator();
    const outcome = running ? '' : deliveryLabel(turn.steps);
    activity.region.hidden = turn.mode === 'dialogue' ? !running : (!compact && !running && !audited);
    if (activity.region.hidden) return;
    const pending = running ? approvals[0] : undefined;
    if (compact) {
      const action = pending ? '等待你确认' : current?.kind === 'audit_progress' ? current.detail : current?.kind === 'tool_start'
        ? '正在' + (toolName(current.tool) || '核对材料')
        : turn.answer ? '正在回复' : audited && current?.kind === 'model_start' ? '正在整理结果'
        : '正在读消息';
      const seconds = Math.max(0, (+new Date(turn.finished_at || Date.now()) - +new Date(turn.started_at)) / 1000);
      const duration = '用时 ' + seconds.toFixed(1) + ' 秒';
      const title = running ? action : [outcome, turn.state === 'completed' ? '' :
        turn.state === 'cancelled' ? '已停止' : '已中断', duration].filter(Boolean).join(' · ');
      activity.update(0, turn.state, '', title);
      activity.time(running ? '· ' + elapsed(turn.started_at) : '');
      return;
    }
    const waiting = current?.kind === 'tool_start';
    const modelReply = audited && !waiting && current?.kind === 'model_start' && phase >= 1;
    const visiblePhase = modelReply ? 3 : phase;
    const file = waiting && current.tool === 'OCR' ? current.detail : '';
    const action = pending ? toolName(pending.tool) || '核验资料'
      : waiting ? toolNames.get(current.tool) ?? '核对资料'
      : modelReply ? '整理核验说明' : '核对审单要求';
    const title = running ? pending ? '等待你确认' : waiting ? '正在' + action : turn.answer ? '正在回复' : '正在审单'
      : turn.state === 'error' ? '审单中断' : turn.state === 'cancelled' ? '审单已停止'
      : (outcome || '已完成') + (readFiles.size ? ' · 查阅 ' + readFiles.size + ' 份材料' : '');
    activity.update(!running && turn.state === 'completed' ? 4 : visiblePhase,
      running ? 'running' : turn.state, running ? [action, file].filter(Boolean).join(' · ') : '本轮执行详情', title,
      running || verdict ? undefined : visited);
    if (running && current?.at) {
      nodes.stepAt = current.at;
      if (!nodes.stepTime) {
        nodes.stepTime = element('time', '', 'activity-step-clock');
        activity.body.append(nodes.stepTime);
      }
      nodes.stepTime.hidden = false;
    } else if (nodes.stepTime) nodes.stepTime.hidden = true;
    if (!running) {
      const seconds = (+new Date(turn.finished_at || Date.now()) - +new Date(turn.started_at)) / 1000;
      activity.time('用时 ' + Math.max(0, seconds).toFixed(1) + ' 秒');
    }
  }

  function showImage(file) {
    const dialog = $('chat-proof-dialog');
    const display = $('chat-proof-body');
    const download = $('chat-proof-download');
    $('chat-proof-title').textContent = file.name;
    download.hidden = !file.id && !file.previewUrl;
    if (file.id || file.previewUrl) downloadFile(download, file);
    const frame = element('div', '', 'chat-proof-image');
    const isPdf = file.media_type === 'application/pdf' && (file.id || file.previewUrl);
    if (isPdf) {
      const total = Number.isInteger(file.pages) && file.pages > 0 ? file.pages : 0;
      let currentPage = Math.max(1, Number(file.initialPage) || 1);
      const pager = element('div', '', 'chat-proof-pager');
      const prev = button('上一页', () => { if (currentPage > 1) loadPage(currentPage - 1); });
      const label = element('span', '');
      const next = button('下一页', () => { if (!total || currentPage < total) loadPage(currentPage + 1); });
      pager.append(prev, label, next);
      const loadPage = (pageNum) => {
        currentPage = pageNum;
        label.textContent = total ? `第 ${currentPage} / ${total} 页` : `第 ${currentPage} 页`;
        prev.disabled = currentPage <= 1;
        next.disabled = Boolean(total && currentPage >= total);
        const image = element('img');
        image.alt = `${file.name} 第 ${currentPage} 页`;
        frame.replaceChildren(image);
        imageSource(image, file, () => {
          if (!total && currentPage > 1) {
            next.disabled = true;
            frame.replaceChildren(element('p', `没有第 ${currentPage} 页，请点击上一页返回。`, 'chat-problem'));
          } else {
            frame.replaceChildren(element('p', 'PDF 页面暂时无法渲染，可直接点击上方「下载」查看原文件。', 'chat-problem'));
          }
        }, currentPage);
      };
      display.replaceChildren(pager, frame);
      loadPage(currentPage);
      dialog.showModal();
      return;
    }
    const image = element('img');
    image.alt = file.name;
    frame.append(image);
    display.replaceChildren(frame);
    imageSource(image, file, () => { frame.replaceChildren(element('p', '图片暂时无法读取。', 'chat-problem')); });
    dialog.showModal();
  }

  function proofPage(proof) {
    const names = {package_photos:'包装照片',certificate_pages:'证明文件',label_photos:'标签照片',product_photos:'商品实拍',tag_photos:'附签照片'};
    return [names[proof.role] || '商品材料',proof.name,'第 '+proof.page_index+' 页'].filter(Boolean).join(' · ');
  }

  function showProof(unit, proof, run) {
    const dialog = $('chat-proof-dialog');
    const display = $('chat-proof-body');
    $('chat-proof-title').textContent = '原图证据';
    $('chat-proof-download').hidden = true;
    const figure = element('figure');
    const frame = element('div', '', 'chat-proof-image');
    const image = element('img');
    image.alt = proof.fact || '原始材料';
    const source = proofSource(unit,proof,run);
    let retry = true;
    image.addEventListener('error', async () => {
      if (retry) {
        retry = false;
        if (await refreshSession().catch(() => null)) { image.removeAttribute('src'); image.src = source; return; }
      }
      frame.replaceChildren(element('p', '原图暂时无法读取。', 'chat-problem'));
    });
    frame.append(image);

    annotateImage(frame,proof);
    const scroller=element('div','','chat-proof-scroller');
    scroller.append(frame);
    const zoom=element('input');
    zoom.type='range';
    zoom.min='100';
    zoom.max='300';
    zoom.step='25';
    zoom.value='100';
    const label=element('label','缩放原图','chat-proof-zoom');
    label.append(zoom);
    zoom.addEventListener('input',()=>{frame.style.width=zoom.value+'%';});
    figure.append(scroller,label,element('figcaption', `${proofPage(proof)} · ${proof.fact ?? ''}`));
    display.replaceChildren(figure);
    image.src = source;
    dialog.showModal();
  }

  function connection(text, retry = false) {
    const target = $('chat-connection');
    if (target.dataset.message === text && target.dataset.retry === String(retry)) return;
    target.dataset.message = text;
    target.dataset.retry = String(retry);
    target.hidden = !text;
    target.replaceChildren(element('span', text));
    if (retry) target.append(button('重新连接', refreshConversation, 'chat-action'));
  }

  async function decide(id, allow, control, remember = false) {
    const actions = [...control.parentElement.querySelectorAll('button')];
    actions.forEach(action => { action.disabled = true; });
    try {
      await api(endpoint() + '/approval', { id, allow, remember });
      await refreshConversation();
    } catch (error) { message(error.message, 'error'); }
    finally { actions.forEach(action => { action.disabled = false; }); }
  }

  function approvalImpact(tool) {
    if (tool === 'open_supplier_case') return '生成中英补拍话术，保存补拍记录。';
    if (tool === 'register_supplier_receipt') return '将指定附件关联到补拍记录，转为待核验。';
    if (tool === 'review_supplier_receipt' || tool === 'operator_review_supplier_case') return '记录核验决定，更新补拍状态。';
    if (['audit_uploaded_product', 'run_product_audit'].includes(tool)) return '生成审核草稿，核对结论和证据。';
    if (tool === 'commit_audit') return '将本次结论和证据写入审单记录。';
    if (['recheck_supplier_receipt', 'operator_recheck_supplier_case'].includes(tool)) return '运行核验并保存本次结论和证据。';
    if (tool === 'operator_remind_supplier_case') return '向员工发送一条运营补证督办提醒。';
    if (tool === 'operator_submit_manual_review') return '写入人工终审结论（退回补正时自动建立供应商补拍单）。';
    if (tool === 'operator_handle_rule_feedback') return '更新员工规则反馈状态或转为规则草稿。';
    if (tool === 'operator_propose_rule_correction') return '基于案例生成新的候选规则版本供验证发布。';
    if (tool === 'create_audit_batch') return '按当前规则逐项执行审单。';
    if (tool === 'manage_audit_batch') return '取消未完成项，或为选定批次重试未完成项。';
    if (tool === 'cancel_audit_run') return '停止正在运行的审核。';
    if (tool === 'save_catalog_product') return '把指定原件和申报信息保存到商品清单。';
    if (tool === 'mark_supplier_case_sent') return '把补拍单转为待回件。';
    if (tool === 'cancel_supplier_case') return '停止跟进这张补拍单。';
    if (tool === 'submit_rule_feedback') return '把这条规则反馈交给运营处理。';
    if (tool === 'retry_audit_run') return '重试这条中断的审单。';
    if (tool === 'import_catalog_products') return '把附件中的商品写入本人的清单。';
    if (tool === 'read_chat_attachment') return '读取指定附件内容，供本轮核验使用。';
    return '把查询结果带入本轮会话。';
  }
  function renderPendingApprovals(pending, decision) {
    if (!pending.length) return null;
    const section = element('section', '', 'chat-approval');
    section.append(element('h3', '待确认操作'));
    for (const request of pending) {
      const row = element('div', '', 'chat-approval-row');
      const actions = element('div', '', 'actions');
      actions.append(button('跳过', event => void decision(request.id, false, event.currentTarget)),
        button(request.preview ? '确认执行' : '允许执行', event => void decision(request.id, true, event.currentTarget), 'chat-action chat-save'));
      if (request.rememberable) actions.append(button('此会话内允许同类读取',
        event => void decision(request.id, true, event.currentTarget, true)));
      row.append(element('strong', toolName(request.tool) || '核验操作'));
      if (request.preview) {
        const fields = element('dl', '', 'chat-approval-preview');
        for (const [label, value] of [['操作对象',request.preview.target],['当前状态',request.preview.current_state],
          ['执行结果',request.preview.after_state],['影响',request.preview.risk]]) {
          if (value) fields.append(element('dt',label),element('dd',readableRuleReferences(value)));
        }
        row.append(fields);
      } else row.append(element('p', [request.detail && readableRuleReferences(request.detail), approvalImpact(request.tool)].filter(Boolean).join(' · ')));
      row.append(actions);
      section.append(row);
    }
    return section;
  }

  function renderApprovalHistory(nodes, decisions) {
    const key = JSON.stringify(decisions);
    if (nodes.approvalKey === key) return;
    nodes.approvalKey = key;
    const slot = nodes.approvalHistory;
    if (!decisions.length) { slot.replaceChildren(); return; }
    const history = element('details', '', 'chat-approval-record');
    history.open = slot.firstElementChild?.open ?? false;
    const list = element('ul', '', 'chat-approval-history');
    for (const item of decisions) {
      const row = element('li');
      row.append(element('strong', toolName(item.tool)),
        element('span', [item.detail && readableRuleReferences(item.detail), approvalImpact(item.tool)].filter(Boolean).join(' · ')),
        element('time', stamp(item.at)), element('span', item.cancelled ? '随会话停止' : item.ok ? '已允许' : '已跳过'));
      list.append(row);
    }
    history.append(element('summary', '已处理 ' + decisions.length + ' 项授权'), list);
    slot.replaceChildren(history);
  }

  function closeEditor(focus = false) {
    if (!editing) return;
    const { nodes, form } = editing;
    editing = undefined;
    form.remove();
    nodes.promptText.hidden = !nodes.turn.prompt;
    nodes.content.hidden = !nodes.turn.prompt;
    nodes.user.classList.remove('chat-user-editing');
    nodes.edit.setAttribute('aria-expanded', 'false');
    if (focus) nodes.edit.focus({ preventScroll:true });
  }

  function openEditor(nodes) {
    if (running() || sending) return;
    if (editing?.nodes === nodes) { closeEditor(true); return; }
    closeEditor();
    const form = element('form', '', 'chat-inline-edit');
    const input = element('textarea');
    input.rows = 3;
    input.maxLength = 12000;
    input.value = nodes.turn.prompt;
    input.setAttribute('aria-label', '编辑消息');
    const feedback = element('p', '', 'chat-edit-feedback');
    feedback.setAttribute('role', 'status');
    const actions = element('div', '', 'chat-edit-actions');
    const cancel = button('取消', () => closeEditor(true), 'chat-action');
    const save = element('button', '保存并重发', 'chat-action chat-save');
    save.type = 'submit';
    const isEarlier = nodes.turn !== turns.at(-1);
    if (isEarlier) {
      feedback.textContent = '原位编辑仅替换本条回复，下方旧回复会保留；如需从此处干净重问，请点「分支重问」。';
      const forkHere = button('分支重问', async () => {
        const text = input.value.trim();
        if (!text) { feedback.textContent = '请输入消息内容。'; input.focus(); return; }
        const ok = await branch(selected, nodes.turn, true);
        if (ok) {
          prompt.value = text;
          draft().text = text;
          controls();
          prompt.focus();
        }
      }, 'chat-action');
      actions.append(cancel, forkHere, save);
    } else {
      actions.append(cancel, save);
    }
    form.append(input, feedback, actions);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      if (!input.value.trim() && (!nodes.turn.files.length || nodes.turn.mode === 'dialogue')) {
        feedback.textContent = '请输入消息内容。';
        input.focus();
        return;
      }
      feedback.textContent = '';
      try { await replaceTurn(nodes, input.value); }
      catch (error) { feedback.textContent = error.message; input.focus({ preventScroll:true }); }
    });
    input.addEventListener('input', () => { feedback.textContent = ''; });
    form.addEventListener('keydown', event => {
      if (event.isComposing || sending) return;
      if (event.key === 'Escape') { event.preventDefault(); closeEditor(true); }
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); form.requestSubmit(); }
    });
    editing = { nodes, form, input, save, cancel };
    nodes.promptText.hidden = true;
    nodes.content.hidden = false;
    nodes.user.classList.add('chat-user-editing');
    nodes.edit.setAttribute('aria-expanded', 'true');
    nodes.content.append(form);
    input.focus();
    input.setSelectionRange(input.value.length,input.value.length);
  }

  async function replaceTurn(nodes, text) {
    if (!selected || running() || sending) return;
    const session = selected.id;
    const expected = ticket;
    const old = nodes.turn.id;
    const outgoing = { prompt:text, replace_turn_id:old };
    const key = JSON.stringify([session,outgoing]);
    if (replaceAttempt?.key !== key) replaceAttempt = { key, id:crypto.randomUUID() };
    sending = true;
    controls();
    try {
      const result = await api(endpoint(session) + '/send', { ...outgoing, turn_id:replaceAttempt.id });
      replaceAttempt = undefined;
      if (!shown || expected !== ticket) return;
      const focus = editing?.nodes === nodes || nodes.block.contains(document.activeElement);
      if (editing?.nodes === nodes) closeEditor();
      turns = turns.map(turn => turn.id === old ? result : turn);
      render(result.id);
      if (focus) turnNodes.get(result.id)?.content.focus({ preventScroll:true });
      await refreshConversation();
    } finally {
      sending = false;
      controls();
    }
  }

  function createTurn(turn) {
    const block = element('article', '', 'chat-turn');
    const user = element('div', '', 'chat-message chat-user');
    const content = element('div', '', 'chat-bubble');
    content.tabIndex = -1;
    content.hidden = !turn.prompt;
    if (turn.files.length) {
      const files = element('div', '', 'chat-message-files chat-user-files');
      files.append(...turn.files.map((file) => attachmentCard(file)));
      user.append(files);
    }
    const promptText = element('p', turn.prompt);
    promptText.hidden = !turn.prompt;
    content.append(promptText);
    const userMeta = element('div', '', 'chat-msg-meta');
    const edit = button('编辑', () => openEditor(nodes), 'chat-action chat-message-action');
    edit.prepend(icon('edit'));
    edit.setAttribute('aria-expanded', 'false');
    const fork = button('创建分支', () => void branch(selected, nodes.turn), 'chat-action chat-message-action');
    fork.prepend(icon('branch'));
    const requestSlot = element('div', '', 'chat-trace-slot');
    const responseSlot = element('div', '', 'chat-trace-slot');
    const trace = element('ol', '', 'chat-inline-trace');
    trace.id = 'chat-trace-' + turn.id;
    trace.hidden = true;
    trace.setAttribute('aria-label', '本轮执行详情');
    responseSlot.append(trace);
    const toggle = (position) => {
      const control = button('', () => {
        if (tracePositions.get(turn.id) === position) tracePositions.delete(turn.id);
        else tracePositions.set(turn.id, position);
        syncTrace(nodes);
        if (!trace.hidden) {
          const room = scroll.getBoundingClientRect().bottom - trace.getBoundingClientRect().top;
          if (room < 156) scroll.scrollBy({ top: 156 - room, behavior: motionReduced() ? 'instant' : 'smooth' });
        }
        updateJump();
      }, 'chat-action chat-trace-toggle');
      control.append(element('span', '执行详情'));
      const chevron = icon('down');
      chevron.classList.add('chat-trace-chevron');
      control.append(chevron);
      control.setAttribute('aria-label', (position === 'request' ? '请求' : '回复') + '执行详情');
      control.setAttribute('aria-controls', trace.id);
      return control;
    };
    const requestTrace = toggle('request');
    const responseTrace = toggle('response');
    const duration = element('span', '', 'chat-duration');
    responseTrace.insertBefore(duration, responseTrace.lastChild);
    userMeta.append(element('time', stamp(turn.started_at)), edit, fork, requestTrace);
    user.append(content, userMeta, requestSlot);
    const assistant = element('div', '', 'chat-message chat-agent');
    const assistantMeta = element('div', '', 'chat-msg-meta chat-identity');
    const finishTime = element('time');
    const mark = element('span', 'S', 'chat-brand-mark');
    mark.setAttribute('aria-hidden', 'true');
    mark.append(element('span', 'L'));
    const live = element('span', '', 'chat-live-dot');
    live.setAttribute('aria-label', '回复中');
    assistantMeta.append(mark, element('span', isOperator() ? '运营助手' : '审单助手', 'chat-voice'), finishTime, live);
    const answer = element('div', '', 'chat-bubble');
    const prose = element('div', '', 'chat-prose');
    const answerExtras = element('div', '', 'chat-answer-extras');
    const approvalHistory = element('div', '', 'chat-approval-slot');
    answer.append(prose, answerExtras, approvalHistory);
    const responseMeta = element('div', '', 'chat-msg-meta chat-response-meta');
    responseMeta.append(responseTrace);
    const copy = isOperator() ? undefined : button('复制', async () => {
      try {
        await navigator.clipboard.writeText(nodes.turn.answer);
        message('已复制');
      } catch {
        message('复制失败，请重试。', 'error');
      }
    }, 'chat-action chat-message-action');
    if (copy) {
      copy.prepend(icon('copy'));
      copy.hidden = true;
      responseMeta.prepend(copy);
    }
    const activity = auditActivity(!isOperator());
    const cardSlot=element('div','','chat-tool-cards');
    assistant.append(assistantMeta, activity.region, answer, cardSlot, responseMeta, responseSlot);
    block.append(user, assistant);
    const nodes = { block, user, content, promptText, edit, fork, requestTrace, responseTrace, duration, finishTime, live, requestSlot, responseSlot, trace, answer, prose, answerExtras, approvalHistory, activity, copy, cardSlot, cards:new Map(), turn };
    activity.region.addEventListener('toggle', () => {
      if (activity.region.open && nodes.turn.state !== 'running') tracePositions.delete(nodes.turn.id);
      syncTrace(nodes);
    });
    return nodes;
  }

  function clearTurnCards(nodes) {
    for (const controller of nodes.cards.values()) controller.abort();
    nodes.cards.clear();
    nodes.cardSlot.replaceChildren();
  }

  function clearCards() {
    for (const nodes of turnNodes.values()) clearTurnCards(nodes);
  }

  function syncCards(nodes) {
    const add=step=>{
      const key=step.kind+':'+step.detail;
      if (nodes.cards.has(key)) return;
      const controller=new AbortController();
      const card=conversationCard(step,{
        signal:controller.signal,session:selected?.id,turn:nodes.turn.id,proofPage,showFile:showImage,
        isOperator:isOperator(),
        addCase:id=>add({kind:'supplier_case',detail:id}),
        prefill:text=>{
          prompt.value=[prompt.value.trim(),text].filter(Boolean).join('\n');
          prompt.dispatchEvent(new Event('input'));
          prompt.focus({preventScroll:true});
        },
      });
      if (card) { nodes.cards.set(key,controller); nodes.cardSlot.append(card); }
    };
    for (const step of nodes.turn.steps) {
      if (step.detail && ['audit_result','supplier_case','audit_batch','manual_review','rule_correction','workbench_summary','rule_feedback','catalog_import'].includes(step.kind)) add(step);
    }
  }

  function render(replaced, animateText = false) {
    if (!shown) return;
    $('chat-empty').hidden = !loadStatus.hidden || turns.length > 0;
    const target = $('chat-messages');
    const atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 120;
    const first = !target.childElementCount;
    const visible = new Set(turns.map(turn => turn.id));
    for (const [id, nodes] of turnNodes) {
      if (visible.has(id)) continue;
      if (editing?.nodes === nodes) closeEditor();
      clearTurnCards(nodes);
      tracePositions.delete(id);
      nodes.block.remove();
      turnNodes.delete(id);
    }
    let position = target.firstElementChild;
    for (const turn of turns) {
      let nodes = turnNodes.get(turn.id);
      if (!nodes) {
        nodes = createTurn(turn);
        if (turn.state === 'running' && turn.id !== replaced) nodes.block.dataset.entrance = '';
        turnNodes.set(turn.id, nodes);
      }
      if (position !== nodes.block) target.insertBefore(nodes.block,position);
      position = nodes.block.nextElementSibling;
      // Steering preserves the turn ID. Refresh only the user's changed content,
      // leaving the streamed answer, focus and disclosure state intact.
      if (nodes.promptText.textContent !== turn.prompt) {
        nodes.promptText.textContent = turn.prompt;
        nodes.content.hidden = nodes.promptText.hidden = !turn.prompt;
      }
      if (nodes.turn.files.length !== turn.files.length) {
        let tray = nodes.user.querySelector('.chat-user-files');
        if (!tray) {
          tray = element('div', '', 'chat-message-files chat-user-files');
          nodes.user.prepend(tray);
        }
        tray.replaceChildren(...turn.files.map(file => attachmentCard(file)));
      }
      nodes.turn = turn;
      nodes.block.dataset.state = turn.state;
      updateActivity(nodes, turn);
      if (nodes.copy) nodes.copy.hidden = !turn.answer || turn.state === 'running';
      nodes.finishTime.hidden = !turn.finished_at;
      nodes.finishTime.textContent = stamp(turn.finished_at);
      nodes.live.hidden = turn.state !== 'running';
      if (turn.state !== 'running') nodes.duration.textContent = elapsed(turn.started_at, turn.finished_at ?? Date.now());
      const pending = turn.state === 'running' ? approvals : [];
      const decisions = turn.steps.filter(step => step.kind === 'approval_decision');
      paintReply(nodes.prose, turn.answer, animateText && turn.state === 'running' && !motionReduced());
      renderApprovalHistory(nodes, decisions);
      const key = JSON.stringify([Boolean(turn.answer), turn.error, turn.state, pending]);
      if (nodes.answerKey !== key) {
        nodes.answerKey = key;
        const pieces = [];
        nodes.retry = undefined;
        if (turn.state === 'completed' && turn.mode !== 'dialogue' && /上传|补交|补传/.test(turn.answer) && turn === turns.at(-1))
          pieces.push(button('上传材料', () => $('chat-file').click(), 'chat-action'));
        if (turn.error || turn.state === 'error' || turn.state === 'cancelled') {
          const problem = element('div', '', 'chat-problem');
          const feedback = element('p', '', 'chat-edit-feedback');
          feedback.setAttribute('role', 'status');
          const retry = button('重试', async () => {
            feedback.textContent = '';
            try { await replaceTurn(nodes, nodes.turn.prompt); }
            catch (error) { feedback.textContent = error.message; }
          });
          nodes.retry = retry;
          problem.append(element('strong', turn.state === 'cancelled' ? '这轮审单已停止' : '这轮审单中断'));
          if (turn.error) {
            const detail = turn.error;
            problem.append(element('p', detail));
          }
          problem.append(retry, feedback);
          pieces.push(problem);
        }
        if (!turn.answer && !pieces.length && !pending.length) {
          if (turn.state === 'running' && (isOperator() || turn.mode === 'dialogue')) {
            const skeleton = element('div', '', 'chat-answer-pending');
            const lines = element('div', '', 'chat-skeleton');
            lines.setAttribute('aria-hidden', 'true');
            for (let index = 0; index < 3; index++) lines.append(element('i'));
            const note = element('p', '正在处理你的消息…');
            note.setAttribute('role', 'status');
            skeleton.append(lines, note);
            pieces.push(skeleton);
          } else if (turn.state !== 'running') pieces.push(element('span', '这轮已结束', 'chat-muted'));
        }
        const approval = renderPendingApprovals(pending, decide);
        if (approval) pieces.push(approval);
        nodes.answer.toggleAttribute('data-answer-ready', Boolean(turn.answer));
        nodes.answerExtras.replaceChildren(...pieces);
      }
      nodes.answer.hidden = !turn.answer && !nodes.answerExtras.childElementCount && !decisions.length;
      syncTrace(nodes);
      syncCards(nodes);
    }
    if (atBottom || first) scroll.scrollTop = scroll.scrollHeight;
    controls();
    updateClock();
    updateJump();
  }

  function applyDetail(detail) {
    const changed = selected.title !== detail.session.title || selected.updated_at !== detail.session.updated_at;
    const prior = runningTurn();
    const finished = prior && detail.turns.find(turn => turn.id === prior.id);
    if (finished?.state === 'completed') {
      if (finished.answer) onReply();
      const handlers = new Map([
        ['audit_result', step => { try { return { runId:JSON.parse(step.detail).run_id }; } catch { return null; } }],
        ['supplier_case', step => ({ caseId:step.detail })],
      ]);
      const outcome = [...finished.steps].reverse().find(step => handlers.has(step.kind));
      const result = outcome && handlers.get(outcome.kind)(outcome);
      if (result?.runId || result?.caseId) window.dispatchEvent(new CustomEvent('o2:agent-result', { detail:result }));
    }
    loadStatus.hidden = true;
    selected = detail.session;
    turns = detail.turns;
    approvals = detail.approvals;
    connection(detail.waiting_for_reconnect ? '授权已中断，请停止本轮后重新发送。' : '');
    if (changed) void loadList().catch(() => {});
    render();
  }

  async function fetchDetail(id, expected) {
    const request = ++detailRequest;
    const detail = await api(endpoint(id));
    if (expected !== ticket || request !== detailRequest || selected?.id !== id || !shown) return;
    applyDetail(detail);
    return detail;
  }

  function closeStream() {
    liveStream?.stop();
    liveStream = undefined;
    cancelAnimationFrame(paintFrame);
    paintFrame = undefined;
  }

  function streamConversation(id, expected) {
    if (liveStream?.id === id) return;
    closeStream();
    detailRequest++;
    const stream = { id };
    liveStream = stream;
    const current = () => shown && expected === ticket && selected?.id === id && liveStream === stream;
    const update = (frame, work) => {
      if (!current()) return;
      const turn = runningTurn();
      if (turn?.id === frame.turn_id) work(turn);
    };
    stream.stop = followChat(id, new Map([
      ['snapshot', detail => {
        if (!current()) return;
        if (!detail.live) closeStream();
        applyDetail(detail);
        if (!detail.live && running() && !detail.waiting_for_reconnect)
          connection('回复连接已中断。', true);
      }],
      ['delta', frame => update(frame, turn => {
        turn.answer = frame.answer ?? turn.answer + frame.delta;
        if (paintFrame === undefined) paintFrame = requestAnimationFrame(() => {
          paintFrame = undefined;
          if (current()) render(undefined, true);
        });
      })],
      ['step', frame => update(frame, turn => {
        turn.steps[frame.index] = frame.step;
        render(undefined, true);
      })],
      ['approval', frame => update(frame, () => { approvals = frame.approvals; render(undefined, true); })],
      ['done', frame => update(frame, turn => {
        closeStream();
        applyDetail({ session:selected, turns:turns.map(item => item.id === turn.id ? frame.turn : item), approvals:[] });
      })],
    ]), async () => {
      if (!current()) return;
      closeStream();
      try { await fetchDetail(id, expected); }
      catch { /* Keep the last rendered state when the snapshot is unavailable. */ }
      if (shown && expected === ticket && !liveStream && running()) connection('回复连接已中断。', true);
    });
  }

  async function refreshConversation() {
    if (!shown || !selected || composer.inert) return;
    const id = selected.id;
    const same = ticket;
    if (running() && !liveStream && $('chat-connection').dataset.retry === 'true') {
      connection('');
      streamConversation(id, same);
      return;
    }
    if (liveStream?.id === id) return;
    try {
      if (!running()) await fetchDetail(id, same);
      if (shown && same === ticket && running()) streamConversation(id, same);
    }
    catch (error) {
      if (shown && same === ticket) {
        loadStatus.hidden = true;
        controls();
        message(error.message, 'error');
      }
    }
  }

  async function select(id) {
    if (!shown) { location.hash = '#chat?' + new URLSearchParams({session:id}); return; }
    const next = sessions.find((item) => item.id === id);
    if (!next) return;
    const focusedRow = document.activeElement?.matches('.chat-thread');
    const expected = ++ticket;
    closeStream();
    loadStatus.hidden = true;
    composer.inert = true;
    if (mobile.matches) closeNavigation();
    const loading = setTimeout(()=>{
      if (shown && expected === ticket) loadStatus.hidden = false;
    },220);
    let detail;
    try {
      detail = await api(endpoint(id));
    } catch(error) {
      if (!shown || expected !== ticket) return;
      message(error.message,'error');
      if (running()) streamConversation(selected.id, expected);
      return;
    } finally {
      clearTimeout(loading);
      if (expected === ticket) {
        loadStatus.hidden = true;
        composer.inert = false;
      }
    }
    if (!shown || expected !== ticket) return;
    closeEditor();
    selected = detail.session;
    sessionStorage.setItem(sessionKey(), id);
    if (location.hash.startsWith('#chat?')) {
      const params = new URLSearchParams(location.hash.split('?')[1]);
      if (params.has('session') || params.has('pane')) {
        params.set('session',id);
        history.replaceState(history.state,'','#chat?'+params);
      }
    }
    turns = detail.turns;
    approvals = detail.approvals;
    clearCards();
    turnNodes.clear();
    $('chat-messages').replaceChildren();
    mode.value = selected.mode;
    setConversationModel(selected.model);
    prompt.value = draft().text;
    message();
    composerFiles();
    const nextRow = document.getElementById('chat-row-' + id);
    if (nextRow) {
      const previous = rail.querySelector('.chat-thread-line[data-active=true]');
      if (previous) {
        previous.dataset.active = 'false';
        previous.querySelector('.chat-thread').removeAttribute('aria-current');
      }
      nextRow.dataset.active = 'true';
      nextRow.querySelector('.chat-thread').setAttribute('aria-current', 'true');
    } else renderRail();
    connection(detail.waiting_for_reconnect ? '授权已中断，请停止本轮后重新发送。' : '');
    render();
    const messages=$('chat-messages');
    if (turns.length) animateDamped(messages,[{opacity:.35,translate:'0 5px'},{opacity:1,translate:'0 0'}],240,'cubic-bezier(.22,1,.36,1)');
    if (focusedRow) {
      const focusTarget = mobile.matches ? navToggle : rail.querySelector('.chat-thread[aria-current]');
      focusTarget?.focus({ preventScroll: true });
    }
    if (running() && !detail.waiting_for_reconnect) streamConversation(id, expected);
    scroll.scrollTop = scroll.scrollHeight;
  }

  async function ensure() {
    if (selected) return selected;
    const pending = draft();
    const expected = ticket;
    if (!creating) creating = api('/api/chat', { mode: mode.value, model: model.value || 'vision' }).then((next) => {
      sessions = [next, ...sessions];
      drafts.set(next.id, pending);
      drafts.delete('');
      if (!selected && expected === ticket) {
        selected = next;
        sessionStorage.setItem(sessionKey(), next.id);
      }
      renderRail();
      controls();
      return next;
    }).finally(() => { creating = undefined; });
    return creating;
  }

  function defaults(approval) {
    const saved = preferences();
    const availableModes = Array.from(mode.options, (option) => option.value);
    return {
      model: [modelValue(saved.model),modelValue('vision'),modelValue('rule'),model.options[0]?.value].find(modelAvailable) ?? 'vision',
      mode: availableModes.includes(approval) ? approval : availableModes.includes(saved.mode) ? saved.mode : 'llm',
    };
  }
  async function newChat({ approval } = {}) {
    const control = $('chat-new');
    if (control.disabled) return;
    control.disabled = true;
    message();
    try {
      const next = await api('/api/chat', defaults(approval));
      sessions = [next, ...sessions];
      archiveView = false;
      search.value = '';
      await select(next.id);
      prompt.focus();
      return selected?.id === next.id && shown;
    } catch (error) {
      message(error.message, 'error');
      railNotice(error.message, 'error');
    } finally { control.disabled = false; }
  }

  async function branch(from, turn, before = false) {
    if (!from || forkInFlight || (from.id === selected?.id && (running() || sending))) return;
    forkInFlight = true;
    message();
    try {
      const next = await api(endpoint(from.id) + '/branch', { through: turn?.id, ...(before && { before: true }) });
      sessions = [next, ...sessions];
      archiveView = false;
      search.value = '';
      await select(next.id);
      prompt.focus();
      return selected?.id === next.id && shown;
    } catch (error) { message(error.message, 'error'); }
    finally { forkInFlight = false; }
  }

  async function uploadFile(id, file, capacity, retry = true) {
    const path = apiPath(endpoint(id) + '/upload?' + new URLSearchParams({ name: file.webkitRelativePath || file.name, capacity }));
    const response = await fetch(path, { method: 'POST', body: file, signal: AbortSignal.timeout(45000) });
    if (response.status === 401 && retry && await refreshSession()) return uploadFile(id, file, capacity, false);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || '附件上传失败。');
    return data;
  }

  async function addFiles(items) {
    if (!items.length) return;
    const currentDraft = draft();
    const accepted = new Set($('chat-file').accept.split(','));
    const problems = [];
    const candidates = items.filter(file => {
      const ext = file.name.match(/\.[^.]+$/)?.[0]?.toLowerCase() || '';
      if (accepted.has(ext)) return true;
      problems.push(file.name + '：请上传商品图片、PDF、文档或常用压缩包。');
      return false;
    });
    if (problems.length) uploadNotice(currentDraft, problems.slice(0,3).join('  ') + (problems.length > 3 ? ' 等 ' + problems.length + ' 个文件' : ''));
    if (!candidates.length) return;
    const capacity = 24 - currentDraft.files.filter(file => file.state !== 'error').length;
    if (candidates.length > capacity) {
      uploadNotice(currentDraft, '本条消息还可添加 ' + capacity + ' 个文件，请分批选择。');
      return;
    }
    const staged = candidates.map((file) => {
      const media = /\.png$/i.test(file.name) ? 'image/png' : /\.jpe?g$/i.test(file.name) ? 'image/jpeg' : file.type;
      return { file, card: { name: file.name, size: file.size, state: 'uploading', media_type: media,
        localUrl: imageTypes.has(media) && file.size <= 8 * 1048576 ? URL.createObjectURL(file) : undefined } };
    });
    if (!problems.length) { delete currentDraft.uploadNotice; renderUploadNotice(currentDraft); }
    currentDraft.files.push(...staged.map(({ card }) => card));
    uploads += 1;
    composerFiles();
    controls();
    try {
      const current = await ensure();
      for (const { file, card } of staged) {
        if (!currentDraft.files.includes(card)) continue;
        try {
          const saved = await uploadFile(current.id, file, 25 - currentDraft.files.filter(item => item.state !== 'error').length);
          if (card.localUrl) URL.revokeObjectURL(card.localUrl);
          const index = currentDraft.files.indexOf(card);
          if (index >= 0) currentDraft.files.splice(index, 1, ...(saved.members ?? [saved]));
          if (saved.skipped?.length) problems.push(file.name + '：已跳过不支持的文件 ' + saved.skipped.slice(0,4).join('、'));
        } catch (error) {
          card.state = 'error';
          card.error = error.message;
          problems.push(file.name + '：' + error.message);
          if (currentDraft === draft()) uploadNotice(currentDraft, problems.slice(0,3).join('  '));
        }
        if (currentDraft === draft()) composerFiles();
      }
    } catch (error) {
      for (const { card } of staged) { card.state = 'error'; card.error = error.message; }
      problems.push(error.message);
      if (currentDraft === draft()) {
        composerFiles();
      }
    }
    finally {
      if (problems.length) uploadNotice(currentDraft, problems.slice(0,3).join('  ') + (problems.length > 3 ? ' 等 ' + problems.length + ' 条提示' : ''));
      uploads -= 1;
      controls();
    }
  }

  async function send() {
    if ($('chat-send').disabled) return;
    const currentDraft = draft();
    const target = runningTurn()?.id;
    const outgoing = { target, prompt: prompt.value, product:currentDraft.product, files: currentDraft.files.flatMap(({ id }) => id ? [id] : []), mode: mode.value, model: model.value };
    sending = true;
    controls();
    message();
    try {
      const current = await ensure();
      const key = JSON.stringify([current.id, outgoing]);
      if (sendAttempt?.key !== key) sendAttempt = { key, id: crypto.randomUUID() };
      const turn = await api(endpoint(current.id) + (target ? '/steer' : '/send'), { ...outgoing, turn_id: sendAttempt.id });
      sendAttempt = undefined;
      if (currentDraft.text === outgoing.prompt) currentDraft.text = '';
      const sentFiles = new Set(outgoing.files);
      currentDraft.files = currentDraft.files.filter(({ id }) => !sentFiles.has(id));
      if (selected?.id === current.id) {
        prompt.value = currentDraft.text;
        const existing = turns.findIndex(entry => entry.id === turn.id);
        if (existing < 0) turns.push(turn);
        else if (target && turns[existing].state === 'running') {
          turns[existing] = { ...turns[existing], prompt:turn.prompt, files:turn.files };
        }
        composerFiles();
        render();
        scroll.scrollTop = scroll.scrollHeight;
        await refreshConversation();
      }
    } catch (error) { message(error.message, 'error'); }
    finally { sending = false; controls(); }
  }

  $('chat-new').addEventListener('click', () => {
    if (!shown) { location.hash = '#chat?new=1'; return; }
    void newChat();
  });
  $('chat-recent').addEventListener('click', () => { archiveView = false; renderRail(); });
  $('chat-archived').addEventListener('click', () => { archiveView = true; renderRail(); });
  const searchToggle = $('chat-search-toggle');
  function showSessionSearch(open) {
    searchToggle.setAttribute('aria-expanded', String(open));
    searchToggle.closest('.chat-library').toggleAttribute('data-searching', open);
    $('chat-thread-search').inert=!open;
    if (open) search.focus({preventScroll:true});
    else {
      search.value = '';
      renderRail();
      searchToggle.focus();
    }
  }
  searchToggle.addEventListener('click', () => showSessionSearch(searchToggle.getAttribute('aria-expanded') !== 'true'));
  $('chat-archive-toggle').addEventListener('click', () => { archiveView = !archiveView; renderRail(); });
  search.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || isOperator()) return;
    event.preventDefault();
    showSessionSearch(false);
  });
  search.addEventListener('input', () => renderRail());
  $('chat-restore').addEventListener('click', () => void organize(selected, { archived: false }));
  $('chat-parent').addEventListener('click', () => { if (selected?.fork_id) void select(selected.fork_id); });
  const proofDialog = $('chat-proof-dialog');
  const closeProof = () => dismissDialog(proofDialog, 'chat-dialog-out');
  $('chat-proof-close').addEventListener('click', closeProof);
  proofDialog.addEventListener('cancel', event => { event.preventDefault(); closeProof(); });
  installBackdropDismiss(proofDialog, closeProof);
  function closeNavigation() {
    if (mobile.matches && document.body.classList.contains('nav-mobile-open')) {
      layout.dispatchEvent(new Event('employee-close-navigation'));
    }
  }
  let keepLatest = true;
  scroll.addEventListener('scroll', () => {
    keepLatest = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 40;
    updateJump();
  }, { passive:true });
  new ResizeObserver(() => {
    if (!scroll.clientHeight) return;
    if (keepLatest) scroll.scrollTop = scroll.scrollHeight;
    updateJump();
  }).observe(composer);
  jump.addEventListener('click', () => {
    scroll.scrollTo({ top: scroll.scrollHeight, behavior: motionReduced() ? 'instant' : 'smooth' });
    prompt.focus({ preventScroll: true });
  });
  function installPicker(picker, toggle, alignEnd = false) {
    function place() {
      const rect = toggle.getBoundingClientRect();
      const width = Math.min(284, innerWidth - 16);
      const left = alignEnd ? rect.right - width : rect.left;
      picker.style.left = Math.max(8, Math.min(left, innerWidth - width - 8)) + 'px';
      picker.style.bottom = (innerHeight - rect.top + 9) + 'px';
      picker.style.maxHeight = Math.max(100, rect.top - 14) + 'px';
    }
    picker.addEventListener('beforetoggle', event => { if (event.newState === 'open') place(); });
    picker.addEventListener('toggle', event => {
      const open = event.newState === 'open';
      toggle.setAttribute('aria-expanded', String(open));
      if (open) (picker.querySelector('[aria-checked=true]') ?? picker.querySelector('button'))?.focus({ preventScroll:true });
    });
    picker.addEventListener('keydown', event => {
      if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
      const options = [...picker.querySelectorAll('button:not(:disabled)')];
      if (!options.length) return;
      const index = options.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 :
        (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
      event.preventDefault();
      options[next].focus();
    });
    window.addEventListener('resize', () => { if (picker.matches(':popover-open')) place(); });
  }

  mode.addEventListener('change',controls);
  model.addEventListener('change',() => { model.querySelectorAll('[data-unavailable]').forEach(option=>option.remove()); controls(); });

  const addMenu = $('chat-add-menu');
  const attach = $('chat-attach');
  installPicker(addMenu, attach);
  addMenu.addEventListener('click', async event => {
    const action = event.target.closest('button');
    if (!action) return;
    addMenu.hidePopover();
    if (action.dataset.pick) { $(action.dataset.pick).click(); return; }
    try {
      const entries = await navigator.clipboard.read();
      const images = [];
      for (const item of entries) {
        const type = item.types.find(type => imageTypes.has(type));
        if (type) images.push(new File([await item.getType(type)], '剪贴板图片-' + (images.length + 1) + '.' + type.split('/')[1], { type }));
      }
      if (!images.length) throw new Error('剪贴板没有可用图片。');
      void addFiles(images);
    } catch {
      uploadNotice(draft(), '无法读取剪贴板图片。请先复制或截取图片，再在输入框里按 Ctrl+V 粘贴。');
    }
    prompt.focus({ preventScroll:true });
  });
  for (const picker of [$('chat-file'), $('chat-folder')]) picker.addEventListener('change', (event) => {
    const items = [...event.currentTarget.files];
    event.currentTarget.value = '';
    void addFiles(items);
  });
  composer.addEventListener('paste', event => {
    const images = [...(event.clipboardData?.files ?? [])].filter(file => imageTypes.has(file.type));
    if (!images.length) return;
    event.preventDefault();
    void addFiles(images.map((image, index) => new File([image], '粘贴图片-' + (index + 1) + '.' + image.type.split('/')[1], { type:image.type })));
  });
  composer.addEventListener('dragover', (event) => {
    if (![...event.dataTransfer.types].includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    composer.dataset.drag = 'true';
  });
  composer.addEventListener('dragleave', (event) => {
    if (!composer.contains(event.relatedTarget)) delete composer.dataset.drag;
  });
  composer.addEventListener('drop', (event) => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    delete composer.dataset.drag;
    void addFiles([...event.dataTransfer.files]);
  });
  composer.addEventListener('submit', (event) => { event.preventDefault(); if (!composer.inert) void send(); });
  prompt.addEventListener('input', () => { draft().text = prompt.value; controls(); });
  prompt.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      void send();
    }
  });
  for (const item of layout.querySelectorAll('[data-chat-start]')) item.addEventListener('click', () => {
    prompt.value = item.dataset.chatStart;
    draft().text = prompt.value;
    controls();
    prompt.focus();
    if (item.hasAttribute('data-intake')) $('chat-file').click();
  });
  $('chat-cancel').addEventListener('click', async (event) => {
    const control = event.currentTarget;
    const id = selected?.id;
    const expected = ticket;
    if (!id) return;
    control.disabled = true;
    try {
      await api(endpoint(id) + '/cancel', {});
      if (expected === ticket && !liveStream) await fetchDetail(id, expected);
    }
    catch (error) { message(error.message, 'error'); }
    finally { control.disabled = false; }
  });
  const dialog = $('chat-name-dialog');
  function openRename(session) {
    renameId = session.id;
    $('chat-name-input').value = readableSessionTitle(session.title);
    dialog.showModal();
    $('chat-name-input').select();
  }
  const closeRename = () => { if (!$('chat-name-save').disabled) dismissDialog(dialog, 'chat-dialog-out'); };
  $('chat-name-cancel').addEventListener('click', closeRename);
  dialog.addEventListener('cancel', event => { event.preventDefault(); closeRename(); });
  installBackdropDismiss(dialog, closeRename);
  $('chat-name-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!renameId || $('chat-name-save').disabled) return;
    const save = $('chat-name-save');
    save.disabled = true;
    try {
      const updated = await api(endpoint(renameId), { title: $('chat-name-input').value }, 'PATCH');
      if (selected?.id === updated.id) selected = updated;
      dialog.close();
      await loadList();
      controls();
      railNotice('会话名称已更新。');
    } catch (error) { dialog.close(); message(error.message, 'error'); }
    finally { save.disabled = false; }
  });

  const background = $('background-reply');
  let stopBackground;
  function followBackground(id, turnId, expected) {
    const status = (last, pending) => {
      if (shown || expected !== visit) return;
      background.textContent = last?.state === 'running' ? (pending ? '待确认' : '处理中') :
        last?.state === 'completed' ? '有新回复' : '返回查看';
    };
    stopBackground?.();
    stopBackground = followChat(id, new Map([
      ['snapshot', detail => status(detail.turns.find(turn => turn.id === turnId), detail.approvals.length)],
      ['approval', frame => { if (frame.turn_id === turnId) status({state:'running'}, frame.approvals.length); }],
      ['done', frame => { if (frame.turn_id === turnId) status(frame.turn, 0); }],
    ]), async () => {
      try {
        const detail = await api(endpoint(id));
        status(detail.turns.find(turn => turn.id === turnId),detail.approvals.length);
      } catch { status(); }
    });
  }

  function configureOperatorEmpty() {
    if (!isOperator() || operatorConfigured) return;
    operatorConfigured = true;
    $('chat-empty-title').textContent = '运营审核与规则助手';
    prompt.placeholder = '巡检异常审单、核验全员补拍、分析规则条款或发起规则纠偏…';
    const starters = [
      { icon: 'audit', label: '巡检异常审单与待核验补拍', prompt: '请汇总当前待核验的供应商补拍单，以及最近 24 小时驳回和待确认的审单记录。' },
      { icon: 'rule', label: '排查员工规则反馈', prompt: '请查看当前待处理的员工规则反馈，并逐条给出采纳转草稿或回复建议。' },
      { icon: 'analysis', label: '规则条款深度分析', prompt: '请帮我列出当前已发布的规则，并分析最容易出现审单争议的边界条件与证据清单。' },
    ];
    $('chat-starters').replaceChildren(...starters.map(item => {
      const btn = element('button');
      btn.type = 'button';
      const glyph = element('i', '', 'chat-icon');
      glyph.dataset.glyph = item.icon;
      glyph.setAttribute('aria-hidden', 'true');
      const copy = element('span');
      copy.append(element('strong', item.label));
      btn.append(glyph, copy);
      btn.addEventListener('click', () => {
        prompt.value = item.prompt;
        draft().text = prompt.value;
        controls();
        prompt.focus();
      });
      return btn;
    }));
  }

  let modelRead=0;
  async function reloadModels() {
    if (!shown) return;
    const request=++modelRead;
    try {
      const {models,defaults,configured}=await api('/api/chat/models');
      if (shown && request===modelRead) {renderModels(models,defaults,configured); controls();}
    } catch { /* Keep the current choices during a temporary connection failure. */ }
  }
  window.addEventListener('storage',event=>{if (event.key==='o2-model-settings') void reloadModels();});
  return { newChat,reloadModels,
    async loadSidebar() {
      try { await loadList(); }
      catch { railNotice('暂时无法读取会话。','error'); }
    },
    async enter({ readRoute = true } = {}) {
      shown = true;
      configureOperatorEmpty();
      if (!isOperator()) addMenu.querySelector('[data-pick="chat-file"] span').textContent = '上传材料';
      stopBackground?.();
      background.hidden = true;
      const expected = ++visit;
      clearInterval(clock);
      clock = setInterval(updateClock, 1000);
      const modelsRequest=++modelRead;
      try {
        const { models, defaults:defaultModels, configured } = await api('/api/chat/models');
        if (!shown || expected !== visit) return;
        if (modelsRequest===modelRead) {renderModels(models,defaultModels,configured);controls();}
        await loadList();
        if (!shown || expected !== visit) return;
        const currentSessions = sessions.filter((session) => !session.archived_at);
        const last = currentSessions.find(({ id }) => id === sessionStorage.getItem(sessionKey())) ?? currentSessions[0];
        const params = new URLSearchParams(readRoute ? location.hash.split('?')[1] : '');
        const requested = params.get('session');
        const unit = params.get('unit');
        if (params.has('new') || unit) {
          const fresh = await newChat({ approval: params.get('approval') });
          if (!fresh || !shown || expected !== visit) return;
          if (unit) {
            const run = params.get('run') || '';
            const [rule, record] = await Promise.all([
              api('/api/task?' + new URLSearchParams({ unit })).catch(() => null),
              /^[0-9a-f-]{36}$/i.test(run) ? api('/api/runs/' + run).catch(() => null) : null,
            ]);
            if (!shown || expected !== visit) return;
            const previous = record?.product_unit === unit || record?.prediction?.audit_unit_id === unit ? record.prediction : null;
            draft().product = unit;
            const product = [rule?.product_name,rule?.sku].filter(Boolean).join(' · ') || '当前所选商品';
            const context = ['商品：' + product, rule?.title && '适用规则《' + rule.title + '》',
              previous?.reason && '上次结论：' + readableRuleReferences(previous.reason,{verdicts:true})].filter(Boolean).join('\n');
            prompt.value = context + '\n\n想继续核对：' + prompt.value;
            prompt.dispatchEvent(new Event('input'));
          }
          const template = getTemplate(params.get('template'));
          if (template) {
            prompt.value = template;
            prompt.dispatchEvent(new Event('input'));
          }
          params.delete('new');
          params.delete('unit');
          params.delete('run');
          params.delete('template');
          params.delete('approval');
          history.replaceState(history.state, '', '#chat' + (params.size ? '?' + params : ''));
          prompt.focus({ preventScroll: true });
        } else if (requested && sessions.some(item => item.id === requested)) await select(requested);
        else if (requested) { message('找不到该会话。','error'); return; }
        else if (selected) await refreshConversation();
        else if (last && !draft().text && !uploads && !sending) await select(last.id);
        else {
          if (!draft().text && !uploads && !sending) {
            const saved = defaults();
            if (!model.disabled) model.value = saved.model;
            mode.value = saved.mode;
          }
          render();
        }
        const [rule, legacyVersion] = (params.get('rule') ?? '').split('@');
        const version = params.get('version') ?? legacyVersion;
        if (/^[A-Z][A-Z0-9-]{0,31}$/.test(rule) && /^\d+(\.\d+)*$/.test(version ?? '')) {
          prompt.value = [draft().text, '请用 ' + ruleVersionLabel(rule, version) + ' 审核这件商品，先告诉我需要准备哪些材料。'].filter(Boolean).join('\n');
          prompt.dispatchEvent(new Event('input'));
          params.delete('rule');
          params.delete('version');
          history.replaceState(history.state, '', '#chat' + (params.size ? '?' + params : ''));
          prompt.focus({ preventScroll: true });
        }
        if (params.get('mode') === 'rule') {
          setConversationModel('rule');
          controls();
        }
      } catch (error) { if (shown) message(error.message, 'error'); }
    },
    leave() {
      shown = false;
      modelRead++;
      closeEditor();
      clearCards();
      visit += 1;
      ticket += 1;
      composer.inert=false;
      loadStatus.hidden=true;
      connection('');
      closeStream();
      clearInterval(clock);
      const current = runningTurn();
      if (selected && current) {
        background.hidden = false;
        background.textContent = '处理中';
        void followBackground(selected.id,current.id,visit);
      }
      if (menu.matches(':popover-open')) menu.hidePopover();
    },
  };
}
