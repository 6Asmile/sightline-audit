import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import type { auditUnit } from '../audit.ts';
import {fallbackAllowed} from '../react-failure.ts';
import { checkCompletedPrediction } from '../audit-output.ts';
import { fieldNames } from '../chat-materials.ts';
import { AuditError, config } from '../config.ts';
import { isDatabaseConnectionError, pgTransaction } from '../postgres.ts';
import { sha256 } from '../protocol.ts';
import {linkComparisons} from './comparison-links.ts';
import {verifyMeasures} from './draft-review.ts';
import {verifyChecks} from './check-identity.ts';
import {validateClaims} from './evidence-scope.ts';
import type { SavedAuditTask } from '../store.ts';

/** The workbench assigns the turn and issue. Tool call ids and proposed rules never determine this key. */
export type AuditScope = { owner: string; conversation: string; turn: string; issue?: string; remainingIssues?:readonly string[] };
export type AuditDraft = {
  id: string; issue: string; revision: number; committed: boolean;
  saved: SavedAuditTask; result: Awaited<ReturnType<typeof auditUnit>>;
};

export const auditDraftSchema = `
  CREATE TABLE IF NOT EXISTS o2_audit_drafts (
    id uuid PRIMARY KEY, actor text NOT NULL, conversation text NOT NULL, turn_id text NOT NULL,
    issue text NOT NULL, revision integer NOT NULL CHECK (revision > 0),
    saved jsonb NOT NULL, result jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), committed_at timestamptz,
    UNIQUE (actor, conversation, turn_id, issue, revision)
  );
  ALTER TABLE o2_audit_drafts ADD COLUMN IF NOT EXISTS turn_digest text;
  CREATE UNIQUE INDEX IF NOT EXISTS o2_audit_drafts_one_commit_idx
    ON o2_audit_drafts(actor, conversation, turn_id, issue) WHERE committed_at IS NOT NULL;`;

const fields = 'id, issue, revision, saved, result, committed_at IS NOT NULL AS committed';
const byTurn = 'actor=$1 AND conversation=$2 AND turn_id=$3';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function scopeKey({owner, conversation, turn, issue = 'single'}: AuditScope) {
  const key = [owner, conversation, turn, issue];
  if (key.some(value => typeof value !== 'string' || !value.trim() || value.length > 256))
    throw new AuditError('invalid_scope', '缺少审核任务或事项。');
  return key;
}

function checkCancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw new AuditError('cancelled', '审核已取消。');
}

function revisionConflict(): never {
  throw new AuditError('revision_conflict', '审核草稿已变更，请查看最新结果。');
}

export async function readDraft(db: Pool | PoolClient, scope: AuditScope, revision?:number) {
  const {rows} = await db.query<AuditDraft>(`SELECT ${fields} FROM o2_audit_drafts WHERE ${byTurn} AND issue=$4
    AND ($5::integer IS NULL OR revision=$5) ORDER BY revision DESC LIMIT 1`, [...scopeKey(scope),revision??null]);
  return rows.at(0);
}
export const latestDraft=(db:Pool|PoolClient,scope:AuditScope)=>readDraft(db,scope);

export async function latestDrafts(db: Pool, scope: Omit<AuditScope, 'issue'>) {
  const {rows} = await db.query<AuditDraft>(`SELECT DISTINCT ON (issue) ${fields} FROM o2_audit_drafts
    WHERE ${byTurn} ORDER BY issue, revision DESC`, scopeKey(scope).slice(0, 3));
  return rows;
}

// Serialize prepare/revise/commit even before there is a row to lock. Different issues remain independent.
async function lockIssue(db: PoolClient, scope: AuditScope, signal?: AbortSignal) {
  checkCancelled(signal);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(scopeKey(scope))]);
  checkCancelled(signal);
  return latestDraft(db, scope);
}

