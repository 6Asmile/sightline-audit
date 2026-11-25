import { installMotion } from './motion.js';
import { storedPalette } from './theme.js';

document.documentElement.dataset.theme = storedPalette();
installMotion();

const specimen = document.getElementById('specimen');
const control = document.getElementById('specimen-control');
control.hidden = false;
control.addEventListener('click', () => {
  const detail = specimen.dataset.detail !== 'true';
  specimen.dataset.detail = String(detail);
  control.setAttribute('aria-pressed', String(detail));
  document.getElementById('specimen-action').textContent = detail ? '返回包装原图' : '放大纽扣区域';
});

const angleInput = document.getElementById('specimen-angle');
let drag;
function rotate(value) {
  angleInput.value = String(Math.round(Math.max(-24, Math.min(24, value))));
  specimen.toggleAttribute('data-turned', angleInput.valueAsNumber !== 0);
  specimen.style.setProperty('--hand-angle', angleInput.value + 'deg');
}
angleInput.addEventListener('input', () => rotate(angleInput.valueAsNumber));
specimen.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || !event.isPrimary) return;
  drag = { id: event.pointerId, start: event.clientX, angle: angleInput.valueAsNumber };
  specimen.setPointerCapture(event.pointerId);
});
specimen.addEventListener('pointermove', (event) => {
  if (drag?.id === event.pointerId) rotate(drag.angle + (event.clientX - drag.start) / 4);
});
specimen.addEventListener('lostpointercapture', () => { drag = undefined; });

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

const branchPicker = document.querySelector('.branch-picker');
branchPicker.addEventListener('click', event => {
  const choice = event.target.closest('[data-branch]');
  if (!choice) return;
  for (const item of branchPicker.children) item.setAttribute('aria-pressed', String(item === choice));
  document.getElementById('branch-question').textContent = choice.dataset.branch === 'main'
    ? '先看这件商品的外包装，哪张照片能定位到标识？'
    : '沿用原始材料，补一张标签近景，再核对成分文字是否清晰。';
});

const chapterLinks = [...document.querySelectorAll('.chapter-index a')];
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
