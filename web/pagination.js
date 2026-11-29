import { element } from './states.js';
import { animateDamped, motionReduced, settleBlockSize } from './motion.js';

const pages = new Map();
const pageLoads = new WeakMap();
const listColumns = {
  'rules-data': 1, 'history-data': 6, 'traces-data': 1, 'workflow-data': 5,
  'logs-data': 6, 'employees-data': 5, 'candidate-data': 3, 'comparison-results': 5,
};

export function beginPageLoad(target) {
  const columns = listColumns[target?.id];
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
  const state = pages.get(target.id);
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
  const focusKey = nav.contains(document.activeElement) ? document.activeElement.dataset.pageControl : null;
  function move(page, pageSize = state.pageSize) {
    if (target.getAttribute('aria-busy') === 'true') return;
    state.page = page;
    state.pageSize = pageSize;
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
  size.addEventListener('change', () => move(1, Number(size.value)));
  function step(label, key, disabled, page) {
    const control = element('button', label, 'button small');
    control.type = 'button';
    control.dataset.pageControl = key;
    control.disabled = disabled;
    control.addEventListener('click', () => move(page));
    return control;
  }
  const status = element('span', `${result.page.toLocaleString()} / ${count.toLocaleString()}`, 'page-index');
  status.tabIndex = -1;
  status.setAttribute('aria-label', `第 ${result.page} 页，共 ${count} 页`);
  nav.replaceChildren(element('span', `共 ${result.total.toLocaleString()} 条`, 'page-total'), size,
    step('‹ 上一页', 'previous', result.page <= 1, result.page - 1), status,
    step('下一页 ›', 'next', result.page >= count, result.page + 1));
  if (focusKey) (nav.querySelector(`[data-page-control="${focusKey}"]:not(:disabled)`) || status).focus({ preventScroll: true });
}
