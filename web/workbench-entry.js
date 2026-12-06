import { installAccount } from './account.js';
import { installThemes } from './theme.js';
import { installMotion } from './motion.js';

if (location.pathname === '/' && !location.hash) location.replace('/product' + location.search);
else {
  installThemes();
  installMotion();
  installAccount(async () => (await import('./app.js')).startWorkbench, () => {});
}
