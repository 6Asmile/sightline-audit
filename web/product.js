import { installMotion, motionReduced } from './motion.js';
import { installThemes } from './theme.js';

const frameJobs = new Set();
let productFrame = 0;
function queueFrame(job) {
  frameJobs.add(job);
  if (productFrame) return;
  productFrame = requestAnimationFrame(now => {
    productFrame = 0;
    const jobs = [...frameJobs];
    frameJobs.clear();
    for (const run of jobs) run(now);
  });
}
function cancelFrame(job) {
  frameJobs.delete(job);
  if (!frameJobs.size && productFrame) {
    cancelAnimationFrame(productFrame);
    productFrame = 0;
  }
}

// A machined annulus and a swept numeral share a small indexed mesh.
function makeEmblem() {
  const points = [],
    indices = [];
  function grid(rows, columns, sample) {
    const start = points.length / 7;
    for (let row = 0; row <= rows; row++) {
      for (let col = 0; col <= columns; col++) {
        points.push(...sample(row, col));
        if (row < rows && col < columns) {
          const i = start + row * (columns + 1) + col;
          indices.push(i, i + 1, i + columns + 1, i + 1, i + columns + 2, i + columns + 1);
        }
      }
    }
  }
  const profile = [
    [0.77, -0.13],
    [0.8, -0.1],
    [0.81, -0.065],
    [0.81, 0.085],
    [0.803, 0.12],
    [0.779, 0.15],
    [0.752, 0.161],
    [0.475, 0.161],
    [0.453, 0.153],
    [0.434, 0.13],
    [0.425, 0.098],
    [0.425, -0.074],
    [0.437, -0.112],
    [0.464, -0.14],
    [0.747, -0.14],
    [0.77, -0.13],
  ];
  const ringSegments = 84;
  grid(profile.length - 1, ringSegments, (i, j) => {
    const a = (j / ringSegments) * Math.PI * 2,
      c = Math.cos(a),
      s = Math.sin(a);
    const before = profile[(i + profile.length - 2) % (profile.length - 1)],
      after = profile[(i + 1) % (profile.length - 1)];
    const dr = after[0] - before[0],
      dz = after[1] - before[1],
      len = Math.hypot(dr, dz);
    const [r, z] = profile[i];
    return [r * c - 0.1, r * s * 1.09 + 0.04, z, (c * dz) / len, (s * dz) / len, -dr / len, 0];
  });
  const path = [];
  function curve(a, b, c, d) {
    for (let i = path.length ? 1 : 0; i <= 18; i++) {
      const t = i / 18,
        u = 1 - t;
      path.push(a.map((v, k) => u * u * u * v + 3 * u * u * t * b[k] + 3 * u * t * t * c[k] + t * t * t * d[k]));
    }
  }
  curve([0.43, -0.34], [0.46, -0.1], [0.84, -0.13], [0.84, -0.35]);
  curve([0.84, -0.35], [0.84, -0.48], [0.53, -0.63], [0.46, -0.73]);
  curve([0.46, -0.73], [0.6, -0.73], [0.78, -0.73], [0.91, -0.73]);
  const tubeSegments = 12;
  grid(path.length - 1, tubeSegments, (i, j) => {
    const before = path[Math.max(0, i - 1)],
      after = path[Math.min(path.length - 1, i + 1)];
    const dx = after[0] - before[0],
      dy = after[1] - before[1],
      len = Math.hypot(dx, dy),
      a = (j / tubeSegments) * Math.PI * 2;
    const nx = (-dy / len) * Math.cos(a),
      ny = (dx / len) * Math.cos(a),
      nz = Math.sin(a);
    return [path[i][0] + nx * 0.065, path[i][1] + ny * 0.065, 0.245 + nz * 0.075, nx, ny, nz, 1];
  });
  return { points: new Float32Array(points), indices: new Uint16Array(indices) };
}

const vertex = `
attribute vec3 position, normal;
attribute float part;
uniform vec2 angle, size;
varying vec3 n, p;
varying float piece;
void main() {
  float cy=cos(angle.x), sy=sin(angle.x), cx=cos(angle.y), sx=sin(angle.y);
  mat3 ry=mat3(cy,0.,-sy,0.,1.,0.,sy,0.,cy);
  mat3 rx=mat3(1.,0.,0.,0.,cx,sx,0.,-sx,cx);
  float roll=-.16;
  mat3 rz=mat3(cos(roll),sin(roll),0.,-sin(roll),cos(roll),0.,0.,0.,1.);
  mat3 rotation=rz*rx*ry;
  n=rotation*normal; p=rotation*position; piece=part;
  float perspective=3.4-p.z;
  gl_Position=vec4(p.x*3.13*size.y/size.x,p.y*3.13,-p.z,perspective);
}`;
const fragment = `
precision mediump float;
varying vec3 n,p;
varying float piece;
uniform vec3 tint, accent;
uniform float finish;
void main() {
  vec3 N=normalize(n), V=normalize(vec3(0.,0.,3.4)-p);
  vec3 r=reflect(-V,N);
  float sweep=dot(r,normalize(vec3(-.55,.82,.20)))+.065*p.x;
  float softbox=smoothstep(-.23,-.13,sweep)*(1.-smoothstep(.14,.24,sweep));
  float strip=pow(max(0.,1.-abs(sweep-.42)*12.),2.);
  float floorLight=smoothstep(.30,.94,-r.y);
  float rim=pow(1.-max(0.,dot(V,N)),2.5);
  vec3 metal=mix(vec3(.72,.77,.88),accent,.27+piece*.46);
  if(finish>.5 && finish<1.5) metal=mix(vec3(.94,.90,.85),accent,piece*.45);
  if(finish>1.5) metal=mix(vec3(.28,.33,.42),accent,.20+piece*.56);
  float brush=.009*sin(670.*p.y+13.*sin(p.x*30.));
  vec3 color=metal*(.21+.58*floorLight+.42*rim)+softbox*mix(metal,vec3(1.),.75)*.78+
    strip*.83+(.2+.65*rim)*tint*(1.-softbox)*.38+brush;
  color+=.18*pow(max(0.,dot(N,normalize(vec3(-.4,.7,1.)))),10.);
  gl_FragColor=vec4(color,1.);
}`;

