import { icon, installIcons } from './icons.js';
import { motionReduced } from './motion.js';
const modeStorage = 'o2-appearance-mode';

export function createThemeTransition(themeKey, paint) {
  const root = document.documentElement;
  const properties = ['--palette-x', '--palette-y', '--palette-radius', '--palette-before'];
  let transition, reboundControl;
  let selection = 0;

  function clear() {
    delete root.dataset.paletteTransition;
    reboundControl?.removeAttribute('data-theme-rebound');
    reboundControl = undefined;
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
    if (control.matches('.focus-theme')) {
      reboundControl = control;
      control.setAttribute('data-theme-rebound','');
    }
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
  const root = document.documentElement;
  const choices = [...document.querySelectorAll('[data-employee-theme-choice]')];
  const toggles = [...document.querySelectorAll('[data-focus-theme]')];
  let selected = root.dataset.employeeTheme === 'dark' ? 'dark' : 'light';

  const apply = mode => {
    root.dataset.theme = 'midnight';
    root.dataset.employeeTheme = mode;
    root.dataset.appearance = 'midnight-' + mode;
    for (const button of choices) button.setAttribute('aria-pressed',String(button.dataset.employeeThemeChoice === mode));
    for (const button of toggles) {
      button.replaceChildren(icon(mode === 'dark' ? 'moon' : 'sun'));
      button.setAttribute('aria-label',mode === 'dark' ? '切换到浅色' : '切换到深色');
    }
    afterChange();
    dispatchEvent(new Event('workbench:theme'));
  };

  const reveal = createThemeTransition('employeeTheme',apply);
  function choose(mode, control, event) {
    if (mode === selected) return;
    selected = mode;
    let saved = false;
    try { localStorage.setItem(modeStorage,mode); saved = true; } catch { /* Keep the mode on this page. */ }
    if (control) reveal(control,mode,event);
    else apply(mode);
    const status = document.getElementById('appearance-save-status');
    if (status && control?.matches('[data-employee-theme-choice]')) {
      status.dataset.saved = String(saved);
      status.replaceChildren(icon(saved?'check':'info'), saved ? '已保存' : '已应用到当前页面');
    }
  }

  apply(selected);
  for (const button of choices) button.addEventListener('click',event=>choose(button.dataset.employeeThemeChoice,button,event));
  for (const button of toggles) button.addEventListener('click',event=>choose(selected === 'dark' ? 'light' : 'dark',button,event));
  window.o2Desktop?.onTheme?.(mode=>{ if (mode === 'light' || mode === 'dark') choose(mode); });
}
