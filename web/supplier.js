import { updateMetricValue } from './motion.js';
import { api, element, errorView, refreshSession, stateView } from './states.js';

const $ = (id) => document.getElementById(id);
const root = '/api/chat/supplier';
const states = { waiting: '待回件', review: '待复核', closed: '已结单' };
const roles = {
  package_photos: '包装照片',
  product_photos: '商品照片',
  tag_photos: '附签照片',
  certificate_pages: '证明文件',
};
const link = (text, href, style = 'text-link') => Object.assign(element('a', text, style), { href });
const options = (select, values) =>
  select.replaceChildren(...values.map(([text, value]) => new Option(text, value)));
function field(text, input) {
  const label = element('label', text, 'supplier-field');
  label.append(input);
  return label;
}
function remark() {
  const input = element('textarea');
  input.required = true;
  input.maxLength = 500;
  input.rows = 2;
  return input;
}
async function uploadReceipt(path, file, retry = true) {
  if (file.size > 8 * 1024 * 1024) throw new Error('单个回件不能超过 8 MB。');
  const res = await fetch(path, { method: 'POST', body: file, signal: AbortSignal.timeout(45000) });
  if (res.status === 401 && retry && (await refreshSession())) return uploadReceipt(path, file, false);
  const body = await res.json();
  if (!res.ok) throw Object.assign(new Error(body.message || '回件上传失败。'), { status: res.status });
  return body;
}
export function installSupplier({ sourceImage, button, panel }) {
  let visit = 0;
  let retryKey;
  let previousInput;
  const content = $('supplier-content');
  const alert = $('supplier-alert');

  async function act(form, work, expected) {
    const controls = [...form.querySelectorAll('button,input,textarea,select')].filter((el) => !el.disabled);
    controls.forEach((el) => (el.disabled = true));
    alert.textContent = '正在保存…';
    try {
      const row = await work();
      if (expected !== visit || !location.hash.startsWith('#supplier')) return;
      const hash = '#supplier?id=' + row.id;
      if (location.hash === hash) await enter();
      else location.hash = hash;
    } catch (error) {
      if (expected === visit)
        errorView(alert, error, { compact: true, ...(error.status === 409 ? { retry: enter } : {}) });
    } finally {
      controls.forEach((el) => (el.disabled = false));
    }
  }

  function draft(tasks, params, expected) {
    const form = element('form', '', 'supplier-form');
    const unit = element('select'),
      material = element('select'),
      issue = element('select'),
      note = remark();
    unit.required = material.required = true;
    const rule = element('details', '', 'supplier-rule'),
      ruleCopy = element('p');
    rule.append(element('summary', '本次规则原文'), ruleCopy);
    const preview = element('div', '', 'supplier-preview');
    const submit = element('button', '让 Agent 生成补件单', 'button primary');
    const sourceStatus = element('div');
    const find = element('input');
    find.type = 'search';
    find.placeholder = '搜索规则或审核单元';
    let sources = [],
      request = 0,
      artifact = '';
    function paintSource() {
      const item = sources[material.selectedIndex];
      preview.replaceChildren();
      if (item)
        preview.append(
          sourceImage(
            unit.value,
            item.material_id,
            (roles[item.role] || item.role) + ' · 第 ' + item.page_index + ' 页',
            undefined,
            true,
            item.page_index,
          ),
        );
      submit.disabled = !item;
    }
    async function load() {
      const seq = ++request;
      submit.disabled = true;
      sources = [];
      material.replaceChildren();
      preview.replaceChildren();
      ruleCopy.textContent = '';
      sourceStatus.replaceChildren();
      if (!unit.value) {
        sourceStatus.textContent = '没有匹配的单元，请调整搜索。';
        return;
      }
      try {
        const d = await api('/api/task?' + new URLSearchParams({ unit: unit.value }));
        if (seq !== request || expected !== visit) return;
        ruleCopy.textContent = d.title + ' · ' + d.rule;
        sources = d.materials;
        artifact = d.version;
        options(
          material,
          sources.map((m, i) => [
            (roles[m.role] || m.role) + ' · 第 ' + m.page_index + ' 页 · ' + m.material_id.slice(-8),
            i,
          ]),
        );
        const index = sources.findIndex(
          (m) => m.material_id === params.get('material') && String(m.page_index) === params.get('page'),
        );
        if (index >= 0) material.selectedIndex = index;
        if (!sources.length) sourceStatus.textContent = '该单元没有可引用的源页，请选择有材料的单元。';
        paintSource();
      } catch (error) {
        if (seq === request && expected === visit) errorView(sourceStatus, error, { retry: load });
      }
    }
    function filter() {
      const available = tasks.filter((t) =>
        (t.rule_id + '@' + t.rule_version + ' ' + t.audit_unit_id)
          .toLowerCase()
          .includes(find.value.trim().toLowerCase()),
      );
      options(
        unit,
        available.map((t) => [t.rule_id + '@' + t.rule_version + ' · ' + t.audit_unit_id, t.audit_unit_id]),
      );
      if (available.some((t) => t.audit_unit_id === params.get('unit'))) unit.value = params.get('unit');
      void load();
    }
    options(issue, [
      ['字段不可读', 'blurred'],
      ['页面不完整', 'cropped'],
      ['型号关联待确认', 'mismatch'],
    ]);
    note.placeholder = '例如：请补拍 B 组件型号末位，同时保留包装上的商品编号';
    find.oninput = filter;
    unit.onchange = load;
    material.onchange = paintSource;
    form.append(
      element('h2', '开具补件要求'),
      field('查找商品', find),
      field('审核单元', unit),
      rule,
      field('需要补证的原页', material),
      sourceStatus,
      preview,
      field('补件原因', issue),
      field('待核字段及位置', note),
      submit,
    );
    form.onsubmit = (e) => {
      e.preventDefault();
      const m = sources[material.selectedIndex];
      if (!m) return;
      const args = {
        unit: unit.value,
        artifact_version: artifact,
        material: m.material_id,
        page: m.page_index,
        issue: issue.value,
        note: note.value.trim(),
      };
      if (!args.note) {
        note.focus();
        return;
      }
      const key = JSON.stringify(args);
      if (key !== previousInput) {
        retryKey = crypto.randomUUID();
        previousInput = key;
      }
      void act(
        form,
        async () => {
          const row = await api(root, { ...args, request_id: retryKey });
          previousInput = undefined;
          return row;
        },
        expected,
      );
    };
    content.replaceChildren(form);
    filter();
  }

  function display(row, expected) {
    const b = row.brief;
    const summary = element('div', '', 'case-heading');
    summary.append(
      element('span', states[row.state], 'case-state'),
      element('h2', b.note),
      element('p', b.rule + ' @ ' + b.version + ' · ' + b.issue + ' · 第 ' + b.page + ' 页'),
    );
    const letter = element('details', '', 'supplier-rule');
    letter.open = row.state === 'waiting';
    letter.append(element('summary', '中英补件要求'), element('pre', b.letter));
    const original = element('details', '', 'supplier-rule');
    original.append(
      element('summary', '查看原页和建单时的规则'),
      element('p', b.ruleTitle + ' · ' + b.ruleText),
    );
    original.ontoggle = () => {
      if (original.open && !original.querySelector('figure'))
        original.append(
          sourceImage(b.unit, b.material, b.issue + ' · 第 ' + b.page + ' 页', undefined, true, b.page),
        );
    };
    const download = button(
      '下载中英补件单',
      () => {
        const url = URL.createObjectURL(new Blob([b.letter], { type: 'text/plain;charset=utf-8' }));
        const a = link('', url);
        a.download = '补件单-' + b.rule + '-' + row.id.slice(0, 8) + '.txt';
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
      },
      'button small',
    );
    const actions = element('div', '', 'actions');
    actions.append(link('打开关联 Agent 会话', '#chat?session=' + row.id, 'button primary'), download);
    content.replaceChildren(summary, actions, letter, original);
    if (row.review_note) content.append(element('p', '复核意见 · ' + row.review_note, 'case-note'));
    if (row.receipt)
      content.append(link('查看回件 · ' + row.receipt.name, '/api/chat/files/' + row.receipt.id, 'case-file'));
    if (row.state === 'closed') return;
    const form = element('form', '', 'supplier-form receipt-form');
    if (row.state === 'waiting') {
      const input = element('input');
      input.type = 'file';
      input.required = true;
      input.accept = '.pdf,.png,.jpg,.jpeg,.webp,.bmp,.docx,.xlsx,.txt,.md,.csv,.tsv,.json,.jsonl,.xml,.yaml,.yml';
      const submit = element('button', '登记回件', 'button primary');
      form.append(field('供应商回件（单个文件，最多 8 MB）', input), submit);
      form.onsubmit = (e) => {
        e.preventDefault();
        const file = input.files[0];
        if (file)
          void act(
            form,
            () =>
              uploadReceipt(
                root +
                  '/' +
                  row.id +
                  '/receipt?' +
                  new URLSearchParams({ revision: row.revision, name: file.name }),
                file,
              ),
            expected,
          );
      };
    } else {
      const note = remark();
      note.placeholder = '写明回件中可确认的字段、页码，或仍需补交的内容';
      const accept = element('button', '确认回件并结单', 'button primary'),
        retry = element('button', '要求重补', 'button');
      form.append(field('员工复核意见', note), accept, retry);
      form.onsubmit = (e) => {
        e.preventDefault();
        const args = { accept: e.submitter === accept, note: note.value };
        void act(form, () => api(root + '/' + row.id + '/review?revision=' + row.revision, args), expected);
      };
    }
    content.append(form);
  }

  async function enter() {
    const expected = ++visit;
    const params = new URLSearchParams(location.hash.split('?')[1]);
    alert.replaceChildren();
    stateView(content, 'loading', { compact: true });
    await panel(
      'supplier-list',
      async () => {
        try {
          return await api(root);
        } catch (error) {
          if (expected === visit) errorView(content, error, { retry: enter });
          throw error;
        }
      },
      (rows) => {
        if (expected !== visit || !location.hash.startsWith('#supplier')) return;
        const list = $('supplier-list');
        list.replaceChildren();
        const selected = params.has('new') ? null : params.get('id') || rows[0]?.id;
        for (const row of rows) {
          const a = link('', '#supplier?id=' + row.id, 'case-row');
          a.append(
            element('span', states[row.state]),
            element('strong', row.brief.note),
            element('small', row.brief.rule + ' @ ' + row.brief.version + ' · ' + row.brief.issue),
          );
          if (row.id === selected) a.setAttribute('aria-current', 'page');
          list.append(a);
        }
        if (!rows.length)
          stateView(list, 'empty', {
            title: '还没有补证单',
            detail: '开单后，回件状态会显示在这里。',
            compact: true,
          });
        if (selected) {
          const row = rows.find((item) => item.id === selected);
          if (row) {
            const loadDetail = async () => {
              try {
                const detail = await api(root + '/' + row.id);
                if (expected === visit) display(detail, expected);
              } catch (error) {
                if (expected === visit) errorView(content, error, { retry: loadDetail });
              }
            };
            void loadDetail();
          } else
            stateView(content, 'missing', {
              title: '该补证单不存在',
              actions: [{ label: '回到我的补证单', href: '#supplier' }],
            });
        } else {
          const load = async () => {
            try {
              const tasks = await api('/api/tasks');
              if (expected === visit) draft(tasks, params, expected);
            } catch (error) {
              if (expected === visit) errorView(content, error, { retry: load });
            }
          };
          void load();
        }
      },
    );
  }
  return enter;
}