function metalRenderer(canvas) {
  const gl = canvas.getContext('webgl', { alpha: true, antialias: true, powerPreference: 'low-power' });
  if (!gl) return null;
  function shader(kind, text) {
    const sh = gl.createShader(kind);
    gl.shaderSource(sh, text);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error('Emblem shader could not compile');
    return sh;
  }
  const program = gl.createProgram();
  for (const [kind, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ]) {
    const sh = shader(kind, source);
    gl.attachShader(program, sh);
    gl.deleteShader(sh);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  const mesh = makeEmblem();
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, mesh.points, gl.STATIC_DRAW);
  for (const [name, length, offset] of [
    ['position', 3, 0],
    ['normal', 3, 12],
    ['part', 1, 24],
  ]) {
    const index = gl.getAttribLocation(program, name);
    gl.enableVertexAttribArray(index);
    gl.vertexAttribPointer(index, length, gl.FLOAT, false, 28, offset);
  }
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
  gl.enable(gl.DEPTH_TEST);
  const u = Object.fromEntries(
    ['angle', 'size', 'tint', 'accent', 'finish'].map((name) => [name, gl.getUniformLocation(program, name)]),
  );
  let previousWidth, previousHeight;
  return (x, y, material, colors, width, height) => {
    if (width !== previousWidth || height !== previousHeight) {
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      previousWidth = width;
      previousHeight = height;
    }
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.uniform2f(u.angle, x, y);
    gl.uniform2f(u.size, width, height);
    gl.uniform1f(u.finish, material);
    gl.uniform3fv(u.tint, colors[0]);
    gl.uniform3fv(u.accent, colors[1]);
    gl.drawElements(gl.TRIANGLES, mesh.indices.length, gl.UNSIGNED_SHORT, 0);
  };
}

const studio = document.getElementById('studio');
const choices = [...studio.querySelectorAll('[data-panel]')];
function revealPanel(id) {
  const current = choices.find((button) => button.dataset.panel === id);
  if (!current) return false;
  for (const choice of choices) {
    const selected = choice === current;
    choice.setAttribute('aria-pressed', String(selected));
    document.getElementById(choice.dataset.panel).hidden = !selected;
  }
  return true;
}
function installPanels() {
  const select = (button) => {
    revealPanel(button.dataset.panel);
    history.replaceState(history.state, '', '#' + button.dataset.panel);
  };
  for (const [i, button] of choices.entries()) {
    button.addEventListener('click', () => select(button));
    button.addEventListener('keydown', (event) => {
      const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
      if (!step) return;
      event.preventDefault();
      const next = choices[(i + step + choices.length) % choices.length];
      select(next);
      next.focus();
    });
  }
  if (!revealPanel(location.hash.slice(1))) revealPanel('evidence');
  window.addEventListener('hashchange', () => {
    if (revealPanel(location.hash.slice(1))) studio.scrollIntoView({ behavior: 'instant' });
  });
}
let productEdge;
function syncProductEdge() {
  const next = document.querySelector('.studio-opening[data-edge-visible]')
    || document.querySelector('.folio-row[data-expanded] .case-cover[data-edge-visible]')
    || document.querySelector('.in-scene[data-edge-visible]')
    || document.querySelector('.studio-finish[data-edge-visible]');
  if (next === productEdge) return;
  productEdge?.removeAttribute('data-edge-active');
  next?.setAttribute('data-edge-active', '');
  productEdge = next;
}
function installAtmosphere() {
  const fine = matchMedia('(hover: hover) and (pointer: fine)');
  const atmosphere = document.querySelector('.product-atmosphere');
  const core = atmosphere.querySelector('.product-pointer-core');
  const wake = atmosphere.querySelector('.product-pointer-wake');
  const reader = document.getElementById('case-view');
  let targetX = 0;
  let targetY = 0;
  let x = 0;
  let y = 0;
  let last = 0;
  let frame = 0;

  function clear() {
    delete atmosphere.dataset.tracking;
    cancelAnimationFrame(frame);
    frame = 0;
  }

  function follow(now) {
    frame = 0;
    if (document.hidden || motionReduced() || reader.open || !fine.matches) {
      clear();
      return;
    }
    const blend = 1 - Math.exp(-Math.min(64, Math.max(1, now - last)) / 180);
    last = now;
    x += (targetX - x) * blend;
    y += (targetY - y) * blend;
    const moving = Math.hypot(targetX - x, targetY - y) > .6;
    if (!moving) { x = targetX; y = targetY; }
    wake.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
    if (moving) frame = requestAnimationFrame(follow);
  }

  document.addEventListener('pointermove', event => {
    if (event.pointerType === 'touch' || motionReduced() || reader.open || !fine.matches) return;
    targetX = event.clientX;
    targetY = event.clientY;
    if (!atmosphere.hasAttribute('data-tracking')) {
      x = targetX;
      y = targetY;
      wake.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
      atmosphere.dataset.tracking = '';
    }
    core.style.transform = `translate3d(${targetX}px, ${targetY}px, 0) translate(-50%, -50%)`;
    if (!frame) {
      last = performance.now();
      frame = requestAnimationFrame(follow);
    }
  }, { passive: true });
  document.documentElement.addEventListener('pointerleave', clear);
  window.addEventListener('blur', clear);
  document.addEventListener('visibilitychange', () => { if (document.hidden) clear(); });
  new MutationObserver(clear).observe(reader, { attributes: true, attributeFilter: ['open'] });
  new MutationObserver(clear).observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion'] });
  fine.addEventListener('change', clear);

  const visible = new IntersectionObserver(entries => {
    for (const entry of entries) entry.target.toggleAttribute('data-edge-visible', entry.intersectionRatio >= .25);
    syncProductEdge();
  }, { threshold: .25 });
  for (const edge of document.querySelectorAll('[data-light-edge]')) visible.observe(edge);
}

