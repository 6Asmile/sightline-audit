const limit = 2100;
const padding = 180;
const active = new WeakMap();
const xhtml = 'http://www.w3.org/1999/xhtml';

export function particleSize(width,height) {
  return Math.max(2,Math.ceil(Math.sqrt(width*height/12000)));
}

export function makeParticle(x,width,random = Math.random) {
  const between = (min,max)=>min+(max-min)*random();
  return { delay:520*x/width+between(0,180), life:between(1100,1400),
    vx:between(12,38), vy:between(-12,8), ax:between(35,85), ay:between(-38,-12), phase:between(0,2*Math.PI) };
}

export function particleFrame(particle,elapsed) {
  const age = elapsed-particle.delay;
  if (age>=particle.life) return null;
  if (age<=0) return { dx:0, dy:0, scale:1, alpha:1 };
  const t = age/1000;
  const p = age/particle.life;
  return { dx:particle.vx*t+particle.ax*t*t,
    dy:particle.vy*t+particle.ay*t*t+Math.sin(5*t+particle.phase)*7*t,
    scale:1-.65*p, alpha:1-Math.pow(p,1.6) };
}

function backdrop(el) {
  const context = document.createElement('canvas').getContext('2d');
  const layers = [];
  for (let parent=el.parentElement; parent; parent=parent.parentElement)
    layers.push(getComputedStyle(parent).backgroundColor);
  for (const color of layers.reverse()) {
    context.fillStyle = color;
    context.fillRect(0,0,1,1);
  }
  const [r,g,b,a] = context.getImageData(0,0,1,1).data;
  return 'rgba('+r+','+g+','+b+','+a/255+')';
}

function assetReader() {
  const memo = new Map();
  return input=>{
    const url = new URL(input,document.baseURI).href;
    if (url.startsWith('data:')) return Promise.resolve(url);
    if (!memo.has(url)) memo.set(url,(async()=>{
      const response = await fetch(url,{ signal:AbortSignal.timeout(850) });
      if (!response.ok) throw new Error('无法读取卡片图片。');
      const blob = await response.blob();
      return new Promise((resolve,reject)=>{
        const reader = new FileReader();
        reader.onload = ()=>resolve(reader.result);
        reader.onerror = ()=>reject(reader.error);
        reader.readAsDataURL(blob);
      });
    })());
    return memo.get(url);
  };
}

