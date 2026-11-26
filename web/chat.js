import { api, element, refreshSession } from './states.js';
import { dismissDialog, motionReduced, updateMetricValue } from './motion.js';

const $ = (id) => document.getElementById(id);
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' });
const modes = {
  full: ['自主执行', '允许 Agent 自行读取材料、执行审核和处理补证'],
  llm: ['关键步骤确认', '可自行查规则，读附件、审核或变更工单前向你确认'],
  manual: ['逐步授权', '每次调用工具都先征求你的同意'],
  dialogue: ['仅对话', '围绕当前对话交流，停用工具调用'],
};
const modelChoices = { vision: ['多模态审核', '适合图片、PDF 和商品材料'], rule: ['规则解读', '适合条款问答和文字分析'] };
const toolNames = { find_audit_rules: "查询项目记忆", audit_uploaded_product: "审核上传商品", recheck_supplier_receipt: "用回件重审", read_audit_records: "回查审核记录", read_supplier_case:'读取补证档案', open_supplier_case: '生成补证单', register_supplier_receipt: '登记回件', review_supplier_receipt: '员工复核', find_audit_units: '查找审核单元', read_audit_rule: '读取指定规则', run_product_audit: '执行商品审核', read_chat_attachment: '读取会话附件' };
const eventNames = { model_start: '模型请求', model_end: '模型响应', tool_start: '调用工具', tool_end: '工具返回',
  approval_wait: '等待授权', approval_decision: '权限决定', finish: '回复完成', failure: '运行中断', audit_result: '审核结论', supplier_case:'关联补证单' };
const labels = { pass: '通过', reject: '驳回', ambiguous: '不确定' };
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/bmp']);
const fileUrl = (id) => '/api/chat/files/' + encodeURIComponent(id);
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
function replyText(text) {
  const paragraph = element('p');
  const inline = /\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;
  let start = 0;
  for (const token of text.matchAll(inline)) {
    paragraph.append(text.slice(start, token.index), token[1] ? element('strong', token[1]) : element('code', token[2]));
    start = token.index + token[0].length;
  }
  paragraph.append(text.slice(start));
  return paragraph;
}

