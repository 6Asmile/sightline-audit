import { transitionView } from './motion.js';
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

export function installThemes(afterChange) {
  const picker = document.querySelector('#theme-picker');
  const toggles = [...document.querySelectorAll('[popovertarget="theme-picker"]')];
  const choices = [...picker.querySelectorAll('input[type=radio]')];
  const root = document.documentElement;
  let selection = 0;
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
    const request = ++selection;
    try { localStorage.setItem(storageKey, value); } catch { /* preference applies for this page */ }
    transitionView(() => { if (request === selection) apply(value); });
  });
}
