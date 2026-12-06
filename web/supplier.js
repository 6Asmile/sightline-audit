import { icon as uiIcon } from './icons.js';
import { materialPageInput } from './material-input.js';
import { installFileDrop, updateMetricValue } from './motion.js';
import { api, apiPath, element, errorView, readableRuleReferences, refreshSession, ruleVersionLabel, stateView } from './states.js';

const $ = (id) => document.getElementById(id);
const employeeRoot = '/api/chat/supplier';
const operatorRoot = '/api/supplier-cases';
const states = { to_send: '待发送', cancelled: '已取消', waiting: '等供应商回件', review: '待核验', closed: '已完成' };
const issues = {
  blurred: '文字模糊看不清', cropped: '画面被裁切不完整', mismatch: '无法对应到具体商品',
  '字段不可读': '文字模糊看不清', '页面不完整': '画面被裁切不完整', '型号关联待确认': '无法对应到具体商品',
};
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/bmp']);
function statusBadge(state) {
  const badge = element('span', states[state], 'case-state');
  badge.dataset.caseState = state;
  return badge;
}
const roles = {
  label_photos:'标签照片', package_photos: '包装照片',
  product_photos: '商品照片',
  tag_photos: '附签照片',
  certificate_pages: '证明文件',
};
const link = (text, href, style = 'text-link') => Object.assign(element('a', text, style), { href });
const options = (select, values) =>
  select.replaceChildren(...values.map(([text, value]) => new Option(text, value)));
function field(text, input) {
  const label = element('label', text, 'supplier-field');
  input.setAttribute('aria-label',text);
  label.append(input);
  return label;
}

