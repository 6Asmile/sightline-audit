import { api, element, refreshSession } from './states.js';
import { dismissDialog, updateMetricValue } from './motion.js';

const $ = (id) => document.getElementById(id);
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' });
const modes = {
  full: '自动调用当前 Agent 的审核与材料工具',
  llm: '由模型选工具，材料读取或审核前确认',
  manual: '每次工具调用都需要确认',
};
const toolNames = { find_audit_units: '查找审核单元', read_audit_rule: '读取指定规则', run_product_audit: '执行商品审核', read_chat_attachment: '读取会话附件' };
const eventNames = { model_start: '模型请求', model_end: '模型响应', tool_start: '调用工具', tool_end: '工具返回',
  approval_wait: '等待授权', approval_decision: '权限决定', finish: '回复完成', failure: '运行中断', audit_result: '审核结论' };
const labels = { pass: '通过', reject: '驳回', ambiguous: '不确定' };
const imageTypes = new Set(['image/png', 'image/jpeg']);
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
  const mode = $('chat-mode');
  const model = $('chat-model');
  const scroll = $('chat-scroll');
  const conversation = layout.querySelector('.chat-conversation');
  const menu = $('chat-thread-menu');
  const railToggle = $('chat-rail-toggle');
  const railScrim = $('chat-rail-scrim');
  const palette = $('chat-palette');
  const paletteToggle = $('chat-palette-toggle');
  const jump = $('chat-jump');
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
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const sessionKey = 'o2-active-chat';
  let desktopRailOpen = localStorage.getItem('o2-chat-rail') !== 'compact';

  function message(text = '', tone = 'plain') {
    const target = $('chat-feedback');
    target.hidden = !text;
    target.textContent = text;
    target.dataset.tone = tone;
  }

  function controls() {
    const active = running();
    const files = draft().files;
    $('chat-send').disabled = sending || files.some((file) => !file.id) || active || !(prompt.value.trim() || files.length);
    $('chat-send').hidden = active;
    $('chat-cancel').hidden = !active;
    $('chat-parent').hidden = !selected?.fork_id;
    $('chat-title').textContent = selected?.title ?? '新会话';
    mode.title = modes[mode.value];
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
      file.state === 'uploading' ? '上传中…' : file.state === 'error' ? '上传失败' : fileSize(file.size)));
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

  function composerFiles() {
    const current = draft();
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
    const ids = new Set(sessions.map(({ id }) => id));
    const groups = new Map([[null, []]]);
    for (const session of sessions) {
      const parent = ids.has(session.fork_id) ? session.fork_id : null;
      if (!groups.has(parent)) groups.set(parent, []);
      groups.get(parent).push(session);
    }
    function thread(session, depth = 0) {
      const item = element('li', '', 'chat-thread-item');
      const line = element('div', '', 'chat-thread-line');
      const children = groups.get(session.id) ?? [];
      line.style.setProperty('--depth', Math.min(depth, 4));
      line.dataset.active = String(session.id === selected?.id);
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
      } else line.append(element('span', depth ? '↳' : '', 'chat-thread-stem'));
      const row = button('', () => void select(session.id), 'chat-thread');
      row.title = session.title + ' · ' + stamp(session.updated_at, day);
      row.append(element('strong', session.title));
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
    if (!sessions.length) list.replaceChildren(element('p', '暂无会话', 'chat-muted'));
    else {
      const roots = element('ul', '', 'chat-thread-tree');
      roots.append(...groups.get(null).map((session) => thread(session)));
      list.replaceChildren(roots);
    }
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
    menu.replaceChildren(...items);
    const area = anchor.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(area.right + 6, innerWidth - 184)) + 'px';
    menu.style.top = Math.max(8, Math.min(area.top, innerHeight - 136)) + 'px';
    menu.showPopover();
    items[0].focus({ preventScroll: true });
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
    if (step.kind === 'audit_result') {
      try {
        const result = JSON.parse(step.detail);
        row.append(element('strong', labels[result.label] ?? '审核结束', 'chat-verdict'));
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
    const source = '/api/material?' + new URLSearchParams({ unit, id: proof.material_id });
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
          if (room < 156) scroll.scrollBy({ top: 156 - room, behavior: reduced.matches ? 'instant' : 'smooth' });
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
    $('chat-empty').hidden = turns.length > 0;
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
    const rename = selected.title !== detail.session.title;
    selected = detail.session;
    turns = detail.turns;
    approvals = detail.approvals;
    if (rename) void loadList().catch(() => {});
    render();
  }

  async function poll() {
    if (!shown || !selected) return;
    const id = selected.id;
    const same = ticket;
    clearTimeout(refresh);
    try { await fetchDetail(id, same); }
    catch (error) { if (same === ticket) message(error.message, 'error'); }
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
    ticket += 1;
    clearTimeout(refresh);
    selected = next;
    sessionStorage.setItem(sessionKey, id);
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
    renderRail();
    render();
    await poll();
    scroll.scrollTop = scroll.scrollHeight;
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
    message();
    try {
      const next = await api('/api/chat', { mode: mode.value, model: model.value });
      sessions = [next, ...sessions];
      await select(next.id);
      prompt.focus();
    } catch (error) { message(error.message, 'error'); }
  }

  async function branch(from, turn, edit = false) {
    if (!from || forkInFlight || (from.id === selected?.id && running())) return;
    forkInFlight = true;
    message();
    try {
      const next = await api(endpoint(from.id) + '/branch', { through: turn?.id, before: edit });
      sessions = [next, ...sessions];
      if (edit) drafts.set(next.id, { text: turn.prompt, files: [...turn.files] });
      await select(next.id);
      prompt.focus();
    } catch (error) { message(error.message, 'error'); }
    finally { forkInFlight = false; }
  }

  async function uploadFile(id, file, retry = true) {
    const path = endpoint(id) + '/upload?' + new URLSearchParams({ name: file.name });
    const response = await fetch(path, { method: 'POST', body: file, signal: AbortSignal.timeout(45000) });
    if (response.status === 401 && retry && await refreshSession()) return uploadFile(id, file, false);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || '附件上传失败。');
    return data;
  }

  async function addFiles(items) {
    if (!items.length) return;
    const currentDraft = draft();
    const capacity = 8 - currentDraft.files.length;
    const staged = items.slice(0, capacity).map((file) => {
      const media = /\.png$/i.test(file.name) ? 'image/png' : /\.jpe?g$/i.test(file.name) ? 'image/jpeg' : file.type;
      return { file, card: { name: file.name, size: file.size, state: 'uploading', media_type: media,
        localUrl: imageTypes.has(media) && file.size <= 8 * 1048576 ? URL.createObjectURL(file) : undefined } };
    });
    message(items.length > capacity ? '每条消息最多添加 8 个文件。' : '', 'error');
    if (!staged.length) return;
    currentDraft.files.push(...staged.map(({ card }) => card));
    uploads += 1;
    composerFiles();
    controls();
    try {
      const current = await ensure();
      for (const { file, card } of staged) {
        if (!currentDraft.files.includes(card)) continue;
        try {
          const saved = await uploadFile(current.id, file);
          if (card.localUrl) URL.revokeObjectURL(card.localUrl);
          Object.assign(card, saved, { state: undefined, localUrl: undefined });
        } catch (error) {
          card.state = 'error';
          if (currentDraft === draft() && currentDraft.files.includes(card)) message(file.name + ' · ' + error.message, 'error');
        }
        if (currentDraft === draft()) composerFiles();
      }
    } catch (error) {
      for (const { card } of staged) card.state = 'error';
      if (currentDraft === draft()) {
        message(error.message, 'error');
        composerFiles();
      }
    }
    finally { uploads -= 1; controls(); }
  }

  async function send() {
    if ($('chat-send').disabled) return;
    const currentDraft = draft();
    const outgoing = { prompt: prompt.value, files: currentDraft.files.map(({ id }) => id), mode: mode.value, model: model.value };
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
    scroll.scrollTo({ top: scroll.scrollHeight, behavior: reduced.matches ? 'instant' : 'smooth' });
    prompt.focus({ preventScroll: true });
  });
  $('chat-attach').addEventListener('click', () => $('chat-file').click());
  $('chat-file').addEventListener('change', (event) => {
    const items = [...event.currentTarget.files];
    event.currentTarget.value = '';
    void addFiles(items);
  });
  const composer = $('chat-compose');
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
  mode.addEventListener('change', controls);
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
    } catch (error) { dialog.close(); message(error.message, 'error'); }
    finally { save.disabled = false; }
  });
  const choices = [...palette.querySelectorAll('input[type=radio]')];
  const paletteKey = 'o2-chat-palette';
  const setPalette = (choice) => {
    document.documentElement.dataset.chatPalette = choice.value;
    layout.dataset.palette = choice.value;
    choice.checked = true;
    paletteToggle.title = '当前配色：' + choice.closest('label').innerText.trim();
  };
  setPalette(choices.find((choice) => choice.value === localStorage.getItem(paletteKey)) ?? choices.find((choice) => choice.defaultChecked));
  palette.addEventListener('toggle', () => paletteToggle.setAttribute('aria-expanded', String(palette.matches(':popover-open'))));
  palette.addEventListener('change', (event) => {
    if (!choices.includes(event.target)) return;
    const choice = event.target;
    localStorage.setItem(paletteKey, choice.value);
    const apply = () => { if (localStorage.getItem(paletteKey) === choice.value) setPalette(choice); };
    if (document.startViewTransition && !reduced.matches) document.startViewTransition(apply);
    else apply();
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
        const current = model.value;
        model.replaceChildren(...models.map((entry) => new Option(entry.label, entry.id)));
        model.value = current;
        await loadList();
        if (!shown) return;
        const last = sessions.find(({ id }) => id === sessionStorage.getItem(sessionKey)) ?? sessions[0];
        if (selected) await poll();
        else if (last && !draft().text && !uploads && !sending) await select(last.id);
        else render();
        if (!configured) message('模型尚未配置，请联系管理员。');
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
