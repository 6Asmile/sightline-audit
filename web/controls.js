import { element } from './states.js';
import { animateDamped, motionReduced } from './motion.js';
const modelKinds = new Map([
  ['视觉','vision'],['视觉模型','vision'],['图文','vision'],['图文模型','vision'],['图片与文件','vision'],
  ['文本','text'],['文本模型','text'],['规则','text'],['规则解读','text'],
]);
const modelKindLabels = new Map([['vision','视觉'],['text','文本']]);

// The original form control owns the value, validation and change events.
export function installSelects() {
  const controls = new WeakMap();
  const layer = element('div', '', 'select-layer');
  layer.setAttribute('popover', 'manual');
  const menu = element('div', '', 'select-menu');
  menu.id = 'shared-select-menu';
  menu.tabIndex = -1;
  const search = element('input', '', 'select-search');
  search.type = 'search';
  search.placeholder = '搜索选项';
  search.setAttribute('aria-label', '搜索选项');
  search.setAttribute('role', 'combobox');
  search.setAttribute('aria-autocomplete', 'list');
  search.setAttribute('aria-expanded', 'true');
  const list = element('div', '', 'select-list');
  list.id = 'shared-select-options';
  list.setAttribute('role', 'listbox');
  list.tabIndex = -1;
  search.setAttribute('aria-controls', list.id);
  const empty = element('div', '没有匹配选项', 'select-empty');
  empty.setAttribute('role', 'status');
  menu.append(search, list, empty);
  layer.append(menu);
  let active, index = -1, options = [], typed = '', typeTimer, generation = 0, exit, entrance;
  const normalize = text => text.normalize('NFKC').toLocaleLowerCase();

  function place() {
    if (!active) return;
    const rect = active.trigger.getBoundingClientRect();
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;
    const width = viewport?.width ?? innerWidth;
    const height = viewport?.height ?? innerHeight;
    const bottom = top + height;
    if (!rect.width || rect.bottom < top || rect.top > bottom) { close(false); return; }
    const below = bottom - rect.bottom - 20;
    const above = rect.top - top - 20;
    const lift = below < Math.min(192, menu.scrollHeight) && above > below;
    const minimum = menu.dataset.chatControl === 'chat-mode' ? 206 : menu.dataset.chatControl === 'chat-model' ? 286 : 176;
    const menuWidth = Math.min(width - 24, Math.max(rect.width, menu.scrollWidth, minimum));
    const room = Math.min(320, lift ? above : below);
    menu.dataset.side = lift ? 'top' : 'bottom';
    menu.style.width = menuWidth + 'px';
    menu.style.maxHeight = Math.max(0, room) + 'px';
    menu.style.left = Math.max(left + 12, Math.min(rect.left, left + width - menuWidth - 12)) + 'px';
    menu.style.top = lift ? 'auto' : rect.bottom + 8 + 'px';
    menu.style.bottom = lift ? innerHeight - rect.top + 8 + 'px' : 'auto';
  }

  function highlight(next, reveal = false) {
    list.querySelector('#select-option-' + index)?.removeAttribute('data-active');
    index = next;
    for (const target of [search, list]) target.removeAttribute('aria-activedescendant');
    const item = list.querySelector('#select-option-' + index);
    if (!item) return;
    item.dataset.active = '';
    (search.hidden ? list : search).setAttribute('aria-activedescendant', item.id);
    if (reveal) {
      if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
      else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight)
        list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
    }
  }

  function render() {
    if (!active) return;
    const { select } = active;
    const terms = normalize(search.value.trim()).split(/\s+/);
    options = [...select.options].filter(option => !option.hidden && terms.every(term =>
      normalize([option.label, option.dataset.subtitle, option.dataset.search].filter(Boolean).join(' ')).includes(term)));
    const compactModel = menu.dataset.chatControl === 'chat-model';
    const showGroups = !compactModel || [...select.children].filter(node => node instanceof HTMLOptGroupElement && [...node.children].some(option => !option.hidden && !optionDisabled(option))).length > 1;
    let previousGroup;
    list.replaceChildren(...options.flatMap((option, i) => {
      const group = option.closest('optgroup');
      const header = showGroups && group && group !== previousGroup ? element('div', group.label, 'select-group') : undefined;
      header?.setAttribute('role','presentation');
      previousGroup = group;
      const item = element('div', '', 'select-option');
      item.id = 'select-option-' + i;
      item.setAttribute('role','option');
      item.setAttribute('aria-selected', String(option.selected));
      item.setAttribute('aria-disabled', String(optionDisabled(option)));
      if (menu.dataset.chatControl === 'chat-mode') {
        const icon = element('i', '', 'chat-icon');
        icon.dataset.glyph = permissionIcons[option.value];
        icon.setAttribute('aria-hidden','true');
        item.append(icon,element('span',option.label,'select-label'));
      } else if (compactModel) {
        const label = element('span',option.label,'select-label');
        label.title = option.label;
        item.append(label);
        if (option.dataset.subtitle) {
          const kind=modelKinds.get(option.dataset.subtitle);
          const badge=element('span',modelKindLabels.get(kind) ?? option.dataset.subtitle,'select-model-kind');
          if (kind) badge.dataset.kind=kind;
          item.append(badge);
        }
      } else appendOption(item, option);
      item.addEventListener('click', () => choose(i));
      return header ? [header,item] : [item];
    }));
    empty.hidden = Boolean(options.length);
    list.hidden = !options.length;
    index = -1;
    const picked = options.findIndex(option => option.selected && !optionDisabled(option));
    highlight(picked === -1 ? options.findIndex(option => !optionDisabled(option)) : picked);
    place();
  }

  const permissionIcons = { llm:'shield', manual:'rule', full:'audit', dialogue:'analysis' };
  function canSearch(select) {
    if (employeeChatControl(select) && select.id === 'chat-model') {
      return [...select.options].filter(option => !option.hidden && !optionDisabled(option)).length > 12;
    }
    return select.hasAttribute('data-select-search') || select.options.length >= 15;
  }
  function employeeChatControl(select) {
    return document.body.dataset.role === 'employee' && document.body.dataset.page === 'chat'
      && ['chat-model','chat-mode'].includes(select.id);
  }
  function optionDisabled(option) { return option.disabled || Boolean(option.closest('optgroup:disabled')); }
  function appendOption(target, option) {
    target.append(element('span', option?.label || '请选择', 'select-label'));
    if (option?.dataset.subtitle) target.append(element('span', option.dataset.subtitle, 'select-subtitle'));
  }

  function close(focus = true, transition = true) {
    if (!active) return;
    const { trigger } = active;
    active = undefined;
    const ticket=++generation;
    trigger.setAttribute('aria-expanded', 'false');
    const finish = () => {
      if (active || ticket!==generation) return;
      if (layer.matches(':popover-open')) layer.hidePopover();
      layer.remove();
      if (focus && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
    if (transition && !motionReduced()) {
      const pose = getComputedStyle(menu);
      const from = {opacity:pose.opacity,transform:pose.transform};
      entrance?.cancel();
      menu.inert = true;
      // The dismissal click has already been handled by the shield.
      layer.style.pointerEvents = 'none';
      exit = animateDamped(menu,[from,{opacity:0,transform:'translateY('+(menu.dataset.side==='top'?4:-4)+'px) scale(.97)'}],200,'cubic-bezier(.32,0,.67,0)');
      exit?.finished.then(finish,finish);
    } else { entrance?.cancel();finish(); }
  }

  function choose(i) {
    if (!active || !options[i] || optionDisabled(options[i])) return;
    const { select, sync } = active;
    const next = options[i].index;
    const changed = select.selectedIndex !== next;
    select.selectedIndex = next;
    sync();
    close();
    if (changed) {
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function open(control) {
    if (active === control) { close(); return; }
    close(false, false);
    active = control;
    ++generation;
    exit?.cancel();
    layer.style.removeProperty('pointer-events');
    typed='';
    menu.dataset.chatControl = employeeChatControl(control.select) ? control.select.id : '';
    search.placeholder=menu.dataset.chatControl === 'chat-model' ? '搜索模型' : control.select.dataset.selectSearch || '搜索选项';
    search.setAttribute('aria-label',search.placeholder);
    search.value = '';
    menu.style.width = menu.dataset.chatControl ? '' : '0px';
    menu.inert = false;
    search.hidden = !canSearch(control.select);
    menu.setAttribute('role',search.hidden ? 'presentation' : 'dialog');
    menu.setAttribute('aria-label',control.label);
    list.setAttribute('aria-label',control.label);
    (control.trigger.closest('dialog[open]') ?? document.body).append(layer);
    control.trigger.setAttribute('aria-expanded','true');
    layer.showPopover();
    render();
    (search.hidden && !options.length ? menu : search.hidden ? list : search).focus({ preventScroll:true });
    highlight(index, true);
    const offset = menu.dataset.side === 'top' ? 6 : -6;
    entrance = animateDamped(menu,[{opacity:0,transform:'translateY('+offset+'px) scale(.95)'},{opacity:1,transform:'none'}],280,'cubic-bezier(.16,1,.3,1.06)');
  }

  layer.addEventListener('pointerdown', event => {
    if (event.target === layer) event.preventDefault();
  });
  layer.addEventListener('click', event => { if (event.target === layer) close(); });
  search.addEventListener('input', render);
  layer.addEventListener('keydown', event => {
    if (!active || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Tab') { close(true, false); return; }
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); close(); return;
    }
    if (event.key === 'Enter' || (event.key === ' ' && search.hidden)) {
      event.preventDefault(); choose(index); return;
    }
    const enabled = options.flatMap((opt, i) => optionDisabled(opt) ? [] : [i]);
    if (!enabled.length) return;
    const cursor = enabled.indexOf(index);
    if (['ArrowUp','ArrowDown','Home','End'].includes(event.key)) {
      event.preventDefault();
      const move = event.key === 'ArrowUp' ? -1 : 1;
      const next = event.key === 'Home' ? enabled[0] : event.key === 'End' ? enabled.at(-1) :
        enabled[(cursor + move + enabled.length) % enabled.length];
      highlight(next,true);
    } else if (search.hidden && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      clearTimeout(typeTimer);
      typed += normalize(event.key);
      typeTimer = setTimeout(() => { typed = ''; }, 500);
      const next = enabled.find(i => normalize(options[i].label).startsWith(typed));
      if (next !== undefined) highlight(next,true);
    }
  });

  window.addEventListener('resize', place);
  window.visualViewport?.addEventListener('resize', place);
  window.visualViewport?.addEventListener('scroll', place);
  window.addEventListener('scroll', event => { if (!(event.target instanceof Node && layer.contains(event.target))) place(); }, {capture:true,passive:true});
  window.addEventListener('hashchange', () => close(false, false));

  function mount(select) {
    if (controls.has(select) || select.multiple || select.size > 1) return;
    const wrap = element('span','','select-wrap');
    const trigger = element('button','','select-trigger');
    trigger.type = 'button';
    trigger.setAttribute('aria-controls', menu.id);
    trigger.setAttribute('aria-expanded', 'false');
    const value = element('span','','select-caption');
    if (['chat-mode','chat-model'].includes(select.id)) {
      const icon = element('i','','chat-icon select-chat-icon');
      icon.dataset.glyph = select.id === 'chat-mode' ? 'shield' : 'bolt';
      icon.setAttribute('aria-hidden','true');
      trigger.append(icon);
    }
    trigger.append(value, element('i','','select-chevron'));
    const named = select.labels?.[0]?.cloneNode(true);
    named?.querySelectorAll('select,button,input,.select-wrap').forEach(node=>node.remove());
    const formLabel = named?.textContent.trim();
    const control = { select, trigger, label: '', sync };
    controls.set(select, control);
    select.before(wrap);
    wrap.append(select,trigger);
    if (select.dataset.pageControl) trigger.dataset.pageControl = select.dataset.pageControl;
    select.classList.add('select-source');
    select.tabIndex = -1;
    select.setAttribute('aria-hidden','true');

    function sync() {
      const option = select.selectedOptions[0];
      control.label = select.getAttribute('aria-label') || formLabel || '选择选项';
      value.replaceChildren();
      appendOption(value,option);
      trigger.setAttribute('aria-label', control.label + (option ? ' · ' + option.label : ''));
      trigger.setAttribute('aria-haspopup', canSearch(select) ? 'dialog' : 'listbox');
      wrap.hidden = select.hidden;
      if (select.dataset.employee !== undefined && document.body.dataset.role==='operator') wrap.hidden=true;
      wrap.classList.toggle('select-with-subtitle', Boolean(option?.dataset.subtitle));
      trigger.disabled = select.matches(':disabled') || !select.options.length;
      if (select.validity.valid) trigger.removeAttribute('aria-invalid');
      if (active === control) {
        if (trigger.disabled || wrap.hidden) close(false,false);
        else {
          const hasSearch = canSearch(select);
          if (search.hidden === hasSearch) {
            const focused = layer.contains(document.activeElement);
            search.hidden = !hasSearch;
            if (!hasSearch) search.value = '';
            menu.setAttribute('role',hasSearch ? 'dialog' : 'presentation');
            if (focused) (hasSearch ? search : list).focus({ preventScroll:true });
          }
          render();
        }
      }
    }
    for (const name of ['value','selectedIndex']) {
      const method = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,name);
      Object.defineProperty(select,name,{configurable:true,get:() => method.get.call(select),set(v) {
        method.set.call(select,v);
        sync();
      }});
    }
    const optionsObserver = new MutationObserver(sync);
    optionsObserver.observe(select, {subtree:true, childList:true, characterData:true, attributes:true,
      attributeFilter:['hidden','disabled','selected','label','aria-label','data-subtitle','data-search']});
    trigger.addEventListener('click', event => { event.preventDefault(); open(control); });
    trigger.addEventListener('keydown', event => {
      if (!['ArrowUp','ArrowDown'].includes(event.key)) return;
      event.preventDefault(); open(control);
    });
    select.addEventListener('change',sync);
    select.addEventListener('focus', () => trigger.focus());
    select.addEventListener('invalid', event => {
      trigger.setAttribute('aria-invalid','true');
      const first = select.form?.querySelector(':invalid');
      if (!first || first === select) trigger.focus();
    });
    select.form?.addEventListener('reset', () => queueMicrotask(sync));
    sync();
  }

  function visit(node) {
    if (!(node instanceof Element)) return;
    if (node.matches('select')) mount(node);
    else for (const select of node.querySelectorAll('select')) mount(select);
  }
  new MutationObserver(records => {
    for (const record of records) {
      if (record.type==='attributes') record.target.querySelectorAll('select').forEach(select => controls.get(select)?.sync());
      else record.addedNodes.forEach(visit);
    }
    if (active && !active.trigger.isConnected) close(false,false);
  }).observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['disabled']});
  visit(document.body);
}

