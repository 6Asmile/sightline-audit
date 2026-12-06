import { parseArgs } from 'node:util';
import { join, resolve } from 'node:path';
import { AuditError, config, projectDir } from './config.ts';
import { atomicWrite } from './protocol.ts';

const command = process.argv[2];
process.on('unhandledRejection', () => {
  console.error(JSON.stringify({code:'unhandled_rejection',message:'后台任务发生未处理的拒绝。'}));
  process.exitCode = 1;
});
process.on('uncaughtException', () => {
  console.error(JSON.stringify({code:'uncaught_exception',message:'进程发生未处理异常，已退出。'}));
  process.exit(1);
});
const definitions = {
  build: ['rules', 'config', 'out'], infer: ['input', 'artifacts', 'out'],
  annotate: ['input', 'targets', 'artifacts', 'out'], iterate: ['base', 'feedback', 'input', 'out'],
  evaluate: ['plugin', 'inputs', 'outputs', 'references', 'out'],
  analyze: ['prompt'], tui: [], serve: [], doctor: [], 'recover-operator': ['username'], 'invite-operator': ['username'],
} as const;

async function main() {
  if (!command || command === '--help') {
    console.log(Object.entries(definitions).map(([name, flags]) => `${name} ${flags.map((flag) => `--${flag} VALUE`).join(' ')}`).join('\n'));
    return;
  }
  if (!Object.hasOwn(definitions, command)) throw new AuditError('unknown_command', '未知命令，使用 --help 查看命令');
  const required = definitions[command as keyof typeof definitions];
  const optional = command === 'analyze' || command === 'tui' ? ['session'] : command === 'serve' ? ['input', 'artifacts', 'references'] : command === 'build' ? ['previous'] : [];
  const flags = [...required, ...optional];
  const { values } = parseArgs({ args: process.argv.slice(3), options: Object.fromEntries(flags.map((name) => [name, { type: 'string' }])), strict: true });
  const arg = (name: string) => values[name] as string;
  const file = (name: string) => resolve(arg(name));
  for (const name of required) if (!arg(name)) throw new AuditError('argument_missing', `缺少 --${name}`);
  let cfg = config();
  if (!cfg.model.key && ['build', 'infer', 'annotate', 'iterate', 'evaluate'].includes(command)) {
    const { WorkbenchSettings } = await import('./settings.ts');
    cfg = new WorkbenchSettings(join(projectDir, '.env')).loadModels(cfg);
  }
  const stop = new AbortController();
  const onInterrupt = () => stop.abort();
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onInterrupt);
  try {
    switch (command) {
      case 'build': {
        const { build } = await import('./artifacts.ts');
        return await build(cfg, file('rules'), file('config'), file('out'), {previous: arg('previous') ? file('previous') : undefined, signal: stop.signal});
      }
      case 'infer': {
        const { infer } = await import('./operations.ts');
        return await infer(cfg, file('input'), file('artifacts'), file('out'), stop.signal);
      }
      case 'annotate': {
        const { annotate } = await import('./operations.ts');
        return await annotate(cfg, file('input'), file('targets'), file('artifacts'), file('out'), stop.signal);
      }
      case 'iterate': {
        const { iterate } = await import('./operations.ts');
        return await iterate(cfg, file('base'), file('feedback'), file('input'), file('out'), stop.signal);
      }
      case 'evaluate': {
        const { runPlugin } = await import('./plugins.ts');
        const plugin = arg('plugin');
        const report = await runPlugin(cfg, plugin, file('inputs'), file('outputs'), file('references'), stop.signal);
        await atomicWrite(file('out'), `${JSON.stringify(report, null, 2)}\n`);
        return { plugin, errors: report.errors.length };
      }
      case 'analyze': {
        const { analyze } = await import('./sessions.ts');
        return await analyze(cfg, arg('prompt'), arg('session'), stop.signal);
      }
      case 'tui': {
        const { terminal } = await import('./terminal.ts');
        await terminal(cfg, arg('session'), stop.signal);
        return;
      }
      case 'serve': {
        const { serve } = await import('./workbench.ts');
        await serve(cfg, { input: arg('input') ? file('input') : undefined, artifacts: arg('artifacts') ? file('artifacts') : undefined,
        references: arg('references') ? file('references') : undefined, signal: stop.signal });
        return;
      }
      case 'doctor': {
        const { databaseStatus } = await import('./store.ts');
        return { protocol: '1.3.1', provider: cfg.model.provider ?? 'compatible', api_key_configured: Boolean(cfg.model.key),
          package_configured: Boolean(cfg.pack), vision: cfg.model.vision, ocr: cfg.model.ocr, rule: cfg.model.rule,
          postgres: await databaseStatus() };
      }
      case 'recover-operator':
      case 'invite-operator': {
        const { WorkbenchAuth } = await import('./auth.ts');
        return new WorkbenchAuth(cfg.data, '').issueOperatorInvite(arg('username'));
      }
    }
  } finally {
    process.removeListener('SIGINT', onInterrupt);
    process.removeListener('SIGTERM', onInterrupt);
  }
}

try {
  const result = await main();
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
} catch (error) {
  const code = error instanceof AuditError ? error.code : 'command_failed';
  const message = error instanceof Error ? error.message : '运行失败';
  console.error(JSON.stringify({ code, message }));
  process.exitCode = 1;
}
