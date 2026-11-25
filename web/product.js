import { installMotion, motionReduced } from './motion.js';
import { storedPalette, installThemes } from './theme.js';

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
  grid(profile.length - 1, 120, (i, j) => {
    const a = (j / 120) * Math.PI * 2,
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
  grid(path.length - 1, 16, (i, j) => {
    const before = path[Math.max(0, i - 1)],
      after = path[Math.min(path.length - 1, i + 1)];
    const dx = after[0] - before[0],
      dy = after[1] - before[1],
      len = Math.hypot(dx, dy),
      a = (j / 16) * Math.PI * 2;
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
  return (x, y, material, colors) => {
    const dpr = Math.min(devicePixelRatio, 1.65),
      w = Math.max(1, Math.round(canvas.clientWidth * dpr)),
      h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.uniform2f(u.angle, x, y);
    gl.uniform2f(u.size, w, h);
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
  if (!revealPanel(location.hash.slice(1))) revealPanel(choices[0].dataset.panel);
  window.addEventListener('hashchange', () => {
    if (revealPanel(location.hash.slice(1))) studio.scrollIntoView({ behavior: 'instant' });
  });
}
function installLight() {
  const spot = document.querySelector('.studio-spot');
  const horizontal = document.querySelector('.edge-horizontal');
  const vertical = document.querySelector('.edge-vertical');
  const [mainLight, sideLight] = document.querySelectorAll('.studio-light i');
  const reader = document.getElementById('case-view');
  const fine = matchMedia('(hover:hover) and (pointer:fine)');
  const rim = document.createElement('span');
  const reflection = document.createElement('i');
  rim.className = 'pointer-rim';
  rim.setAttribute('aria-hidden', 'true');
  rim.append(reflection);
  let surface, picture;
  let x = innerWidth * .55, y = innerHeight * .35;
  let targetX = x, targetY = y;
  let frame = 0, previousTime = 0;

  function follow(now) {
    frame = 0;
    if (motionReduced() || document.hidden || reader.open) return;
    const blend = 1 - Math.exp(-Math.min(150, now - previousTime) / 95);
    previousTime = now;
    x += (targetX - x) * blend;
    y += (targetY - y) * blend;
    if (surface) {
      const box = surface.getBoundingClientRect();
      const localX = x - box.left, localY = y - box.top;
      reflection.style.translate = localX + 'px ' + localY + 'px';
      if (picture && box.width && box.height) {
        picture.style.translate = ((localX / box.width - .5) * 13) + 'px ' + ((localY / box.height - .5) * 6) + 'px';
      }
    }
    // Move cached light textures. Updating inherited properties on <html>
    // used to invalidate the entire catalogue at every pointer position.
    spot.style.translate = x + 'px ' + y + 'px';
    horizontal.style.translate = x + 'px 0';
    vertical.style.translate = '0 ' + y + 'px';
    if (Math.abs(targetX - x) + Math.abs(targetY - y) > .5) frame = requestAnimationFrame(follow);
  }
  document.addEventListener('pointermove', event => {
    if (!fine.matches || event.pointerType === 'touch' || motionReduced() || reader.open) return;
    const card = event.target.closest('.workflow-steps li,.demo-studio>.chapter,.product-faq details,.case-cover,.studio-finish');
    const next = card?.matches('details:not([open])') ? card.querySelector('summary') : card;
    if (next !== surface) {
      picture?.style.removeProperty('translate');
      surface = next;
      picture = next?.matches('.case-cover') ? next.querySelector('img') : undefined;
      if (next) next.append(rim);
      else rim.remove();
    }
    targetX = event.clientX;
    targetY = event.clientY;
    if (!frame) {
      previousTime = performance.now();
      frame = requestAnimationFrame(follow);
    }
  }, { passive:true });

  let scrollFrame = 0;
  function moveBackground() {
    scrollFrame = 0;
    const phase = scrollY / Math.max(1, innerHeight);
    mainLight.style.translate = '0 ' + (Math.sin(phase * .7) * 6).toFixed(2) + 'vh';
    sideLight.style.translate = (Math.sin(phase * .8) * 8).toFixed(2) + 'vw 0';
  }
  window.addEventListener('scroll', () => {
    if (!scrollFrame && !motionReduced()) scrollFrame = requestAnimationFrame(moveBackground);
  }, { passive:true });
  if (!motionReduced()) moveBackground();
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
  setup();
  let x = -0.39,
    y = 0.17,
    tx = x,
    ty = y,
    travel = 0,
    finish = 0,
    frame = 0,
    last = 0,
    tracking,
    dragged = false,
    visible = true,
    colors = [];
  function palette() {
    const style = getComputedStyle(document.documentElement);
    colors = ['--palette-primary', '--palette-accent'].map((key) => {
      const hex = style.getPropertyValue(key).trim().slice(1);
      return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    });
    schedule();
  }
  function draw(now) {
    frame = 0;
    if (!visible || document.hidden) return;
    const blend = motionReduced() ? 1 : 1 - Math.exp(-Math.min(150, Math.max(1, now - last)) / 65);
    last = now;
    const goal = tx + (motionReduced() ? 0 : travel * 0.94);
    x += (goal - x) * blend;
    y += (ty - y) * blend;
    if (render) render(x, y, finish, colors);
    else {
      control.style.setProperty('--rotate-x', y + 'rad');
      control.style.setProperty('--rotate-y', x + 'rad');
      control.dataset.finish = String(finish);
    }
    if (Math.abs(x - goal) + Math.abs(y - ty) > 0.0008) schedule();
  }
  function schedule() {
    if (!frame && visible && !document.hidden) {
      last ||= performance.now();
      frame = requestAnimationFrame(draw);
    }
  }
  new MutationObserver(palette).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-motion'],
  });
  new ResizeObserver(schedule).observe(canvas);
  new IntersectionObserver(([item]) => {
    visible = item.isIntersecting;
    if (visible) schedule();
  }).observe(control);
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    render = null;
    control.classList.remove('has-metal');
    schedule();
  });
  canvas.addEventListener('webglcontextrestored', () => {
    setup();
    schedule();
  });
  document.addEventListener('visibilitychange', schedule);
  window.addEventListener(
    'scroll',
    () => {
      if (visible) {
        travel = Math.min(1, Math.max(0, scrollY / innerHeight));
        schedule();
      }
    },
    { passive: true },
  );
  control.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    dragged = false;
    tracking = { id: e.pointerId, sx: e.clientX, sy: e.clientY, x: tx, y: ty };
    control.setPointerCapture(e.pointerId);
  });
  control.addEventListener('pointermove', (e) => {
    if (tracking?.id !== e.pointerId) return;
    const dx = e.clientX - tracking.sx,
      dy = e.clientY - tracking.sy;
    if (!dragged && Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
    dragged = true;
    tx = tracking.x + dx * 0.011;
    ty = Math.max(-0.92, Math.min(0.92, tracking.y + dy * 0.007));
    schedule();
  });
  control.addEventListener('lostpointercapture', () => {
    tracking = undefined;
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
    tx = e.key === 'Home' ? -0.39 : tx + (e.key === 'ArrowRight' ? 0.22 : -0.22);
    ty = 0.17;
    schedule();
  });
  palette();
}
function installHome() {
  installPanels();
  installLight();
  installEmblem();
  const slider = document.getElementById('inspection-range');
  slider.addEventListener('input', () => {
    slider.parentElement.style.setProperty('--divide', slider.value + '%');
    slider.setAttribute('aria-valuetext', '全景占 ' + slider.value + '%');
  });
}

