const paletteNames = { cobalt: '深蓝 · 白 · 粉', midnight: '午夜黑 · 电蓝 · 橙', sapphire: '宝石蓝 · 海蓝 · 绿' };
const storageKey = 'o2-workbench-palette';

export function installThemes(afterChange) {
  const picker = document.querySelector('#theme-picker');
  const toggles = [...document.querySelectorAll('[popovertarget="theme-picker"]')];
  const choices = [...picker.querySelectorAll('input[type=radio]')];
  const root = document.documentElement;
  let remembered;
  let selection = 0;
  try { remembered = localStorage.getItem(storageKey); } catch { /* optional preference */ }
  const apply = (value) => {
    root.dataset.theme = value;
    for (const choice of choices) choice.checked = choice.value === value;
    for (const toggle of toggles) toggle.title = `当前主题：${paletteNames[value]}`;
    afterChange();
  };
  apply(Object.hasOwn(paletteNames, remembered) ? remembered : 'cobalt');
  picker.addEventListener('toggle', () => {
    const expanded = String(picker.matches(':popover-open'));
    for (const toggle of toggles) toggle.setAttribute('aria-expanded', expanded);
  });
  picker.addEventListener('change', (event) => {
    const value = event.target.value;
    if (!Object.hasOwn(paletteNames, value)) return;
    const request = ++selection;
    try { localStorage.setItem(storageKey, value); } catch { /* preference applies for this page */ }
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reduce && document.startViewTransition) document.startViewTransition(() => { if (request === selection) apply(value); });
    else apply(value);
  });
}
