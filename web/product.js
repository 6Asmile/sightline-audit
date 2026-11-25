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
