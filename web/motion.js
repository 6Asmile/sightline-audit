import { adminPortal } from './states.js';

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const pointer = matchMedia('(hover: hover) and (pointer: fine)');
const metricTransitions = new WeakMap();
const blockTransitions = new WeakMap();
const dampedAnimations = new Set();
export const motionTiming = Object.freeze({ feedback: 170, detail: 220, slide: 240, pulse: 550 });
export const dampedEase = 'cubic-bezier(.22, 1, .36, 1)';

export function motionReduced() {
  return reduced.matches || document.documentElement.dataset.motion === 'reduced';
}

export function installBackdropDismiss(dialog, onDismiss) {
  let pointerId;
  let releasedOutside = false;
  const outside = (event) => {
    if (event.target !== dialog) return false;
    const bounds = dialog.getBoundingClientRect();
    return event.clientX < bounds.left || event.clientX >= bounds.right ||
      event.clientY < bounds.top || event.clientY >= bounds.bottom;
  };
  const reset = () => { pointerId = undefined; releasedOutside = false; };
  dialog.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary) return;
    reset();
    if (event.button === 0 && dialog.matches(':modal') && outside(event)) pointerId = event.pointerId;
  });
  dialog.addEventListener('pointerup', (event) => {
    if (pointerId === event.pointerId) releasedOutside = outside(event);
  });
  dialog.addEventListener('pointercancel', (event) => { if (pointerId === event.pointerId) reset(); });
  dialog.addEventListener('close', reset);
  dialog.addEventListener('click', (event) => {
    const dismiss = releasedOutside && event.detail > 0 && outside(event) && dialog.matches(':modal');
    reset();
    if (dismiss) onDismiss();
  });
}

export function animateDamped(target, keyframes, duration, easing = dampedEase) {
  if (motionReduced()) return;
  const animation = target.animate(keyframes, { duration, easing });
  dampedAnimations.add(animation);
  const clear = () => dampedAnimations.delete(animation);
  animation.finished.then(clear, clear);
  return animation;
}

export function settleBlockSize(target, previousSize, duration = 200) {
  blockTransitions.get(target)?.cancel();
  const nextSize = target.getBoundingClientRect().height;
  if (motionReduced() || Math.abs(nextSize - previousSize) < 1) return;
  const animation = animateDamped(target, [
    { blockSize: previousSize + 'px' },
    { blockSize: nextSize + 'px' },
  ], duration);
  if (animation) blockTransitions.set(target, animation);
  return animation;
}

export function transitionView(update) {
  if (motionReduced() || !document.startViewTransition) {
    update();
    return;
  }
  const transition = document.startViewTransition(update);
  // A newer navigation or palette choice can skip the snapshot while the update still completes.
  transition.ready.catch(() => {});
  return transition;
}

// During loopback previews, update CSS in place and reload changed page modules.
// Older running workbenches also work: their static responses have no ETag.
function watchLocalFrontend() {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)) return;
  const product = document.body.classList.contains('product-page');
  const html = (adminPortal ? '/admin' : '') + (product ? '/product' : '/login');
  const known = new Map();
  let checking = false;
  async function check() {
    if (document.hidden || checking) return;
    checking = true;
    try {
      const links = [...document.querySelectorAll('link[rel=stylesheet]')];
      const scripts = performance
        .getEntriesByType('resource')
        .map((entry) => new URL(entry.name))
        .filter((url) => url.origin === location.origin && /^\/[a-z-]+\.js$/.test(url.pathname));
      const paths = new Set([
        html,
        ...links.map((link) => new URL(link.href).pathname),
        ...scripts.map((url) => url.pathname),
      ]);
      const changes = await Promise.all(
        [...paths].map(async (path) => {
          const previous = known.get(path);
          const response = await fetch(path, {
            cache: 'no-store',
            headers: previous?.etag ? { 'If-None-Match': previous.etag } : {},
          });
          if (!response.ok || response.status === 304) return;
          const etag = response.headers.get('etag');
          const version = etag ?? (await response.text());
          known.set(path, { etag, version });
          return previous && previous.version !== version ? path : undefined;
        }),
      );
      if (changes.some((path) => path && !path.endsWith('.css'))) {
        location.reload();
        return;
      }
      for (const link of links) {
        const url = new URL(link.href);
        if (!changes.includes(url.pathname)) continue;
        url.searchParams.set('rev', String(Date.now()));
        const fresh = link.cloneNode();
        fresh.href = url.href;
        fresh.onload = () => link.remove();
        fresh.onerror = () => fresh.remove();
        link.after(fresh);
      }
    } catch {
      /* A saved file or a restarting local service is retried on the next pass. */
    } finally {
      checking = false;
    }
  }
  void check();
  const interval = setInterval(check, 2200);
  document.addEventListener('visibilitychange', check);
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', check);
    }
  });
}

