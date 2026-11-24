import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { AuditError, projectDir, type Config } from './config.ts';
import { modelUrl } from './models.ts';
import { atomicWrite, readContained } from './protocol.ts';
import { runAgent, type RunEvent } from './runtime.ts';

export async function analyze(cfg: Config, prompt: string, session?: string, signal?: AbortSignal, onEvent?: (event: RunEvent) => void) {
  if (!prompt.trim() || prompt.length > 32768) throw new AuditError('invalid_prompt', '请输入不超过 32768 字符的分析问题');
  const id = session ?? randomUUID();
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new AuditError('invalid_session_id', '会话 ID 无效');
  const directory = join(cfg.data, 'sessions', id);
  const pin = { model: cfg.model.rule, endpoint: modelUrl(cfg.model.compatibleUrl) };
  if (!session) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await atomicWrite(join(directory, 'session.json'), JSON.stringify(pin));
  } else {
    const persisted = JSON.parse(readContained(directory, 'session.json', 4096).toString('utf8'));
    if (persisted.model !== pin.model || persisted.endpoint !== pin.endpoint) {
      throw new AuditError('session_model_mismatch', '原会话的模型或 API 地址已变化');
    }
  }

  const lock = join(directory, 'active.lock');
  let handle;
  try {
    handle = await open(lock, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new AuditError('session_busy', '该会话已有运行');
    throw error;
  }
  try {
    const logs = (await readdir(directory)).filter((name) => name.endsWith('.jsonl'));
    if (logs.length > 1) throw new AuditError('session_log_conflict', '会话目录含多份记录');
    if (logs.length === 1) readContained(directory, logs[0], 64 * 1024 * 1024);
    const manager = logs.length ? SessionManager.open(join(directory, logs[0]), directory, projectDir)
      : SessionManager.create(projectDir, directory);
    const result = await runAgent(cfg, {
      role: 'rule', manager, signal, onEvent, skill: 'rule-analysis',
      system: '你是虚构商品规则的分析助手。只提出规则解释、证据要求和建议。区分原文、推断和待澄清事项。答复使用中文。',
      prompt,
    });
    return { ...result, sessionId: id, piSessionId: result.sessionId };
  } finally {
    await handle.close();
    await rm(lock, { force: true });
  }
}
