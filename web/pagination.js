import { element } from './states.js';
import { animateDamped, motionReduced, settleBlockSize } from './motion.js';

const pages = new Map();
const pageLoads = new WeakMap();
export const paginationRegistry = new Map([
  ...[['rules-data',1],['history-data',6],['traces-data',1],['workflow-data',5],['logs-data',6],['employees-data',5],
    ['candidate-data',3],['comparison-results',5]].map(([id,columns])=>[id,{ columns,adapter:'remote' }]),
  ...[['employee-task-list',1],['employee-import-pending',3],['employee-batch-results',3],['supplier-list',1],['trial-comparison-rows',6],['benchmark-annotation-rows',6],
    ['benchmark-custom-rows',4],['benchmark-result-rows',4],['build-ledger-rows',8],['build-impact-rows',5],
    ['plugin-quality-rows',3],['plugin-evidence-rows',3]].map(([id,columns])=>[id,{ columns,adapter:'local' }]),
]);

export function beginPageLoad(target) {
  const columns = paginationRegistry.get(target?.id)?.columns;
  if (!columns) return;
  pageLoads.get(target)?.(false);
  for (const overlay of target.querySelectorAll(':scope > .page-skeleton')) overlay.remove();
  target.dataset.pagedList = '';
  const before = target.getBoundingClientRect().height;
  let placeholder;
  const timer = setTimeout(() => {
    if (!target.getClientRects().length) return;
    const bounds = target.getBoundingClientRect();
    const scrollTop = target.scrollTop;
    const scrollLeft = target.scrollLeft;
    const candidates = target.querySelectorAll('th, td, .memory-list > li, .trace-card, .release-card');
    const cells = [...candidates].map(cell => cell.getBoundingClientRect())
      .filter(cell => cell.bottom > bounds.top && cell.top < bounds.bottom && cell.right > bounds.left && cell.left < bounds.right);
    placeholder = element('div', '', 'page-skeleton');
    placeholder.setAttribute('aria-hidden', 'true');
    placeholder.style.translate = scrollLeft + 'px ' + scrollTop + 'px';
    if (cells.length) {
      for (const cell of cells) {
        const part = element('span', '', 'page-skeleton-cell');
        part.style.insetInlineStart = Math.max(cell.left - bounds.left, 0) + 'px';
        part.style.insetBlockStart = Math.max(cell.top - bounds.top, 0) + 'px';
        part.style.inlineSize = Math.min(cell.right, bounds.right) - Math.max(cell.left, bounds.left) + 'px';
        part.style.blockSize = Math.min(cell.bottom, bounds.bottom) - Math.max(cell.top, bounds.top) + 'px';
        placeholder.append(part);
      }
    } else {
      placeholder.classList.add('page-skeleton-grid');
      placeholder.style.setProperty('--skeleton-columns', columns);
      for (let i = 0; i < columns * 4; i++) placeholder.append(element('span'));
    }
    target.style.minBlockSize = Math.max(before, cells.length ? 0 : 168) + 'px';
    target.toggleAttribute('data-page-masked', true);
    target.append(placeholder);
  }, 125);

  function finish(changed = false) {
    if (pageLoads.get(target) !== finish) return;
    const from = Math.max(before, parseFloat(target.style.minBlockSize) || 0);
    clearTimeout(timer);
    pageLoads.delete(target);
    target.removeAttribute('data-page-masked');
    target.style.removeProperty('min-block-size');
    if (changed && target.scrollTop) target.scrollTop = 0;
    if (!changed || motionReduced() || !target.getClientRects().length) {
      placeholder?.remove();
      return;
    }
    if (from) settleBlockSize(target, from);
    for (const content of target.children) {
      if (content !== placeholder) animateDamped(content, [{ opacity: .6 }, { opacity: 1 }], 200);
    }
    if (placeholder) {
      placeholder.style.translate = '';
      target.append(placeholder);
      const fade = animateDamped(placeholder, [{ opacity: 1 }, { opacity: 0 }], 200);
      if (fade) fade.finished.then(() => placeholder.remove(), () => placeholder.remove());
      else placeholder.remove();
    }
  }
  pageLoads.set(target, finish);
  return finish;
}

export function pageQuery(id, filters = {}) {
  const signature = JSON.stringify(filters);
  const state = pages.get(id) ?? { page: 1, pageSize: 20 };
  if (state.signature !== signature) {
    state.page = 1;
    state.signature = signature;
  }
  pages.set(id, state);
  return new URLSearchParams({ ...filters, page: state.page, pageSize: state.pageSize });
}