export function installMotion({ revealThreshold, liveReload = true } = {}) {
  if (liveReload) watchLocalFrontend();
  const root = document.documentElement;
  const hideBeforeReveal = revealThreshold !== undefined;
  for (const [name, duration] of Object.entries(motionTiming)) root.style.setProperty(`--motion-${name}`, `${duration}ms`);
  const controls = [...document.querySelectorAll('[data-motion-toggle]')];
  const reactive = [...document.querySelectorAll('[data-reactive], [data-tilt]')];
  const preferenceKey = adminPortal ? 'o2-admin-reduce-motion' : 'o2-employee-reduce-motion';
  let preference = false;
  try { preference = (localStorage.getItem(preferenceKey) ?? localStorage.getItem('o2-reduce-motion')) === 'true'; } catch { /* optional preference */ }
  const syncPreference = () => {
    const quiet = reduced.matches || preference;
    root.dataset.motion = quiet ? 'reduced' : 'full';
    for (const control of controls) {
      control.checked = quiet;
      control.disabled = reduced.matches;
      control.title = reduced.matches ? '已遵循系统的减少动态效果设置' : '';
    }
    if (quiet) {
      for (const animation of dampedAnimations) animation.cancel();
      for (const surface of reactive) delete surface.dataset.pointer;
      if (hideBeforeReveal) {
        for (const item of document.querySelectorAll('[data-reveal].is-visible')) item.classList.add('reveal-quiet');
      }
    }
  };
  for (const control of controls) control.addEventListener('change', () => {
    preference = control.checked;
    try { localStorage.setItem(preferenceKey, String(preference)); } catch { /* applies for this page */ }
    syncPreference();
  });
  reduced.addEventListener('change', syncPreference);
  syncPreference();

  for (const hero of reactive) {
    const tilts = hero.hasAttribute('data-tilt');
    let frame = 0;
    let last = 0;
    let x, y, targetX, targetY, width, height;
    function reset() {
      cancelAnimationFrame(frame);
      frame = 0;
      last = 0;
      x = undefined;
      delete hero.dataset.pointer;
      for (const property of ['--art-x', '--art-y', '--tilt-x', '--tilt-y']) hero.style.removeProperty(property);
    }
    function follow(now) {
      frame = 0;
      if (motionReduced() || !pointer.matches || hero.closest('[hidden]')) { reset(); return; }
      // Follow the latest pointer position with the same response at different refresh rates.
      const elapsed = Math.max(1, now - last);
      const blend = 1 - Math.exp(-elapsed / 85);
      last = now;
      x += (targetX - x) * blend;
      y += (targetY - y) * blend;
      const settled = Math.hypot(targetX - x, targetY - y) < 1;
      if (settled) { x = targetX; y = targetY; }
      const horizontal = x / width - .5;
      const vertical = y / height - .5;
      hero.style.setProperty('--light-x', x + 'px');
      hero.style.setProperty('--light-y', y + 'px');
      if (tilts) {
        hero.style.setProperty('--tilt-x', (vertical * -5) + 'deg');
        hero.style.setProperty('--tilt-y', (horizontal * 5) + 'deg');
      } else {
        hero.style.setProperty('--art-x', (horizontal * 20) + 'px');
        hero.style.setProperty('--art-y', (vertical * 12) + 'px');
      }
      hero.dataset.pointer = 'inside';
      if (!settled) frame = requestAnimationFrame(follow);
    }
    hero.addEventListener('pointermove', (event) => {
      if (event.pointerType === 'touch' || motionReduced() || !pointer.matches) return;
      const bounds = hero.getBoundingClientRect();
      width = bounds.width;
      height = bounds.height;
      if (!width || !height) return;
      targetX = event.clientX - bounds.left;
      targetY = event.clientY - bounds.top;
      if (x === undefined) { x = targetX; y = targetY; }
      if (!frame) { last = performance.now(); frame = requestAnimationFrame(follow); }
    }, { passive: true });
    hero.addEventListener('pointerleave', reset);
    hero.addEventListener('pointercancel', reset);
  }


  const progress = document.querySelector('.topbar');
  if (progress) {
    let scrollFrame = 0;
    const draw = () => {
      if (scrollFrame || motionReduced()) return;
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0;
        if (motionReduced()) return;
        const travel = document.documentElement.scrollHeight - innerHeight;
        progress.style.setProperty('--scroll-progress', travel > 0 ? String(Math.min(1, Math.max(0, scrollY / travel))) : '0');
      });
    };
    window.addEventListener('scroll', draw, { passive: true });
    window.addEventListener('resize', draw, { passive: true });
    window.addEventListener('hashchange', draw);
    draw();
  }

  if (typeof IntersectionObserver === 'function') {
    if (hideBeforeReveal) root.dataset.revealReady = '';
    const observer = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting, intersectionRatio } of entries) {
        if (!isIntersecting || intersectionRatio < (revealThreshold ?? 0)) continue;
        const quiet = motionReduced();
        if (hideBeforeReveal && (quiet || target.matches(':focus-within'))) target.classList.add('reveal-quiet');
        if (hideBeforeReveal || !quiet) target.classList.add('is-visible');
        observer.unobserve(target);
      }
    }, { threshold: revealThreshold ?? .12 });
    for (const item of document.querySelectorAll('[data-reveal]')) observer.observe(item);
    const story = document.querySelector('.auth-story');
    if (story) {
      const entrance = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        if (!motionReduced()) story.classList.add('is-present');
        entrance.disconnect();
      }, { threshold: .4 });
      entrance.observe(story);
    }
  }
}

