import { motionReduced } from './motion.js';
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

export function createThemeTransition(themeKey, paint) {
  const root = document.documentElement;
  const properties = ['--palette-x', '--palette-y', '--palette-radius', '--palette-before'];
  let transition;
  let selection = 0;

  function clear() {
    delete root.dataset.paletteTransition;
    for (const property of properties) root.style.removeProperty(property);
    transition = undefined;
  }

  return (control, value, click) => {
    const request = ++selection;
    const interrupted = Boolean(transition);
    if (transition) {
      transition.skipTransition();
      clear();
    }
    let applied = false;
    const apply = () => {
      if (request !== selection || applied) return;
      paint(value);
      applied = true;
    };
    if (interrupted || motionReduced() || root.dataset[themeKey] === value || !document.startViewTransition) {
      apply();
      return;
    }
    const { x, y, width, height } = control.getBoundingClientRect();
    const centerX = click?.detail > 0 ? click.clientX : x + width / 2;
    const centerY = click?.detail > 0 ? click.clientY : y + height / 2;
    const radius = Math.hypot(Math.max(centerX, innerWidth - centerX), Math.max(centerY, innerHeight - centerY)) + 44;
    const bodyColor = getComputedStyle(document.body).backgroundColor;
    const rootColor = getComputedStyle(root).backgroundColor;
    root.style.setProperty('--palette-x', centerX + 'px');
    root.style.setProperty('--palette-y', centerY + 'px');
    root.style.setProperty('--palette-radius', radius + 'px');
    root.style.setProperty('--palette-before', bodyColor === 'rgba(0, 0, 0, 0)' ? rootColor : bodyColor);
    root.dataset.paletteTransition = '';

    const finish = () => { if (request === selection) clear(); };
    const fallback = () => {
      if (request !== selection) return;
      apply();
      finish();
    };
    try {
      const current = document.startViewTransition(apply);
      transition = current;
      void current.ready.catch(fallback);
      void current.finished.then(finish, fallback);
    } catch {
      fallback();
    }
  };
}

export function installThemes(afterChange) {
  const picker = document.querySelector('#theme-picker');
  const toggles = [...document.querySelectorAll('[popovertarget="theme-picker"]')];
  const choices = [...picker.querySelectorAll('input[type=radio]')];
  const root = document.documentElement;
  const apply = (value) => {
    root.dataset.theme = value;
    for (const choice of choices) choice.checked = choice.value === value;
    for (const toggle of toggles) toggle.title = `当前主题：${paletteNames[value]}`;
    afterChange();
  };
  const reveal = createThemeTransition('theme', apply);
  apply(storedPalette());
  picker.addEventListener('toggle', () => {
    const expanded = String(picker.matches(':popover-open'));
    for (const toggle of toggles) toggle.setAttribute('aria-expanded', expanded);
  });
  let click;
  picker.addEventListener('click', event => {
    if (event.detail <= 0 || !event.target.closest('label')) return;
    click = event;
    setTimeout(() => { if (click === event) click = undefined; }, 0);
  });
  picker.addEventListener('change', (event) => {
    const value = event.target.value;
    if (!Object.hasOwn(paletteNames, value)) return;
    try { localStorage.setItem(storageKey, value); } catch { /* preference applies for this page */ }
    const label = event.target.closest('label');
    reveal(label, value, click?.target.closest('label') === label ? click : undefined);
  });
}
