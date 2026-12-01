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

function capturePalette() {
  const layer = document.createElement('div');
  layer.className = 'palette-cover';
  layer.setAttribute('aria-hidden', 'true');
  layer.inert = true;
  if (layer.showPopover) layer.setAttribute('popover', 'manual');
  const frame = document.createElement('iframe');
  frame.tabIndex = -1;
  frame.setAttribute('sandbox', 'allow-same-origin');
  const body = document.body.cloneNode(true);
  const copies = [...body.querySelectorAll('*')];
  const source = [...document.body.querySelectorAll('*')];
  body.querySelectorAll('script,iframe').forEach(element => element.remove());
  layer.append(frame);
  document.body.append(layer);
  if (layer.hasAttribute('popover')) layer.showPopover();
  const doc = frame.contentDocument;
  if (!doc?.body) { layer.remove(); return; }
  if (doc.compatMode !== 'CSS1Compat') {
    try {
      doc.open();
      doc.write('<!doctype html><html><head></head><body></body></html>');
      doc.close();
    } catch { /* Retain the initial frame when document writing is unavailable. */ }
    if (!doc.body) { layer.remove(); return; }
  }
  for (const attribute of document.documentElement.attributes) doc.documentElement.setAttribute(attribute.name, attribute.value);
  doc.documentElement.dataset.paletteCopy = '';
  doc.documentElement.style.cssText = document.documentElement.style.cssText;
  const links = [...document.querySelectorAll('link[rel=stylesheet]')].map(link => {
    const copy = link.cloneNode();
    copy.href = link.href;
    doc.head.append(copy);
    return copy;
  });
  doc.body.replaceWith(body);
  // Poll from the owning page because the visual copy has scripting disabled.
  const ready = new Promise(resolve => {
    const deadline = performance.now() + 800;
    function check() {
      if (!layer.isConnected) resolve(false);
      else if (links.every(link => link.sheet)) resolve(true);
      else if (performance.now() >= deadline) resolve(false);
      else setTimeout(check, 16);
    }
    check();
  }).then(loaded => {
    if (!loaded || !layer.isConnected) return false;
    source.forEach((element, index) => {
      const copy = copies[index];
      if (element.scrollTop || element.scrollLeft) {
        copy.scrollTop = element.scrollTop;
        copy.scrollLeft = element.scrollLeft;
      }
      if (element instanceof HTMLCanvasElement && element.width && element.height) {
        copy.getContext('2d')?.drawImage(element, 0, 0);
      }
      if (element instanceof HTMLInputElement && element.type === 'password') {
        copy.value = '•'.repeat(element.value.length);
      }
      if (element.hasAttribute('popover') && copy.showPopover && element.matches(':popover-open')) copy.showPopover();
    });
    doc.defaultView.scrollTo(window.scrollX, window.scrollY);
    return true;
  });
  return { layer, ready };
}

export function createThemeTransition(themeKey, paint) {
  const root = document.documentElement;
  let transition;
  let stopFallback;
  let selection = 0;
  return (control, value, click) => {
    const request = ++selection;
    transition?.skipTransition();
    stopFallback?.();
    stopFallback = undefined;
    const previous = root.dataset[themeKey];
    const apply = () => { if (request === selection) paint(value); };
    if (motionReduced() || previous === value) {
      apply();
      return;
    }
    const { x, y, width, height } = control.getBoundingClientRect();
    const centerX = click?.detail > 0 ? click.clientX : x + width / 2;
    const centerY = click?.detail > 0 ? click.clientY : y + height / 2;
    const radius = Math.hypot(Math.max(centerX, innerWidth - centerX), Math.max(centerY, innerHeight - centerY)) + 44;
    const geometry = {
      '--palette-x': centerX + 'px',
      '--palette-y': centerY + 'px',
      '--palette-radius': radius + 'px',
    };
    const showFallback = () => {
      if (request !== selection) return;
      if (motionReduced()) { apply(); return; }
      if (root.dataset[themeKey] !== previous) paint(previous);
      const snapshot = capturePalette();
      if (!snapshot) { apply(); return; }
      const { layer, ready } = snapshot;
      const stop = () => {
        layer.remove();
        if (stopFallback === stop) stopFallback = undefined;
      };
      stopFallback = stop;
      void ready.then(shown => {
        if (request !== selection) return;
        if (!shown || motionReduced()) { stop(); apply(); return; }
        for (const [key, value] of Object.entries(geometry)) layer.style.setProperty(key, value);
        layer.addEventListener('animationend', stop, { once: true });
        layer.addEventListener('animationcancel', stop, { once: true });
        layer.dataset.coverReady = '';
        apply();
      }).catch(() => { stop(); apply(); });
    };
    if (!document.startViewTransition) {
      showFallback();
      return;
    }
    const bodyColor = getComputedStyle(document.body).backgroundColor;
    const rootColor = getComputedStyle(root).backgroundColor;
    geometry['--palette-before'] = bodyColor === 'rgba(0, 0, 0, 0)' ? rootColor : bodyColor;
    for (const [key, value] of Object.entries(geometry)) root.style.setProperty(key, value);
    root.dataset.paletteTransition = '';
    const current = transitionView(apply);
    transition = current;
    current.ready.catch(() => current.updateCallbackDone.then(showFallback)).catch(() => {});
    current.finished.finally(() => {
      if (current !== transition) return;
      delete root.dataset.paletteTransition;
      for (const name of Object.keys(geometry)) root.style.removeProperty(name);
      transition = undefined;
    }).catch(() => {});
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