export function updateMetricValue(target, value) {
  const previous = target.textContent;
  if (previous === value) return;
  target.textContent = value;
  metricTransitions.get(target)?.cancel();
  if (previous === '—' || value === '—' || motionReduced() || document.hidden || !target.getClientRects().length || typeof target.animate !== 'function') return;
  metricTransitions.set(target, target.animate(
    [{ translate: '0 .36em', opacity: .35 }, { translate: '0 0', opacity: 1 }],
    { duration: motionTiming.slide, easing: 'cubic-bezier(.22,.7,.19,1)' },
  ));
}

export function installSegmentIndicators(groups) {
  for (const group of groups) {
    if (group.classList.contains('ops-segment-group')) continue;
    const marker = document.createElement('span');
    marker.className = 'ops-segment-marker';
    marker.setAttribute('aria-hidden', 'true');
    group.classList.add('ops-segment-group');
    group.prepend(marker);
    let last, animation;
    const paint = (animate = false) => {
      const selected = group.querySelector('button:is([aria-pressed=true],[aria-selected=true]),a[aria-current=page]');
      const wasVisible = !marker.hidden && Boolean(last);
      const from = wasVisible ? marker.getBoundingClientRect() : null;
      marker.hidden = !selected?.offsetWidth;
      if (marker.hidden) { animation?.cancel(); last = undefined; return; }
      const [x,y,w,h] = [selected.offsetLeft,selected.offsetTop,selected.offsetWidth,selected.offsetHeight];
      const next = [x,y,w,h].join(':');
      if (next === last) return;
      last = next;
      animation?.cancel();
      Object.assign(marker.style,{left:x+'px',top:y+'px',width:w+'px',height:h+'px'});
      if (!animate || !from || motionReduced()) return;
      const to = marker.getBoundingClientRect();
      const dx = from.left - to.left, dy = from.top - to.top;
      const stretch = Math.abs(dx) > 1 && Math.abs(dy) < 3 ? 1 + Math.min(.12,Math.abs(dx)/w*.12) : 1;
      const verticalStretch = Math.abs(dy) > 1 && Math.abs(dx) < 3 ? 1 + Math.min(.12,Math.abs(dy)/h*.12) : 1;
      const leadX = dx < 0 ? 0 : -w * (stretch-1);
      const leadY = dy < 0 ? 0 : -h * (verticalStretch-1);
      animation = animateDamped(marker,[
        {offset:0,transform:'translate('+dx+'px,'+dy+'px) scale('+(from.width/w)+','+(from.height/h)+')',easing:'cubic-bezier(.2,.73,.4,1)'},
        {offset:.45,transform:'translate('+leadX+'px,'+leadY+'px) scale('+stretch+','+verticalStretch+')',easing:'cubic-bezier(.22,1.15,.36,1)'},
        {offset:1,transform:'none'},
      ],300,'linear');
    };
    const resize = new ResizeObserver(() => paint());
    resize.observe(group);
    for (const control of group.querySelectorAll('button,a')) resize.observe(control);
    new MutationObserver(() => paint(true)).observe(group, {
      subtree:true, attributes:true, attributeFilter:['aria-pressed','aria-selected','aria-current'],
    });
    paint();
  }
}