document.documentElement.dataset.theme = storedPalette();
installMotion();
installHome();
installThemes(() => {});

const picker = document.querySelector('.material-picker');
const scale = document.getElementById('sample-scale');
const sampleImages = [...document.querySelectorAll('.sample-window img')];
const notes = [
  '可以看清纹理和褶皱。纤维成分需要标签或证明文件佐证。',
  '先辨认商品和外包装，再核对照片是否拍到了规则要求的标识位置。',
  '记录保留了清点过程。复核时仍要确认它与商品、日期及所需证明相对应。',
];
function showSample(index) {
  const button = picker.children[index];
  for (const item of picker.children) item.setAttribute('aria-pressed', String(item === button));
  sampleImages.forEach((image, n) => { image.hidden = n !== index; });
  scale.value = index;
  scale.setAttribute('aria-valuetext', button.textContent);
  document.getElementById('sample-title').textContent = button.textContent;
  document.getElementById('sample-note').textContent = notes[index];
  document.getElementById('sample-count').textContent = '0' + (index + 1) + ' / 03';
}
picker.addEventListener('click', event => {
  const button = event.target.closest('[data-sample]');
  if (button) showSample(Number(button.dataset.sample));
});
scale.addEventListener('input', () => showSample(scale.valueAsNumber));

