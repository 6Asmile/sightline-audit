import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ContextPages } from '../agent/budget.ts';

export interface PinnedState {
  system: string;
  documents: readonly string[];
  quotes: Readonly<Record<string, string>>;
  evidence: readonly unknown[];
  plan: readonly unknown[];
  checks?: readonly unknown[];
  repair?:unknown;
  /** Compact task facts, scope, revision, material references and authorizations. */
  task?: unknown;
  /** A separate projection for active turns. Never lift task data into system instructions. */
  live?:unknown;
}
export interface CompactionContext {
  messages: AgentMessage[];
  pinned: PinnedState;
  turn: number;
  emergency?: boolean;
  pages?: ContextPages;
  /** Native Pi transformContext bridge. Never calls session.compact during a running turn. */
  nativeTransform?: (messages: AgentMessage[]) => Promise<AgentMessage[]>;
}
export interface CompactionResult { messages: AgentMessage[]; pinned: PinnedState; compacted: boolean }
export interface ContextCompactor {
  readonly name: string;
  shouldCompact(ctx: CompactionContext): boolean;
  restoreView?(messages: AgentMessage[]): AgentMessage[];
  compact(ctx: CompactionContext): Promise<CompactionResult>;
}
export class NoopCompactor implements ContextCompactor {
  readonly name = 'noop';
  shouldCompact() { return false; }
  async compact(ctx: CompactionContext): Promise<CompactionResult> {
    return { messages: ctx.messages, pinned: ctx.pinned, compacted: false };
  }
}
export class DefaultSlidingCompactor implements ContextCompactor {
  readonly name = 'sliding';
  private lastTurn = 0;
  private thresholdChars: number;
  private interval: number;
  private folded = new WeakMap<AgentMessage,AgentMessage>();
  constructor(thresholdChars = 220000, interval = 8) { this.thresholdChars = thresholdChars; this.interval = interval; }
  // Pi transforms a request view, never the underlying session. Keep folds across turns.
  restoreView(messages: AgentMessage[]) { return messages.map(message=>this.folded.get(message) ?? message); }
  shouldCompact(ctx: CompactionContext) {
    if (ctx.emergency) return true;
    return ctx.turn > 2 && ctx.turn - this.lastTurn >= this.interval &&
      JSON.stringify(ctx.messages).length > this.thresholdChars;
  }
  async compact(ctx: CompactionContext): Promise<CompactionResult> {
    this.lastTurn = ctx.turn;
    let assistants = 0, cut = 0;
    for (let i = ctx.messages.length - 1; i >= 0; i--) {
      if (ctx.messages[i].role === 'assistant' && ++assistants === 3) { cut = i + 1; break; }
    }
    // Keep tool-call/result pairing intact. Only fold old image bytes and verbose tool text.
    const messages = ctx.messages.map((message, index): AgentMessage => {
      const recent = index >= cut;
      if ((recent && (!ctx.emergency || message.role !== 'toolResult' || index === ctx.messages.length-1)) ||
          !('content' in message) || !Array.isArray(message.content) || message.role === 'assistant' || message.role === 'system') return message;
      const content = message.content.map(part => {
        if (part.type === 'image') return ctx.pages?.fold(part) ?? { type: 'text' as const, text: '[Earlier image folded; source page and registered evidence remain in pinned state.]' };
        if (part.type === 'text' && part.text.length > (ctx.emergency ? 640 : 3000) && message.role === 'toolResult')
          return ctx.pages?.fold(part,ctx.emergency ? 160 : 640) ?? { type: 'text' as const, text: part.text.slice(0, 2000) + '\n[Verbose result folded; use the pinned evidence index.]' };
        return part;
      });
      const view = { ...message, content } as AgentMessage;
      this.folded.set(message,view);
      return view;
    });
    return { messages: ctx.nativeTransform ? await ctx.nativeTransform(messages) : messages, pinned: ctx.pinned, compacted: true };
  }
}
type Factory = (options?: Record<string, unknown>) => ContextCompactor;
const factories = new Map<string, Factory>([['noop', () => new NoopCompactor()], ['sliding', () => new DefaultSlidingCompactor()]]);
export function registerCompactor(name: string, factory: Factory) { factories.set(name, factory); }
export function createCompactor(name = 'sliding', options?: Record<string, unknown>) {
  const factory = factories.get(name);
  if (!factory) throw new Error('Unknown context compactor: ' + name);
  return factory(options);
}
export function assertPinnedState(before: PinnedState, after: PinnedState) {
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('compactor_modified_pinned_state');
}
