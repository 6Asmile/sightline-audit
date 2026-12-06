import { element } from './states.js';

export const errorRecoveryRegistry = new Map([
  ['import', { title: '规则导入失败', action: '重新选择文件' }],
  ['build', { title: '规则构建失败', action: '重新解析' }],
  ['plugin', { title: '评估失败', action: '重新运行评估' }],
]);

export function recoveryNotice(kind, { subject, errors, retry }) {
  const recovery = errorRecoveryRegistry.get(kind);
  const section = element('section', '', 'recovery-notice');
  const heading = element('strong', [recovery.title, subject].filter(Boolean).join(' · '));
  const rows = element('ul');
  const entries = new Map();
  for (const error of errors) {
    const message = [error.subject, error.message, error.code].filter(Boolean).join(' · ');
    if (message) entries.set(message, (entries.get(message) ?? 0) + 1);
  }
  for (const [message, count] of entries) rows.append(element('li', count > 1 ? `${message}（${count} 次）` : message));
  const control = element('button', recovery.action, 'button small');
  control.type = 'button';
  const status = element('span');
  status.setAttribute('role', 'status');
  control.addEventListener('click', async () => {
    control.disabled = true;
    status.textContent = '';
    try { await retry(control); }
    catch (error) { status.textContent = error.message; }
    finally { control.disabled = false; }
  });
  section.append(heading, rows, control, status);
  return section;
}
