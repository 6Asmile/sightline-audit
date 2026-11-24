import { app, BrowserWindow, dialog } from 'electron';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const projectDir = fileURLToPath(new URL('../', import.meta.url));
try { process.loadEnvFile(resolve(projectDir, '.env')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const { values } = parseArgs({ args: process.argv.slice(2), options: { input: { type: 'string' }, artifacts: { type: 'string' } } });
const userData = resolve(projectDir, process.env.AUDIT_DATA_DIR || './var', 'electron-profile');
mkdirSync(userData, { recursive: true, mode: 0o700 });
app.setPath('userData', userData);
const stop = new AbortController();
let window;

try {
  await app.whenReady();
  const [{ config }, { startWorkbench }] = await Promise.all([import('../src/config.ts'), import('../src/workbench.ts')]);
  const web = await startWorkbench(config(), {
    input: values.input && resolve(values.input), artifacts: values.artifacts && resolve(values.artifacts),
    signal: stop.signal,
  });
  const showWindow = () => {
    window = new BrowserWindow({ width: 1260, height: 850, minWidth: 800, minHeight: 560,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event, url) => {
      if (new URL(url).origin !== web.url) event.preventDefault();
    });
    void window.loadURL(web.url);
  };
  showWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) showWindow(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.once('before-quit', () => stop.abort());
} catch (error) {
  dialog.showErrorBox('O2 审核 Agent', error instanceof Error ? error.message : '启动失败');
  stop.abort();
  app.exit(1);
}