export function installTooltips() {
  const tip = element('div','','control-tip');
  tip.id = 'control-tooltip';
  tip.setAttribute('role','tooltip');
  tip.setAttribute('popover','manual');
  let owner, pending, exit;
  function remove() {
    if (tip.matches(':popover-open')) tip.hidePopover();
    tip.remove();
  }
  function hide(fade = false) {
    clearTimeout(pending);
    if (owner?.getAttribute('aria-describedby') === tip.id) owner.removeAttribute('aria-describedby');
    owner = undefined;
    exit?.cancel();
    if (!fade || motionReduced() || !tip.matches(':popover-open')) { remove(); return; }
    exit = tip.animate([{opacity:getComputedStyle(tip).opacity},{opacity:0}],{duration:90,fill:'forwards'});
    exit.onfinish = remove;
  }
  const iconControls='[data-tooltip],.sidebar nav :is(a,summary),button.icon-button[aria-label],button.chat-action[aria-label]:not(:has(span))';
  function find(target) {
    const control = target.closest?.(iconControls);
    if (!control || control.disabled || control.closest('dialog:not([open])')) return;
    if (control.matches('.sidebar nav :is(a,summary)') && !document.body.classList.contains('nav-collapsed')) return;
    return control;
  }
  function show(control) {
    const label = control.dataset.tooltip || control.getAttribute('aria-label') || control.textContent.trim();
    if (!label) return;
    owner = control;
    tip.textContent = label;
    (control.closest('dialog[open]') ?? document.body).append(tip);
    tip.showPopover();
    if (!owner.hasAttribute('aria-describedby')) owner.setAttribute('aria-describedby',tip.id);
    const r = control.getBoundingClientRect(), t = tip.getBoundingClientRect();
    const sidebar = control.closest('.sidebar');
    const x = sidebar ? r.right + 9 : r.left + (r.width - t.width) / 2;
    const y = sidebar ? r.top + (r.height - t.height) / 2 : r.bottom + 9;
    tip.style.left = Math.min(innerWidth - t.width - 12,Math.max(12,x)) + 'px';
    tip.style.top = (y + t.height <= innerHeight - 12 ? Math.max(12,y) : Math.max(12,r.top - t.height - 9)) + 'px';
  }
  document.querySelectorAll(iconControls).forEach(node => node.removeAttribute('title'));
  document.addEventListener('pointerover',event => {
    if (event.pointerType==='touch') return;
    const control=find(event.target);
    if (!control || control.contains(event.relatedTarget)) return;
    hide();
    pending=setTimeout(() => { if (control.isConnected && find(control)) show(control); },150);
  });
  document.addEventListener('pointerout',event => {
    const control=find(event.target);
    if (control && !control.contains(event.relatedTarget)) hide(true);
  });
  document.addEventListener('focusin',event => {
    hide();
    const control=find(event.target);
    if (control?.matches(':focus-visible') && !matchMedia('(pointer: coarse)').matches) {
      // Let a popover finish restoring focus before opening its trigger's tooltip.
      pending=setTimeout(()=>{ if (document.activeElement===control && find(control)) show(control); },0);
    }
  });
  document.addEventListener('focusout',hide);
  document.addEventListener('pointerdown',hide,true);
  window.addEventListener('scroll',hide,{capture:true,passive:true});
}