const mode = document.getElementById('permission-mode');
const decision = document.getElementById('decision-actions');
const reset = document.getElementById('decision-reset');
const outcome = document.getElementById('permission-state');
const descriptions = {
  full: '当前 Agent 可以自动使用审核与材料工具。',
  llm: '模型选择工具，读取材料或执行审核前请你确认。',
  manual: '每一次工具调用都会等待你的决定。',
};
function startDecision() {
  const automatic = mode.value === 'full';
  document.getElementById('mode-description').textContent = descriptions[mode.value];
  outcome.textContent = automatic ? '当前模式下，这次读取会自动执行。' : '等待你的决定。';
  decision.hidden = automatic;
  reset.hidden = true;
}
mode.addEventListener('change', startDecision);
decision.addEventListener('click', event => {
  const button = event.target.closest('[data-decision]');
  if (!button) return;
  outcome.textContent = button.dataset.decision === 'allow' ? '已允许本次示例读取。' : '已跳过，本次示例读取结束。';
  decision.hidden = true;
  reset.hidden = false;
  reset.focus({ preventScroll: true });
});
reset.addEventListener('click', () => {
  startDecision();
  decision.querySelector('button').focus({ preventScroll: true });
});

const proofCases = {
  match: { reading: 'X-2', caption: '材料完整，两行型号均可辨认。', verdict: 'pass',
    reason: '证明第 1 页列出 A / X-1 和 B / X-2，与申报逐项一致。这份完整证明支持通过。' },
  obscured: { reading: '不可辨认', caption: 'B 的型号栏被墨迹遮挡，组件编号仍然可读。', verdict: 'ambiguous',
    reason: '可以确认有组件 B，但型号被遮挡。证据不足以证实一致或错配，需要一份能读清 B 型号的证明。' },
  changed: { reading: 'X-7', caption: 'B 的型号栏完整可读，末位数字为 7。', verdict: 'reject',
    reason: '申报的 B 型号为 X-2，证明第 1 页第 2 行明确写作 X-7。已确认的错配可以作为驳回依据。' },
};
const verdictLabels = { pass: '通过', reject: '驳回', ambiguous: '不确定' };
const proof = document.querySelector('.proof-desk');
let proofKey = 'match';
function selectButton(group, selected) {
  for (const button of group.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button === selected));
}
proof.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.proof) {
    proofKey = button.dataset.proof;
    const sample = proofCases[proofKey];
    selectButton(button.closest('fieldset'), button);
    selectButton(proof.querySelector('.verdict-choices'), null);
    proof.dataset.sample = proofKey;
    document.getElementById('proof-reading').textContent = sample.reading;
    document.getElementById('proof-caption').textContent = sample.caption;
    document.getElementById('proof-result').textContent = '等待判读';
    document.getElementById('proof-reason').textContent = '选一个结论，查看它与这份证明的对应关系。';
  } else if (button.dataset.verdict) {
    selectButton(button.closest('fieldset'), button);
    const sample = proofCases[proofKey];
    const chosen = button.dataset.verdict;
    document.getElementById('proof-result').textContent = (chosen === sample.verdict ? '判断一致 · ' : '再看第 2 行 · 参考结论为') + verdictLabels[sample.verdict];
    document.getElementById('proof-reason').textContent = sample.reason;
  }
});

