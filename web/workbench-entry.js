import { installAccount } from './account.js';
import { element, isAdminPath } from './states.js';
import { createThemeTransition } from './theme.js';

if (location.pathname === '/' && !location.hash) location.replace('/product' + location.search);
else {
  const authTheme = document.querySelector('.auth-focus-theme');
  const controls = [...document.querySelectorAll('[data-focus-theme]')];
  const choices = [...document.querySelectorAll('[data-employee-theme-choice]')];
  const root = document.documentElement;
  let theme;

  function paint(value) {
    const dark = value === 'dark';
    root.dataset.employeeTheme = value;
    for (const choice of choices) choice.setAttribute('aria-pressed', String(choice.dataset.employeeThemeChoice === value));
    for (const control of controls) {
      control.replaceChildren(element('i', dark ? '☾' : '☼', 'focus-theme-icon'), element('span', dark ? '暗夜护眼' : '浅色专注'));
      control.firstChild.setAttribute('aria-hidden', 'true');
      control.setAttribute('aria-label', dark ? '切到浅色专注' : '切到暗夜护眼');
      control.title = control.getAttribute('aria-label');
    }
    dispatchEvent(new Event('workbench:theme'));
  }
  const reveal = createThemeTransition('employeeTheme', paint);
  const key = () => isAdminPath() ? 'o2-admin-focus' : 'o2-employee-focus';
  function portalTheme() {
    try { theme = localStorage.getItem(key()) === 'dark' ? 'dark' : 'light'; }
    catch { theme = 'light'; }
    paint(theme);
  }
  function choose(value, control, event) {
    if (theme === value) return;
    theme = value;
    try { localStorage.setItem(key(), theme); } catch { /* preference for this page */ }
    if (control) reveal(control, value, event);
    else paint(value);
  }
  for (const control of controls) control.addEventListener('click', event => choose(theme === 'dark' ? 'light' : 'dark', control, event));
  for (const choice of choices) choice.addEventListener('click', event => choose(choice.dataset.employeeThemeChoice, choice, event));
  window.o2Desktop?.onTheme?.(value => { if (value === 'light' || value === 'dark') choose(value); });
  authTheme.hidden = false;
  installAccount(async () => (await import('./app.js')).startWorkbench, portalTheme);
}
