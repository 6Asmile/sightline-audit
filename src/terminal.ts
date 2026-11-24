import { Input, Key, matchesKey, ProcessTerminal, stripTerminalSequences, Text, TuiMainScreen } from '@earendil-works/pi-tui';
import { AuditError, type Config } from './config.ts';
import { analyze } from './sessions.ts';

export async function terminal(cfg: Config, existingSession: string | undefined, signal: AbortSignal) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new AuditError('tty_required', '终端界面需要交互式 TTY');
  const ui = new TuiMainScreen(new ProcessTerminal(), true);
  const status = new Text('规则分析 · Enter 发送 · Ctrl+C 取消或退出');
  const output = new Text(existingSession ? `会话 ${existingSession}` : '新会话');
  const input = new Input({ prompt: '> ', placeholder: '输入规则分析问题' });
  ui.addChild(status);
  ui.addChild(output);
  ui.addChild(input);
  ui.setFocus(input);
  let session = existingSession;
  let active: AbortController | undefined;
  const { promise, resolve } = Promise.withResolvers<void>();
  const leave = () => { active?.abort(); resolve(); };
  const unlisten = ui.addInputListener((key) => {
    if (!matchesKey(key, Key.ctrl('c'))) return undefined;
    if (active) active.abort();
    else leave();
    return { consume: true };
  });
  input.onSubmit = (message) => {
    if (active || !message.trim()) return;
    active = new AbortController();
    input.setValue('');
    status.setText('正在分析 · Ctrl+C 可取消');
    ui.requestRender();
    void analyze(cfg, message, session, AbortSignal.any([active.signal, signal])).then((result) => {
      session = result.sessionId;
      output.setText(`会话 ${session}\n\n${stripTerminalSequences(result.text)}`);
    }).catch((error: unknown) => {
      output.setText(error instanceof AuditError ? error.message : '分析执行失败');
    }).finally(() => {
      active = undefined;
      status.setText('规则分析 · Enter 发送 · Ctrl+C 退出');
      if (!signal.aborted) ui.requestRender();
    });
  };
  signal.addEventListener('abort', leave, { once: true });
  ui.start();
  try {
    if (signal.aborted) leave();
    await promise;
  } finally {
    ui.stop();
    unlisten();
    signal.removeEventListener('abort', leave);
  }
}