const replayEvents = {
  request: { who: '模型 · 工具请求', code: 'tool_start', title: '请求读取包装证明',
    body: '员工询问包装上的型号。模型选择读取这一轮的附件，工具请求指向证明文件的第 1 页。',
    where: '员工会话 → 展开本轮工具记录', check: '核对附件名称和目标页码。请求发出后，还要查看授权和工具是否成功返回。' },
  approval: { who: '员工 · 授权决定', code: 'approval_decision', title: '确认这次读取的范围',
    body: '在「关键操作确认」下，这次附件读取会等待员工决定。允许后才开始读取；选择跳过则结束这次工具请求。',
    where: '员工会话 → 待授权工具', check: '确认请求读取的是本次讨论的包装证明。可以在上一节试试允许和跳过两种结果。' },
  ocr: { who: 'OCR 工具 · 取证', code: 'tool_end', title: '返回指定页的识别结果',
    body: '图片或 PDF 的目标页送入 OCR。工具记录分别显示调用和返回状态，可展开查看本次处理的附件。',
    where: '员工会话 → 工具记录 → OCR', check: '读取成功说明工具有结果。遇到模糊文字，回到附件预览比对原图，再决定是否补拍。' },
  reply: { who: 'Agent · 本轮完成', code: 'finish', title: '带着原图复查回复',
    body: 'Agent 用本轮取得的信息回答问题。可以回到附件查看原页，也可以从这一轮创建分支，继续追问无法确认的细节。',
    where: '员工会话 → 本轮回复与附件预览', check: '这一轮演示只读取了证明。需要正式审核结论时，在商品审核中选择单元并执行审核。' },
};
const stops = document.querySelector('.replay-stops');
stops.addEventListener('click', event => {
  const button = event.target.closest('[data-event]');
  if (!button) return;
  selectButton(stops, button);
  for (const [field, value] of Object.entries(replayEvents[button.dataset.event])) {
    document.getElementById('event-' + field).textContent = value;
  }
});

const branchPicker = document.querySelector('.branch-picker');
branchPicker.addEventListener('click', event => {
  const choice = event.target.closest('[data-branch]');
  if (!choice) return;
  for (const item of branchPicker.children) item.setAttribute('aria-pressed', String(item === choice));
  document.getElementById('branch-question').textContent = choice.dataset.branch === 'main'
    ? '先看这件商品的外包装，哪张照片能定位到标识？'
    : '沿用原始材料，补一张标签近景，再核对成分文字是否清晰。';
});

const dispatchTabs = document.querySelector('.dispatch-tabs');
dispatchTabs.addEventListener('click', event => {
  const tab = event.target.closest('[data-dispatch]');
  if (!tab) return;
  selectButton(dispatchTabs,tab);
  for (const leaf of document.querySelectorAll('[data-leaf]')) leaf.hidden = leaf.dataset.leaf !== tab.dataset.dispatch;
});
document.querySelector('.dispatch-verdict').addEventListener('click',event=>{
  const answer=event.target.closest('[data-response]');
  if(!answer)return;
  selectButton(answer.parentElement,answer);
  document.getElementById('dispatch-response').textContent = answer.dataset.response==='retry'
    ? '对。请补交同框全景，标出原包装和该型号的对应关系。'
    : '末位已经可读，但来源仍无法关联。先补一张包含包装标识的全景。';
});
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
let chapterIndex = -1;
let sceneIndex = -1;
let frame = 0;
function activeAt(items, offset) {
  return items.reduce((last, node, i) => node.getBoundingClientRect().top <= offset ? i : last, -1);
}
function trackScroll() {
  frame = 0;
  const atEnd = Math.ceil(scrollY + innerHeight) >= document.documentElement.scrollHeight - 1;
  const chapter = atEnd ? chapters.length - 1 : activeAt(chapters, Math.min(innerHeight * .36, 250));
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
  const scene = Math.max(0, activeAt(steps, innerHeight * .49));
  if (scene !== sceneIndex) {
    sceneIndex = scene;
    steps.forEach((step, i) => step.classList.toggle('in-scene', i === scene));
    scenes.forEach((image, i) => { image.hidden = i !== scene; });
    document.getElementById('flow-counter').textContent = '0' + (scene + 1) + ' / 03';
    document.getElementById('flow-caption').textContent = steps[scene].dataset.scene;
  }
}
function queueScroll() { if (!frame) frame = requestAnimationFrame(trackScroll); }
window.addEventListener('scroll', queueScroll, { passive: true });
window.addEventListener('resize', queueScroll);
window.addEventListener('pageshow', queueScroll);
trackScroll();