function installEmblem() {
  const control = document.getElementById('emblem'),
    canvas = control.querySelector('canvas');
  let render;
  function setup() {
    try {
      render = metalRenderer(canvas);
    } catch {
      render = null;
    }
    control.classList.toggle('has-metal', Boolean(render));
  }
  let x = -0.39,
    y = 0.17,
    tx = x,
    ty = y,
    release,
    finish = 0,
    last = 0,
    tracking,
    dragged = false,
    visible = false,
    colors = [],
    pendingPointer;
  let cssWidth = 0, cssHeight = 0;
  let enhanced = false;
  let contextLost = false;
  const tabVisible = () => document.visibilityState === 'visible';
  function stop() {
    cancelFrame(draw);
    last = 0;
    pendingPointer = undefined;
  }
  function palette() {
    const style = getComputedStyle(document.documentElement);
    colors = ['--palette-primary', '--palette-accent'].map((key) => {
      const hex = style.getPropertyValue(key).trim().slice(1);
      return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    });
    schedule();
  }
  function draw(now) {
    if (!visible || !tabVisible()) return;
    if (pendingPointer) {
      adjustDrag(pendingPointer);
      pendingPointer = undefined;
    }
    const quiet = motionReduced();
    const elapsed = Math.min(80, Math.max(1, now - last));
    last = now;
    x += (tx - x) * (quiet || tracking ? 1 : 1 - Math.exp(-elapsed / (release ? 220 : 78)));
    if (release && !quiet) {
      const progress = Math.min(1, Math.max(0, (now - release.time) / 380));
      y = .17 + (release.y - .17) * (1 - progress) ** 3;
    } else y = ty;
    if (render && cssWidth && cssHeight) {
      const ratio = Math.min(devicePixelRatio, 1.5);
      render(x, y, finish, colors, Math.max(1, Math.round(cssWidth * ratio)), Math.max(1, Math.round(cssHeight * ratio)));
    }
    else {
      control.style.setProperty('--rotate-x', y + 'rad');
      control.style.setProperty('--rotate-y', x + 'rad');
      control.dataset.finish = String(finish);
    }
    if (Math.abs(x - tx) + Math.abs(y - ty) > .002) schedule();
    else { release = undefined; last = 0; }
  }
  function schedule() {
    if (!visible || !tabVisible()) { stop(); return; }
    if (!enhanced && !contextLost && cssWidth && cssHeight) {
      enhanced = true;
      setup();
    }
    last ||= performance.now();
    queueFrame(draw);
  }
  new MutationObserver(palette).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-motion'],
  });
  new ResizeObserver(([item]) => {
    ({ width:cssWidth, height:cssHeight } = item.contentRect);
    schedule();
  }).observe(canvas);
  new IntersectionObserver(([item]) => {
    visible = item.isIntersecting;
    schedule();
  }).observe(control);
  window.addEventListener('resize', schedule, { passive:true });
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    contextLost = true;
    render = null;
    control.classList.remove('has-metal');
    schedule();
  });
  canvas.addEventListener('webglcontextrestored', () => {
    contextLost = enhanced = false;
    schedule();
  });
  document.addEventListener('visibilitychange', schedule);
  control.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    dragged = false;
    release = undefined;
    tx = x;
    ty = y;
    tracking = { id: e.pointerId, sx: e.clientX, sy: e.clientY, x, y, samples: [{ x: e.clientX, time: e.timeStamp }] };
    control.setPointerCapture(e.pointerId);
  });
  function adjustDrag(e) {
    if (tracking?.id !== e.pointerId) return;
    const dx = e.clientX - tracking.sx,
      dy = e.clientY - tracking.sy;
    if (!dragged && Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
    dragged = true;
    tracking.samples = tracking.samples.filter(sample => e.timeStamp - sample.time <= 80);
    tracking.samples.push({ x: e.clientX, time: e.timeStamp });
    tx = tracking.x + dx * .011;
    const pitch = tracking.y + dy * .007;
    const limit = Math.min(.65, Math.max(-.65, pitch));
    ty = Math.min(.96, Math.max(-.96, limit + (pitch - limit) * .35));
  }
  control.addEventListener('pointermove', e => {
    if (tracking?.id !== e.pointerId) return;
    pendingPointer = e;
    schedule();
  }, { passive:true });
  control.addEventListener('pointerup', e => {
    if (tracking?.id !== e.pointerId) return;
    adjustDrag(e);
    pendingPointer = undefined;
    if (dragged) {
      const recent = tracking.samples.find(sample => e.timeStamp - sample.time <= 80);
      if (recent && !motionReduced()) {
        const speed = (e.clientX - recent.x) / Math.max(12, e.timeStamp - recent.time);
        tx += Math.max(-1.1, Math.min(1.1, speed * .8));
      }
      release = { time: performance.now(), y: ty };
      ty = .17;
    }
    tracking = undefined;
    schedule();
  });
  control.addEventListener('lostpointercapture', () => {
    tracking = pendingPointer = undefined;
  });
  control.addEventListener('click', (e) => {
    if (!dragged || e.detail === 0) {
      finish = (finish + 1) % 3;
      schedule();
    }
    dragged = false;
  });
  control.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(e.key)) return;
    e.preventDefault();
    release = undefined;
    tx = e.key === 'Home' ? -0.39 : tx + (e.key === 'ArrowRight' ? 0.22 : -0.22);
    ty = 0.17;
    schedule();
  });
  palette();
}
function installHome() {
  installPanels();
  installAtmosphere();
  installEmblem();
  installInspection();
}