function copyStyles(computed,dest,readAsset,jobs) {
  for (const name of computed) {
    if (name.startsWith('--') || name.startsWith('animation') || name.startsWith('transition')) continue;
    const value = computed.getPropertyValue(name);
    const urls = [...value.matchAll(/url\("([^"]+)"\)/g)];
    dest.setProperty(name,value);
    if (urls.length) jobs.push(Promise.all(urls.map(async ([match,url])=>[match,await readAsset(url)]))
      .then(assets=>dest.setProperty(name,assets.reduce((text,[match,url])=>text.replaceAll(match,'url("'+url+'")'),value))));
  }
}

async function snapshot(el,rect,dpr) {
  const copy = el.cloneNode(true);
  const origin = [el,...el.querySelectorAll('*')];
  const replicas = [copy,...copy.querySelectorAll('*')];
  const readAsset = assetReader();
  const jobs = [];
  const rules = [];
  for (const [index,node] of origin.entries()) {
    const replica = replicas[index];
    if (!replica.style) continue;
    replica.removeAttribute('style');
    copyStyles(getComputedStyle(node),replica.style,readAsset,jobs);
    for (const side of ['::before','::after']) {
      const computed = getComputedStyle(node,side);
      if (computed.content==='none' || computed.content==='normal') continue;
      const inline = document.createElement('span').style;
      copyStyles(computed,inline,readAsset,jobs);
      replica.setAttribute('data-dissolve-part',String(index));
      rules.push([index,side,inline]);
    }
    if (node instanceof HTMLImageElement) {
      replica.removeAttribute('srcset');
      replica.removeAttribute('loading');
      const src = node.currentSrc || node.getAttribute('src');
      if (src) jobs.push(readAsset(src).then(url=>replica.setAttribute('src',url)));
    } else if (node instanceof HTMLInputElement) {
      replica.setAttribute('value',node.value);
      replica.toggleAttribute('checked',node.checked);
    } else if (node instanceof HTMLTextAreaElement) replica.textContent = node.value;
    else if (node instanceof HTMLOptionElement) replica.toggleAttribute('selected',node.selected);
  }
  await Promise.all(jobs);
  const style = copy.style;
  const parentColor = backdrop(el);
  const backgroundColor = style.backgroundColor;
  if (backgroundColor==='transparent' || backgroundColor==='rgba(0, 0, 0, 0)') style.backgroundColor = parentColor;
  Object.assign(style,{ position:'static', inset:'auto', transform:'none', translate:'none', margin:'0', boxSizing:'border-box',
    width:rect.width+'px', height:rect.height+'px', minWidth:'0', minHeight:'0', maxWidth:'none', maxHeight:'none' });
  const root = document.createElementNS(xhtml,'div');
  root.style.width = rect.width+'px';
  root.style.height = rect.height+'px';
  root.style.overflow = 'hidden';
  if (rules.length) {
    const stylesheet = document.createElementNS(xhtml,'style');
    stylesheet.textContent = rules.map(([i,side,declarations])=>'[data-dissolve-part="'+i+'"]'+side+'{'+declarations.cssText+'}').join('\n');
    root.append(stylesheet);
  }
  if (el instanceof HTMLTableRowElement) {
    const table = document.createElementNS(xhtml,'table');
    table.style.cssText = 'width:100%;border-spacing:0;table-layout:fixed';
    const body = document.createElementNS(xhtml,'tbody');
    body.append(copy);
    table.append(body);
    root.append(table);
  } else root.append(copy);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="'+rect.width+'" height="'+rect.height+'"><foreignObject width="100%" height="100%">'+
    new XMLSerializer().serializeToString(root)+'</foreignObject></svg>';
  const image = new Image();
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(rect.width*dpr);
  canvas.height = Math.ceil(rect.height*dpr);
  const context = canvas.getContext('2d',{ willReadFrequently:true });
  context.drawImage(image,0,0,canvas.width,canvas.height);
  return canvas;
}

function split(canvas) {
  const { width, height } = canvas;
  const { data } = canvas.getContext('2d').getImageData(0,0,width,height);
  const size = particleSize(width,height);
  const particles = [];
  for (let y=0; y<height; y+=size) {
    const h = Math.min(size,height-y);
    for (let x=0; x<width; x+=size) {
      const w = Math.min(size,width-x);
      let visible = false;
      for (let j=0; j<h && !visible; j++) {
        for (let i=0; i<w && !visible; i++) visible = data[((y+j)*width+x+i)*4+3]>0;
      }
      if (visible) particles.push({ x,y,w,h,...makeParticle(x,width) });
    }
  }
  return particles;
}

function animate(el,rect,canvas,particles,dpr) {
  const overlay = document.createElement('canvas');
  overlay.setAttribute('aria-hidden','true');
  overlay.dataset.o2Dissolve = '';
  const width = rect.width+padding*2;
  const height = rect.height+padding*2;
  overlay.width = Math.ceil(width*dpr);
  overlay.height = Math.ceil(height*dpr);
  Object.assign(overlay.style,{ position:'fixed', width:width+'px', height:height+'px', top:'0', left:'0',
    pointerEvents:'none', zIndex:'2147483647' });
  const dialog = el.closest('dialog[open]');
  (dialog || document.body).append(overlay);
  const ctx = overlay.getContext('2d');
  ctx.scale(dpr,dpr);
  const align = ()=>{
    const position = el.getBoundingClientRect();
    overlay.style.transform = 'translate('+(position.left-padding)+'px,'+(position.top-padding)+'px)';
  };
  align();
  ctx.drawImage(canvas,padding,padding,rect.width,rect.height);
  el.style.visibility = 'hidden';
  return new Promise(resolve=>{
    let start, request;
    const finish = ()=>{
      clearTimeout(deadline);
      cancelAnimationFrame(request);
      overlay.remove();
      el.remove();
      resolve();
    };
    const deadline = setTimeout(finish,limit);
    function frame(now) {
      start ??= now;
      const elapsed = now-start;
      if (elapsed>=limit || !el.isConnected || (dialog && !dialog.open)) { finish(); return; }
      if (elapsed>0) {
        align();
        ctx.clearRect(0,0,width,height);
        for (const particle of particles) {
          const plotted = particleFrame(particle,elapsed);
          if (!plotted) continue;
          const { x,y,w,h } = particle;
          const { dx,dy,scale,alpha } = plotted;
          const iw = w*rect.width/canvas.width;
          const ih = h*rect.height/canvas.height;
          ctx.globalAlpha = alpha;
          ctx.drawImage(canvas,x,y,w,h,padding+x*rect.width/canvas.width+dx+(1-scale)*iw/2,
            padding+y*rect.height/canvas.height+dy+(1-scale)*ih/2,iw*scale,ih*scale);
        }
      }
      request = requestAnimationFrame(frame);
    }
    request = requestAnimationFrame(frame);
  });
}

async function dissolve(el,{ reducedMotion = document.documentElement.dataset.motion==='reduced' || window.matchMedia('(prefers-reduced-motion: reduce)').matches } = {}) {
  const rect = el.getBoundingClientRect();
  if (reducedMotion || !el.isConnected || rect.width===0 || rect.height===0) { el.remove(); return; }
  el.inert = true;
  const dpr = Math.min(window.devicePixelRatio || 1,2);
  let image, particles;
  try {
    image = await snapshot(el,rect,dpr);
    particles = split(image);
    if (!particles.length) throw new Error('卡片快照为空。');
  } catch {
    if (el.isConnected) await el.animate([{opacity:1},{opacity:0}],{ duration:350,easing:'ease-out',fill:'forwards' }).finished.catch(()=>{});
    el.remove();
    return;
  }
  if (el.isConnected) await animate(el,rect,image,particles,dpr);
}

export function dissolveElement(el,options) {
  if (!el) return Promise.resolve();
  if (!active.has(el)) active.set(el,dissolve(el,options));
  return active.get(el);
}

export const dissolveRegistry = new Map([
  ['session','.chat-thread-line'],['template','.employee-template'],['pending','.employee-import-pending-row'],
  ['draft','[data-draft-id], form'],['candidate','.release-card'],['verification','tr, .audit-verdict-heading'],
  ['build','tr'],['employee','tr, .section-body, .drawer-body > section'],['provider','.model-provider-card'],
]);

export function dissolveFor(kind, node, options) {
  const selector=dissolveRegistry.get(kind);
  if(!selector || !node) return Promise.resolve();
  return dissolveElement(node.closest(selector) ?? node,options);
}