const caseList = document.querySelector('.case-list');
const caseRows = [...caseList.querySelectorAll('.folio-row')];
const caseView = document.getElementById('case-view');
const caseStory = document.getElementById('case-story');
const finePointer = matchMedia('(hover: hover) and (pointer: fine)');
let expandedRow;
let currentCase;
let returnLink;
let entrance;
let closing = false;
for (const row of caseRows) row.querySelector('.case-cover').href = '#case-' + row.dataset.case;
function cardClip(card) {
  const rect = card.getBoundingClientRect();
  const inset = [rect.top, innerWidth - rect.right, innerHeight - rect.bottom, rect.left];
  return 'inset(' + inset.map(value => Math.max(0, Math.round(value)) + 'px').join(' ') + ' round 24px)';
}

let caseAudio;
let soundOn = false;
const soundButtons = [...document.querySelectorAll('.case-sound')];
function playCaseTone(frequency) {
  if (!soundOn || caseAudio?.state !== 'running') return;
  const tone = caseAudio.createOscillator();
  const volume = caseAudio.createGain();
  const now = caseAudio.currentTime;
  tone.frequency.setValueAtTime(frequency, now);
  tone.frequency.exponentialRampToValueAtTime(frequency * .8, now + .1);
  volume.gain.setValueAtTime(.0001, now);
  volume.gain.exponentialRampToValueAtTime(.028, now + .012);
  volume.gain.exponentialRampToValueAtTime(.0001, now + .12);
  tone.connect(volume).connect(caseAudio.destination);
  tone.onended = () => { tone.disconnect(); volume.disconnect(); };
  tone.start(now);
  tone.stop(now + .13);
}
for (const toggle of soundButtons) {
  toggle.hidden = !window.AudioContext;
  toggle.addEventListener('click', async () => {
    soundOn = !soundOn;
    if (soundOn) {
      try {
        caseAudio ||= new AudioContext();
        await caseAudio.resume();
        playCaseTone(460);
      } catch { soundOn = false; }
    }
    for (const control of soundButtons) {
      control.setAttribute('aria-pressed',String(soundOn));
      control.lastElementChild.textContent = soundOn ? '音效开' : '音效关';
    }
  });
}
function expandRow(row) {
  if (expandedRow === row) return;
  expandedRow?.removeAttribute('data-expanded');
  row?.setAttribute('data-expanded', '');
  expandedRow = row;
  if (row) playCaseTone(350);
}
caseList.addEventListener('pointermove', event => {
  if (finePointer.matches && event.pointerType !== 'touch') expandRow(event.target.closest('.folio-row'));
}, { passive: true });
caseList.addEventListener('pointerleave', () => {
  if (!caseView.open) expandRow(caseList.querySelector(':focus-visible')?.closest('.folio-row'));
});
caseList.addEventListener('focusin', event => {
  if (event.target.matches(':focus-visible')) expandRow(event.target.closest('.folio-row'));
});
caseList.addEventListener('focusout', event => {
  if (!caseList.contains(event.relatedTarget) && !caseView.open) expandRow(null);
});

