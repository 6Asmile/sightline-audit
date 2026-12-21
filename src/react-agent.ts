import {checkUse} from './agent/comparison-links.ts';
import { AuditError } from './config.ts';
import { createCompactor, type ContextCompactor } from './context/compactor.ts';
import { createMemoryProvider, isolatedMemory, type MemoryProvider, type MemoryScope } from './memory/provider.ts';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import { REACT_AUDITOR_SYSTEM, budgetReminder } from './prompts/react-auditor.ts';
import { sha256 } from './protocol.ts';
import { createReactTools, type ReactToolDependencies, type ReactToolState } from './react-tools.ts';
import type { ToolRegistry } from './react-tool-registry.ts';
import { runAgent } from './runtime.ts';
import {specialistWindow} from './agent/budget-policy.ts';
import {specialistView} from './agent/audit-handoff.ts';
export interface ReactDependencies {
  handoff?: ReactToolDependencies['handoff'];
  refresh?:ReactToolDependencies['refresh'];
  materialCache?: ReactToolDependencies['materialCache'];
  toolRegistry?: ToolRegistry; contextCompactor?: ContextCompactor; memoryProvider?: MemoryProvider;
  memoryScope?: MemoryScope; sessionManager?: SessionManager; runner?: typeof runAgent;
}
export async function runReactAuditAgent(deps: ReactToolDependencies & ReactDependencies & { signal?: AbortSignal; onState?: (state: ReactToolState) => void }) {
  const { registry, state, repair, pendingRanges, rangeRepairs, progress } = createReactTools(deps, deps.toolRegistry);
  deps.onState?.(state);
  const { general, supplement, rule } = deps.policy;
  const assignment=deps.handoff&&specialistView(deps.handoff);
  const documents = [general, supplement, rule.rule_text];
  const system = [REACT_AUDITOR_SYSTEM, '【总则】\n' + general, '【补充说明】\n' + supplement].join('\n\n');
  const promptCacheKey = 'audit-prefix-' + sha256(system).slice(0, 16);
  const scope = deps.memoryScope ?? { mode: 'benchmark' as const, rule_id: deps.task.rule_id, rule_version: deps.task.rule_version, tenant: 'evaluation' };
  const memory = isolatedMemory(scope, deps.memoryProvider ?? (scope.mode === 'benchmark' || scope.mode === 'blind' ? undefined : createMemoryProvider(deps.cfg.memoryProvider)));
  try {
  const result = await (deps.runner ?? runAgent)(deps.cfg, {
    role: 'vision', reasoningMode: 'default', subagent: 'audit_react', maxTurns: 50, perRequestTimeoutMs: 90000, sessionTimeoutMs: 360000,
    system, promptCacheKey,
    prompt: JSON.stringify({ rule_text: rule.rule_text, task: deps.task, assignment,
      quotes: state.evidence.context().quotes, focus_quotes: deps.policy.clarifications?.map(item => item.quote) ?? [],
      ...(deps.frozenPlan && { frozen_applicability: deps.frozenPlan.applicability, frozen_carrier_limit: deps.frozenPlan.structured_checks?.carrier }) }),
    toolRegistry: registry, terminalTool: { required:true, finalTurns:2, name: 'submit_verdict', accepted: () => Boolean(state.verdict),
      afterTurn:budget=>progress.afterTurn(budget) },
    contextCompactor: deps.contextCompactor ?? createCompactor(deps.cfg.contextCompactor),
    pinned: () => ({ system, documents, task:assignment,
      quotes: state.evidence.context().quotes, evidence: state.evidence.index(), plan: state.plan, checks: state.checks.map(({binding,...row})=>({...row,...binding?.replaces&&{replaces:binding.replaces},
        ...(row.active&&{allowed_uses:checkUse(row).allowed_uses})})),
      ...((repair.snapshot||pendingRanges.size||progress.snapshot)&&{repair:{...repair.snapshot,
        ...(progress.snapshot&&{recovery:progress.snapshot}),
        ...(pendingRanges.size&&{unresolved_ranges:rangeRepairs.snapshot})}}) }),
    memoryProvider: memory, memoryScope: scope,
    memoryEpisode: () => ({ audit_unit_id: deps.task.audit_unit_id, summary: state.verdict?.reason ?? '', outcome: state.verdict?.label ?? 'error', tools_used: registry.calls.map(call => call.name) }),
    sessionManager: deps.sessionManager, onTurnBeforeModel: (turn,budget)=>{
      // Before the selection is final this is advice only. Actual review
      // capacity is checked against the exact page groups after cache lookup.
      const checked=new Map(state.grounding.map(g=>[g.source_id,g.supported]));
      const pages=new Set(state.evidence.index().filter(s=>s.kind==='vision'&&!checked.get(s.id))
        .map(s=>JSON.stringify([s.material_id,s.page_index])));
      return [budgetReminder(turn),specialistWindow(budget,pages.size)].filter(Boolean).join(' ')||undefined;
    }, signal: deps.signal, onEvent: deps.onEvent,
  });
  if (!state.verdict) throw new AuditError('agent_submission_missing', 'Agent 未通过提交校验');
  return { ...result, verdict: state.verdict, state, registry };
  } finally { if (!deps.memoryProvider) await memory.close(); }
}
