import { randomUUID } from 'node:crypto';
import type { ImageContent } from '@earendil-works/pi-ai';
import { AuditError, type Config } from './config.ts';
import { loadArtifacts } from './artifacts.ts';
import type { ArtifactRef, LoadedCapability } from './react-capabilities.ts';
import { readImage } from './audit-material.ts';
import { auditModels, type recognizeImage } from './models.ts';
import { runReactAuditAgent, type ReactDependencies } from './react-agent.ts';
import type { ReactToolState } from './react-tools.ts';
import { fallbackAllowed } from './react-failure.ts';
import { REACT_AUDITOR_SYSTEM } from './prompts/react-auditor.ts';
import type { Material, Prediction, Task } from './protocol.ts';
import type { RunEvent } from './runtime.ts';
import { modelCost } from './costs.ts';
export { readImage, renderMaterial, mapConcurrent } from './audit-material.ts';
export { parseModelJson } from './audit-output.ts';
export const auditSystem = REACT_AUDITOR_SYSTEM;
export async function auditUnit(cfg: Config, task: Task, visualRequired: boolean, inputRoot: string,
  artifacts: ReturnType<typeof loadArtifacts>, signal?: AbortSignal,
  tracking?: { traceId?: string; onEvent?: (event: RunEvent) => void; image?: (material: Material) => Promise<ImageContent>;
    ocr?: Map<number, ReturnType<typeof recognizeImage>>; react?: ReactDependencies; fallback?: boolean }) {
  const traceId = tracking?.traceId ?? randomUUID(), started = performance.now();
  const events: RunEvent[] = [];
  const report = (event: RunEvent) => { events.push(event); tracking?.onEvent?.(event); };
  let artifactVersion = 'unresolved', artifactSha: string | undefined, modelId: string | undefined, sessionId: string | undefined;
  let state: ReactToolState | undefined;
  let prediction: Prediction;
  let fallback_used = false, fallback_reason: string | undefined;
  let fallbackTrace: unknown;
  let turns = 0;
  let sop: ArtifactRef | undefined;
  let dependencies: LoadedCapability[] = [];
  const base = () => {
    const costs = events.filter(event => event.type === 'model_end' || event.type === 'tool_end' && event.tool === 'ocr_material' && event.usage)
      .map(event => modelCost(event.model_id, event.usage, cfg.costRates));
    return { audit_unit_id: task.audit_unit_id, rule_id: task.rule_id, rule_version: task.rule_version, trace_id: traceId, artifact_version: artifactVersion,
      latency_ms: performance.now() - started, cost_units: costs.length && costs.every(Boolean) ? costs.reduce((sum, item) => sum + item!.units, 0) : null };
  };
  try {
    if (signal?.aborted) throw new AuditError('cancelled', '审核已取消');
    const artifact = artifacts.resolve(task.rule_id, task.rule_version);
    artifactVersion = artifact.entry.artifact_version; artifactSha = artifact.entry.sha256;
    sop = artifact.plan ? artifact.policy.plan : undefined;
    dependencies = artifact.dependencies;
    const modelCfg = auditModels(cfg, artifact.policy.models);
    modelId = modelCfg.model.vision;
    try {
      const result = await runReactAuditAgent({ cfg: modelCfg, task, policy: artifact.policy, artifactHash:artifactSha, frozenPlan: artifact.plan, dependencies, visualRequired, base,
        image: material => tracking?.image ? tracking.image(material) : readImage(inputRoot, material),
        signal, onEvent: report, onState: value => { state = value; }, ...tracking?.react });
      prediction = { ...result.verdict, ...base(), execution_status: 'completed' };
      modelId = result.modelId; sessionId = result.sessionId; turns = result.turns;
    } catch (error) {
      const code = error instanceof AuditError ? error.code : 'unexpected_runtime_error';
      const enabled = tracking?.fallback ?? process.env.AUDIT_REACT_FALLBACK !== '0';
      if (!enabled || signal?.aborted || !fallbackAllowed(code)) throw error;
      fallback_used = true; fallback_reason = code;
      report({ type: 'fallback_triggered', time: new Date().toISOString(), code });
      const { runAuditFallback } = await import('./audit-fallback.ts');
      const result = await runAuditFallback(cfg, task, visualRequired, inputRoot, artifact, signal, report, tracking);
      prediction = { ...result.prediction, ...base() }; fallbackTrace = result.trace;
    }
  } catch (error) {
    const failure = error instanceof AuditError ? error : new AuditError('audit_runtime_error', error instanceof Error ? error.message : '审核执行失败');
    prediction = { ...base(), execution_status: 'error', label: null, applicability: null, evidence: [], reason_code: 'execution_error', reason: failure.message, error_code: failure.code };
  }
  turns ||= events.filter(event => event.type === 'model_start' && event.subagent === 'audit_react').length;
  return { prediction, trace: { trace_id: traceId, audit_unit_id: task.audit_unit_id, rule_id: task.rule_id, rule_version: task.rule_version,
    artifact_version: artifactVersion, artifact_sha256: artifactSha, executor: 'pi-agent-2', execution_mode: fallback_used ? 'fallback' : 'react',
    fallback_used, fallback_reason, react_error_code: fallback_reason, react_turns_used: Math.min(50, turns), model_id: modelId, session_id: sessionId,
    ...(sop && { artifact_sop: sop, artifact_dependencies: dependencies }),
    events, ...(fallbackTrace ? { fallback_trace: fallbackTrace } : {}),
    ...(!fallback_used&&state?.findings&&{findings:state.findings}),
    audit_plan: state?.plan ?? [], evidence_index: state?.evidence.index() ?? [], checks: state?.checks ?? [], grounding: state?.grounding ?? [],
    verified_checks: state?.checks.filter(check => check.active && check.result.ok).map(check => check.name) ?? [],
    check_results: state?.checks.map(check => ({ tool: check.name, check_id: check.id, quote_id: check.quote_id, active: check.active,
      label: check.result.passed === null ? 'ambiguous' : check.result.passed ? 'pass' : 'reject' })) ?? [] } };
}
