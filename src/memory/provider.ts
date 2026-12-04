export interface MemoryScope {
  mode: 'benchmark' | 'blind' | 'workbench' | 'test';
  rule_id: string;
  rule_version: string;
  tenant: string;
  session_id?: string;
}
export interface MemoryQuery { scope: MemoryScope; query: string; limit?: number }
export interface MemoryItem { id: string; content: string; metadata?: Record<string, unknown> }
export interface MemoryEpisode {
  scope: MemoryScope; audit_unit_id: string; summary: string;
  outcome: 'pass' | 'reject' | 'ambiguous' | 'error'; tools_used: string[]; timestamp: string;
}
export interface MemoryProvider {
  readonly name: string;
  recall(query: MemoryQuery, signal?: AbortSignal): Promise<MemoryItem[]>;
  record(episode: MemoryEpisode, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
export class NoopMemoryProvider implements MemoryProvider {
  readonly name = 'noop';
  async recall(_query: MemoryQuery) { return []; }
  async record(_episode: MemoryEpisode) {}
  async close() {}
}
const scopeKey = (scope: MemoryScope) => JSON.stringify([scope.mode, scope.rule_id, scope.rule_version, scope.tenant, scope.session_id ?? null]);
export class InMemoryProvider implements MemoryProvider {
  readonly name = 'in-memory';
  private episodes = new Map<string, MemoryEpisode[]>();
  async recall(query: MemoryQuery): Promise<MemoryItem[]> {
    return (this.episodes.get(scopeKey(query.scope)) ?? []).filter(row => !query.query || row.summary.includes(query.query))
      .slice(-(query.limit ?? 5)).map(row => ({ id: row.audit_unit_id, content: row.summary }));
  }
  async record(episode: MemoryEpisode) {
    const key = scopeKey(episode.scope);
    this.episodes.set(key, [...this.episodes.get(key) ?? [], structuredClone(episode)]);
  }
  async close() { this.episodes.clear(); }
}
type Factory = (options?: Record<string, unknown>) => MemoryProvider;
const factories = new Map<string, Factory>([['noop', () => new NoopMemoryProvider()], ['in-memory', () => new InMemoryProvider()]]);
export function registerMemoryProvider(name: string, factory: Factory) { factories.set(name, factory); }
export function createMemoryProvider(name = 'noop', options?: Record<string, unknown>) {
  const factory = factories.get(name);
  if (!factory) throw new Error('Unknown memory provider: ' + name);
  return factory(options);
}
export function isolatedMemory(scope: MemoryScope, provider?: MemoryProvider): MemoryProvider {
  return scope.mode === 'benchmark' || scope.mode === 'blind' ? new NoopMemoryProvider() : provider ?? new NoopMemoryProvider();
}