export function installTextSizing() {
  if (CSS.supports('field-sizing', 'content')) return;
  function size(input) {
    if (!(input instanceof HTMLTextAreaElement) || !input.getClientRects().length) return;
    input.style.height = 'auto';
    const border = input.offsetHeight - input.clientHeight;
    input.style.height = (input.scrollHeight + border) + 'px';
  }
  document.addEventListener('input', event => size(event.target));
  document.addEventListener('focusin', event => size(event.target));
  const update = () => requestAnimationFrame(() => document.querySelectorAll('textarea').forEach(size));
  window.addEventListener('resize',update);
  window.addEventListener('hashchange',update);
  document.addEventListener('workbench:resize-text',event=>size(event.target));
  update();
}

export function formatTools(input,renderPreview) {
  const tools = element('div','','format-tools');
  tools.setAttribute('role','group');
  tools.setAttribute('aria-label','正文排版');
  for (const [label, mark] of [['加粗','**'],['列表','- '],['引用','> '],['撤销','undo']]) {
    const button=element('button',label,'button small');
    button.type='button';
    button.addEventListener('pointerdown',event=>event.preventDefault());
    button.addEventListener('click',() => {
      input.focus();
      if (mark === 'undo') { document.execCommand('undo'); return; }
      const selected = input.value.slice(input.selectionStart,input.selectionEnd);
      const bold = mark === '**';
      const text = bold ? mark + selected + mark : (input.selectionStart && input.value[input.selectionStart-1] !== '\n' ? '\n' : '') +
        selected.split('\n').map(line=>mark+line).join('\n');
      if (input.value.length-selected.length+text.length > input.maxLength) return;
      const start=input.selectionStart;
      if (!document.execCommand('insertText',false,text)) {
        input.setRangeText(text,start,input.selectionEnd,'end');
        input.dispatchEvent(new Event('input',{bubbles:true}));
      }
      if (bold && !selected) input.setSelectionRange(start+2,start+2);
    });
    tools.append(button);
  }
  if (renderPreview) {
    const preview = element('details','','edit-preview');
    preview.append(element('summary','预览排版'));
    const body = element('div');
    preview.append(body);
    tools.append(preview);
    const paint = () => { if (preview.open) body.replaceChildren(renderPreview(input.value)); };
    preview.addEventListener('toggle',paint);
    input.addEventListener('input',paint);
  }
  return tools;
}