async function lockActiveTask(db: PoolClient, scope: AuditScope, saved: SavedAuditTask,
  prior?:{prompt:string;turnDigest:string}) {
  const {owner, conversation, turn} = scope;
  const session = await db.query(`SELECT id FROM o2_chat_sessions
    WHERE id=$1 AND owner=$2 AND deleted_at IS NULL AND archived_at IS NULL FOR SHARE`, [conversation, owner]);
  if (!session.rowCount) throw new AuditError('chat_missing', '找不到当前会话。');
  const live = await db.query(`SELECT prompt, files, product_ref, mode FROM o2_chat_turns
    WHERE id=$1 AND session_id=$2 AND state='running' AND mode <> 'dialogue'
    AND replaced_by IS NULL AND deadline>clock_timestamp() FOR UPDATE`, [turn, conversation]);
  if (!live.rowCount || saved.requestHash && sha256(live.rows[0].prompt)!==saved.requestHash) revisionConflict();
  if(prior){
    const row=live.rows[0];
    if(!row.prompt.startsWith(prior.prompt+'\n\n')||sha256(JSON.stringify({...row,prompt:prior.prompt}))!==prior.turnDigest)
      revisionConflict();
  }
  if (saved.material_revision !== undefined) {
    // The same key is held by saveProduct and supplier receipt acceptance, including the first material revision.
    const product = saved.product ?? saved.task.audit_unit_id;
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2))', [JSON.stringify([owner, product])]);
    const {rows} = await db.query(`SELECT coalesce(revision,run_id) AS revision
      FROM o2_product_material_heads WHERE owner=$1 AND product_unit=$2`, [owner, product]);
    if ((rows[0]?.revision ?? null) !== saved.material_revision)
      throw new AuditError('revision_conflict', '商品材料已更新，请用最新材料核对。');
  }
  return sha256(JSON.stringify(live.rows[0]));
}

// Persist a minimal user-facing receipt in the same transaction as the official run.
// A lost tool response or process restart cannot leave an accepted verdict looking unsubmitted.
function recoveryReceipt({id, issue, saved, result: {prediction: p, trace}}: AuditDraft, pending:readonly string[]=[]) {
  const label = p.applicability === 'not_applicable' ? '无需核验' :
    ({pass: '通过', reject: '驳回', ambiguous: '待确认'} as const)[p.label!];
  const reason = p.reason.replace(/\b[a-z][a-z_]+\b/g, word => Object.hasOwn(fieldNames, word) ? fieldNames[word] : word);
  const materials = saved.task.materials.map(({material_id, page_index, role}) => ({material_id, page_index, role}));
  const detail = JSON.stringify({id: p.audit_unit_id, run_id: id, label: p.label, rule: p.rule_id,
    version: p.rule_version, artifact_version: p.artifact_version, applicability: p.applicability,
    reason, materials, artifact_sha256: trace.artifact_sha256,
    evidence: p.evidence.slice(0,8).map(proof => ({...proof, role: materials.find(source =>
      source.material_id === proof.material_id && source.page_index === proof.page_index)?.role}))});
  return {run:id,issue,pending,answer: p.rule_id + ' · ' + label + '\n' + reason, step: {
    kind: 'audit_result', tool: '执行商品审核', ok: true, at: new Date().toISOString(), detail,
  }};
}