function installInspection() {
  const slider = document.getElementById('inspection-range');
  const image = slider.parentElement;
  let drag;
  let queuedX;
  let geometry;
  const apply = () => {
    image.style.setProperty('--divide', slider.value + '%');
    slider.setAttribute('aria-valuetext', '全景占 ' + slider.value + '%');
  };
  function setPosition(clientX) {
    if (!geometry?.width) return;
    slider.value = String(Math.min(100, Math.max(0, 100 * (clientX - geometry.left) / geometry.width)));
    apply();
  }
  function applyPointer() { setPosition(queuedX); }
  slider.addEventListener('input', () => {
    cancelFrame(applyPointer);
    delete image.dataset.inspectionJump;
    apply();
  });
  slider.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    cancelFrame(applyPointer);
    geometry = image.getBoundingClientRect();
    slider.focus({ preventScroll: true });
    slider.setPointerCapture(event.pointerId);
    delete image.dataset.inspectionJump;
    image.dataset.inspectionPress = '';
    drag = { id: event.pointerId, start: event.clientX, moved: false };
  });
  slider.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId || !drag.moved && Math.abs(event.clientX - drag.start) < 3) return;
    drag.moved = true;
    queuedX = event.clientX;
    queueFrame(applyPointer);
  }, { passive:true });
  slider.addEventListener('pointerup', event => {
    if (drag?.id !== event.pointerId) return;
    const { moved } = drag;
    queuedX = event.clientX;
    cancelFrame(applyPointer);
    drag = undefined;
    delete image.dataset.inspectionPress;
    if (!moved && !motionReduced()) {
      image.dataset.inspectionJump = '';
      queueFrame(applyPointer);
    } else applyPointer();
  });
  slider.addEventListener('lostpointercapture', () => {
    if (!drag) return;
    drag = undefined;
    cancelFrame(applyPointer);
    delete image.dataset.inspectionPress;
  });
  new ResizeObserver(() => {
    if (drag) geometry = image.getBoundingClientRect();
  }).observe(image);
  apply();
}

installMotion({ revealThreshold: .15, liveReload: false });
installHome();
installThemes(() => {});

const picker = document.querySelector('.material-picker');
const scale = document.getElementById('sample-scale');
const sampleWindow = document.querySelector('.sample-window');
const sampleCount = document.getElementById('sample-count');
const sampleButtons = [...picker.querySelectorAll('[data-sample]')];
function showSample(value) {
  scale.value = value;
  const zoom = scale.valueAsNumber;
  sampleWindow.style.setProperty('--sample-zoom', zoom);
  scale.setAttribute('aria-valuetext', zoom.toFixed(2) + ' 倍');
  sampleCount.textContent = zoom.toFixed(2) + '×';
  const nearest = sampleButtons.reduce((closest, button) =>
    Math.abs(Number(button.dataset.sample) - zoom) < Math.abs(Number(closest.dataset.sample) - zoom) ? button : closest);
  selectButton(picker, nearest);
}
picker.addEventListener('click', event => {
  const button = event.target.closest('[data-sample]');
  if (!button) return;
  delete sampleWindow.dataset.directZoom;
  showSample(Number(button.dataset.sample));
});
scale.addEventListener('input', () => {
  sampleWindow.dataset.directZoom = '';
  showSample(scale.valueAsNumber);
});