export function installChat() {
  const layout = $('view-chat');
  const prompt = $('chat-prompt');
  const mode = { value: 'llm' };
  const model = { value: 'vision' };
  let modelIds = {};
  const chooseMode = $('chat-mode-trigger');
  const chooseModel = $('chat-model-trigger');
  const scroll = $('chat-scroll');
  const loadStatus = $('chat-load-status');
  const conversation = layout.querySelector('.chat-conversation');
  const menu = $('chat-thread-menu');
  const railToggle = $('chat-rail-toggle');
  const railScrim = $('chat-rail-scrim');
  const palette = $('theme-picker');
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
  let refresh;
  let clock;
  let ticket = 0;
  let detailRequest = 0;
  let creating;
  let sendAttempt;
  let archiveView = false;
  let railNoticeTimer;
  let menuAnchor;
  const organizing = new Set();
  const drafts = new Map();
  const turnNodes = new Map();
  const tracePositions = new Map();
  const folded = new Set();
  const draft = (key = selected?.id ?? '') => {
    if (!drafts.has(key)) drafts.set(key, { text: '', files: [] });
    return drafts.get(key);
  };
  const endpoint = (id = selected?.id) => '/api/chat/' + id;
  const running = () => turns.at(-1)?.state === 'running';
  const mobile = matchMedia('(max-width: 780px)');
  const sessionKey = 'o2-active-chat';
  let desktopRailOpen = localStorage.getItem('o2-chat-rail') !== 'compact';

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
    if (text) railNoticeTimer = setTimeout(() => { railStatus.hidden = true; }, 4300);
  }

  function controls() {
    const active = running();
    const files = draft().files;
    $('chat-send').disabled = !loadStatus.hidden || sending || files.some(file => file.state === 'uploading') || active || !(prompt.value.trim() || mode.value !== 'dialogue' && files.some(file => file.id));
    $('chat-send').hidden = active;
    $('chat-cancel').hidden = !active;
    $('chat-parent').hidden = !selected?.fork_id;
    $('chat-restore').hidden = !selected?.archived_at;
    $('chat-restore').disabled = organizing.has(selected?.id);
    $('chat-title').textContent = selected?.title ?? '新会话';
    const choice = modes[mode.value] ?? modes.llm;
    chooseMode.querySelector('span').textContent = choice[0];
    chooseMode.title = choice[1];
    chooseModel.querySelector('span').textContent = modelChoices[model.value]?.[0] ?? modelChoices.vision[0];
    chooseModel.title = modelIds[model.value] ?? '';
    for (const [id, value] of [['chat-model-menu',model.value],['chat-mode-menu',mode.value]]) {
      for (const item of $(id).querySelectorAll('[data-value]')) item.setAttribute('aria-checked', String(item.dataset.value === value));
    }
  }

  function downloadFile(link, file) {
    link.href = fileUrl(file.id);
    link.download = file.name;
    link.title = file.name;
  }

  function imageSource(image, file, onError) {
    const source = file.localUrl ?? fileUrl(file.id) + '?preview=1';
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
    } else {
      const content = element(file.id ? 'a' : 'span', '', 'chat-document');
      content.append(element('span', fileKind(file.name), 'chat-document-kind'), info);
      if (file.id) downloadFile(content, file);
      card.append(content);
    }
    if (remove) {
      const discard = button('×', remove, 'chat-action chat-file-remove');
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

  function renderRail(opening) {
    const list = $('chat-threads');
    const today = new Date().toDateString();
    const term = search.value.trim().toLocaleLowerCase();
    const inGroup = sessions.filter((session) => Boolean(session.archived_at) === archiveView);
    const matching = term ? inGroup.filter(({ title }) => title.toLocaleLowerCase().includes(term)) : inGroup;
    const pinned = !archiveView && !term ? matching.filter((session) => session.pinned_at)
      .sort((a, b) => b.pinned_at.localeCompare(a.pinned_at)) : [];
    const pinnedIds = new Set(pinned.map(({ id }) => id));
    const ordered = matching.filter(({ id }) => !pinnedIds.has(id));
    const ids = new Set(matching.map(({ id }) => id));
    const groups = new Map([[null, []]]);
    for (const session of ordered) {
      const parent = !term && ids.has(session.fork_id) ? session.fork_id : null;
      if (!groups.has(parent)) groups.set(parent, []);
      groups.get(parent).push(session);
    }
    $('chat-thread-count').textContent = term ? `${matching.length} / ${inGroup.length}` : String(inGroup.length);
    $('chat-recent').setAttribute('aria-pressed', String(!archiveView));
    $('chat-archived').setAttribute('aria-pressed', String(archiveView));
    function thread(session, depth = 0) {
      const item = element('li', '', 'chat-thread-item');
      const line = element('div', '', 'chat-thread-line');
      line.id = 'chat-row-' + session.id;
      const children = groups.get(session.id) ?? [];
      line.style.setProperty('--depth', Math.min(depth, 4));
      line.dataset.active = String(session.id === selected?.id);
      line.dataset.pinned = String(Boolean(session.pinned_at));
      const open = !folded.has(session.id);
      if (children.length) {
        const toggle = button(open ? '⌄' : '›', () => {
          if (open) folded.add(session.id);
          else folded.delete(session.id);
          renderRail(open ? undefined : session.id);
          document.getElementById('chat-fold-' + session.id)?.focus({ preventScroll: true });
        }, 'chat-action chat-thread-fold');
        toggle.id = 'chat-fold-' + session.id;
        toggle.setAttribute('aria-label', (open ? '收起 ' : '展开 ') + session.title + ' 的分支');
        toggle.setAttribute('aria-expanded', String(open));
        toggle.setAttribute('aria-controls', 'chat-children-' + session.id);
        line.append(toggle);
      } else {
        const stem = element('span', session.pinned_at && !archiveView ? '◆' : session.fork_id ? '↳' : '', 'chat-thread-stem');
        if (!stem.textContent) stem.classList.add('chat-thread-icon');
        stem.setAttribute('aria-hidden', 'true');
        line.append(stem);
      }
      const row = button('', () => void select(session.id), 'chat-thread');
      row.title = session.title + ' · ' + stamp(session.updated_at, day);
      const updated = new Date(session.updated_at);
      const when = element('time', (updated.toDateString() === today ? '今天' : day.format(updated)) + ' ' + time.format(updated));
      when.dateTime = session.updated_at;
      row.append(element('strong', session.title), when);
      if (line.dataset.active === 'true') row.setAttribute('aria-current', 'true');
      const actions = button('⋯', () => openThreadMenu(session, actions), 'chat-action chat-thread-more');
      actions.setAttribute('aria-haspopup', 'dialog');
      actions.setAttribute('aria-label', session.title + ' 的会话操作');
      actions.setAttribute('aria-controls', menu.id);
      line.addEventListener('contextmenu', (event) => { event.preventDefault(); openThreadMenu(session, actions); });
      line.append(row, actions);
      item.append(line);
      if (children.length) {
        const nested = element('ul', '', 'chat-thread-children');
        nested.id = 'chat-children-' + session.id;
        nested.hidden = !open;
        if (opening === session.id) nested.dataset.motion = 'enter';
        if (open) nested.append(...children.map((child) => thread(child, depth + 1)));
        item.append(nested);
      }
      return item;
    }
    if (menu.matches(':popover-open')) menu.hidePopover();
    if (!matching.length) {
      const state = element('div', '', 'chat-thread-empty');
      state.append(element('strong', term ? '没有匹配的会话' : archiveView ? '暂无归档' : '还没有会话'),
        element('p', term ? '换个关键词或清除筛选。' : archiveView ? '归档的会话可以随时恢复。' : '新建会话，或者从下方打开审核工具。'));
      if (term) state.append(button('清除搜索', () => { search.value = ''; renderRail(); search.focus(); }));
      list.replaceChildren(state);
      return;
    }
    const roots = element('ul', '', 'chat-thread-tree');
    roots.append(...groups.get(null).map((session) => thread(session)));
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

  async function organize(session, patch) {
    if (!session || organizing.has(session.id)) return;
    organizing.add(session.id);
    controls();
    try {
      const updated = await api(endpoint(session.id) + '/organize', patch, 'PATCH');
      sessions = sessions.map((item) => item.id === updated.id ? updated : item);
      if (selected?.id === updated.id) selected = updated;
      if (selected?.id === updated.id && patch.archived === false) archiveView = false;
      renderRail();
      if (document.activeElement === document.body && layout.dataset.rail === 'open') search.focus({ preventScroll: true });
      const notice = patch.archived === true ? '已归档，可在「已归档」中找到。' : patch.archived === false ? '已恢复到当前会话。'
        : patch.pinned ? '已置顶。' : '已取消置顶。';
      railNotice(notice);
      if (layout.dataset.rail === 'compact') message(notice);
    } catch (error) {
      railNotice(error.message, 'error');
      if (layout.dataset.rail === 'compact') message(error.message, 'error');
    } finally {
      organizing.delete(session.id);
      controls();
    }
  }

  async function exportThread(session) {
    try {
      const detail = await api(endpoint(session.id));
      const lines = [`# ${detail.session.title.replace(/[\r\n]+/g, ' ')}`, ''];
      for (const turn of detail.turns) {
        lines.push('## 提问', '', turn.prompt, '');
        if (turn.files.length) lines.push('附件：' + turn.files.map(({ name }) => name.replace(/[\r\n]+/g, ' ')).join('、'), '');
        lines.push('## Agent', '', turn.answer || turn.error || '此轮暂无回复。', '');
      }
      if (!detail.turns.length) lines.push('（此会话暂无消息。）');
      const filename = detail.session.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 72) || '会话';
      const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' }));
      const link = element('a');
      link.href = url;
      link.download = `${filename}.md`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      railNotice('已导出会话文字（附件为文件名）。');
    } catch (error) { railNotice(error.message, 'error'); }
  }

  function setRail(open) {
    layout.dataset.rail = open ? 'open' : 'compact';
    railToggle.setAttribute('aria-expanded', String(open));
    railScrim.hidden = !mobile.matches || !open;
    conversation.inert = !railScrim.hidden;
    if (!open && menu.matches(':popover-open')) menu.hidePopover();
  }

  function updateJump() {
    jump.hidden = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 170;
  }

  function traceEvent(step) {
    const row = element('li', '', 'chat-event');
    const top = element('div', '', 'chat-event-meta');
    const event = eventNames[step.kind];
    top.append(element('strong', step.tool ? (toolNames[step.tool] || step.tool) : event), element('time', stamp(step.at)));
    row.append(top);
    if (step.tool) row.append(element('span', step.kind === 'approval_decision' ? (step.ok ? '已批准' : '已跳过') : event));
    if (step.ok === false) row.dataset.outcome = 'warning';
    if (step.kind === 'supplier_case') {
      const link = element('a','查看供应商补证单','chat-action');
      link.href = '#supplier?id=' + encodeURIComponent(step.detail);
      row.append(link);
    } else if (step.kind === 'audit_result') {
      try {
        const result = JSON.parse(step.detail);
        row.append(element('strong', labels[result.label] ?? (result.error ? '审核失败 · ' + result.error : '审核结束'), 'chat-verdict'));
        for (const proof of result.evidence || []) {
          row.append(button(proof.fact || '查看原图', () => showProof(result.id, proof), 'chat-evidence-link'));
        }
      } catch { /* an unavailable result has no evidence links */ }
    } else if (step.detail && !step.detail.startsWith('model_')) row.append(element('span', step.detail, 'chat-event-detail'));
    return row;
  }

  function syncTrace(nodes) {
    const { turn, trace, requestTrace, responseTrace, requestSlot, responseSlot } = nodes;
    const position = tracePositions.get(turn.id);
    const slot = position === 'request' ? requestSlot : responseSlot;
    trace.hidden = !position;
    if (position && trace.parentElement !== slot) slot.append(trace);
    requestTrace.setAttribute('aria-expanded', String(position === 'request'));
    responseTrace.setAttribute('aria-expanded', String(position === 'response'));
    if (!position) return;
    const events = turn.steps.filter((step) => Object.hasOwn(eventNames, step.kind));
    const eventKey = JSON.stringify(events);
    if (eventKey !== nodes.traceKey) {
      nodes.traceKey = eventKey;
      trace.replaceChildren(...events.map(traceEvent));
      if (!events.length) trace.append(element('li', '暂无运行记录', 'chat-muted'));
    }
  }

  function updateClock() {
    const latest = turns.at(-1);
    const timer = $('chat-runtime');
    timer.hidden = !latest || latest.state !== 'running';
    if (timer.hidden) return;
    const duration = elapsed(latest.started_at);
    updateMetricValue(timer, '运行中 · ' + duration);
    const nodes = turnNodes.get(latest.id);
    if (nodes) updateMetricValue(nodes.duration, duration);
  }

  function showImage(file) {
    const dialog = $('chat-proof-dialog');
    const display = $('chat-proof-body');
    const download = $('chat-proof-download');
    $('chat-proof-title').textContent = file.name;
    download.hidden = !file.id;
    if (file.id) downloadFile(download, file);
    const frame = element('div', '', 'chat-proof-image');
    const image = element('img');
    image.alt = file.name;
    frame.append(image);
    display.replaceChildren(frame);
    imageSource(image, file, () => { frame.replaceChildren(element('p', '图片暂时无法读取。', 'chat-problem')); });
    dialog.showModal();
  }

  function showProof(unit, proof) {
    const dialog = $('chat-proof-dialog');
    const display = $('chat-proof-body');
    $('chat-proof-title').textContent = '原图证据';
    $('chat-proof-download').hidden = true;
    const figure = element('figure');
    const frame = element('div', '', 'chat-proof-image');
    const image = element('img');
    image.alt = proof.fact || '原始材料';
    const source = '/api/material?' + new URLSearchParams({ unit, id: proof.material_id, ...(proof.page_index == null ? {} : {page:proof.page_index}) });
    let retry = true;
    image.addEventListener('error', async () => {
      if (retry) {
        retry = false;
        if (await refreshSession().catch(() => null)) { image.removeAttribute('src'); image.src = source; return; }
      }
      frame.replaceChildren(element('p', '原图暂时无法读取。', 'chat-problem'));
    });
    frame.append(image);
    if (Array.isArray(proof.bbox) && proof.bbox.length === 4) {
      const [x1, y1, x2, y2] = proof.bbox;
      const box = element('i', '', 'chat-proof-box');
      Object.assign(box.style, { left: `${x1 * 100}%`, top: `${y1 * 100}%`, width: `${(x2 - x1) * 100}%`, height: `${(y2 - y1) * 100}%` });
      frame.append(box);
    }
    figure.append(frame, element('figcaption', `第 ${proof.page_index} 页 · ${proof.fact ?? ''}`));
    display.replaceChildren(figure);
    image.src = source;
    dialog.showModal();
  }

  async function decide(id, allow, control) {
    control.disabled = true;
    try {
      await api(endpoint() + '/approval', { id, allow });
      await poll();
    } catch (error) { message(error.message, 'error'); }
    finally { control.disabled = false; }
  }

  function createTurn(turn) {
    const block = element('article', '', 'chat-turn');
    const user = element('div', '', 'chat-message chat-user');
    const content = element('div', '', 'chat-bubble');
    if (turn.files.length) {
      const files = element('div', '', 'chat-message-files');
      files.append(...turn.files.map((file) => attachmentCard(file)));
      content.append(files);
    }
    if (turn.prompt) content.append(element('p', turn.prompt));
    const userMeta = element('div', '', 'chat-msg-meta');
    const edit = button('编辑', () => void branch(selected, turn, true), 'chat-action chat-message-action');
    const fork = button('分支', () => void branch(selected, turn), 'chat-action chat-message-action');
    const requestSlot = element('div', '', 'chat-trace-slot');
    const responseSlot = element('div', '', 'chat-trace-slot');
    const trace = element('ol', '', 'chat-inline-trace');
    trace.id = 'chat-trace-' + turn.id;
    trace.hidden = true;
    trace.setAttribute('aria-label', '本轮工具链路');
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
      control.append(element('span', '工具链路'));
      const chevron = element('span', '⌄', 'chat-trace-chevron');
      chevron.setAttribute('aria-hidden', 'true');
      control.append(chevron);
      control.setAttribute('aria-label', (position === 'request' ? '请求' : '回复') + '工具链路');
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
    const assistantMeta = element('div', '', 'chat-msg-meta');
    const finishTime = element('time');
    assistantMeta.append(element('span', 'O2 审核 Agent', 'chat-voice'), finishTime);
    const answer = element('div', '', 'chat-bubble');
    const responseMeta = element('div', '', 'chat-msg-meta chat-response-meta');
    responseMeta.append(responseTrace);
    assistant.append(assistantMeta, answer, responseMeta, responseSlot);
    block.append(user, assistant);
    const nodes = { block, edit, fork, requestTrace, responseTrace, duration, finishTime, requestSlot, responseSlot, trace, answer, turn };
    return nodes;
  }

  function render() {
    if (!shown) return;
    $('chat-empty').hidden = !loadStatus.hidden || turns.length > 0;
    const target = $('chat-messages');
    const atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 120;
    const first = !target.childElementCount;
    for (const turn of turns) {
      let nodes = turnNodes.get(turn.id);
      if (!nodes) {
        nodes = createTurn(turn);
        if (turn.state === 'running') nodes.block.dataset.entrance = '';
        turnNodes.set(turn.id, nodes);
        target.append(nodes.block);
      }
      const previous = nodes.turn;
      const lastStep = turn.steps.at(-1);
      const previousStep = previous.steps.at(-1);
      if (!motionReduced() && previous !== turn && previous.state === 'running' &&
          (turn.state !== 'running' || (lastStep && (lastStep.at !== previousStep?.at || lastStep.kind !== previousStep?.kind) &&
            ['tool_start', 'approval_wait', 'audit_result'].includes(lastStep.kind)))) {
        nodes.answer.classList.remove('chat-stage-pulse');
        void nodes.answer.offsetWidth;
        nodes.answer.classList.add('chat-stage-pulse');
      }
      nodes.turn = turn;
      nodes.block.dataset.state = turn.state;
      nodes.edit.disabled = nodes.fork.disabled = running();
      nodes.finishTime.hidden = !turn.finished_at;
      nodes.finishTime.textContent = stamp(turn.finished_at);
      if (turn.state !== 'running') nodes.duration.textContent = elapsed(turn.started_at, turn.finished_at ?? Date.now());
      const pending = turn === turns.at(-1) && turn.state === 'running' ? approvals : [];
      const key = JSON.stringify([turn.answer, turn.error, turn.state, pending]);
      if (nodes.answerKey !== key) {
        nodes.answerKey = key;
        const pieces = [];
        if (turn.answer) pieces.push(replyText(turn.answer));
        if (turn.error) pieces.push(element('div', turn.error, 'chat-problem'));
        if (!pieces.length && !pending.length) {
          const label = turn.state === 'running' ? '正在运行' : '本轮已结束';
          const status = element('span', label, turn.state === 'running' ? 'chat-working' : 'chat-muted');
          status.setAttribute('role', 'status');
          pieces.push(status);
        }
        for (const request of pending) {
          const row = element('div', '', 'chat-approval');
          const buttons = element('div');
          buttons.append(button('跳过', (event) => void decide(request.id, false, event.currentTarget)),
            button('允许', (event) => void decide(request.id, true, event.currentTarget), 'chat-action chat-save'));
          row.append(element('strong', request.tool), element('p', request.detail), buttons);
          pieces.push(row);
        }
        nodes.answer.replaceChildren(...pieces);
      }
      syncTrace(nodes);
    }
    if (atBottom || first) scroll.scrollTop = scroll.scrollHeight;
    controls();
    updateClock();
    updateJump();
  }

  async function fetchDetail(id, expected) {
    const request = ++detailRequest;
    const detail = await api(endpoint(id));
    if (expected !== ticket || request !== detailRequest || selected?.id !== id || !shown) return;
    const changed = selected.title !== detail.session.title || selected.updated_at !== detail.session.updated_at;
    loadStatus.hidden = true;
    selected = detail.session;
    turns = detail.turns;
    approvals = detail.approvals;
    if (changed) void loadList().catch(() => {});
    render();
  }

  async function poll() {
    if (!shown || !selected) return;
    const id = selected.id;
    const same = ticket;
    clearTimeout(refresh);
    try { await fetchDetail(id, same); }
    catch (error) {
      if (shown && same === ticket) {
        loadStatus.hidden = true;
        controls();
        message(error.message, 'error');
      }
    }
    finally {
      if (shown && same === ticket && running()) {
        clearTimeout(refresh);
        refresh = setTimeout(poll, 650);
      }
    }
  }

  async function select(id) {
    const next = sessions.find((item) => item.id === id);
    if (!next) return;
    const focusedRow = document.activeElement?.matches('.chat-thread');
    const expected = ++ticket;
    loadStatus.hidden = false;
    clearTimeout(refresh);
    selected = next;
    sessionStorage.setItem(sessionKey, id);
    if (location.hash.startsWith('#chat?session=') && new URLSearchParams(location.hash.split('?')[1]).get('session') !== id)
      history.replaceState(history.state,'','#chat?session='+id);
    turns = [];
    approvals = [];
    turnNodes.clear();
    $('chat-messages').replaceChildren();
    for (let parent = next.fork_id; parent; parent = sessions.find((item) => item.id === parent)?.fork_id) folded.delete(parent);
    mode.value = next.mode;
    model.value = next.model;
    prompt.value = draft().text;
    message();
    if (mobile.matches) setRail(false);
    composerFiles();
    const nextRow = document.getElementById('chat-row-' + id);
    if (nextRow) {
      const previous = layout.querySelector('.chat-thread-line[data-active=true]');
      if (previous) {
        previous.dataset.active = 'false';
        previous.querySelector('.chat-thread').removeAttribute('aria-current');
      }
      nextRow.dataset.active = 'true';
      nextRow.querySelector('.chat-thread').setAttribute('aria-current', 'true');
    } else renderRail();
    render();
    if (focusedRow) {
      const focusTarget = mobile.matches ? railToggle : layout.querySelector('.chat-thread[aria-current]');
      focusTarget?.focus({ preventScroll: true });
    }
    await poll();
    if (expected === ticket) scroll.scrollTop = scroll.scrollHeight;
  }

  async function ensure() {
    if (selected) return selected;
    const pending = draft();
    const expected = ticket;
    if (!creating) creating = api('/api/chat', { mode: mode.value, model: model.value }).then((next) => {
      sessions = [next, ...sessions];
      drafts.set(next.id, pending);
      drafts.delete('');
      if (!selected && expected === ticket) {
        selected = next;
        sessionStorage.setItem(sessionKey, next.id);
      }
      renderRail();
      controls();
      return next;
    }).finally(() => { creating = undefined; });
    return creating;
  }

  async function newChat() {
    const control = $('chat-new');
    if (control.disabled) return;
    control.disabled = true;
    message();
    try {
      const next = await api('/api/chat', { mode: mode.value, model: model.value });
      sessions = [next, ...sessions];
      archiveView = false;
      search.value = '';
      await select(next.id);
      prompt.focus();
    } catch (error) {
      message(error.message, 'error');
      railNotice(error.message, 'error');
    } finally { control.disabled = false; }
  }

  async function branch(from, turn, edit = false) {
    if (!from || forkInFlight || (from.id === selected?.id && running())) return;
    forkInFlight = true;
    message();
    try {
      const next = await api(endpoint(from.id) + '/branch', { through: turn?.id, before: edit });
      sessions = [next, ...sessions];
      archiveView = false;
      search.value = '';
      if (edit) drafts.set(next.id, { text: turn.prompt, files: [...turn.files] });
      await select(next.id);
      prompt.focus();
    } catch (error) { message(error.message, 'error'); }
    finally { forkInFlight = false; }
  }

  async function uploadFile(id, file, capacity, retry = true) {
    const path = endpoint(id) + '/upload?' + new URLSearchParams({ name: file.webkitRelativePath || file.name, capacity });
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
      problems.push(file.name + '：' + (/^\.(exe|msi|bat|cmd|ps1|dll|com|scr)$/i.test(ext)
        ? '可执行文件无法作为审核材料，请改传截图、PDF 或原始文件。'
        : '格式暂不支持，请上传图片、PDF、文档或常用压缩包。'));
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
    let added = 0;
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
          added += saved.members?.length ?? 1;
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
      else if (added) uploadNotice(currentDraft, '已添加 ' + added + ' 份材料。', 'ok');
      uploads -= 1;
      controls();
    }
  }

  async function send() {
    if ($('chat-send').disabled) return;
    const currentDraft = draft();
    const outgoing = { prompt: prompt.value, files: currentDraft.files.flatMap(({ id }) => id ? [id] : []), mode: mode.value, model: model.value };
    sending = true;
    controls();
    message();
    try {
      const current = await ensure();
      const key = JSON.stringify([current.id, outgoing]);
      if (sendAttempt?.key !== key) sendAttempt = { key, id: crypto.randomUUID() };
      const turn = await api(endpoint(current.id) + '/send', { ...outgoing, turn_id: sendAttempt.id });
      sendAttempt = undefined;
      if (currentDraft.text === outgoing.prompt) currentDraft.text = '';
      const sentFiles = new Set(outgoing.files);
      currentDraft.files = currentDraft.files.filter(({ id }) => !sentFiles.has(id));
      if (selected?.id === current.id) {
        prompt.value = currentDraft.text;
        if (!turns.some((entry) => entry.id === turn.id)) turns.push(turn);
        composerFiles();
        render();
        scroll.scrollTop = scroll.scrollHeight;
        await poll();
      }
    } catch (error) { message(error.message, 'error'); }
    finally { sending = false; controls(); }
  }

  $('chat-new').addEventListener('click', () => void newChat());
  $('chat-recent').addEventListener('click', () => { archiveView = false; renderRail(); });
  $('chat-archived').addEventListener('click', () => { archiveView = true; renderRail(); });
  search.addEventListener('input', () => renderRail());
  $('chat-restore').addEventListener('click', () => void organize(selected, { archived: false }));
  $('chat-parent').addEventListener('click', () => { if (selected?.fork_id) void select(selected.fork_id); });
  $('chat-proof-close').addEventListener('click', () => dismissDialog($('chat-proof-dialog'), 'chat-dialog-out'));
  railToggle.addEventListener('click', () => {
    const open = layout.dataset.rail !== 'open';
    setRail(open);
    if (mobile.matches && open) $('chat-new').focus({ preventScroll: true });
    if (!mobile.matches) {
      desktopRailOpen = open;
      localStorage.setItem('o2-chat-rail', open ? 'open' : 'compact');
    }
  });
  const closeDrawer = () => {
    setRail(false);
    railToggle.focus({ preventScroll: true });
  };
  railScrim.addEventListener('click', closeDrawer);
  layout.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !mobile.matches || layout.dataset.rail !== 'open'
      || menu.matches(':popover-open') || palette.matches(':popover-open') || layout.querySelector('dialog[open]')) return;
    closeDrawer();
  });
  mobile.addEventListener('change', () => setRail(!mobile.matches && desktopRailOpen));
  scroll.addEventListener('scroll', updateJump, { passive: true });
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

  function populateChoices(menu, toggle, choices, selected, details = {}) {
    menu.setAttribute('role','menu');
    const options = Object.entries(choices).map(([value, [label, description]]) => {
      const option = button('', () => {
        selected.value = value;
        menu.hidePopover();
        controls();
        toggle.focus({ preventScroll: true });
      }, '');
      option.dataset.value = value;
      option.setAttribute('role','menuitemradio');
      option.setAttribute('aria-checked',String(selected.value === value));
      const text = element('span',label);
      text.append(element('small',details[value] ? description + ' · ' + details[value] : description));
      option.append(text, element('i','','chat-picker-check'));
      return option;
    });
    menu.replaceChildren(...options);
  }

  const modelMenu = $('chat-model-menu');
  const modeMenu = $('chat-mode-menu');
  function populateModelMenu() { populateChoices(modelMenu, chooseModel, modelChoices, model, modelIds); }
  populateModelMenu();
  populateChoices(modeMenu, chooseMode, modes, mode);
  installPicker(modelMenu, chooseModel);
  installPicker(modeMenu, chooseMode, true);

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
  $('chat-start-upload').addEventListener('click', () => $('chat-file').click());
  for (const picker of [$('chat-file'), $('chat-folder')]) picker.addEventListener('change', (event) => {
    const items = [...event.currentTarget.files];
    event.currentTarget.value = '';
    void addFiles(items);
  });
  const composer = $('chat-compose');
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
  composer.addEventListener('submit', (event) => { event.preventDefault(); void send(); });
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
  });
  $('chat-cancel').addEventListener('click', async (event) => {
    const control = event.currentTarget;
    control.disabled = true;
    try { await api(endpoint() + '/cancel', {}); await poll(); }
    catch (error) { message(error.message, 'error'); }
    finally { control.disabled = false; }
  });
  const dialog = $('chat-name-dialog');
  function openRename(session) {
    renameId = session.id;
    $('chat-name-input').value = session.title;
    dialog.showModal();
    $('chat-name-input').select();
  }
  $('chat-name-cancel').addEventListener('click', () => dismissDialog(dialog, 'chat-dialog-out'));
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
  setRail(!mobile.matches && desktopRailOpen);

  return {
    async enter() {
      shown = true;
      clearInterval(clock);
      clock = setInterval(updateClock, 1000);
      try {
        const { models, configured } = await api('/api/chat/models');
        if (!shown) return;
        modelIds = Object.fromEntries(models.map(entry => [entry.id, entry.label]));
        populateModelMenu();
        controls();
        const modelStatus = $('chat-model-status');
        modelStatus.hidden = false;
        modelStatus.dataset.ready = String(configured);
        modelStatus.textContent = configured ? '模型已配置' : '模型待配置';
        await loadList();
        if (!shown) return;
        const currentSessions = sessions.filter((session) => !session.archived_at);
        const last = currentSessions.find(({ id }) => id === sessionStorage.getItem(sessionKey)) ?? currentSessions[0];
        const params = new URLSearchParams(location.hash.split('?')[1]);
        const requested = params.get('session');
        if (requested && sessions.some(item => item.id === requested)) await select(requested);
        else if (requested) { message('该会话不存在或不属于当前账号。','error'); return; }
        else if (selected) await poll();
        else if (last && !draft().text && !uploads && !sending) await select(last.id);
        else render();
        const rule = params.get('rule');
        if (rule && /^[A-Z][A-Z0-9]{0,31}@\d+(\.\d+)*$/.test(rule)) {
          prompt.value = [draft().text, '请按项目记忆中的 ' + rule + ' 审核商品，并告知需要哪些材料和申报字段。'].filter(Boolean).join('\n');
          prompt.dispatchEvent(new Event('input'));
          params.delete('rule');
          history.replaceState(history.state, '', '#chat' + (params.size ? '?' + params : ''));
          prompt.focus({ preventScroll: true });
        }
        if (!configured) message('可以先添加材料。管理员配置模型密钥后，即可在会话里开始审核。');
      } catch (error) { if (shown) message(error.message, 'error'); }
    },
    leave() {
      shown = false;
      ticket += 1;
      clearTimeout(refresh);
      clearInterval(clock);
      if (mobile.matches) setRail(false);
      if (palette.matches(':popover-open')) palette.hidePopover();
    },
  };
}
