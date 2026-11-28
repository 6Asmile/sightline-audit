import { element } from './states.js';

const pages = new Map();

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
    if (target.getBoundingClientRect().top < 64 && target.id !== 'traces-data') {
      target.scrollIntoView({ behavior: document.documentElement.dataset.motion === 'reduced' ? 'instant' : 'smooth', block: 'start' });
    }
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
  if (document.documentElement.dataset.motion !== 'reduced' && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    target.animate([{ opacity: .55 }, { opacity: 1 }], { duration: 200, easing: 'cubic-bezier(.22,1,.36,1)' });
  }
}