const capabilities = document.querySelector('.product-capabilities');
const counts = [...capabilities.querySelectorAll('[data-product-number]')].map(node => ({
  node, value: Number(node.textContent), precision: node.textContent.includes('.') ? 1 : 0,
}));
const countObserver = new IntersectionObserver(([entry]) => {
  if (entry.intersectionRatio < .15) return;
  countObserver.disconnect();
  if (motionReduced()) return;
  const clock = new Animation(new KeyframeEffect(null, [], {
    duration: 1200, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'both',
  }), document.timeline);
  clock.play();
  function count() {
    const progress = motionReduced() ? 1 : (clock.effect.getComputedTiming().progress ?? 0);
    for (const { node, value, precision } of counts) node.textContent = (value * progress).toFixed(precision);
    if (progress < 1) requestAnimationFrame(count);
    else clock.cancel();
  }
  requestAnimationFrame(count);
}, { threshold: .15 });
countObserver.observe(capabilities);

function selectButton(group, selected) {
  for (const button of group.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button === selected));
}
const recordControls = document.querySelector('.record-controls');
const recordSource = document.getElementById('record-open');
const recordImage = document.getElementById('record-image');
const recordPageLabel = document.getElementById('record-page-label');
const recordPageNumber = document.getElementById('record-page-number');
let recordAnimation;
recordControls.addEventListener('click', event => {
  const button = event.target.closest('[data-record-page]');
  if (!button) return;
  selectButton(recordControls, button);
  recordSource.href = button.dataset.recordPage;
  recordImage.src = button.dataset.recordPage;
  recordImage.alt = button.dataset.alt;
  recordPageLabel.textContent = button.firstElementChild.textContent;
  recordPageNumber.textContent = button.dataset.pageNumber + ' / 02';
  if (!motionReduced()) {
    recordAnimation?.cancel();
    recordAnimation = recordImage.animate([{ opacity: .5 }, { opacity: 1 }], 160);
  }
});

const replayEvents = {
  request: { title: '找到尺寸核对规则', body: '先定位本次要用的宽度核对规则，再去原页找申报值和实测值。' },
  read: { title: '查阅申报与检测文件', body: '第 1 页是商品申报，第 2 页是检测结果。' },
  ocr: { title: '读出两页的宽度', body: '商品申报为 48.0 mm，检测记录为 63.0 mm。' },
  reply: { title: '标出尺寸差异', body: '同一件样品，申报 48.0 mm，实测 63.0 mm。差值 15.0 mm，按尺寸不符驳回。' },
};
const stops = document.querySelector('.replay-stops');
const replayButtons = [...stops.querySelectorAll('button')];
const replaySection = document.getElementById('replay');
const replayToggle = document.getElementById('replay-autoplay');
const eventStage = document.querySelector('.event-stage');
let replayAnimation;
let replayTimer;
let replayIndex = 0;
function showReplayStep(index) {
  replayIndex = index;
  const button = replayButtons[index];
  selectButton(stops, button);
  stops.style.setProperty('--replay-step', index);
  if (!motionReduced()) {
    replayAnimation?.cancel();
    replayAnimation = eventStage.animate([{ opacity: .5 }, { opacity: 1 }], 160);
  }
  for (const [field, value] of Object.entries(replayEvents[button.dataset.event])) {
    document.getElementById('event-' + field).textContent = value;
  }
}
function stopReplay() {
  if (!replayTimer) return;
  clearInterval(replayTimer);
  replayTimer = undefined;
  replayToggle.textContent = '自动播放';
  replayToggle.setAttribute('aria-label','自动播放回放');
  replayToggle.setAttribute('aria-pressed','false');
}
replayToggle.addEventListener('click', () => {
  if (replayTimer) { stopReplay(); return; }
  if (replayIndex === replayButtons.length - 1) showReplayStep(0);
  replayToggle.textContent = '暂停';
  replayToggle.setAttribute('aria-label','暂停回放');
  replayToggle.setAttribute('aria-pressed','true');
  replayTimer = setInterval(() => {
    if (replaySection.hidden || document.hidden) { stopReplay(); return; }
    showReplayStep(replayIndex + 1);
    if (replayIndex === replayButtons.length - 1) stopReplay();
  }, 1600);
});
stops.addEventListener('click', event => {
  const button = event.target.closest('[data-event]');
  if (!button) return;
  stopReplay();
  showReplayStep(replayButtons.indexOf(button));
});
new IntersectionObserver(([entry]) => {
  if (!entry.isIntersecting) stopReplay();
}).observe(replaySection);
new MutationObserver(() => { if (replaySection.hidden) stopReplay(); })
  .observe(replaySection, { attributes: true, attributeFilter: ['hidden'] });
document.addEventListener('visibilitychange', () => { if (document.hidden) stopReplay(); });
window.addEventListener('pagehide', stopReplay);

