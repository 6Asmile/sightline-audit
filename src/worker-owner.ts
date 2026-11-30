import { hostname } from 'node:os';

export const workerHost = hostname();

// Desktop services may share a database. Only recover jobs owned by a local process that has exited.
export function exitedWorkers(rows: { worker_pid: number }[]) {
  return rows.map(row => row.worker_pid).filter(pid => {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  });
}