function productPicker(tasks, initial) {
  const select = element('select');
  select.setAttribute('data-select-search','搜索商品、SKU 或规则编号');
  for (const task of tasks) {
    const id=task.audit_unit_id;
    const option = new Option(task.product_name || task.sku || '商品 ' + id.slice(-8).toUpperCase(),id);
    option.dataset.subtitle = ruleVersionLabel(task.rule_id,task.rule_version);
    option.dataset.search = [id,task.sku,task.rule_id+'@'+task.rule_version].filter(Boolean).join(' ');
    select.append(option);
  }
  if (tasks.some(task=>task.audit_unit_id===initial)) select.value=initial;
  return select;
}
function remark() {
  const input = element('textarea');
  input.required = true;
  input.maxLength = 500;
  input.rows = 2;
  return input;
}
async function uploadReceipt(path, file, retry = true) {
  if (file.size > 8 * 1024 * 1024) throw new Error('单个文件不能超过 8 MB。');
  const res = await fetch(path, { method: 'POST', body: file, signal: AbortSignal.timeout(45000) });
  if (res.status === 401 && retry && (await refreshSession())) return uploadReceipt(path, file, false);
  const body = await res.json();
  if (!res.ok) throw Object.assign(new Error(body.message || '新图上传失败。'), { status: res.status });
  return body;
}
export function installSupplier({ sourceImage, openEvidenceViewer, completeRuleLink, button, panel, notify, isOperator = () => false }) {
  let visit = 0;
  let retryKey;
  let previousInput;
  let recheckTimer;
  const content = $('supplier-content');
  const alert = $('supplier-alert');
  const baseRoot = () => isOperator() ? operatorRoot : employeeRoot;

  function directFigure(url, caption, downloadUrl) {
    const figure = element('figure', '', 'figure');
    const previewUrl = url;
    const image = element('img', '', 'receipt-preview-image');
    image.src = previewUrl;
    image.alt = caption;
    image.loading = 'lazy';
    const expand = button('', () => {
      const full = element('figure');
      const original = link('查看原图', previewUrl, 'text-link');
      original.target = '_blank';
      original.rel = 'noopener';
      const cap = element('figcaption', caption + ' · ');
      cap.append(original);
      const frame = element('div', '', 'image-frame');
      frame.dataset.image = 'ready';
      const enlarged = element('img', '', 'evidence-img');
      enlarged.src = previewUrl;
      enlarged.alt = caption;
      frame.append(enlarged);
      full.append(cap, frame);
      openEvidenceViewer(full, caption);
    }, 'receipt-image-open');
    expand.setAttribute('aria-label', '放大查看 ' + caption);
    expand.append(image);
    image.addEventListener('error', () => {
      expand.replaceWith(element('p', '图片暂时无法预览，可下载查看。', 'muted'));
    }, { once: true });
    const cap = element('figcaption', caption);
    if (downloadUrl) cap.append(' ', link('下载文件', downloadUrl, 'button small'));
    figure.append(expand, cap);
    return figure;
  }

  function pdfPreviewFigure(baseHref, receipt) {
    const wrapper = element('div', '', 'receipt-pdf-preview');
    let currentPage = 1;
    const total = receipt.pages || 1;
    const previewUrl = () => baseHref + '?preview=1&page=' + currentPage;
    const figure = element('figure', '', 'figure');
    const image = element('img', '', 'receipt-preview-image');
    image.alt = `${receipt.name} · 第 1 页`;
    image.loading = 'lazy';
    image.src = previewUrl();
    const expand = button('', () => {
      const full = element('figure');
      const frame = element('div', '', 'image-frame');
      frame.dataset.image = 'ready';
      const enlarged = element('img', '', 'evidence-img');
      enlarged.src = previewUrl();
      enlarged.alt = image.alt;
      frame.append(enlarged);
      full.append(element('figcaption', `${receipt.name} · 第 ${currentPage} 页`), frame);
      openEvidenceViewer(full, '供应商 PDF 回件');
    }, 'receipt-image-open');
    expand.append(image);
    const caption = element('figcaption', `${receipt.name} · 第 ${currentPage} / ${total} 页`);
    const nav = element('div', '', 'actions');
    const prev = button('上一页', () => {
      if (currentPage <= 1) return;
      currentPage--;
      sync();
    }, 'button small');
    const next = button('下一页', () => {
      if (currentPage >= total) return;
      currentPage++;
      sync();
    }, 'button small');
    const sync = () => {
      image.src = previewUrl();
      image.alt = `${receipt.name} · 第 ${currentPage} 页`;
      caption.textContent = `${receipt.name} · 第 ${currentPage} / ${total} 页`;
      prev.disabled = currentPage <= 1;
      next.disabled = currentPage >= total;
    };
    prev.disabled = true;
    next.disabled = total <= 1;
    if (total > 1) nav.append(prev, next);
    nav.append(link('下载 PDF', baseHref, 'button small'));
    figure.append(expand, caption);
    wrapper.append(figure, nav);
    return wrapper;
  }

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
      if (row.recheck_error) notify(row.recheck_error,'error');
    } catch (error) {
      if (expected === visit)
        errorView(alert, error, { compact: true, ...(error.status === 409 ? { retry: enter } : {}) });
    } finally {
      controls.forEach((el) => (el.disabled = false));
    }
  }

  function translationField(note, expected, active = () => true) {
    const english = element('textarea');
    english.maxLength = 1200;
    english.rows = 2;
    const label = field('英文说明（可编辑）',english);
    let translatedSource;
    let generation = 0;
    const reset = () => {
      generation++;
      english.value = '';
      translatedSource = undefined;
    };
    async function ensure(source) {
      if (english.value.trim() && translatedSource===source) return english.value.trim();
      const requested = ++generation;
      const result = await api(baseRoot()+'/translate',{note:source});
      if (expected!==visit || requested!==generation || result.note_source!==note.value.trim() || !active())
        throw new Error('中文说明已更新，请重新生成英文。');
      english.value = result.note_en;
      translatedSource = source;
      return english.value.trim();
    }
    const translate = button('翻译成英文',async()=>{
      if (!note.value.trim()) {note.focus();return;}
      translate.disabled = true;
      try {await ensure(note.value.trim());}
      catch (error) {if (expected===visit) errorView(alert,error,{compact:true});}
      finally {translate.disabled = false;}
    },'button small');
    note.addEventListener('input',reset);
    english.addEventListener('input',()=>{generation++;translatedSource=note.value.trim();});
    return {label,translate,ensure,reset};
  }

  function draft(tasks, params, expected) {
    const form = element('form', '', 'supplier-form supplier-draft');
    const unit = productPicker(tasks, params.get('unit'));
    const material = element('select'),
      issue = element('select'),
      note = remark();
    material.required = true;
    let rule = element('span');
    rule.hidden = true;
    const preview = element('div', '', 'supplier-preview');
    const submit = element('button', '生成中英补拍话术', 'button primary');
    const sourceStatus = element('div', '', 'supplier-source-status');
    sourceStatus.setAttribute('role','status');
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
    let previousUnit;
    async function load() {
      if (previousUnit !== undefined && previousUnit !== unit.value) {
        note.value = unit.value === params.get('unit') ? params.get('note') || '' : '';
        issue.value = unit.value === params.get('unit') ? params.get('issue') || '' : '';
        translation.reset();
      }
      previousUnit = unit.value;
      const seq = ++request;
      submit.disabled = true;
      sources = [];
      options(material, [[unit.value ? '正在读取材料…' : '暂无材料', '']]);
      material.disabled = true;
      preview.replaceChildren();
      rule.hidden = true;
      sourceStatus.replaceChildren();
      if (!unit.value) return;
      try {
        const d = await api('/api/task?' + new URLSearchParams({ unit: unit.value }));
        if (seq !== request || expected !== visit) return;
        const link = completeRuleLink({ rule_id: d.rule_id, rule_version: d.rule_version, artifact_version: d.version });
        link.classList.add('supplier-read-rule');
        rule.replaceWith(link);
        rule = link;
        sources = d.materials;
        artifact = d.version;
        options(
          material,
          sources.map((m, i) => [
            (roles[m.role] || m.role) + ' · 第 ' + m.page_index + ' 页',
            i,
          ]),
        );
        const index = sources.findIndex(
          (m) => m.material_id === params.get('material') && String(m.page_index) === params.get('page'),
        );
        if (index >= 0) material.selectedIndex = index;
        if (sources.length) material.disabled = false;
        else {
          options(material, [['暂无材料', '']]);
          sourceStatus.textContent = '该商品暂无关联原图。';
        }
        paintSource();
      } catch (error) {
        if (seq === request && expected === visit) errorView(sourceStatus, error, { retry: load });
      }
    }
    options(issue, [
      ['选择补拍原因', ''],
      ['两份材料的信息不一致','conflict'], ['缺少材料或字段','missing'],
      ['文字模糊看不清', 'blurred'],
      ['画面被裁切不完整', 'cropped'],
      ['无法对应到具体商品', 'mismatch'],
    ]);
    issue.required = true;
    issue.value = params.get('issue') || '';
    note.value = params.get('note') || '';
    note.placeholder = '例如：请拍清 B 组件型号的最后一位和包装上的商品编号';
    const language=element('select');
    language.append(new Option('中英双语','bilingual'),new Option('仅中文','zh'));
    const translation=translationField(note,expected,()=>language.value==='bilingual');
    const syncLanguage=()=>{
      translation.label.hidden=translation.translate.hidden=language.value==='zh';
      submit.textContent=language.value==='zh'?'生成中文补拍话术':'生成中英补拍话术';
    };
    language.addEventListener('change',()=>{translation.reset();syncLanguage();});
    syncLanguage();
    unit.onchange = load;
    material.onchange = paintSource;
    const main = element('div', '', 'supplier-edit-grid');
    const pages = element('div', '', 'supplier-material-choice');
    pages.append(field('要重拍哪一页', material), sourceStatus);
    const requestFields = element('div', '', 'supplier-request');
    requestFields.append(field('补拍原因', issue), field('给供应商的补充说明', note),
      field('供应商语言', language), translation.label, translation.translate);
    main.append(pages, preview, requestFields, submit);
    form.append(element('h2', '填写补拍要求'), field('商品',unit), rule, main);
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
        language:language.value,
      };
      if (!args.note) {
        note.focus();
        return;
      }
      void act(form,async()=>{
          if (args.language==='bilingual') {
            args.note_en=await translation.ensure(args.note);
            args.note_source=args.note;
          }
          const key=JSON.stringify(args);
          if (key!==previousInput) {
            retryKey=crypto.randomUUID();
            previousInput=key;
          }
          const row = await api(baseRoot(), { ...args, request_id: retryKey });
          previousInput = undefined;
          return row;
        },
        expected,
      );
    };
    content.replaceChildren(form);
    void load();
  }

  async function display(row, expected) {
    const op = isOperator();
    const root = baseRoot();
    const b = row.brief;
    const problem = issues[b.issue] || b.issue;
    const instructions = readableRuleReferences(b.letter) + (row.review_note && ['to_send','waiting'].includes(row.state) ?
      '\n\n请补充：'+row.review_note+(row.review_note_en ? '\nPlease also provide: '+row.review_note_en : '') : '');
    const summary = element('div', '', 'case-heading');
    summary.append(
      statusBadge(row.state),
      element('h2', b.note),
      element('p', [op && row.employee ? '负责员工 · ' + row.employee : '', ruleVersionLabel(b.rule, b.version), (roles[b.role] || '商品材料') + ' · 第 ' + b.page + ' 页', problem].filter(Boolean).join(' · ')),
    );
    const letter = element('details', '', 'supplier-rule');
    letter.open = op && (row.state === 'to_send' || row.state === 'waiting');
    letter.append(element('summary',b.language==='zh'?'中文补拍话术':'中英补拍话术'), element('pre', instructions));
    const original = element('details', '', 'supplier-rule');
    original.append(
      element('summary', '查看原页与适用规则'),
      element('p', b.ruleTitle + ' · ' + b.ruleText),
    );
    const originalFigureNode = () => op
      ? directFigure(apiPath(operatorRoot + '/' + encodeURIComponent(row.id) + '/original'), (roles[b.role] || '商品材料') + ' · 第 ' + b.page + ' 页')
      : sourceImage(b.unit, b.material, (roles[b.role] || '商品材料') + ' · 第 ' + b.page + ' 页', undefined, true, b.page);
    original.ontoggle = () => {
      if (original.open && !original.querySelector('figure')) original.append(originalFigureNode());
    };
    const download = button(
      '下载补拍话术',
      () => {
        const url = URL.createObjectURL(new Blob([instructions], { type: 'text/plain;charset=utf-8' }));
        const a = link('', url);
        a.download = '供应商补拍-' + b.rule + '-' + row.id.slice(0, 8) + '.txt';
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
      },
      'button small',
    );
    let copied;
    const copy = button('一键复制要求', async () => {
      try {
        await navigator.clipboard.writeText(instructions);
        clearTimeout(copied);
        copy.textContent = '已复制';
        notify('已复制中英补拍话术。');
        copied = setTimeout(() => { copy.textContent = '一键复制要求'; }, 2500);
      } catch {
        letter.open = true;
        notify('复制未完成，可选中补拍要求后复制。', 'error');
      }
    }, 'button small');
    const letterGroup = element('div', '', 'supplier-letter-group');
    const actions = element('div', '', 'actions');
    if (!op) actions.append(link('打开关联会话', '#chat?session=' + row.id, 'button primary'));
    else if (row.employee) actions.append(link('查看该员工审单', '#history?employee=' + encodeURIComponent(row.employee), 'button small'));
    const letterActions = element('div', '', 'actions supplier-letter-actions');
    letterActions.append(copy, download);
    letterGroup.append(letter, letterActions);
    content.replaceChildren(summary, actions, letterGroup, original);
    content.append(button('下载跟进单', () => {
      const lines = ['# 供应商补拍',row.brief.ruleTitle || row.brief.rule,'',row.brief.letter,
        '',row.receipt ? '已收到 '+row.receipt.name : states[row.state],
        ...(row.review_note ? ['','核验意见 '+row.review_note] : [])];
      const href=URL.createObjectURL(new Blob([lines.join('\n')],{type:'text/markdown;charset=utf-8'}));
      const download=link('',''+href);
      download.download='供应商补拍-'+row.id+'.md';
      download.click();
      setTimeout(()=>URL.revokeObjectURL(href),1000);
    },'button small'));
    if (row.review_note) content.append(element('p', '核验/督办记录 · ' + row.review_note, 'case-note'));
    if (row.receipt) {
      const href = op ? apiPath(operatorRoot + '/' + encodeURIComponent(row.id) + '/receipt') : '/api/chat/files/' + encodeURIComponent(row.receipt.id);
      if (['review','closed'].includes(row.state) && (imageTypes.has(row.receipt.media_type) || row.receipt.media_type === 'application/pdf')) {
        const comparison = element('section', '', 'receipt-comparison');
        comparison.setAttribute('aria-label', '原图与供应商新图对照');
        const source = element('div', '', 'receipt-compare-item');
        const originalFigure=originalFigureNode();
        const originalCaption=originalFigure.querySelector('figcaption');
        if(originalCaption) originalFigure.append(originalCaption);
        source.append(element('h3','原图'),originalFigure);
        const receipt = element('div', '', 'receipt-compare-item');
        if (row.receipt.media_type === 'application/pdf') {
          receipt.append(element('h3', '供应商回件（PDF）'), pdfPreviewFigure(href, row.receipt));
        } else {
          receipt.append(element('h3', '供应商新图'), directFigure(href + '?preview=1', row.receipt.name, href));
        }
        comparison.append(source, receipt);
        content.append(comparison);
      } else content.append(link('查看新图 · ' + row.receipt.name, href, 'case-file'));
    }
    const record = row.recheck_run_id && row.receipt ? await reviewResult(row,expected) : undefined;
    if (expected!==visit || !location.hash.startsWith('#supplier')) return;
    if (row.state === 'closed' || row.state === 'cancelled') return;
    if (row.rechecking) {
      content.append(element('p','新材料已保存，正在复核。你可以先处理其他商品。','response'));
      recheckTimer = setTimeout(async()=>{
        if (expected!==visit || !location.hash.startsWith('#supplier')) return;
        try {
          const next = await api(root+'/'+row.id);
          if (expected===visit && location.hash.startsWith('#supplier')) await display(next,expected);
        } catch (error) { if (expected===visit) errorView(alert,error,{compact:true,retry:enter}); }
      },1800);
      return;
    }
    if (row.recheck_error) alert.textContent=row.recheck_error;
    const progress = (action) => act(actions, () => api(root + '/' + row.id + '/' + action + '?revision=' + row.revision, {}), expected);
    if (!op && row.state === 'to_send') actions.prepend(button('我已发给供应商', () => void progress('sent'), 'button primary'));
    actions.append(button('取消补拍', () => {
      if (window.confirm('取消这次补拍？已收到的材料会保留。')) void progress('cancel');
    }, 'text-link'));
    if (op) {
      const remindForm = element('form', '', 'supplier-form');
      const remindInput = remark();
      remindInput.maxLength = 400;
      remindInput.placeholder = '输入给负责员工的督办意见或补充指示…';
      const remindSubmit = element('button', '发送运营督办', 'button');
      remindSubmit.type = 'submit';
      remindForm.append(field('运营督办 / 处理指示', remindInput), remindSubmit);
      remindForm.onsubmit = (e) => {
        e.preventDefault();
        if (!remindInput.value.trim()) { remindInput.focus(); return; }
        void act(remindForm, async () => {
          const updated = await api(operatorRoot + '/' + row.id + '/remind?revision=' + row.revision, { note: remindInput.value.trim() });
          notify('督办提醒已写入补证记录');
          return updated;
        }, expected);
      };
      content.append(remindForm);
    }
    const form = element('form', '', 'supplier-form receipt-form');
    if (row.state === 'waiting' || row.state === 'to_send') {
      if (op) {
        content.append(element('p', row.state === 'to_send' ? '等待员工将补拍函发送给供应商并上传回件。' : '已发给供应商，等待员工登记回件后进入核验。', 'muted'));
        return;
      }
      const input = element('input');
      input.type = 'file';
      input.required = true;
      input.accept = '.pdf,.png,.jpg,.jpeg,.webp,.bmp,.docx,.xlsx,.txt,.md,.csv,.tsv,.json,.jsonl,.xml,.yaml,.yml';
      const submit = element('button', '上传供应商新图', 'button primary');
      const auto = element('input');
      auto.type='checkbox';
      auto.checked=true;
      const picker = field('拖入或选择供应商新图', input);
      picker.classList.add('supplier-receipt-drop');
      input.classList.add('sr-only');
      const fileChoice = element('span','选择图片或文件','supplier-receipt-file');
      fileChoice.prepend(uiIcon('upload'));
      picker.append(fileChoice);
      input.addEventListener('change', () => {
        fileChoice.replaceChildren(uiIcon(input.files.length ? 'receipt' : 'upload'),
          document.createTextNode(input.files[0]?.name || '选择图片或文件'));
      });
      installFileDrop(picker, files => {
        if (files.length !== 1) throw new Error('请一次上传一份供应商回件。');
        const [file] = files;
        const supported = input.accept.split(',').some(extension => file.name.toLowerCase().endsWith(extension));
        if (!supported) throw new Error('这个文件无法上传，请选择图片、PDF 或文档。');
        alert.textContent = '';
        const transfer = new DataTransfer();
        transfer.items.add(file);
        input.files = transfer.files;
        input.dispatchEvent(new Event('change', { bubbles:true }));
      }, error => { alert.textContent = error?.message || '暂时无法读取这份材料，请重新选择。'; });
      const automatic = field('收到照片后自动复核',auto);
      automatic.classList.add('supplier-receipt-auto');
      form.append(picker,automatic,submit);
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
                  new URLSearchParams({ revision: row.revision, name: file.name, recheck:auto.checked?'1':'0' }),
                file,
              ),
            expected,
          );
      };
    } else {
      const path = root + '/' + row.id;
      const revision = '?revision=' + encodeURIComponent(row.revision);
      const recheckable = imageTypes.has(row.receipt.media_type) || row.receipt.media_type === 'application/pdf';
      if (recheckable) {
        const selected = row.receipt.media_type==='application/pdf' ? materialPageInput(row.receipt,true) : undefined;
        if (selected && row.recheck_page) selected.input.value = String(row.recheck_page);
        if (selected) content.append(selected.label);
        const check = button(selected ? '开始复核' : '用新图重新审单', async event => {
          const control = event.currentTarget;
          control.disabled = true;
          alert.replaceChildren(element('p','正在按原规则核验新图。','muted'));
          try {
            const page = selected?.pages()[0];
            await api(path+'/recheck'+revision+(op ? '' : '&background=1'),page===undefined ? {} : {page});
            if (expected !== visit) return;
            await enter();
          } catch (error) { errorView(alert,error,{compact:true}); }
          finally { control.disabled = false; }
        }, 'button');
        content.append(check);
      }
      if (record?.eligible) form.dataset.run = row.recheck_run_id;
      const note = remark();
      note.placeholder = op ? '写明运营复核意见、结单结论或要求重拍的具体问题' : '写明你核对的原页和字段，或记录需要补拍的位置';
      const accept = element('button', op ? '运营复核结单' : '确认已收到所需材料，结束补拍', 'button primary'),
        retry = element('button', '仍不清楚，退回重拍', 'button');
      accept.disabled = recheckable && !form.dataset.run;
      form.append(field(op ? '运营复核意见' : '核验意见', note));
      const translation = b.language==='bilingual' ? translationField(note,expected) : undefined;
      if (translation) {
        const english = element('details','','supplier-rule');
        english.append(element('summary','重拍英文说明'),translation.label,translation.translate);
        form.append(english);
      }
      form.append(accept,retry);
      form.onsubmit = (e) => {
        e.preventDefault();
        const approved = e.submitter === accept;
        const args = { accept: approved, note: note.value, ...(approved && form.dataset.run && { run_id: form.dataset.run }) };
        void act(form,async()=>{
          if (!approved && translation) {
            args.note_source=args.note.trim();
            args.note_en=await translation.ensure(args.note_source);
          }
          return api(root+'/'+row.id+'/review?revision='+row.revision,args);
        },expected);
      };
    }
    content.append(form);
  }

  async function reviewResult(row,expected) {
    try {
      const run = await api('/api/runs/' + row.recheck_run_id);
      if (expected!==visit || !location.hash.startsWith('#supplier') || !run.prediction) return;
      const result = run.prediction;
      const record = element('section','','supplier-preview');
      const labels = {pass:'通过',reject:'驳回',ambiguous:'待确认'};
      record.append(element('h3','回件审核结论 · '+(labels[result.label] || '审单未完成')),
        element('p',readableRuleReferences(result.reason,{verdicts:true})),link('查看审单记录','#history?run='+encodeURIComponent(row.recheck_run_id)));
      const evidence = result.evidence.filter(item=>item.material_id===row.receipt.id);
      for (const item of evidence) record.append(sourceImage(result.audit_unit_id,item.material_id,
        (roles[row.brief.role] || '商品材料')+' · '+row.receipt.name+' · 第 '+item.page_index+' 页',item.bbox,true,item.page_index));
      content.append(record);
      return {eligible:['pass','reject'].includes(result.label) && result.applicability==='applicable' && Boolean(evidence.length)};
    } catch (error) {
      if (expected===visit) errorView(alert,error,{compact:true});
    }
  }

  async function enter() {
    clearTimeout(recheckTimer);
    const expected = ++visit;
    const op = isOperator();
    if (!op) window.dispatchEvent(new Event('o2:agent-refresh'));
    const root = baseRoot();
    const params = new URLSearchParams(location.hash.split('?')[1]);
    if (op) {
      $('supplier-title').textContent = '补正与补拍管理';
      if (params.has('state')) $('supplier-state-filter').value = params.get('state') || '';
    } else {
      $('supplier-title').textContent = '供应商补拍';
    }
    alert.replaceChildren();
    stateView(content, 'loading', { compact: true });
    await panel(
      'supplier-list',
      async () => {
        try {
          if (op) {
            const query = new URLSearchParams();
            const state = $('supplier-state-filter').value;
            const search = $('supplier-search').value.trim();
            if (state) query.set('state', state);
            if (search) query.set('q', search);
            return await api(root + (query.size ? '?' + query : ''));
          }
          return await api(root);
        } catch (error) {
          if (expected === visit) errorView(content, error, { retry: enter });
          throw error;
        }
      },
      (payload) => {
        if (expected !== visit || !location.hash.startsWith('#supplier')) return;
        const rows = op ? payload.items : payload;
        if (op && payload.counts) {
          const c = payload.counts;
          $('supplier-counts').textContent = `全部 ${c.total} · 待核验 ${c.review} · 等回件 ${c.waiting} · 待发送 ${c.to_send}`;
        }
        const list = $('supplier-list');
        list.replaceChildren();
        const selected = !op && params.has('new') ? null : params.get('id') || rows[0]?.id;
        $('supplier-new').hidden = op || !selected;
        clientPage(list,rows,[op,$('supplier-state-filter').value,$('supplier-search').value],visible=>{
          list.replaceChildren();
        for (const row of visible) {
          const a = link('', '#supplier?id=' + row.id, 'case-row');
          a.append(
            statusBadge(row.state),
            element('strong', row.brief.note),
            element('small', [op && row.employee ? row.employee : '', ruleVersionLabel(row.brief.rule, row.brief.version), row.brief.issue].filter(Boolean).join(' · ')),
          );
          if (row.id === selected) a.setAttribute('aria-current', 'page');
          list.append(a);
        }
        });
        if (!rows.length) {
          stateView(list, 'empty', {
            title: op ? '暂无符合条件的补证单' : '还没有补拍记录',
            compact: true,
          });
          if (op) {
            stateView(content, 'empty', { title: '暂无可处理的补证记录', compact: true });
            return;
          }
        }
        if (selected) {
          const row = rows.find((item) => item.id === selected);
          if (row) {
            const loadDetail = async () => {
              try {
                const detail = await api(root + '/' + row.id);
                if (expected === visit) await display(detail, expected);
              } catch (error) {
                if (expected === visit) errorView(content, error, { retry: loadDetail });
              }
            };
            void loadDetail();
          } else
            stateView(content, 'missing', {
              title: '找不到这条补拍记录',
              actions: [{ label: '回到补拍记录', href: '#supplier' }],
            });
        } else {
          const load = async () => {
            try {
              const [sampleTasks,catalog] = await Promise.all([api('/api/tasks'),api('/api/catalog')]);
              const tasks = [...sampleTasks,...catalog.flatMap(item => item.task ? [item.task] : [])];
              const unit = params.get('unit');
              if (unit && !tasks.some(t=>t.audit_unit_id === unit)) {
                const source = await api('/api/task?' + new URLSearchParams({unit}));
                tasks.push({audit_unit_id:unit,rule_id:source.rule_id,rule_version:source.rule_version});
              }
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
  let filterTimer;
  $('supplier-state-filter')?.addEventListener('change', () => {
    if (!isOperator()) return;
    const state = $('supplier-state-filter').value;
    history.replaceState(history.state, '', '#supplier' + (state ? '?state=' + encodeURIComponent(state) : ''));
    void enter();
  });
  $('supplier-search')?.addEventListener('input', () => {
    if (!isOperator()) return;
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => void enter(), 180);
  });
  return enter;
}

export async function profileWork({ operator, panel, runDetail, button, time, renderStats }) {
  const target = $('profile-work-data');
  const previousCounts = new Map([...target.querySelectorAll('.work-stat')].map(stat => [
    stat.querySelector('strong').textContent, stat.querySelector('b').textContent,
  ]));
  await panel(
    'profile-work-data',
    async () =>
      Promise.all([api('/api/runs?mine=1'), operator ? [] : api(employeeRoot), operator ? [] : api('/api/chat'),
        operator ? null : api('/api/runs/summary').catch(() => null)]),
    ([runs, cases, chats, stats]) => {
      const review = cases.filter(item => item.state === 'review');
      const drafts = cases.filter(item => item.state === 'to_send');
      const waiting = cases.filter(item => item.state === 'waiting');
      const active = chats.filter(item => !item.archived_at);
      if (!operator) renderStats(stats, review.length + waiting.length + drafts.length, active.length);
      const failed = runs.filter(item => item.state === 'error');
      const caseHref = item => '#supplier?id=' + encodeURIComponent(item.id);
      const chatHref = item => '#chat?session=' + encodeURIComponent(item.id);
      const runAction = (run, label, style) => button(label, () => runDetail(run.run_id), style);

      const focus = element('section', '', 'work-focus');
      const queue = element('section', '', 'work-queue');
      const feed = element('section', '', 'work-feed');
      const primary = (label, href) => link(label, href, 'work-action');
      let title, detail, action;
      if (review.length || waiting.length || drafts.length) {
        const item = review[0] || drafts[0] || waiting[0];
        title = review.length ? '核验供应商新图' : '跟进供应商补拍';
        detail = ruleVersionLabel(item.brief.rule, item.brief.version) + ' · ' + item.brief.note;
        action = primary(review.length ? '查看待核验新图' : '查看补拍要求', caseHref(item));
      } else if (operator && failed.length) {
        title = '查看最近的执行错误';
        detail = ruleVersionLabel(failed[0].rule_id, failed[0].rule_version) + ' · ' + time(failed[0].created_at);
        action = runAction(failed[0], '查看错误详情', 'work-action');
      } else if (active.length) {
        title = '继续最近的会话';
        detail = active[0].title;
        action = primary('继续会话', chatHref(active[0]));
      } else if (runs.length) {
        title = '回看最近一次审核';
        detail = ruleVersionLabel(runs[0].rule_id, runs[0].rule_version) + ' · ' + time(runs[0].created_at);
        action = runAction(runs[0], '打开审核记录', 'work-action');
      } else {
        title = '开始第一次智能审单';
        detail = '选择待审商品或开启新对话，即刻开始合规核验。';
        action = primary(operator ? '选择待审商品' : '新建审单', operator ? '#audit?area=operations' : '#chat?new=1');
      }
      const arrow = () => {
        const icon = uiIcon('external');
        icon.classList.add('work-arrow');
        icon.setAttribute('aria-hidden', 'true');
        return icon;
      };
      action.append(arrow());
      focus.append(element('h2', '工作摘要'), element('h3', title), element('p', detail), action);
      queue.append(element('h3', operator ? '审单概览' : '待办事项'));
      const groups = operator ? [
        [ '最近审单', runs, '#history', '近期审单'],
        ['执行错误', failed, '#history', '近期审单'],
      ] : [
        ['待发送补拍', drafts, drafts.length ? caseHref(drafts[0]) : '#supplier', '补拍'],
        ['等供应商回件', waiting, waiting.length ? caseHref(waiting[0]) : '#supplier', '补拍'],
        ['待核验新图', review, review.length ? caseHref(review[0]) : '#supplier', '新图'],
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
        ...active.map(item => ({ kind: '智能审单', title: item.title, at: item.updated_at, href: chatHref(item) })),
        ...runs.map(item => ({ kind: '商品审核', title: ruleVersionLabel(item.rule_id, item.rule_version), at: item.created_at, run: item })),
      ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, operator ? 3 : 6);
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
        feed.append(element('p', operator ? '暂无审单动态。' : '暂无工作动态。'));
      }
      target.replaceChildren(focus, queue, feed);
      const values = queue.querySelectorAll('.work-stat b');
      groups.forEach((group, index) => updateMetricValue(values[index], String(group[1].length)));
    },
  );
}
import { clientPage } from './pagination.js';