const faqIndex=document.querySelector('.faq-index');
faqIndex.addEventListener('click',event=>{
  const choice=event.target.closest('[data-faq]');
  if(!choice)return;
  selectButton(faqIndex,choice);
  for(const question of document.querySelectorAll('[data-topic]'))question.hidden=choice.dataset.faq!=='all' && question.dataset.topic!==choice.dataset.faq;
});

const chapterLinks = [...document.querySelectorAll('.chapter-index a')];
const productHeader = document.querySelector('.product-header');
const chapterToggle = document.querySelector('.chapter-toggle');
const chapterNav = document.getElementById('chapter-nav');
const compactHeader = matchMedia('(max-width: 980px)');
function setMenu(open) {
  chapterToggle.hidden = !compactHeader.matches;
  chapterToggle.setAttribute('aria-expanded', String(open));
  chapterNav.hidden = compactHeader.matches && !open;
}
chapterToggle.addEventListener('click', () => setMenu(chapterNav.hidden));
chapterNav.addEventListener('click', event => {
  const link = event.target.closest('a');
  if (!link || !compactHeader.matches) return;
  setMenu(false);
  const target = document.querySelector(link.hash);
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && compactHeader.matches && !chapterNav.hidden) {
    setMenu(false);
    chapterToggle.focus();
  }
});
document.addEventListener('pointerdown', event => {
  if (!productHeader.contains(event.target) && compactHeader.matches && !chapterNav.hidden) setMenu(false);
});
productHeader.addEventListener('focusout', event => {
  if (!productHeader.contains(event.relatedTarget) && compactHeader.matches) setMenu(false);
});
compactHeader.addEventListener('change', () => setMenu(false));
setMenu(false);
const chapters = chapterLinks.map(link => document.querySelector(link.hash));
const steps = [...document.querySelectorAll('[data-scene]')];
const scenes = [...document.querySelectorAll('.workflow-image img')];
const runway = document.querySelector('.emblem-runway');
const heroPhoto = runway.querySelector('.opening-photo');
const pinHero = matchMedia('(min-width: 981px) and (min-height: 690px)');
let heroProgress = -1;
let chapterIndex = -1;
let sceneIndex = -1;
let scrollGeometry;
function measureScroll() {
  const y = scrollY;
  const tops = nodes => nodes.map(node => node.getBoundingClientRect().top + y);
  return {
    chapters:tops(chapters), steps:tops(steps), height:innerHeight,
    end:document.documentElement.scrollHeight,
    runwayTop:runway.getBoundingClientRect().top + y,
    runwayLength:Math.max(1,runway.offsetHeight - innerHeight + 98),
  };
}
function trackScroll() {
  scrollGeometry ??= measureScroll();
  const { height, end, runwayTop, runwayLength } = scrollGeometry;
  const y = scrollY;
  const atEnd = Math.ceil(y + height) >= end - 1;
  const chapter = atEnd ? chapters.length - 1 : scrollGeometry.chapters.findLastIndex(top => top <= y + Math.min(height * .36,250));
  if (chapter !== chapterIndex) {
    chapterIndex = chapter;
    const currentLabel = chapterLinks[chapter]?.textContent;
    chapterToggle.firstElementChild.textContent = currentLabel ?? '目录';
    chapterToggle.setAttribute('aria-label', currentLabel ? '产品目录，当前章节：' + currentLabel : '产品目录');
    chapterLinks.forEach((link, i) => {
      if (i === chapter) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    });
  }
  if (pinHero.matches && !motionReduced()) {
    const progress = Math.max(0, Math.min(1, (72 + y - runwayTop) / runwayLength));
    const value = Math.round(progress * 500) / 500;
    if (value !== heroProgress) {
      heroProgress = value;
      heroPhoto.style.setProperty('--opening-travel', value);
    }
  }
  const scene = Math.max(0, scrollGeometry.steps.findLastIndex(top => top <= y + height * .51));
  if (scene !== sceneIndex) {
    sceneIndex = scene;
    steps.forEach((step, i) => step.classList.toggle('in-scene', i === scene));
    const next = scenes[scene];
    // Decode the next scene while the current one remains on screen.
    next.loading = 'eager';
    const show = () => {
      if (sceneIndex === scene) scenes.forEach((image, i) => { image.hidden = i !== scene; });
    };
    if (next.complete && next.naturalWidth) show();
    else next.decode().then(show).catch(() => {});
  }
}
function invalidateScroll() {
  scrollGeometry = undefined;
  queueFrame(trackScroll);
}
window.addEventListener('scroll', () => queueFrame(trackScroll), { passive:true });
window.addEventListener('resize', invalidateScroll, { passive:true });
window.addEventListener('pageshow', invalidateScroll);
pinHero.addEventListener('change', invalidateScroll);
const scrollLayout = new ResizeObserver(invalidateScroll);
for (const section of document.querySelectorAll('.product-main > *')) scrollLayout.observe(section);
scrollLayout.observe(document.body);
queueFrame(trackScroll);

