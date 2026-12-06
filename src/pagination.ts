import { AuditError } from './config.ts';

export type PageRequest = { page: number; pageSize: 8 | 10 | 12 | 20 | 50 };

export function readPage(params: URLSearchParams): PageRequest | undefined {
  if (!params.has('page') && !params.has('pageSize')) return;
  const page = Number(params.get('page') ?? 1);
  const pageSize = Number(params.get('pageSize') ?? 20);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000 || (pageSize !== 8 && pageSize !== 10 && pageSize !== 12 && pageSize !== 20 && pageSize !== 50)) {
    throw new AuditError('bad_request', '请选择有效的页码和每页条数。');
  }
  return { page, pageSize };
}

export function pageWindow(total: number, request: PageRequest) {
  const page = Math.min(request.page, Math.max(1, Math.ceil(total / request.pageSize)));
  return { page, pageSize: request.pageSize, total };
}

export function paginate<T>(items: T[], request?: PageRequest) {
  if (!request) return items;
  const meta = pageWindow(items.length, request);
  const offset = (meta.page - 1) * meta.pageSize;
  return { ...meta, items: items.slice(offset, offset + meta.pageSize) };
}

export function mapPage<T, U>(result: T[] | { items: T[]; page: number; pageSize: number; total: number }, map: (item: T) => U) {
  return Array.isArray(result) ? result.map(map) : { ...result, items: result.items.map(map) };
}
