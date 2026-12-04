import type { Pool, PoolClient, PoolConfig } from 'pg';

export function poolOptions(name: string, fallback: number, settings?: PoolConfig): PoolConfig {
  const max = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(max) || max < 3 || max > 64) throw new Error(`${name} 必须是 3 至 64 的整数。`);
  return { max, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30_000, statement_timeout: 30_000, ...settings };
}

export function isDatabaseConnectionError(error: unknown) {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code ?? '';
  return /^08[A-Z0-9]{3}$/.test(code) ||
    ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', '57P01', '57P02', '57P03'].includes(code) ||
    /^(?:Connection terminated|timeout exceeded when trying to connect)/.test(error.message);
}

export async function pgTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  let broken = false;
  const onError = () => { broken = true; };
  client.on('error', onError);
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    broken ||= isDatabaseConnectionError(error);
    try { await client.query('ROLLBACK'); }
    catch { broken = true; }
    throw error;
  } finally {
    client.removeListener('error', onError);
    client.release(broken);
  }
}