const caseList = document.querySelector('.case-list');
const caseRows = [...caseList.querySelectorAll('.folio-row')];
const caseView = document.getElementById('case-view');
const caseStory = document.getElementById('case-story');
const folioPointer = matchMedia('(min-width: 981px) and (hover: hover) and (pointer: fine)');
let expandedCase = caseRows[0];
function expandCase(row = caseRows[0]) {
  queueMicrotask(syncProductEdge);
  if (expandedCase === row) return;
  expandedCase?.removeAttribute('data-expanded');
  row?.setAttribute('data-expanded', '');
  expandedCase = row;
}
let hoveredCase;
function updateCaseHover() {
  if (!caseView.open) expandCase(hoveredCase);
}
caseList.addEventListener('pointerover', event => {
  if (!folioPointer.matches || event.pointerType === 'touch' || caseView.open || motionReduced()) return;
  const row = event.target.closest('.folio-row');
  if (!row || row.contains(event.relatedTarget)) return;
  hoveredCase = row;
  queueFrame(updateCaseHover);
}, { passive:true });
caseList.addEventListener('pointerleave', () => {
  cancelFrame(updateCaseHover);
  if (!caseView.open) expandCase(caseList.querySelector(':focus-visible')?.closest('.folio-row'));
});
caseList.addEventListener('focusin', event => {
  if (folioPointer.matches && !motionReduced() && event.target.matches(':focus-visible')) {
    expandCase(event.target.closest('.folio-row'));
  }
});
caseList.addEventListener('focusout', event => {
  if (!caseView.open && !caseList.contains(event.relatedTarget)) expandCase();
});
folioPointer.addEventListener('change', () => expandCase());
let currentCase;
let returnLink;
let entrance;
let closing = false;
for (const row of caseRows) row.querySelector('.case-cover').href = '#case-' + row.dataset.case;
function showCase(row) {
  if (row !== currentCase || !caseView.open) {
    currentCase = row;
    stopLens();
    caseStory.replaceChildren(row.querySelector('template').content.cloneNode(true));
    const figure = caseStory.querySelector('figure');
    const img = figure.querySelector('img');
    const lens = document.createElement('button');
    lens.type = 'button';
    lens.className = 'case-lens';
    lens.setAttribute('aria-label','放大样张，放大后可用方向键移动');
    lens.setAttribute('aria-pressed','false');
    const hint = document.createElement('span');
    hint.textContent = '放大图片';
    hint.className = 'case-lens-hint';
    const shift = document.createElement('span');
    shift.className = 'case-lens-shift';
    img.replaceWith(lens);
    shift.append(img);
    lens.append(shift,hint);
    const original = document.createElement('a');
    original.href = img.src;
    original.className = 'case-original';
    original.textContent = '查看原图';
    const arrow = document.createElement('i');
    arrow.dataset.glyph = 'right';
    arrow.setAttribute('aria-hidden','true');
    original.append(arrow);
    original.target = '_blank';
    original.rel = 'noopener';
    figure.append(original);
  }
  if (!caseView.open) {
    caseView.showModal();
    caseView.querySelector('.case-back').focus({ preventScroll: true });
    if (!motionReduced()) {
      entrance = caseView.animate([{ opacity: 0, transform: 'translateY(16px) scale(.97)' }, { opacity: 1, transform: 'none' }],
        { duration: 280, easing: 'cubic-bezier(.22,1,.36,1)' });
    }
  }
  caseView.scrollTop = 0;
  measureReading();
}
function syncCase(event) {
  const row = caseRows.find(item => location.hash === '#case-' + item.dataset.case);
  if (row) {
    returnLink ||= row.querySelector('a');
    showCase(row);
  } else if (caseView.open) {
    entrance?.cancel();
    caseView.close();
    const cover = returnLink;
    cover?.focus({ preventScroll: true });
    if (cover && event?.type === 'popstate') {
      // Fragment navigation may reset focus after the popstate handler finishes.
      requestAnimationFrame(() => {
        if (!caseView.open && document.activeElement === document.body) cover.focus({ preventScroll: true });
      });
    }
    returnLink = undefined;
  }
}
caseList.addEventListener('click', event => {
  const cover = event.target.closest('a.case-cover');
  if (!cover || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  returnLink = cover;
  const row = cover.closest('.folio-row');
  history.pushState({ o2CaseEntry: true }, '', '#case-' + row.dataset.case);
  showCase(row);
});
async function backToCases() {
  if (closing) return;
  closing = true;
  const originalHash = location.hash;
  if (returnLink && !motionReduced() && history.state?.o2CaseEntry) {
    entrance?.cancel();
    const exit = caseView.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(10px) scale(.98)' }],
      { duration: 180, easing: 'ease-in', fill: 'forwards' });
    try { await exit.finished; } finally { exit.cancel(); }
  }
  closing = false;
  if (originalHash !== location.hash || !caseView.open) return;
  if (history.state?.o2CaseEntry) history.back();
  else {
    history.replaceState(null, '', '#work');
    syncCase();
    document.getElementById('work').scrollIntoView({ behavior: 'instant' });
  }
}
caseView.querySelector('.case-back').addEventListener('click', backToCases);
caseView.addEventListener('cancel', event => { event.preventDefault(); backToCases(); });
caseView.querySelector('.case-next').addEventListener('click', () => {
  const next = caseRows[(caseRows.indexOf(currentCase) + 1) % caseRows.length];
  history.replaceState(history.state, '', '#case-' + next.dataset.case);
  showCase(next);
  const heading = document.getElementById('case-heading');
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
});
caseStory.addEventListener('click', event => {
  const action = event.target.closest('.case-try');
  if (!action || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  history.pushState(null, '', action.hash);
  syncCase();
  revealPanel(action.hash.slice(1));
  const chapter = document.querySelector(action.hash);
  chapter.tabIndex = -1;
  chapter.focus({ preventScroll: true });
  chapter.scrollIntoView({ behavior: motionReduced() ? 'instant' : 'smooth' });
});
let readingTravel = 0;
function updateReadingProgress() {
  if (caseView.open) caseView.style.setProperty('--reading', readingTravel > 0 ? caseView.scrollTop / readingTravel : 0);
}
function measureReading() {
  if (!caseView.open) return;
  readingTravel = caseView.scrollHeight - caseView.clientHeight;
  queueFrame(updateReadingProgress);
}
caseView.addEventListener('scroll', () => queueFrame(updateReadingProgress), { passive:true });
const readingResize = new ResizeObserver(measureReading);
readingResize.observe(caseStory);
readingResize.observe(caseView);
let lensTarget;
let lensGeometry;
let lensZoomTimer;
let lensX = 50;
let lensY = 50;
let lensTime = 0;
function stopLens() {
  cancelFrame(updateLens);
  lensTarget = lensGeometry = undefined;
}
caseView.addEventListener('close', () => {
  stopLens();
  cancelFrame(updateReadingProgress);
  clearTimeout(lensZoomTimer);
});
const clampLens = value => Math.min(100, Math.max(0, value));
function applyLensPosition(lens, x, y) {
  lensX = clampLens(x);
  lensY = clampLens(y);
  lens.style.setProperty('--lens-pan-x', (-1.1 * lensX) + '%');
  lens.style.setProperty('--lens-pan-y', (-1.1 * lensY) + '%');
}
function updateLens(now) {
  if (!lensTarget?.lens.isConnected) return;
  const { lens } = lensTarget;
  if (lensGeometry?.lens !== lens) lensGeometry = { lens, rect:lens.getBoundingClientRect() };
  followLens(now);
}
function followLens(now) {
  if (!lensTarget?.lens.isConnected || lensTarget.lens.getAttribute('aria-pressed') !== 'true') return;
  const { lens, clientX, clientY } = lensTarget;
  const { x, y } = lensPoint(lensGeometry.rect, clientX, clientY);
  const blend = motionReduced() ? 1 : 1 - Math.exp(-Math.max(1, now - lensTime) / 60);
  lensTime = now;
  const moving = Math.hypot(x - lensX, y - lensY) > .15;
  applyLensPosition(lens, moving ? lensX + (x - lensX) * blend : x, moving ? lensY + (y - lensY) * blend : y);
  if (moving) queueFrame(updateLens);
}
function lensPoint(rect, clientX, clientY) {
  return {
    x: clampLens((clientX - rect.left) / rect.width * 100),
    y: clampLens((clientY - rect.top) / rect.height * 100),
  };
}
caseStory.addEventListener('pointerout', event => {
  const lens = event.target.closest('.case-lens');
  if (lens && !lens.contains(event.relatedTarget)) stopLens();
}, { passive:true });
caseView.addEventListener('scroll', stopLens, { passive:true });
window.addEventListener('resize', stopLens, { passive:true });
caseStory.addEventListener('click', event => {
  const lens = event.target.closest('.case-lens');
  if (!lens) return;
  const zoom = lens.getAttribute('aria-pressed') !== 'true';
  stopLens();
  clearTimeout(lensZoomTimer);
  const rect = lens.getBoundingClientRect();
  const { x, y } = event.detail ? lensPoint(rect, event.clientX, event.clientY) : { x: 50, y: 50 };
  if (!motionReduced()) {
    lens.dataset.zooming = '';
    lensZoomTimer = setTimeout(() => { delete lens.dataset.zooming; }, 320);
  }
  if (zoom) {
    lensGeometry = { lens, rect };
    applyLensPosition(lens, x, y);
  }
  lens.setAttribute('aria-pressed', String(zoom));
  lens.lastElementChild.textContent = zoom ? '还原图片' : '放大图片';
  lens.setAttribute('aria-label', zoom ? '收起放大，方向键移动观察位置' : '放大样张，放大后可用方向键移动');
});
caseStory.addEventListener('pointermove', event => {
  const lens = event.target.closest('.case-lens[aria-pressed=true]');
  if (!lens || event.pointerType !== 'mouse' || lens.hasAttribute('data-zooming')) return;
  if (!lensTarget) lensTime = performance.now();
  lensTarget = { lens, clientX:event.clientX, clientY:event.clientY };
  queueFrame(updateLens);
}, { passive: true });
caseStory.addEventListener('keydown', event => {
  const lens = event.target.closest('.case-lens[aria-pressed=true]');
  const step = { ArrowLeft:[-10,0], ArrowRight:[10,0], ArrowUp:[0,-10], ArrowDown:[0,10] }[event.key];
  if (!lens || !step) return;
  event.preventDefault();
  stopLens();
  applyLensPosition(lens, lensX + step[0], lensY + step[1]);
});
window.addEventListener('hashchange', syncCase);
window.addEventListener('popstate', syncCase);
syncCase();