export function installPaneResizer({ container, host = container, pane, label, key, variable, direction = 1, min, max, initial }) {
  const handle = document.createElement('div');
  handle.className = 'pane-sash';
  handle.dataset.sash = key;
  handle.tabIndex = 0;
  handle.setAttribute('role','separator');
  handle.setAttribute('aria-orientation','vertical');
  handle.setAttribute('aria-label',label);
  handle.setAttribute('aria-controls',pane.id);
  host.append(handle);
  const storage = 'o2-pane-width:' + key;
  let preferred = Number(localStorage.getItem(storage)) || initial;
  const clamp = width => Math.round(Math.max(min, Math.min(max(), width)));
  function paint() {
    const value = clamp(preferred);
    container.style.setProperty(variable,value+'px');
    handle.setAttribute('aria-valuemin',String(min));
    handle.setAttribute('aria-valuemax',String(Math.max(min,Math.floor(max()))));
    handle.setAttribute('aria-valuenow',String(value));
  }
  function save(width) {
    preferred = width;
    localStorage.setItem(storage,String(width));
    paint();
  }
  let drag;
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return;
    event.preventDefault();
    handle.focus({preventScroll:true});
    handle.setPointerCapture(event.pointerId);
    drag = { pointer:event.pointerId, x:event.clientX, width:pane.getBoundingClientRect().width, previous:preferred };
    document.body.dataset.resizing = key;
  });
  handle.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.pointer) return;
    preferred = clamp(drag.width + (event.clientX-drag.x)*direction);
    paint();
  });
  function end(event) {
    if (event.pointerId !== drag?.pointer) return;
    save(event.type === 'pointercancel' ? drag.previous : preferred);
    drag = undefined;
    delete document.body.dataset.resizing;
  }
  for (const type of ['pointerup','pointercancel','lostpointercapture']) handle.addEventListener(type,end);
  handle.addEventListener('dblclick', () => {
    container.dataset.sashReset = '';
    save(initial);
    setTimeout(() => { delete container.dataset.sashReset; },260);
  });
  handle.addEventListener('keydown', event => {
    const steps = new Map([['ArrowLeft',-12*direction],['ArrowRight',12*direction],['Home',min-preferred],['End',max()-preferred]]);
    if (!steps.has(event.key)) return;
    event.preventDefault();
    save(clamp(preferred+steps.get(event.key)));
  });
  window.addEventListener('resize',paint);
  if (container !== document.body && container !== document.getElementById('main')) new ResizeObserver(paint).observe(container);
  paint();
}

export function dismissDialog(dialog, exitAnimation) {
  if (!dialog.open || dialog.classList.contains('closing')) return;
  if (motionReduced()) { dialog.close(); return; }
  if (exitAnimation === 'drawer-out') {
    const transform = getComputedStyle(dialog).transform;
    if (transform !== 'none') dialog.style.setProperty('--drawer-exit-from', new DOMMatrixReadOnly(transform).m41 + 'px');
  }
  if (exitAnimation === 'floating-out') {
    const style=getComputedStyle(dialog);
    dialog.style.setProperty('--floating-from-opacity',style.opacity);
    dialog.style.setProperty('--floating-from-transform',style.transform);
  }
  const reset = () => {
    dialog.removeEventListener('animationend', animationEnd);
    dialog.removeEventListener('animationcancel', animationEnd);
    dialog.removeEventListener('close', reset);
    clearTimeout(timer);
    dialog.style.removeProperty('--drawer-exit-from');
    dialog.style.removeProperty('--floating-from-opacity');
    dialog.style.removeProperty('--floating-from-transform');
    dialog.classList.remove('closing');
  };
  const finish = () => {
    reset();
    if (dialog.open) dialog.close();
  };
  const animationEnd = (event) => { if (event.target === dialog && event.animationName === exitAnimation) finish(); };
  const timer = setTimeout(finish, 245);
  dialog.addEventListener('close', reset, { once: true });
  dialog.addEventListener('animationend', animationEnd);
  dialog.addEventListener('animationcancel', animationEnd);
  dialog.classList.add('closing');
}