function showCase(row, from) {
  if (row !== currentCase || !caseView.open) {
    currentCase = row;
    playCaseTone(530);
    caseStory.replaceChildren(row.querySelector('template').content.cloneNode(true));
    const figure = caseStory.querySelector('figure');
    const img = figure.querySelector('img');
    const lens = document.createElement('button');
    lens.type = 'button';
    lens.className = 'case-lens';
    lens.setAttribute('aria-label','放大样张，放大后可用方向键移动');
    lens.setAttribute('aria-pressed','false');
    const hint = document.createElement('span');
    hint.textContent = '放大样张 ＋';
    img.replaceWith(lens);
    lens.append(img,hint);
    const original = document.createElement('a');
    original.href = img.src;
    original.textContent = '打开原图 ↗';
    original.target = '_blank';
    original.rel = 'noopener';
    figure.querySelector('figcaption').append(original);
    document.getElementById('case-position').textContent =
      String(caseRows.indexOf(row) + 1).padStart(2,'0') + ' / ' + String(caseRows.length).padStart(2,'0');
  }
  if (!caseView.open) {
    caseView.showModal();
    caseView.querySelector('.case-back').focus({ preventScroll: true });
    if (from && !motionReduced()) {
      entrance = caseView.animate([{ clipPath: cardClip(from) }, { clipPath: 'inset(0 round 0px)' }],
        { duration: 220, easing: 'cubic-bezier(.22,.7,.19,1)' });
    }
  }
  caseView.scrollTop = 0;
  updateReadingProgress();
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
  showCase(row, cover);
});
async function backToCases() {
  if (closing) return;
  closing = true;
  const originalHash = location.hash;
  if (returnLink && !motionReduced() && history.state?.o2CaseEntry) {
    entrance?.cancel();
    const exit = caseView.animate([{ clipPath: 'inset(0 round 0px)' }, { clipPath: cardClip(returnLink) }],
      { duration: 220, easing: 'cubic-bezier(.22,.7,.19,1)', fill: 'forwards' });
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
function updateReadingProgress() {
  const travel = caseView.scrollHeight - caseView.clientHeight;
  caseView.style.setProperty('--reading', travel > 0 ? caseView.scrollTop / travel : 0);
}
caseView.addEventListener('scroll', updateReadingProgress, { passive:true });
window.addEventListener('resize', () => { if (caseView.open) updateReadingProgress(); });
caseStory.addEventListener('click', event => {
  const lens = event.target.closest('.case-lens');
  if (!lens) return;
  const zoom = lens.getAttribute('aria-pressed') !== 'true';
  lens.setAttribute('aria-pressed', String(zoom));
  lens.lastElementChild.textContent = zoom ? '收起放大 −' : '放大样张 ＋';
  lens.setAttribute('aria-label', zoom ? '收起放大，方向键移动观察位置' : '放大样张，放大后可用方向键移动');
  if (event.detail) setLensOrigin(lens, event);
});
function setLensOrigin(lens, event) {
  const box = lens.getBoundingClientRect();
  lens.style.setProperty('--lens-x', (event.clientX-box.left)/box.width*100+'%');
  lens.style.setProperty('--lens-y', (event.clientY-box.top)/box.height*100+'%');
}
caseStory.addEventListener('pointermove', event => {
  const lens = event.target.closest('.case-lens[aria-pressed=true]');
  if (lens && event.pointerType === 'mouse') setLensOrigin(lens, event);
}, { passive:true });
caseStory.addEventListener('keydown', event => {
  const lens = event.target.closest('.case-lens[aria-pressed=true]');
  const step = { ArrowLeft:['--lens-x',-10], ArrowRight:['--lens-x',10], ArrowUp:['--lens-y',-10], ArrowDown:['--lens-y',10] }[event.key];
  if (!lens || !step) return;
  event.preventDefault();
  const previous = parseFloat(lens.style.getPropertyValue(step[0]));
  lens.style.setProperty(step[0], Math.min(100,Math.max(0,(Number.isFinite(previous) ? previous : 50)+step[1]))+'%');
});
window.addEventListener('hashchange', syncCase);
window.addEventListener('popstate', syncCase);
syncCase();



// Smooth discrete wheel notches while keeping the original travel distance.
// Trackpads, touch, zoom gestures and nested controls retain their native scrolling.
let wheelFrame = 0;
let wheelTarget;
let wheelGoal = 0;
let wheelStart = 0;
let wheelFrom = 0;
function stopGlide() {
  cancelAnimationFrame(wheelFrame);
  wheelFrame = 0;
}
function glide(now) {
  const time = Math.min(1, (now - wheelStart) / 220);
  wheelTarget.scrollTo({ top: wheelFrom + (wheelGoal-wheelFrom)*(1-(1-time)**3), behavior: 'instant' });
  wheelFrame = time < 1 && !motionReduced() ? requestAnimationFrame(glide) : 0;
}
window.addEventListener('wheel', event => {
  if (event.defaultPrevented || event.ctrlKey || event.shiftKey || event.metaKey || event.altKey ||
      !finePointer.matches || motionReduced() || Math.abs(event.deltaX) > 0 ||
      (!event.deltaMode && (Math.abs(event.deltaY) < 80 || !Number.isInteger(event.deltaY))) ||
      event.target.closest('input,textarea,select,pre,[contenteditable=true]')) {
    stopGlide();
    return;
  }
  const target = caseView.open ? caseView : document.scrollingElement;
  for (let node = event.target; node && node !== target; node = node.parentElement) {
    if (node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(node).overflowY)) {
      stopGlide();
      return;
    }
  }
  const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? target.clientHeight : 1);
  const base = wheelFrame && wheelTarget === target && Math.sign(delta) === Math.sign(wheelGoal-target.scrollTop)
    ? wheelGoal : target.scrollTop;
  const end = Math.max(0, Math.min(target.scrollHeight-target.clientHeight, base+delta));
  if (!event.cancelable || end === target.scrollTop) { stopGlide(); return; }
  event.preventDefault();
  stopGlide();
  wheelTarget = target;
  wheelFrom = target.scrollTop;
  wheelGoal = end;
  wheelStart = performance.now();
  wheelFrame = requestAnimationFrame(glide);
}, { passive: false });
for (const type of ['pointerdown','keydown','popstate','hashchange','pagehide']) window.addEventListener(type, stopGlide, { capture:true });

