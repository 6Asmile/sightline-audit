import { motionReduced, transitionView } from './motion.js';
import { adminPortal } from './states.js';

const paletteNames = { sky: '天蓝 · 白 · 热粉', midnight: '午夜黑 · 电蓝 · 橙', cobalt: '深蓝 · 白 · 粉',
  cloud: '天蓝 · 云白 · 琥珀红', ember: '橙红 · 雪白 · 荧光黄', sapphire: '宝石蓝 · 海蓝 · 绿' };
const storageKey = adminPortal ? 'o2-admin-palette' : 'o2-employee-palette';

export function storedPalette() {
  let remembered;
  try {
    remembered = localStorage.getItem(storageKey) ?? (adminPortal ? null : localStorage.getItem('o2-chat-palette'))
      ?? localStorage.getItem('o2-workbench-palette');
  } catch { /* optional preference */ }
  return Object.hasOwn(paletteNames, remembered) ? remembered : 'cobalt';
}

export function createThemeTransition() {
  const root = document.documentElement;
  let transition;
  let selection = 0;
  return (control, update) => {
    const request = ++selection;
    transition?.skipTransition();
    const apply = () => { if (request === selection) update(); };
    if (motionReduced() || !document.startViewTransition || !CSS.supports('selector(::view-transition-new(root))')) {
      apply();
      return;
    }
    const { x, y, width, height } = control.getBoundingClientRect();
    const centerX = x + width / 2;
    const centerY = y + height / 2;
    const radius = Math.hypot(Math.max(centerX, innerWidth - centerX), Math.max(centerY, innerHeight - centerY));
    root.dataset.paletteTransition = '';
    const current = transitionView(apply);
    transition = current;
    current.ready.then(() => {
      root.animate({ clipPath: [`circle(0 at ${centerX}px ${centerY}px)`, `circle(${radius}px at ${centerX}px ${centerY}px)`] }, {
        duration: 400, easing: 'cubic-bezier(.22,.75,.26,1)', pseudoElement: '::view-transition-new(root)',
      });
    }).catch(() => {});
    current.finished.finally(() => {
      if (current !== transition) return;
      delete root.dataset.paletteTransition;
      transition = undefined;
    }).catch(() => {});
  };
}

export function installThemes(afterChange) {
  const picker = document.querySelector('#theme-picker');
  const toggles = [...document.querySelectorAll('[popovertarget="theme-picker"]')];
  const choices = [...picker.querySelectorAll('input[type=radio]')];
  const root = document.documentElement;
  const reveal = createThemeTransition();
  const apply = (value) => {
    root.dataset.theme = value;
    for (const choice of choices) choice.checked = choice.value === value;
    for (const toggle of toggles) toggle.title = `当前主题：${paletteNames[value]}`;
    afterChange();
  };
  apply(storedPalette());
  picker.addEventListener('toggle', () => {
    const expanded = String(picker.matches(':popover-open'));
    for (const toggle of toggles) toggle.setAttribute('aria-expanded', expanded);
  });
  picker.addEventListener('change', (event) => {
    const value = event.target.value;
    if (!Object.hasOwn(paletteNames, value)) return;
    try { localStorage.setItem(storageKey, value); } catch { /* preference applies for this page */ }
    reveal(event.target.closest('label'), () => apply(value));
  });
}
