const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const pointer = matchMedia('(hover: hover) and (pointer: fine)');
const presses = new WeakMap();
const metricTransitions = new WeakMap();

export function installMotion() {
  for (const hero of document.querySelectorAll('[data-reactive]')) {
    let pointerFrame = 0;
    hero.addEventListener('pointermove', (event) => {
      if (reduced.matches || !pointer.matches || pointerFrame) return;
      pointerFrame = requestAnimationFrame(() => {
        pointerFrame = 0;
        const bounds = hero.getBoundingClientRect();
        if (!bounds.width || !bounds.height) return;
        hero.style.setProperty('--light-x', `${event.clientX - bounds.left}px`);
        hero.style.setProperty('--light-y', `${event.clientY - bounds.top}px`);
        hero.style.setProperty('--art-x', `${((event.clientX - bounds.left) / bounds.width - .5) * 20}px`);
        hero.style.setProperty('--art-y', `${((event.clientY - bounds.top) / bounds.height - .5) * 12}px`);
        hero.dataset.pointer = 'inside';
      });
    });
    hero.addEventListener('pointerleave', () => {
      cancelAnimationFrame(pointerFrame);
      pointerFrame = 0;
      delete hero.dataset.pointer;
      hero.style.removeProperty('--art-x');
      hero.style.removeProperty('--art-y');
    });
  }

  document.addEventListener('click', (event) => {
    if (reduced.matches || !(event.target instanceof Element)) return;
    const control = event.target.closest('.button, .icon-button, .profile-link, .theme-toggle, .settings-tabs button');
    if (!control || control.matches(':disabled') || typeof control.animate !== 'function') return;
    presses.get(control)?.cancel();
    presses.set(control, control.animate([{ translate: '0 1px', filter: 'brightness(.9)' }, { translate: '0 0', filter: 'brightness(1)' }],
      { duration: 210, easing: 'cubic-bezier(.17,.82,.26,1)' }));
  }, { capture: true });

  const progress = document.querySelector('.topbar');
  let scrollFrame = 0;
  const draw = () => {
    if (scrollFrame || reduced.matches) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      const travel = document.documentElement.scrollHeight - innerHeight;
      progress?.style.setProperty('--scroll-progress', travel > 0 ? String(Math.min(1, Math.max(0, scrollY / travel))) : '0');
    });
  };
  window.addEventListener('scroll', draw, { passive: true });
  window.addEventListener('resize', draw, { passive: true });
  window.addEventListener('hashchange', draw);
  draw();

  if (typeof IntersectionObserver === 'function') {
    const observer = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting) continue;
        if (!reduced.matches) target.classList.add('is-visible');
        observer.unobserve(target);
      }
    }, { threshold: .12 });
    for (const item of document.querySelectorAll('[data-reveal]')) observer.observe(item);
  }
}

export function updateMetricValue(target, value) {
  const previous = target.textContent;
  if (previous === value) return;
  target.textContent = value;
  metricTransitions.get(target)?.cancel();
  if (previous === '—' || value === '—' || reduced.matches || document.hidden || !target.getClientRects().length || typeof target.animate !== 'function') return;
  metricTransitions.set(target, target.animate(
    [{ translate: '0 .36em', opacity: .35 }, { translate: '0 0', opacity: 1 }],
    { duration: 240, easing: 'cubic-bezier(.22,.7,.19,1)' },
  ));
}

export function dismissDialog(dialog, exitAnimation) {
  if (!dialog.open || dialog.classList.contains('closing')) return;
  if (reduced.matches) { dialog.close(); return; }
  const reset = () => {
    dialog.removeEventListener('animationend', animationEnd);
    dialog.removeEventListener('close', reset);
    clearTimeout(timer);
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