export async function profileWork({ operator, panel, runDetail, button, time }) {
  const target = $('profile-work-data');
  const previousCounts = new Map([...target.querySelectorAll('.work-stat')].map(stat => [
    stat.querySelector('strong').textContent, stat.querySelector('b').textContent,
  ]));
  await panel(
    'profile-work-data',
    async () =>
      Promise.all([api('/api/runs?mine=1'), operator ? [] : api(root), operator ? [] : api('/api/chat')]),
    ([runs, cases, chats]) => {
      const review = cases.filter(item => item.state === 'review');
      const waiting = cases.filter(item => item.state === 'waiting');
      const active = chats.filter(item => !item.archived_at);
      const failed = runs.filter(item => item.state === 'error');
      const caseHref = item => '#supplier?id=' + encodeURIComponent(item.id);
      const chatHref = item => '#chat?session=' + encodeURIComponent(item.id);
      const runAction = (run, label, style) => button(label, () => runDetail(run.run_id), style);

      const focus = element('section', '', 'work-focus');
      const queue = element('section', '', 'work-queue');
      const feed = element('section', '', 'work-feed');
      const primary = (label, href) => link(label, href, 'work-action');
      let title, detail, action;
      if (review.length || waiting.length) {
        const item = review[0] || waiting[0];
        title = review.length ? '复核供应商回件' : '跟进供应商补证';
        detail = item.brief.rule + ' @ ' + item.brief.version + ' · ' + item.brief.note;
        action = primary(review.length ? '打开待复核回件' : '查看补件要求', caseHref(item));
      } else if (operator && failed.length) {
        title = '查看最近的执行错误';
        detail = failed[0].rule_id + ' @ ' + failed[0].rule_version + ' · ' + time(failed[0].created_at);
        action = runAction(failed[0], '查看错误详情', 'work-action');
      } else if (active.length) {
        title = '继续最近的会话';
        detail = active[0].title;
        action = primary('回到 Agent 会话', chatHref(active[0]));
      } else if (runs.length) {
        title = '回看最近一次审核';
        detail = runs[0].rule_id + ' @ ' + runs[0].rule_version + ' · ' + time(runs[0].created_at);
        action = runAction(runs[0], '打开审核记录', 'work-action');
      } else {
        title = '开始第一件商品审核';
        detail = '先选定商品和规则版本，再展开原始材料。';
        action = primary('选择审核单元', operator ? '#audit?area=operations' : '#audit');
      }
      const arrow = () => {
        const icon = element('span', '↗', 'work-arrow');
        icon.setAttribute('aria-hidden', 'true');
        return icon;
      };
      action.append(arrow());
      focus.append(element('h2', '工作摘要'), element('h3', title), element('p', detail), action);
      queue.append(element('h3', operator ? '我的运行' : '我的队列'));
      const groups = operator ? [
        ['最近运行', runs, '#history', '最近 100 条内'],
        ['执行错误', failed, '#history', '最近 100 条内'],
      ] : [
        ['待供应商回件', waiting, waiting.length ? caseHref(waiting[0]) : '#supplier', '补证单'],
        ['待人工复核', review, review.length ? caseHref(review[0]) : '#supplier', '回件'],
        ['当前会话', active, '#chat', '未归档'],
      ];
      for (const [label, items, href, caption] of groups) {
        const stat = items === failed && items.length ? runAction(items[0], '', 'work-stat') : link('', href, 'work-stat');
        const text = element('span');
        text.append(element('strong', label), element('small', caption));
        stat.append(text, element('b', previousCounts.get(label) ?? '—'), arrow());
        queue.append(stat);
      }
      const events = [
        ...cases.map(item => ({ kind: states[item.state], title: item.brief.note, at: item.updated_at, href: caseHref(item) })),
        ...active.map(item => ({ kind: 'Agent 会话', title: item.title, at: item.updated_at, href: chatHref(item) })),
        ...runs.map(item => ({ kind: '商品审核', title: item.rule_id + ' @ ' + item.rule_version, at: item.created_at, run: item })),
      ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 3);
      feed.append(element('h3', '最近动态'));
      if (events.length) {
        const list = element('ul');
        for (const event of events) {
          const li = element('li');
          const entry = event.run ? runAction(event.run, '', 'work-event') : link('', event.href, 'work-event');
          const date = element('time', time(event.at));
          date.dateTime = event.at;
          entry.append(element('small', event.kind), element('strong', event.title), date, arrow());
          li.append(entry);
          list.append(li);
        }
        feed.append(list);
      } else {
        feed.append(element('p', operator ? '执行一次商品审核后，可在这里重新打开记录。' : '开始审核、会话或补证后，可在这里接着处理。'));
      }
      target.replaceChildren(focus, queue, feed);
      const values = queue.querySelectorAll('.work-stat b');
      groups.forEach((group, index) => updateMetricValue(values[index], String(group[1].length)));
    },
  );
}
