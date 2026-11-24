const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const pointer = matchMedia('(hover: hover) and (pointer: fine)');
const presses = new WeakMap();

export function installMotion() {
  const hero = document.querySelector('[data-reactive]');
  let pointerFrame = 0;
  hero?.addEventListener('pointermove', (event) => {
    if (reduced.matches || !pointer.matches || pointerFrame) return;
    pointerFrame = requestAnimationFrame(() => {
      pointerFrame = 0;
      const bounds = hero.getBoundingClientRect();
      hero.style.setProperty('--light-x', `${event.clientX - bounds.left}px`);
      hero.style.setProperty('--light-y', `${event.clientY - bounds.top}px`);
      hero.style.setProperty('--art-x', `${((event.clientX - bounds.left) / bounds.width - .5) * 20}px`);
      hero.style.setProperty('--art-y', `${((event.clientY - bounds.top) / bounds.height - .5) * 12}px`);
      hero.dataset.pointer = 'inside';
    });
  });
  hero?.addEventListener('pointerleave', () => {
    cancelAnimationFrame(pointerFrame);
    pointerFrame = 0;
    delete hero.dataset.pointer;
    hero.style.removeProperty('--art-x');
    hero.style.removeProperty('--art-y');
  });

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

export function dismissDrawer(dialog) {
  if (!dialog.open || dialog.classList.contains('closing')) return;
  if (reduced.matches) { dialog.close(); return; }
  const finish = () => {
    dialog.removeEventListener('animationend', animationEnd);
    clearTimeout(timer);
    dialog.classList.remove('closing');
    if (dialog.open) dialog.close();
  };
  const animationEnd = (event) => { if (event.animationName === 'drawer-out') finish(); };
  const timer = setTimeout(finish, 245);
  dialog.addEventListener('animationend', animationEnd);
  dialog.classList.add('closing');
}
