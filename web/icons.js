import { animateDamped, motionReduced, settleBlockSize } from './motion.js';

const paths = new Map([
  ['user','M13 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM4.5 16v-1a4 4 0 0 1 4-4h3a4 4 0 0 1 4 4v1'],
  ['sliders','M3 5h3m4 0h7M3 10h8m4 0h2M3 15h4m4 0h6M6 3v4h4V3Zm5 5v4h4V8Zm-4 5v4h4v-4Z'],
  ['compass','M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-4-3-1.7 4.3L7 13l1.7-4.3L13 7Z'],
  ['logout','M9 4H4v12h5m-2-6h10m-4-4 4 4-4 4'],
  ['right', 'M8 4.5 13.5 10 8 15.5'], ['left', 'M12 4.5 6.5 10l5.5 5.5'],
  ['down','m4.5 8 5.5 5.5L15.5 8'], ['back','M8 5 3 10l5 5m-5-5h14'],
  ['return','M8 4.5 3 9l5 4.5M3 9h8a5 5 0 0 1 5 5v2'],
  ['up','M10 16V4m-5 5 5-5 5 5'], ['jump','M10 4v12m-5-5 5 5 5-5'],
  ['plus','M10 4v12M4 10h12'], ['close','m5 5 10 10M15 5 5 15'], ['check','m4 10 4 4 8-8'],
  ['external','M6 14 15 5M7 5h8v8'], ['refresh','M16 8a6 6 0 1 0 0 5m0-9v4h-4'],
  ['sun','M10 13.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm0-11v1m0 13v1M2.5 10h1m13 0h1M4.7 4.7l.7.7m9.2 9.2.7.7m0-10.6-.7.7m-9.2 9.2-.7.7'],
  ['moon','M16.8 12.5A7 7 0 0 1 7.5 3.2a7 7 0 1 0 9.3 9.3Z'],
  ['overview','M3 3h5v5H3Zm9 0h5v5h-5ZM3 12h5v5H3Zm9 0h5v5h-5Z'],
  ['audit','M8 3H5a2 2 0 0 0-2 2v3m9-5h3a2 2 0 0 1 2 2v3m0 4v3a2 2 0 0 1-2 2h-3m-4 0H5a2 2 0 0 1-2-2v-3m3-2 2.5 2.5L14 7'],
  ['rule','M10 6C8 4.5 6 4 3 4v11c3 0 5 .5 7 2 2-1.5 4-2 7-2V4c-3 0-5 .5-7 2Zm0 0v11'],
  ['analysis','M4 4h12v9H9l-4 3v-3H4Zm3 4h6M7 10h4'],
  ['history','M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-7-4v4l2.5 2'],
  ['trace','M3 10h4l2-5 3 10 2-5h3'],
  ['employees','M11 7a3 3 0 1 0-6 0 3 3 0 0 0 6 0Zm2 9v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1m11-11a3 3 0 0 1 0 5m1 2a3 3 0 0 1 2 3v1'],
  ['logs','M4 5h12M4 10h12M4 15h8'],
  ['settings','M8.5 3h3l.5 2 1.2.7 2-.6 1.5 2.6-1.5 1.4v1.8l1.5 1.4-1.5 2.6-2-.6-1.2.7-.5 2h-3l-.5-2-1.2-.7-2 .6-1.5-2.6 1.5-1.4V9.1L3.3 7.7l1.5-2.6 2 .6L8 5Zm4 7a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z'],
  ['workflow','M5 3h5v4H5Zm5 2h5v5m-2 0h4v4h-4ZM5 7v8h4m0-2h4v4H9Z'],
  ['versions','m3 7 7-4 7 4-7 4Zm0 3 7 4 7-4m-14 3 7 4 7-4'],
  ['upload','M10 13V3m-4 4 4-4 4 4M3 13v4h14v-4'],
  ['receipt','M5 3h10v14l-2.5-1.5L10 17l-2.5-1.5L5 17Zm2.5 4h5m-5 3h5'],
  ['search','M13 8.5a4.5 4.5 0 1 0-9 0 4.5 4.5 0 0 0 9 0Zm-1 3.5 4 4'],
  ['archive','M3 4h14v4H3Zm2 4v8h10V8m-7 3h4'],
  ['bell','M4 14h12l-1.5-2V8a4.5 4.5 0 0 0-9 0v4Zm4 2a2 2 0 0 0 4 0'],
  ['folder','M3 5h5l2 2h7v9H3Z'], ['clipboard','M8 4h4v3H8Zm0 1H5v12h10V5h-3'],
  ['shield','M10 3 4 5.5V10c0 3 3 6 6 7 3-1 6-4 6-7V5.5Z'],
  ['bolt','m11 2-7 9h5l-1 7 8-10h-5Z'],
  ['stop','M5 5h10v10H5Z'],
  ['more','M5 10h.1m4.9 0h.1m4.9 0h.1'],
  ['copy','M7 7h10v10H7Zm6-3H4v9'],
  ['edit','m5 12-.7 3.7L8 15l7-7-3-3Zm6.5-6.5 3 3'],
  ['layout','M3 4h14v12H3Zm8 0v12'],
  ['info','M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-7 0v3m0-6h.01'],
  ['menu','M3 5h14M3 10h14M3 15h14'],
  ['pin','M8 3h4m-3 0v5l-3 3v1h8v-1l-3-3V3m-1 9v5'],
  ['grip','M8 7h.01M12 7h.01M8 10h.01m4 0h.01M8 13h.01m4 0h.01'],
]);
const aliases = new Map([['rules','rule'],['rules-group','rule'],['review-group','audit'],['observability-group','trace'],
  ['attach','plus'],['arrow','external'],['document','receipt'],['fork','workflow'],['branch','workflow'],['send','up'],
  ['lock','shield'],['manual','shield'],['mode','shield'],['auto','bolt'],['message','analysis'],['chat','analysis'],
  ['checkmark','check'],['off','stop'],['trash','close'],['file','receipt']]);