/** Verify the immutable execution snapshot. Live permissions, files and active rules are checked at commit. */
export function checkDraftResult(saved: SavedAuditTask, {prediction, trace}: AuditDraft['result']) {
  const {task, artifact} = saved;
  if (prediction.execution_status !== 'completed')
    throw new AuditError(prediction.error_code ?? 'audit_incomplete', prediction.reason);
  if (!uuid.test(trace.trace_id) || prediction.trace_id !== trace.trace_id ||
      (task.audit_unit_id.startsWith('chat-') && task.audit_unit_id !== 'chat-' + trace.trace_id) ||
      !trace.artifact_sha256 || !/^[a-f0-9]{64}$/i.test(trace.artifact_sha256) ||
      [prediction, trace].some(value => value.artifact_version !== artifact || value.audit_unit_id !== task.audit_unit_id ||
        value.rule_id !== task.rule_id || value.rule_version !== task.rule_version))
    throw new AuditError('audit_snapshot_mismatch', '审核结果与原任务或规则版本不一致。');
  checkCompletedPrediction(config({}), task, prediction, saved.visual ?? true);
  verifyMeasures(task,saved.review);
  if (trace.fallback_used) {
    // A previous unsuccessful attempt's evidence index cannot authenticate a different execution.
    const frozen=trace.fallback_trace as Record<string,unknown>|undefined;
    if(!frozen||trace.execution_mode!=='fallback'||!fallbackAllowed(trace.fallback_reason??'')||
       trace.react_error_code!==trace.fallback_reason||frozen.audit_unit_id!==task.audit_unit_id||
       frozen.rule_id!==task.rule_id||frozen.rule_version!==task.rule_version||
       frozen.artifact_version!==artifact||frozen.artifact_sha256!==trace.artifact_sha256)
      throw new AuditError('audit_snapshot_mismatch','请核对本次执行记录与规则来源。');
    return;
  }
  verifyChecks(task,trace.checks,trace.evidence_index,prediction.label==='pass'&&prediction.applicability==='applicable',
    trace.findings?.check_withdrawals,trace.findings?.evidence);
  const confirmed = new Map(trace.grounding.map(item => [item.source_id, item.supported]));
  if(trace.findings) {
    const cited=trace.findings.evidence.map(ref=>trace.evidence_index.find(e=>e.id===ref.source_id));
    if(cited.length!==prediction.evidence.length||cited.some((s,i)=>{
      const e=prediction.evidence[i];
      return !s||s.material_id!==e.material_id||s.page_index!==e.page_index||s.fact!==e.fact||
        !isDeepStrictEqual(s.bbox,e.bbox)||(s.kind==='vision'&&!confirmed.get(s.id));
    })) throw new AuditError('evidence_invalid','证据位置已变更，请重新核对。');
    validateClaims(task,cited.filter(s=>s!==undefined),trace.findings.claims??[]);
    if(trace.findings.comparisons?.length){
      const linked=linkComparisons(trace.checks,trace.findings.evidence,trace.findings.comparisons);
      if(!isDeepStrictEqual(linked,trace.findings.comparisons))
        throw new AuditError('comparison_invalid','比对依据与实际核验记录不一致。');
    }
  }
  for (const fact of prediction.evidence) {
    const verified = trace.evidence_index.some(source => source.material_id === fact.material_id &&
      source.page_index === fact.page_index && source.fact === fact.fact && isDeepStrictEqual(source.bbox, fact.bbox) &&
      (source.kind === 'ocr' || (source.kind === 'vision' && confirmed.get(source.id))));
    if (!verified || !fact.rule_quote)
      throw new AuditError('evidence_invalid', '请核对证据来源、原图和对应条款。');
  }
}

export async function saveDraft(pool: Pool, scope: AuditScope, saved: SavedAuditTask, result: AuditDraft['result'],
  expected?: string, signal?: AbortSignal) {
  checkDraftResult(saved, result);
  const id = result.trace.trace_id;
  const snapshot = JSON.stringify(saved), execution = JSON.stringify(result);
  return pgTransaction(pool, async db => {
    const previous = await lockIssue(db, scope, signal);
    if (previous?.id === id && isDeepStrictEqual(previous.saved, JSON.parse(snapshot)) &&
        isDeepStrictEqual(previous.result, JSON.parse(execution))) return previous;
    if (previous?.committed || previous?.id !== expected) revisionConflict();
    const turnDigest = await lockActiveTask(db, scope, saved);
    const {rows} = await db.query<AuditDraft>(`INSERT INTO o2_audit_drafts
      (actor, conversation, turn_id, issue, revision, id, saved, result, turn_digest)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING ${fields}`,
    [...scopeKey(scope), (previous?.revision ?? 0) + 1, id, snapshot, execution, turnDigest]);
    checkCancelled(signal);
    return rows[0] ?? revisionConflict();
  });
}

/** Bind an unchanged result to one acknowledged text supplement. The same
 * issue lock serializes revision, revalidation and submission. Neither the
 * original task, model trace nor any evidence can be replaced here. */