// Reuse the trail layers. Only their transform and opacity change on movement.
const wakes = Array.from({ length: 4 }, () => {
  const node = document.createElement('i');
  node.className = 'case-wake';
  node.setAttribute('aria-hidden', 'true');
  return node;
});
let wakeIndex = 0, lastWake = 0, lastPoint;
document.addEventListener('pointermove', event => {
  if (event.pointerType !== 'mouse' || !finePointer.matches || motionReduced() ||
      !event.target.closest('.case-gallery,.case-view')) { lastPoint = undefined; return; }
  const now = performance.now();
  if (now - lastWake < 72) return;
  const previous = lastPoint;
  lastPoint = { x:event.clientX, y:event.clientY };
  lastWake = now;
  if (!previous) return;
  const dx = previous.x - event.clientX, dy = previous.y - event.clientY;
  if (Math.hypot(dx,dy) < 4) return;
  const wake = wakes[wakeIndex];
  wakeIndex = (wakeIndex + 1) % wakes.length;
  const surface = caseView.open ? caseView : document.body;
  if (wake.parentNode !== surface) surface.append(wake);
  wake.style.translate = event.clientX + 'px ' + event.clientY + 'px';
  wake.animate([
    { opacity:0, transform:'translate(-50%,-50%) scale(.55)' },
    { opacity:.28, offset:.22 },
    { opacity:0, transform:'translate(calc(-50% + ' + Math.max(-36,Math.min(dx,36)) + 'px),calc(-50% + ' +
      Math.max(-28,Math.min(dy,28)) + 'px)) scale(1.35)' },
  ], { duration:270, easing:'ease-out' });
}, { passive:true });

const casePointer = document.createElement('span');
casePointer.className = 'case-pointer';
casePointer.setAttribute('aria-hidden','true');
casePointer.hidden = true;
document.body.append(casePointer);
function resetPointer() {
  casePointer.hidden = true;
  delete caseList.dataset.customPointer;
}
caseList.addEventListener('pointermove', event => {
  if (!finePointer.matches || motionReduced() || event.pointerType !== 'mouse' || !event.target.closest('.case-cover')) {
    resetPointer();
    return;
  }
  if (!caseList.hasAttribute('data-custom-pointer')) caseList.dataset.customPointer = '';
  casePointer.hidden = false;
  casePointer.style.translate = event.clientX + 'px ' + event.clientY + 'px';
}, { passive:true });
for (const type of ['pointerleave','pointercancel','click','keydown']) caseList.addEventListener(type, resetPointer);
window.addEventListener('blur', resetPointer);
window.addEventListener('scroll', resetPointer, { passive:true });


