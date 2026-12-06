import { icon, installIcons } from './icons.js';
import { motionReduced } from './motion.js';
import { adminPortal, element } from './states.js';
export const paletteNames = new Map([['cobalt','深蓝 · 白 · 粉'],['midnight','午夜黑 · 电蓝 · 橙'],['sapphire','宝石蓝 · 海蓝 · 绿'],
  ['sky','天蓝 · 白 · 热粉'],['cloud','天蓝 · 云白 · 琥珀红'],['ember','橙红 · 雪白 · 荧光黄']]);
const storageKey = 'o2-appearance-palette';
const modeStorage = 'o2-appearance-mode';

export function storedPalette() {
  let remembered;
  try {
    remembered = localStorage.getItem(storageKey) ?? localStorage.getItem(adminPortal?'o2-admin-palette':'o2-employee-palette') ?? (adminPortal ? null : localStorage.getItem('o2-chat-palette'))
      ?? localStorage.getItem('o2-workbench-palette');
  } catch { /* optional preference */ }
  return paletteNames.has(remembered) ? remembered : 'cobalt';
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

export function installThemes(afterChange = () => {}) {
  installIcons();
  let picker = document.querySelector('#theme-picker');
  if (!picker) {
    picker=element('section','','theme-picker'); picker.id='theme-picker'; picker.setAttribute('popover','auto');
    const colors=element('fieldset'); colors.append(element('legend','界面配色'));
    for (const [key,label] of paletteNames) {
      const option=element('label','','palette-option'); option.dataset.palette=key;
      const input=element('input'); Object.assign(input,{type:'radio',name:'palette',value:key});
      const swatch=element('span','','palette-swatch'); swatch.setAttribute('aria-hidden','true');
      option.append(input,swatch,element('span',label)); colors.append(option);
    }
    picker.append(colors); document.body.append(picker);
  }
  const modes=element('div','','appearance-modes'); modes.setAttribute('role','group'); modes.setAttribute('aria-label','明暗模式');
  for(const [mode,label] of [['light','浅色'],['dark','深色']]) {
    const control=element('button',label,'button small'); control.type='button'; control.dataset.employeeThemeChoice=mode; modes.append(control);
  }
  picker.append(modes);
  const toggles = [...document.querySelectorAll('[popovertarget="theme-picker"]')];
  const modeChoices = [...document.querySelectorAll('[data-employee-theme-choice]')];
  const choices = [...picker.querySelectorAll('input[name=palette]')];
  const root = document.documentElement;
  const focus=[...document.querySelectorAll('[data-focus-theme]')];
  let selected={palette:storedPalette(),mode:root.dataset.employeeTheme ?? 'light'};
  const apply = ({palette,mode}) => {
    root.dataset.theme = palette;
    root.dataset.employeeTheme=mode;
    root.dataset.appearance=palette+'-'+mode;
    for (const choice of choices) choice.checked = choice.value === palette;
    for (const choice of modeChoices) choice.setAttribute('aria-pressed',String(choice.dataset.employeeThemeChoice===mode));
    for (const control of focus) {
      control.replaceChildren(icon(mode==='dark'?'moon':'sun')); control.setAttribute('aria-label',mode==='dark'?'切换到浅色':'切换到深色');
    }
    for (const toggle of toggles) toggle.title = `配色 · ${paletteNames.get(palette)}`;
    afterChange();
    dispatchEvent(new Event('workbench:theme'));
  };
  const reveal = createThemeTransition('appearance', apply);
  function choose(overrides,control,event) {
    const next={...selected,...overrides};
    if (next.palette===selected.palette && next.mode===selected.mode) return;
    selected=next;
    try { localStorage.setItem(storageKey,selected.palette); localStorage.setItem(modeStorage,selected.mode); } catch { /* Optional preferences. */ }
    if(control) reveal(control,selected,event);
    else apply(selected);
  }
  apply(selected);
  for(const control of modeChoices) control.addEventListener('click',event=>choose({mode:control.dataset.employeeThemeChoice},control,event));
  for(const control of focus) control.addEventListener('click',event=>choose({mode:selected.mode==='dark'?'light':'dark'},control,event));
  window.o2Desktop?.onTheme?.(mode=>{if(mode==='light'||mode==='dark')choose({mode});});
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
    if (!paletteNames.has(value)) return;
    const label = event.target.closest('label');
    choose({palette:value},label,click?.target.closest('label') === label ? click : undefined);
  });
}