export async function rebindDraft(pool:Pool,scope:AuditScope,original:AuditDraft,priorPrompt:string,
  patch:Pick<SavedAuditTask,'requestHash'|'contextDigest'|'review'|'retained'>,
  validate:(draft:AuditDraft)=>Promise<void>,signal?:AbortSignal) {
  return pgTransaction(pool,async db=>{
    const draft=await lockIssue(db,scope,signal);
    if(!draft||draft.committed||!isDeepStrictEqual(draft,original)||
       draft.saved.requestHash!==sha256(priorPrompt)||!patch.requestHash||!patch.contextDigest||
       !patch.review?.dependencies||!patch.retained?.length) return revisionConflict();
    const {rows}=await db.query('SELECT turn_digest FROM o2_audit_drafts WHERE id=$1 FOR UPDATE',[draft.id]);
    const prior=rows[0]?.turn_digest;
    if(!prior) return revisionConflict();
    const saved={...draft.saved,requestHash:patch.requestHash,contextDigest:patch.contextDigest,
      review:patch.review,retained:patch.retained};
    checkDraftResult(saved,draft.result);
    const digest=await lockActiveTask(db,scope,saved,{prompt:priorPrompt,turnDigest:prior});
    await validate(draft);
    checkCancelled(signal);
    const updated=await db.query<AuditDraft>(
      'UPDATE o2_audit_drafts SET saved=$1::jsonb,turn_digest=$2 WHERE id=$3 AND turn_digest=$4 AND committed_at IS NULL RETURNING '+fields,
      [JSON.stringify(saved),digest,draft.id,prior]);
    checkCancelled(signal);
    return updated.rows[0]??revisionConflict();
  });
}

export async function commitDraft(pool: Pool, scope: AuditScope, id: string, validate: (draft: AuditDraft) => Promise<void>,
  signal?: AbortSignal) {
  let submitted=false;
  return pgTransaction(pool, async db => {
    const draft = await lockIssue(db, scope, signal);
    if (!draft || draft.id !== id) revisionConflict();
    if (draft.committed) return id;
    const {saved, result} = draft;
    checkDraftResult(saved, result);
    const turnDigest = await lockActiveTask(db, scope, saved);
    if (saved.retry_of) {
      if (!uuid.test(saved.retry_of)) revisionConflict();
      const parent = await db.query(`SELECT run_id FROM audit_runs
        WHERE run_id=$1 AND actor=$2 AND archived_at IS NULL FOR SHARE`, [saved.retry_of, scope.owner]);
      if (!parent.rowCount) throw new AuditError('run_missing', '找不到原审核记录。');
    }
    await validate(structuredClone(draft));
    checkCancelled(signal);
    const {task} = saved;
    await db.query(`INSERT INTO audit_runs
      (run_id, audit_unit_id, rule_id, rule_version, state, actor, chat_task, prediction, trace, finished_at)
      VALUES ($1,$2,$3,$4,'completed',$5,$6,$7,$8,now())`,
    [id, task.audit_unit_id, task.rule_id, task.rule_version, scope.owner, saved, result.prediction, result.trace]);
    const updated = await db.query(`UPDATE o2_audit_drafts SET committed_at=now()
      WHERE ${byTurn} AND issue=$4 AND id=$5 AND committed_at IS NULL AND turn_digest=$6`,
    [...scopeKey(scope), id, turnDigest]);
    if (updated.rowCount !== 1) revisionConflict();
    const receipt = await db.query(`UPDATE o2_chat_turns SET audit_receipts=audit_receipts || $3::jsonb
      WHERE id=$1 AND session_id=$2 AND state='running' AND deadline>clock_timestamp()`,
    [scope.turn, scope.conversation, JSON.stringify([recoveryReceipt(draft,scope.remainingIssues)])]);
    if (receipt.rowCount !== 1) revisionConflict();
    checkCancelled(signal);
    submitted=true;
    return id;
  }).catch(async (error:unknown)=>{
    if(!submitted||!isDatabaseConnectionError(error)) throw error;
    // The connection can disappear after PostgreSQL commits. Never repeat
    // the write. Prove all three records correspond on a fresh connection.
    const check=await pool.query(`SELECT 1 FROM o2_audit_drafts d
      JOIN audit_runs r ON r.run_id=d.id AND r.actor=d.actor AND r.state='completed'
      JOIN o2_chat_turns t ON t.id=d.turn_id::uuid AND t.session_id=d.conversation::uuid
      JOIN o2_chat_sessions s ON s.id=t.session_id AND s.owner=d.actor
      WHERE d.actor=$1 AND d.conversation=$2 AND d.turn_id=$3 AND d.issue=$4 AND d.id=$5
        AND d.committed_at IS NOT NULL AND d.saved=r.chat_task
        AND (d.result->'prediction')=r.prediction AND (d.result->'trace')=r.trace
        AND 1=(SELECT count(*) FROM jsonb_array_elements(t.audit_receipts) e
          WHERE e->>'run'=d.id::text AND e->>'issue'=d.issue)`,[...scopeKey(scope),id]);
    if(check.rowCount!==1) throw error;
    return id;
  });
}
