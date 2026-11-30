import {element} from './states.js';

export function materialPageInput(file, single = false) {
  const count = file.pages;
  const input = element('input');
  input.inputMode = single ? 'numeric' : 'text';
  input.placeholder = single ? '例如 2' : '例如 1, 3-5';
  const title = file.name + (count ? '（' + count + ' 页）' : '') + ' · 选择 PDF 页码';
  const label = element('label',title,'form-field');
  label.append(input);
  return {label,input,pages() {
    const selected = new Set();
    for (const part of input.value.trim().split(/[,，、\s]+/).filter(Boolean)) {
      const match = /^(\d+)(?:-(\d+))?$/.exec(part);
      const first = Number(match?.[1]), last = Number(match?.[2] ?? match?.[1]);
      if (!Number.isSafeInteger(first) || first<1 || last<first || last>(count ?? 2000) || last-first>11 || single && last!==first)
        throw new Error('请填写《'+file.name+'》中有效的页码。');
      for (let page=first;page<=last;page++) selected.add(page);
    }
    if (single && (selected.size>1 || count>1 && !selected.size)) throw new Error('请选择一页供应商回件。');
    if (count>12 && !selected.size) throw new Error('《'+file.name+'》共 '+count+' 页，请选择这次要核对的页面。');
    return [...selected];
  }};
}

export function markOpeningLines(name, url) {
  const field = element('fieldset');
  field.append(element('legend','开封线 · '+name));
  const hint = element('p','请在包装照片上依次点击开封线的两个端点。');
  const frame = element('div');
  Object.assign(frame.style,{position:'relative',width:'fit-content',maxWidth:'100%',cursor:'crosshair'});
  const image = element('img');
  image.src = url;
  image.alt = name;
  Object.assign(image.style,{display:'block',maxWidth:'100%',maxHeight:'360px',userSelect:'none'});
  frame.append(image);
  const reset = element('button','清除标记','button small');
  reset.type = 'button';
  field.append(hint,frame,reset);
  const lines = [];
  let first;
  const markers = [];
  const visual = () => {
    for (const marker of markers.splice(0)) marker.remove();
    const dot = point => {
      const marker = element('span');
      Object.assign(marker.style,{position:'absolute',pointerEvents:'none',left:point[0]*100+'%',top:point[1]*100+'%',
        width:'9px',height:'9px',background:'#e33f54',border:'1px solid white',borderRadius:'50%',transform:'translate(-50%,-50%)'});
      frame.append(marker);
      markers.push(marker);
    };
    for (const {p1,p2} of lines) {
      const line = element('span');
      const dx = (p2[0]-p1[0])*image.clientWidth, dy = (p2[1]-p1[1])*image.clientHeight;
      Object.assign(line.style,{position:'absolute',pointerEvents:'none',left:p1[0]*100+'%',top:p1[1]*100+'%',
        width:Math.hypot(dx,dy)+'px',height:'2px',background:'#e33f54',transformOrigin:'left center',
        transform:'rotate('+Math.atan2(dy,dx)+'rad)'});
      frame.append(line);
      markers.push(line);
      dot(p1); dot(p2);
    }
    if (first) dot(first);
    hint.textContent = first ? '再点击开封线另一端。' : lines.length ? '已标出 '+lines.length+' 条开封线。'
      : '请在包装照片上依次点击开封线的两个端点。';
  };
  image.addEventListener('click',event=>{
    const bounds = image.getBoundingClientRect();
    const clamp = fraction=>Math.max(0,Math.min(1,fraction));
    const point = [clamp((event.clientX-bounds.left)/bounds.width),clamp((event.clientY-bounds.top)/bounds.height)];
    if (!first) first=point;
    else if (Math.hypot(point[0]-first[0],point[1]-first[1])>.002) {
      lines.push({p1:first,p2:point});
      first=undefined;
    }
    visual();
  });
  image.addEventListener('load',visual);
  reset.addEventListener('click',()=>{lines.length=0;first=undefined;visual();});
  return {field,lines,hasUnfinished:()=>Boolean(first)};
}
