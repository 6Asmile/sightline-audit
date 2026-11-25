import { installMotion, motionReduced } from './motion.js';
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
  const action = detail ? '返回包装原图' : '放大纽扣区域';
  control.setAttribute('aria-label', action);
  document.getElementById('specimen-action').textContent = action;
});

let rotation = 0;
let drag;
function rotate(value) {
  rotation = Math.round(Math.max(-42, Math.min(42, value)));
  specimen.toggleAttribute('data-turned', rotation !== 0);
  specimen.style.setProperty('--hand-angle', rotation + 'deg');
}
specimen.addEventListener('keydown', event => {
  if (!['ArrowRight', 'ArrowLeft', 'Home'].includes(event.key)) return;
  event.preventDefault();
  rotate(event.key === 'Home' ? 0 : rotation + (event.key === 'ArrowRight' ? 4 : -4));
});
specimen.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || !event.isPrimary) return;
  drag = { id: event.pointerId, start: event.clientX, angle: rotation };
  specimen.setPointerCapture(event.pointerId);
});
specimen.addEventListener('pointermove', (event) => {
  if (drag?.id === event.pointerId) rotate(drag.angle + (event.clientX - drag.start) / 3.2);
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

const runway=document.querySelector('.specimen-runway');
const hero=runway.querySelector('.product-hero');
const planes=hero.querySelector('.hero-frames');
const wideScene=matchMedia('(min-width: 840px) and (min-height: 660px)');
const frameText=[
  '把包装原图摊开，先确认审的是哪件商品，再沿着引用找到支撑结论的那一处细节。',
  '靠近纽扣与衣襟的连接处。保留原图位置，复核的人可以从同一区域重新观察。',
  '照片能说明纽扣的位置。型号、材质与申报是否一致，还应核对标签和对应证明。',
];
let plane=-1;
function setPlane(index){
  if(plane===index)return;
  plane=index;
  hero.dataset.plane=String(index);
  selectButton(planes,planes.children[index]);
  document.getElementById('hero-reading').textContent=frameText[index];
  document.getElementById('hero-line').textContent=['从一件商品，','找到纽扣，','位置可见，'][index];
  document.getElementById('hero-emphasis').textContent=['读到证据。','看清连接处。','材质待核。'][index];
}
function positionScene(progress) {
  hero.style.setProperty('--travel',progress.toFixed(3));
  setPlane(Math.round(progress*2));
}
planes.addEventListener('click',e=>{
  const btn=e.target.closest('[data-plane]');
  if(!btn)return;
  const progress=Number(btn.dataset.plane)/2;
  if(wideScene.matches && !motionReduced()){
    scrollTo({top:scrollY+runway.getBoundingClientRect().top-document.querySelector('.product-header').offsetHeight+
      progress*(runway.offsetHeight-hero.offsetHeight),behavior:'instant'});
  }
  positionScene(progress);
});
positionScene(0);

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
  if(wideScene.matches && !motionReduced()){
    const travel=runway.offsetHeight-hero.offsetHeight;
    if(travel>0)positionScene(Math.max(0,Math.min(1,(productHeader.offsetHeight-runway.getBoundingClientRect().top)/travel)));
  }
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