const namespace = 'http://www.w3.org/2000/svg';
const placeholders = '[data-glyph],b[data-icon],i[data-icon],span[data-icon]';
let installed = false;

export function icon(name) {
  const svg = document.createElementNS(namespace, 'svg');
  for (const [key,value] of Object.entries({viewBox:'0 0 20 20',width:'20',height:'20',fill:'none',stroke:'currentColor',
    'stroke-width':'1.6','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true',focusable:'false'})) svg.setAttribute(key,value);
  svg.classList.add('o2-icon');
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute('d', paths.get(aliases.get(name) ?? name) ?? paths.get('info'));
  svg.append(path);
  return svg;
}

function decorate(node) {
  const name = node.dataset.glyph || node.dataset.icon;
  if (node.dataset.svgIcon === name && node.firstElementChild?.classList.contains('o2-icon')) return;
  node.dataset.svgIcon = name;
  node.replaceChildren(icon(name));
}

function disclosure(summary) {
  if (summary.hasAttribute('data-disclosure')) return;
  summary.dataset.disclosure = '';
  const chevron = icon('right');
  chevron.classList.add('disclosure-icon');
  summary.prepend(chevron);
}

export function installIcons() {
  if (installed) return;
  installed = true;
  function sync(node) {
    if (!(node instanceof HTMLElement)) return;
    if (node.matches(placeholders)) decorate(node);
    if (node.matches('details > summary')) disclosure(node);
    node.querySelectorAll(placeholders).forEach(decorate);
    node.querySelectorAll('details > summary').forEach(disclosure);
  }
  sync(document.body);
  const observer = new MutationObserver(records => {
    for (const entry of records) {
      if (entry.type === 'attributes') sync(entry.target);
      else entry.addedNodes.forEach(sync);
    }
  });
  observer.observe(document.body, { subtree:true, childList:true, attributes:true, attributeFilter:['data-glyph','data-icon'] });
  if (CSS.supports('selector(details::details-content)') && CSS.supports('interpolate-size: allow-keywords')) return;
  const animations = new WeakMap();
  document.addEventListener('click', event => {
    const summary = event.target.closest?.('summary[data-disclosure]');
    if (!summary || event.defaultPrevented || motionReduced() || event.target.closest('a,button,input')) return;
    const details = summary.parentElement;
    event.preventDefault();
    const active = animations.get(details);
    const before = details.getBoundingClientRect().height;
    active?.cancel();
    if (!details.open || active) {
      details.open = true;
      settleBlockSize(details, before, 180);
      animations.delete(details);
      return;
    }
    const collapsed = summary.getBoundingClientRect().height + summary.offsetTop - details.offsetTop;
    const animation = animateDamped(details, [{blockSize:before+'px',overflow:'clip'},{blockSize:Math.max(summary.offsetHeight,collapsed)+'px',overflow:'clip'}],180);
    if (!animation) { details.open = false; return; }
    animations.set(details, animation);
    animation.finished.then(() => { details.open = false; animations.delete(details); }, () => {});
  });
}