// Advect two light dyes through a coarse velocity field. The real material
// texture remains underneath. At rest the field dissipates and rendering stops.
function installLiquidLight() {
  const canvas = document.querySelector('.studio-light canvas');
  const context = canvas.getContext('2d', { alpha: true });
  if (!context) return;
  const grid = 96,
    height = 64,
    cells = grid * height;
  canvas.width = grid;
  canvas.height = height;
  const image = context.createImageData(grid, height);
  const field = () => Array.from({ length: 4 }, () => new Float32Array(cells));
  let a = field(),
    b = field(),
    frame = 0,
    previousTime = 0,
    lastInput = 0,
    lastPoint,
    colors;
  function updatePalette() {
    const style = getComputedStyle(document.documentElement);
    colors = ['--palette-secondary', '--palette-accent'].map((name) => {
      const hex = style.getPropertyValue(name).trim().slice(1);
      return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
    });
  }
  updatePalette();
  new MutationObserver(updatePalette).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
  function draw(now) {
    if (document.hidden || caseView.open || motionReduced() || now - lastInput > 2400) {
      context.clearRect(0, 0, grid, height);
      a.forEach((channel) => channel.fill(0));
      frame = 0;
      lastPoint = undefined;
      return;
    }
    frame = requestAnimationFrame(draw);
    if (now - previousTime < 32) return;
    previousTime = now;
    for (let y = 1; y < height - 1; y++)
      for (let x = 1; x < grid - 1; x++) {
        const i = y * grid + x;
        const px = Math.max(0.01, Math.min(grid - 1.01, x - a[0][i])),
          py = Math.max(0.01, Math.min(height - 1.01, y - a[1][i]));
        const left = Math.floor(px),
          top = Math.floor(py),
          fx = px - left,
          fy = py - top,
          n = top * grid + left;
        for (let c = 0; c < 4; c++) {
          const f = a[c],
            upper = f[n] + (f[n + 1] - f[n]) * fx,
            lower = f[n + grid] + (f[n + grid + 1] - f[n + grid]) * fx;
          b[c][i] = (upper + (lower - upper) * fy) * (c < 2 ? 0.92 : 0.951);
        }
        const warm = b[2][i],
          cold = b[3][i],
          density = warm + cold,
          weight = warm / Math.max(0.0001, density);
        for (let c = 0; c < 3; c++) image.data[i * 4 + c] = colors[0][c] + (colors[1][c] - colors[0][c]) * weight;
        image.data[i * 4 + 3] = Math.min(115, density * 86);
      }
    [a, b] = [b, a];
    context.putImageData(image, 0, 0);
  }
  window.addEventListener(
    'pointermove',
    (event) => {
      if (event.pointerType !== 'mouse' || motionReduced() || caseView.open || document.hidden) return;
      const x = (event.clientX / innerWidth) * grid,
        y = (event.clientY / innerHeight) * height,
        now = performance.now();
      if (!lastPoint || now - lastInput > 280) {
        lastPoint = [x, y];
        lastInput = now;
        return;
      }
      const dx = x - lastPoint[0],
        dy = y - lastPoint[1],
        distance = Math.hypot(dx, dy);
      if (distance < 0.3) return;
      lastPoint = [x, y];
      lastInput = now;
      const strength = Math.min(distance, 4) * 0.28;
      for (let iy = Math.max(1, Math.floor(y - 8)); iy < Math.min(height - 1, y + 8); iy++)
        for (let ix = Math.max(1, Math.floor(x - 8)); ix < Math.min(grid - 1, x + 8); ix++) {
          const rx = ix - x,
            ry = iy - y,
            impulse = Math.exp(-(rx * rx + ry * ry) / 17) * strength,
            i = iy * grid + ix;
          a[0][i] += impulse * (dx / distance - ry * 0.23);
          a[1][i] += impulse * (dy / distance + rx * 0.23);
          a[2][i] = Math.min(2, a[2][i] + impulse * (0.52 + 0.38 * Math.sin(now * 0.002)));
          a[3][i] = Math.min(2, a[3][i] + impulse * (0.55 + 0.33 * Math.cos(now * 0.002)));
        }
      if (!frame) frame = requestAnimationFrame(draw);
    },
    { passive: true },
  );
}
installLiquidLight();
