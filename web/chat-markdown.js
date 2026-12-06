import { element, readableRuleReferences } from './states.js';

// Reconcile only the blocks and inline runs changed by the latest chunk.
const inlinePattern = /\*\*([^*\n]+)\*\*|`([^`\n]+)`/gu;
const listPattern = /^\s*(?:(\d+)[.)、]|[-*+])\s+(.+)$/u;
const headingPattern = /^#{1,6}\s+(.+)$/u;

function blocks(text) {
  const result = [];
  let last;
  for (const line of text.split('\n')) {
    const list = line.match(listPattern);
    const title = line.match(headingPattern);
    if (!line.trim()) { last = undefined; continue; }
    const tag = title ? 'h3' : list ? (list[1] ? 'ol' : 'ul') : 'p';
    if (last?.tag === tag && tag !== 'h3') {
      if (list) last.lines.push(list[2]);
      else last.lines[0] += '\n' + line;
      continue;
    }
    last = { tag, lines: [title?.[1] ?? list?.[2] ?? line], start: list?.[1] };
    result.push(last);
  }
  return result;
}

function putText(node, text, animate) {
  const previous = node.textContent;
  if (text === previous) return;
  if (!text.startsWith(previous)) node.textContent = '';
  const tail = text.slice(node.textContent.length);
  if (!animate || !tail) { node.textContent = text; return; }
  const arrival = element('span', tail, 'chat-text-arrival');
  node.append(arrival);
  arrival.addEventListener('animationend', () => {
    if (!arrival.parentNode) return;
    arrival.replaceWith(document.createTextNode(tail));
    node.normalize();
  }, { once: true });
}

function inline(node, value, animate) {
  let offset = 0, index = 0;
  const put = (tag, text) => {
    const existing = node.children[index];
    let child = existing;
    if (existing?.localName !== tag) {
      child = element(tag);
      if (existing) existing.replaceWith(child);
      else node.append(child);
    }
    putText(child, text, animate);
    index++;
  };
  for (const token of value.matchAll(inlinePattern)) {
    if (token.index > offset) put('span', value.slice(offset, token.index));
    put(token[1] ? 'strong' : 'code', token[1] ?? token[2]);
    offset = token.index + token[0].length;
  }
  if (offset < value.length) put('span', value.slice(offset));
  while (node.children.length > index) node.lastElementChild.remove();
}

export function paintReply(target, answer, animate) {
  const value = readableRuleReferences(answer);
  if (target.replyText === value) return;
  target.replyText = value;
  const parts = blocks(value);
  for (const [index, part] of parts.entries()) {
    let block = target.children[index];
    if (block?.localName !== part.tag) {
      const next = element(part.tag);
      if (block) block.replaceWith(next);
      else target.append(next);
      block = next;
    }
    if (part.tag === 'p' || part.tag === 'h3') inline(block, part.lines[0], animate);
    else {
      if (part.tag === 'ol') block.start = Number(part.start);
      for (const [itemIndex, text] of part.lines.entries()) {
        if (!block.children[itemIndex]) block.append(element('li'));
        inline(block.children[itemIndex], text, animate);
      }
      while (block.children.length > part.lines.length) block.lastElementChild.remove();
    }
  }
  while (target.children.length > parts.length) target.lastElementChild.remove();
}