export function installFileDrop(target, accept, onError, { folders = false } = {}) {
  const hasFiles = (event) => event.dataTransfer.types.includes('Files');
  target.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    target.dataset.dragover = '';
  });
  target.addEventListener('dragleave', (event) => {
    if (!target.contains(event.relatedTarget)) delete target.dataset.dragover;
  });
  target.addEventListener('drop', async (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    delete target.dataset.dragover;
    const immediate = [...event.dataTransfer.files];
    const entries = folders ? [...event.dataTransfer.items].map((item) => item.webkitGetAsEntry?.()).filter(Boolean) : [];
    const directory = entries.some((entry) => entry.isDirectory);
    try { await accept(directory ? await readDroppedTree(entries) : immediate, directory); }
    catch (error) { onError(error); }
  });
}

async function readDroppedTree(entries) {
  const files = [];
  let visited = 0;
  async function walk(entry, depth) {
    if (++visited > 1000 || depth > 12) throw new Error('文件夹包含过多文件或目录。');
    if (entry.name.startsWith('.') || entry.name === 'node_modules') return;
    if (entry.isFile && /\.(?:jsonl|ndjson)$/i.test(entry.name)) {
      files.push(await new Promise((resolve, reject) => entry.file(resolve, reject)));
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const children = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!children.length) break;
        for (const child of children) await walk(child, depth + 1);
      }
    }
  }
  for (const entry of entries) await walk(entry, 0);
  return files;
}

export function installSwipeDismiss(card, dismiss) {
  let start;
  const release = (event) => {
    if (start?.id !== event.pointerId) return;
    const delta = Math.min(0, event.clientX - start.x);
    const confirmed = event.type === 'pointerup' && start.swiping && delta < -Math.min(98, card.offsetWidth * .28);
    start = undefined;
    delete card.dataset.swiping;
    card.style.removeProperty('--swipe-x');
    if (confirmed) dismiss();
  };
  card.addEventListener('pointerdown', (event) => {
    if (start || event.button !== 0 || event.target.closest('button, a, input')) return;
    start = { id: event.pointerId, x: event.clientX, y: event.clientY, swiping: false };
    card.setPointerCapture(event.pointerId);
  });
  card.addEventListener('pointermove', (event) => {
    if (start?.id !== event.pointerId) return;
    const delta = event.clientX - start.x;
    if (!start.swiping && (delta > -9 || Math.abs(event.clientY - start.y) > -delta)) return;
    start.swiping = true;
    card.dataset.swiping = '';
    card.style.setProperty('--swipe-x', `${Math.max(-145, Math.min(0, delta))}px`);
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) card.addEventListener(name, release);
}

const auditPhases = ['匹配合规规则', '读取商品原件', '核对字段与细节', '汇总证据结论'];

export function auditActivity(compact = false) {
  const region = document.createElement('details');
  region.className = 'audit-activity';
  const summary = document.createElement('summary');
  const dot = document.createElement('span');
  dot.className = 'activity-indicator';
  dot.setAttribute('aria-hidden', 'true');
  const status = document.createElement('strong');
  const clock = document.createElement('time');
  clock.className = 'activity-clock';
  summary.append(dot, status, clock);
  const body = document.createElement('div');
  body.className = 'activity-body';
  const detail = compact ? null : document.createElement('p');
  const items = [];
  if (detail) {
    const stages = document.createElement('ol');
    detail.setAttribute('role', 'status');
    auditPhases.forEach((label, index) => {
      const step = document.createElement('li');
      const number = document.createElement('b');
      number.textContent = '0' + (index + 1);
      number.setAttribute('aria-hidden', 'true');
      step.append(number, label);
      stages.append(step);
      items.push(step);
    });
    body.append(stages, detail);
  }
  region.append(summary, body);
  let previous;
  function update(phase, state, note, title = '正在审单', visited) {
    if (state !== previous) {
      region.open = !compact && state === 'running';
      previous = state;
    }
    region.dataset.state = state;
    if (status.textContent !== title) status.textContent = title;
    if (detail && detail.textContent !== note) detail.textContent = note;
    items.forEach((item, index) => {
      const done = visited ? visited.has(index) : index < phase;
      item.dataset.status = index === phase && state === 'running' ? 'active' : done ? 'done' : 'waiting';
      if (index === phase && state === 'running') item.setAttribute('aria-current', 'step');
      else item.removeAttribute('aria-current');
    });
  }
  return { region, body, update, time: value => updateMetricValue(clock, value) };
}