export function pageControls(target, result, reload) {
  const state = pages.get(target.id) ?? { page:1,pageSize:20 };
  pages.set(target.id,state);
  const count = Math.max(1, Math.ceil(result.total / result.pageSize));
  state.page = result.page;
  state.pageSize = result.pageSize;
  let nav = target.nextElementSibling;
  if (!nav?.matches('[data-pagination]')) {
    nav = element('nav', '', 'pagination');
    nav.dataset.pagination = '';
    nav.setAttribute('aria-label', '列表分页');
    target.after(nav);
  }
  nav.setAttribute('aria-controls',target.id);
  const focused = document.activeElement;
  const focusKey = focused.closest('[data-page-control]')?.dataset.pageControl ?? state.returnControl;
  const restoreFocus = nav.contains(focused) || Boolean(state.returnControl &&
    (focused === document.body || focused.closest('#shared-select-menu')));
  delete state.returnControl;
  const total = element('span', `共 ${result.total.toLocaleString()} 条`, 'page-total');
  total.tabIndex = -1;
  nav.dataset.singlePage = String(count === 1);
  if (count === 1 && result.total <= 20) {
    nav.replaceChildren(total);
    if (restoreFocus) total.focus({ preventScroll: true });
    return;
  }
  function move(page, pageSize, control) {
    if (target.getAttribute('aria-busy') === 'true') return;
    state.page = page;
    state.pageSize = pageSize;
    state.returnControl = control;
    void reload();
  }
  const size = element('select');
  size.setAttribute('aria-label', '每页条数');
  size.dataset.pageControl = 'size';
  for (const limit of [20, 50]) {
    const option = element('option', `每页 ${limit} 条`);
    option.value = limit;
    size.append(option);
  }
  size.value = result.pageSize;
  size.addEventListener('change', () => move(1, Number(size.value), 'size'));
  function step(label, icon, key, disabled, page) {
    const control = element('button', '', 'button page-step');
    const arrow = element('span', icon);
    arrow.setAttribute('aria-hidden', 'true');
    control.append(arrow);
    control.setAttribute('aria-label', label);
    control.dataset.tooltip = label;
    control.type = 'button';
    control.dataset.pageControl = key;
    control.disabled = disabled;
    control.addEventListener('click', () => move(page, state.pageSize, key));
    return control;
  }
  const status = element('span', `${result.page.toLocaleString()} / ${count.toLocaleString()}`, 'page-index');
  status.tabIndex = -1;
  status.setAttribute('aria-label', `第 ${result.page} 页，共 ${count} 页`);
  const steps = element('div', '', 'page-steps');
  steps.append(step('上一页', '‹', 'previous', result.page <= 1, result.page - 1), status,
    step('下一页', '›', 'next', result.page >= count, result.page + 1));
  const controls = element('div', '', 'page-controls');
  controls.append(size);
  if (count > 1) controls.append(steps);
  nav.replaceChildren(total, controls);
  if (restoreFocus) {
    if (focusKey === 'size') queueMicrotask(() => {
      size.nextElementSibling?.focus({ preventScroll: true });
    });
    else (count > 1 ? steps.querySelector(`[data-page-control="${focusKey}"]:not(:disabled)`) || status : total)
      .focus({ preventScroll: true });
  }
}

export function pageWindow(rows, page, pageSize) {
  const index=Math.max(1,Math.min(Math.ceil(rows.length/pageSize),page));
  return {items:rows.slice((index-1)*pageSize,index*pageSize),total:rows.length,page:index,pageSize};
}

export function clientPage(target, rows, signature, render) {
  if (paginationRegistry.get(target.id)?.adapter !== 'local') throw Error('Missing list pagination: '+target.id);
  const draw=()=>{
    const query=pageQuery(target.id,{signature});
    const result=pageWindow(rows,Number(query.get('page')),Number(query.get('pageSize')));
    render(result.items);
    pageControls(target,result,async()=>{
      const finish=beginPageLoad(target);
      target.setAttribute('aria-busy','true');
      if(!motionReduced()) await new Promise(resolve=>setTimeout(resolve,140));
      target.setAttribute('aria-busy','false');
      draw();
      target.scrollTop=0;
      finish?.(true);
    });
  };
  draw();
}
