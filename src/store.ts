import { randomUUID } from 'node:crypto';
import { workerHost, exitedWorkers } from './worker-owner.ts';
import { Pool, type PoolClient, type PoolConfig, type QueryConfig, type QueryResult } from 'pg';
import { AuditError } from './config.ts';
import type { Prediction, Task } from './protocol.ts';
import type { auditUnit } from './audit.ts';
import type { BuildExecutor, Rule } from './artifacts.ts';
import type { Capability } from './rule-plan.ts';
import { pageWindow, type PageRequest } from './pagination.ts';
import { pgTransaction, poolOptions } from './postgres.ts';
import { auditDraftSchema, commitDraft, rebindDraft, readDraft, latestDrafts, saveDraft, type AuditDraft, type AuditScope } from './agent/audit-draft.ts';

type RuleSource = { version: string; artifact: string };
export type ReceiptReview = { id: string; revision: number; product: string; base: string | null };
export type SavedAuditTask = {
  retained?:{from:string;to:string;parent_graph:string;parent_context:string;message:string;messages?:string[];reason:string}[];
  task: Task; artifact: string; receipt?: ReceiptReview; product?: string;
  visual?: boolean; material_revision?: string|null; retry_of?: string; contextDigest?: string; requestHash?: string; review?: import('./agent/draft-review.ts').DraftReview };
export type RuleDraft = { title: string; rule_code: string; body: string; status: 'draft' | 'review'; executor?:'pi-agent-1'|'pi-agent-2'|'pi-visual-18'|null };
export type ManualReviewDecision = 'pass' | 'reject' | 'ambiguous' | 'return_for_supplement';
export type AuditRunReview = {
  id: string; run_id: string; reviewer: string; reviewer_name: string;
  decision: ManualReviewDecision; note: string; supplier_case_id: string | null; created_at: Date;
};
const competitionRows = `FROM competition_rules r
  LEFT JOIN LATERAL (SELECT id, state, attempt, result, error_code, error_message, retry_of, resumed FROM competition_builds
    WHERE workspace=r.workspace AND rule_id=r.rule_id AND archived_at IS NULL AND input->'rule'=r.source
    ORDER BY created_at DESC, id DESC LIMIT 1) b ON true
  WHERE r.workspace=$1 AND r.archived_at IS NULL`;

export type BuildJob = { id: string; rule_id: string; input: { rule: Rule; general: string; supplement: string; vision: string; ocr: string; ocrTask: string;
  executor?: BuildExecutor; capability_versions?: Partial<Record<Capability,string>> } };

export async function databaseStatus(pool?: Pool, settings?: PoolConfig) {
  const connection = pool ?? new Pool({ ...settings, connectionTimeoutMillis: 1800, max: 1 });
  try {
    const query = {text: "SELECT current_setting('server_version') AS version", query_timeout: 1800} satisfies QueryConfig & {query_timeout: number};
    const { rows } = await connection.query<{version:string}>(query);
    return { reachable: true, version: rows[0].version as string };
  } catch {
    return { reachable: false };
  } finally {
    if (!pool) await connection.end();
  }
}

export class PgRuns {
  private pool: Pool;
  private ready?: Promise<unknown>;
  private readonly onIdleError?: () => void;
  private retiring = new Set<Promise<void>>();
  private health?: { expires: number; result: ReturnType<typeof databaseStatus> };

  constructor(onIdleError?: () => void, settings?: PoolConfig) {
    this.onIdleError=onIdleError;
    this.pool=new Pool(poolOptions('AUDIT_PG_RUNS_POOL_SIZE', 12, settings));
    this.observe(this.pool);
  }
  private observe(pool:Pool) {
    pool.on('error',()=>{ if(this.pool===pool) { this.ready=undefined;this.invalidateStatus();this.onIdleError?.(); } });
  }
  async prepareDatabase(settings:PoolConfig) {
    const next=new PgRuns(undefined,settings);
    try {await next.ensureTable(); return next;}
    catch(error){await next.close();throw error;}
  }
  reconfigure(next:PgRuns) {
    const old=this.pool;
    this.pool=next.pool;
    this.ready=next.ready;
    this.invalidateStatus();
    this.observe(this.pool);
    const closing=old.end().catch(()=>{}).finally(()=>this.retiring.delete(closing));
    this.retiring.add(closing);
  }

  invalidateStatus() { this.health = undefined; }

  status(fresh = false) {
    if (!fresh && this.health && this.health.expires > Date.now()) return this.health.result;
    const check = { expires: Infinity, result: databaseStatus(this.pool) };
    this.health = check;
    void check.result.then(() => { check.expires = Date.now() + 1500; });
    return check.result;
  }
  async close() { await Promise.all([this.pool.end(),...this.retiring]); }

  private async ensureTable() {
    const pool = this.pool;
    this.ready ??= pool.query(`CREATE TABLE IF NOT EXISTS audit_runs (
      run_id uuid PRIMARY KEY,
      audit_unit_id text NOT NULL,
      rule_id text NOT NULL,
      rule_version text NOT NULL,
      state text NOT NULL CHECK (state IN ('running', 'completed', 'error')),
      prediction jsonb,
      trace jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz
    );
    ALTER TABLE audit_runs ADD COLUMN IF NOT EXISTS worker_host text, ADD COLUMN IF NOT EXISTS worker_pid integer;
    ALTER TABLE audit_runs ADD COLUMN IF NOT EXISTS deadline timestamptz;
    CREATE INDEX IF NOT EXISTS audit_runs_running_deadline_idx ON audit_runs (deadline) WHERE state='running';
    ALTER TABLE audit_runs ADD COLUMN IF NOT EXISTS actor text;
    ALTER TABLE audit_runs ADD COLUMN IF NOT EXISTS chat_task jsonb;
    CREATE TABLE IF NOT EXISTS o2_product_material_heads (
      owner text NOT NULL, product_unit text NOT NULL, run_id uuid NOT NULL REFERENCES audit_runs(run_id),
      accepted_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(owner, product_unit)
    );
    ALTER TABLE o2_product_material_heads ALTER COLUMN run_id DROP NOT NULL;
    ALTER TABLE o2_product_material_heads ADD COLUMN IF NOT EXISTS revision uuid, ADD COLUMN IF NOT EXISTS task jsonb;
    CREATE INDEX IF NOT EXISTS audit_runs_created_idx ON audit_runs (created_at DESC);
    CREATE INDEX IF NOT EXISTS audit_runs_actor_created_idx ON audit_runs (actor, created_at DESC);
    ALTER TABLE audit_runs ADD COLUMN IF NOT EXISTS test_run boolean NOT NULL DEFAULT false;
    ALTER TABLE audit_runs ADD COLUMN IF NOT EXISTS archived_at timestamptz;
    ${auditDraftSchema}
    CREATE TABLE IF NOT EXISTS telemetry_events (
      id uuid PRIMARY KEY,event_time timestamptz NOT NULL,trace_id text,event jsonb NOT NULL,workspace text NOT NULL DEFAULT ''
    );
    ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS workspace text NOT NULL DEFAULT '';
    CREATE INDEX IF NOT EXISTS telemetry_events_workspace_time_idx ON telemetry_events(workspace,event_time DESC);
    CREATE INDEX IF NOT EXISTS telemetry_events_trace_idx ON telemetry_events(trace_id,event_time) WHERE trace_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS audit_approvals (
      id uuid PRIMARY KEY, actor text NOT NULL, unit text NOT NULL,
      decision text NOT NULL CHECK (decision IN ('allowed', 'skipped')),
      materials jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS audit_approvals_unit_idx ON audit_approvals (actor, unit, created_at DESC);
    CREATE TABLE IF NOT EXISTS audit_run_reviews (
      id uuid PRIMARY KEY, run_id uuid NOT NULL REFERENCES audit_runs(run_id) ON DELETE CASCADE,
      reviewer text NOT NULL, reviewer_name text NOT NULL,
      decision text NOT NULL CHECK (decision IN ('pass', 'reject', 'ambiguous', 'return_for_supplement')),
      note text NOT NULL, supplier_case_id uuid, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS audit_run_reviews_run_idx ON audit_run_reviews (run_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS employee_audit_products (
      id uuid PRIMARY KEY, actor text NOT NULL, import_key text NOT NULL, source jsonb NOT NULL, task jsonb,
      UNIQUE(actor,import_key)
    );
    CREATE TABLE IF NOT EXISTS audit_batches (
      id uuid PRIMARY KEY, workspace text NOT NULL, actor text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE audit_batches ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
    -- Set the default only after adding the nullable column. Older rows keep
    -- their timestamps and order instead of receiving an arbitrary backfill.
    ALTER TABLE audit_batches ADD COLUMN IF NOT EXISTS creation_seq bigint;
    CREATE SEQUENCE IF NOT EXISTS audit_batches_creation_seq OWNED BY audit_batches.creation_seq;
    ALTER TABLE audit_batches ALTER COLUMN creation_seq SET DEFAULT nextval('audit_batches_creation_seq');
    CREATE TABLE IF NOT EXISTS audit_batch_items (
      batch_id uuid NOT NULL REFERENCES audit_batches(id), ordinal integer NOT NULL, task jsonb NOT NULL,
      visual boolean NOT NULL, artifact text NOT NULL, run_id uuid NOT NULL UNIQUE,
      state text NOT NULL DEFAULT 'queued', prediction jsonb, PRIMARY KEY(batch_id,ordinal)
    );
    ALTER TABLE audit_batch_items ADD COLUMN IF NOT EXISTS attempt_id uuid;
    ALTER TABLE audit_batch_items ADD COLUMN IF NOT EXISTS progress jsonb NOT NULL DEFAULT '[]';
    CREATE INDEX IF NOT EXISTS audit_batch_queue_idx ON audit_batch_items(state,batch_id,ordinal);
    CREATE TABLE IF NOT EXISTS employee_workspace (
      actor text PRIMARY KEY, state jsonb NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS rule_feedback (
      id uuid PRIMARY KEY, actor text NOT NULL, author text NOT NULL,
      rule_id text NOT NULL, rule_version text NOT NULL, artifact_version text NOT NULL,
      title text NOT NULL, note text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE rule_feedback ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'pending';
    ALTER TABLE rule_feedback ADD COLUMN IF NOT EXISTS draft_id uuid;
    ALTER TABLE rule_feedback ADD COLUMN IF NOT EXISTS resolution text;
    ALTER TABLE rule_feedback ADD COLUMN IF NOT EXISTS handled_at timestamptz;
    ALTER TABLE rule_feedback ADD COLUMN IF NOT EXISTS audit_feedback jsonb;
    CREATE INDEX IF NOT EXISTS rule_feedback_status_idx ON rule_feedback (status, created_at DESC);
    CREATE TABLE IF NOT EXISTS rule_drafts (
      id uuid PRIMARY KEY,
      rule_code text NOT NULL,
      title text NOT NULL,
      body text NOT NULL,
      status text NOT NULL CHECK (status IN ('draft', 'review')),
      revision integer NOT NULL DEFAULT 1,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      archived_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS rule_drafts_active_idx ON rule_drafts (updated_at DESC) WHERE archived_at IS NULL;
    ALTER TABLE rule_drafts ADD COLUMN IF NOT EXISTS source jsonb;
    ALTER TABLE rule_drafts ADD COLUMN IF NOT EXISTS employee_owner text;
    ALTER TABLE rule_drafts ADD COLUMN IF NOT EXISTS executor text;
    CREATE INDEX IF NOT EXISTS rule_drafts_owner_updated_idx ON rule_drafts (employee_owner, updated_at DESC);
    CREATE TABLE IF NOT EXISTS rule_draft_revisions (
      draft_id uuid NOT NULL REFERENCES rule_drafts(id),
      revision integer NOT NULL,
      snapshot jsonb NOT NULL,
      PRIMARY KEY (draft_id, revision)
    );
    CREATE TABLE IF NOT EXISTS competition_rules (
      workspace text NOT NULL, rule_id text NOT NULL, source jsonb NOT NULL,
      PRIMARY KEY (workspace, rule_id)
    );
    ALTER TABLE competition_rules ADD COLUMN IF NOT EXISTS archived_at timestamptz;
    CREATE TABLE IF NOT EXISTS competition_builds (
      id uuid PRIMARY KEY, workspace text NOT NULL, rule_id text NOT NULL, signature text NOT NULL, input jsonb NOT NULL,
      state text NOT NULL CHECK (state IN ('queued', 'running', 'built', 'error')),
      attempt integer NOT NULL DEFAULT 0, result jsonb, error_code text, error_message text,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE competition_builds DROP CONSTRAINT IF EXISTS competition_builds_workspace_rule_id_signature_key;
    ALTER TABLE competition_builds ADD COLUMN IF NOT EXISTS retry_of uuid;
    ALTER TABLE competition_builds ADD COLUMN IF NOT EXISTS resumed boolean NOT NULL DEFAULT false;
    ALTER TABLE competition_builds ADD COLUMN IF NOT EXISTS archived_at timestamptz;
    CREATE UNIQUE INDEX IF NOT EXISTS competition_builds_live_idx ON competition_builds(workspace,rule_id,signature) WHERE state<>'error' AND archived_at IS NULL;
    DROP INDEX IF EXISTS competition_builds_effective_idx;
    CREATE INDEX IF NOT EXISTS competition_builds_latest_idx ON competition_builds(workspace, rule_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS competition_imports (
      id uuid PRIMARY KEY, workspace text NOT NULL, report jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS competition_imports_latest_idx ON competition_imports(workspace,created_at DESC);
    CREATE TABLE IF NOT EXISTS competition_releases (
      workspace text PRIMARY KEY, revision integer NOT NULL DEFAULT 1, state jsonb NOT NULL
    )`).catch(() => {
      if (this.pool === pool) this.ready = undefined;
      throw new AuditError('postgres_unavailable', '审单记录暂时无法读取，请检查数据库连接。');
    });
    await this.ready;
  }

  async auditDraft(scope: AuditScope,revision?:number) {
    await this.ensureTable();
    return readDraft(this.pool, scope,revision);
  }

  async auditDrafts(owner: string, conversation: string, turn: string) {
    await this.ensureTable();
    return latestDrafts(this.pool, {owner, conversation, turn});
  }

  async saveAuditDraft(scope: AuditScope, saved: SavedAuditTask, result: AuditDraft['result'], expected?: string, signal?: AbortSignal) {
    await this.ensureTable();
    return saveDraft(this.pool, scope, saved, result, expected, signal);
  }

  async rebindAuditDraft(scope:AuditScope,original:AuditDraft,priorPrompt:string,
    patch:Pick<SavedAuditTask,'requestHash'|'contextDigest'|'review'|'retained'>,
    validate:(draft:AuditDraft)=>Promise<void>,signal?:AbortSignal) {
    await this.ensureTable();
    return rebindDraft(this.pool,scope,original,priorPrompt,patch,validate,signal);
  }

  async commitAuditDraft(scope: AuditScope, id: string, validate: (draft: AuditDraft) => Promise<void>, signal?: AbortSignal) {
    await this.ensureTable();
    return commitDraft(this.pool, scope, id, validate, signal);
  }

  async chatTask(unit: string, actor: string) {
    if (!/^chat-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(unit)) return undefined;
    await this.ensureTable();
    const { rows } = await this.pool.query<{ chat_task: SavedAuditTask }>(
      'SELECT chat_task FROM audit_runs WHERE run_id=$1 AND actor=$2 AND audit_unit_id=$3', [unit.slice(5), actor, unit]);
    return rows[0]?.chat_task;
  }

  async writeTelemetry(workspace:string,events: {id:string;time:string;trace_id?:string}[]) {
    if (!events.length) return;
    await this.ensureTable();
    await this.pool.query(`INSERT INTO telemetry_events(id,event_time,trace_id,event,workspace)
      SELECT (item->>'id')::uuid,(item->>'time')::timestamptz,item->>'trace_id',item,$2
      FROM jsonb_array_elements($1::jsonb) AS item ON CONFLICT(id) DO NOTHING`,[JSON.stringify(events),workspace]);
  }

  async readTelemetry(workspace:string,since?:number,trace?:string,limit=5000) {
    await this.ensureTable();
    const {rows}=await this.pool.query(`SELECT event FROM telemetry_events
      WHERE workspace=$3 AND ($1::timestamptz IS NULL OR event_time >= $1) AND ($2::text IS NULL OR trace_id=$2)
      ORDER BY event_time DESC,id DESC LIMIT $4`,[since===undefined?null:new Date(since),trace??null,workspace,
      trace ? null : Math.max(0,Math.min(5000,limit))]);
    return rows.reverse().map(row=>row.event);
  }

  async *metricEvents(workspace: string, since: number, actions: string[]) {
    await this.ensureTable();
    const pool = this.pool;
    const until = new Date();
    let time: string | null = null, id: string | null = null;
    do {
      const result: QueryResult<{event:unknown;time:string;id:string}> = await pool.query(`SELECT event,event_time::text AS time,id
        FROM telemetry_events WHERE workspace=$1 AND event_time BETWEEN $2 AND $6 AND event->>'action'=ANY($3::text[])
          AND ($4::timestamptz IS NULL OR (event_time,id)>($4::timestamptz,$5::uuid))
        ORDER BY event_time,id LIMIT 1000`,[workspace,new Date(since),actions,time,id,until]);
      for (const row of result.rows) yield row.event;
      if (result.rows.length < 1000) return;
      ({time,id} = result.rows[result.rows.length - 1]);
    } while (true);
  }

  async pruneTelemetry(workspace: string) {
    await this.ensureTable();
    await this.pool.query(`DELETE FROM telemetry_events WHERE id IN (
      SELECT id FROM telemetry_events WHERE workspace=$1 AND event_time<now()-interval '30 days'
      ORDER BY event_time LIMIT 5000 FOR UPDATE SKIP LOCKED)`,[workspace]);
  }

  async productMaterials(owner: string, product: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query<{revision: string; task: Task}>(
      `SELECT coalesce(h.revision,h.run_id) AS revision,
        coalesce(h.task,r.chat_task->'task') || jsonb_build_object('audit_unit_id',h.product_unit) AS task
      FROM o2_product_material_heads h LEFT JOIN audit_runs r USING(run_id) WHERE h.owner=$1 AND h.product_unit=$2`,
      [owner,product]);
    return rows[0];
  }

  async latestProductRuns(owner: string, units: string[]) {
    await this.reconcileRuns();
    const { rows } = await this.pool.query(`WITH product_runs AS (
      SELECT coalesce(r.chat_task->>'product',r.audit_unit_id) AS product,r.run_id,r.state,r.prediction,r.created_at AS updated
      FROM audit_runs r
      LEFT JOIN o2_product_material_heads h ON h.owner=r.actor AND h.product_unit=coalesce(r.chat_task->>'product',r.audit_unit_id)
      LEFT JOIN audit_runs accepted ON accepted.run_id=h.run_id
      WHERE r.actor=$1 AND r.archived_at IS NULL AND NOT r.test_run AND r.chat_task->'receipt' IS NULL
        AND coalesce(r.chat_task->>'product',r.audit_unit_id)=ANY($2::text[])
        AND (h.product_unit IS NULL OR (r.chat_task->'task') - 'audit_unit_id' =
          coalesce(h.task,accepted.chat_task->'task') - 'audit_unit_id')
      UNION ALL
      SELECT h.product_unit,r.run_id,r.state,r.prediction,h.accepted_at FROM o2_product_material_heads h
        JOIN audit_runs r USING(run_id) WHERE h.owner=$1 AND h.product_unit=ANY($2::text[])
    ) SELECT DISTINCT ON (product) product AS audit_unit_id,run_id,state,prediction->>'label' AS verdict
      FROM product_runs ORDER BY product,updated DESC,run_id DESC`,[owner,units]);
    return rows;
  }

  async reconcileRuns(recoverLocal = false) {
    await this.ensureTable();
    const abandoned = recoverLocal ? exitedWorkers((await this.pool.query(
      "SELECT DISTINCT worker_pid FROM audit_runs WHERE state='running' AND worker_host=$1",[workerHost])).rows) : [];
    await this.pool.query(`UPDATE audit_runs
      SET state='error', finished_at=now(),
        prediction=jsonb_build_object(
          'audit_unit_id',audit_unit_id,'rule_id',rule_id,'rule_version',rule_version,
          'trace_id',run_id,'artifact_version',coalesce(chat_task->>'artifact','unresolved'),
          'execution_status','error','label',NULL,'applicability',NULL,'evidence','[]'::jsonb,
          'latency_ms',greatest(0,extract(epoch from now()-created_at)*1000),'cost_units',NULL,
          'reason_code','execution_error','reason','审单中断，可以重新运行。','error_code','audit_interrupted')
      WHERE state='running' AND (coalesce(deadline,created_at+interval '30 minutes')<=now() OR (worker_host=$1 AND worker_pid=ANY($2::integer[])))`,[workerHost,abandoned]);
  }

  async start(id: string, task: Task, actor?: string, chatArtifact?: string, receipt?: ReceiptReview, testRun = false,
    leaseMs = 30 * 60_000, product?: string, snapshot?: Pick<SavedAuditTask,'visual'|'material_revision'|'retry_of'>) {
    await this.ensureTable();
    const result = await this.pool.query(`INSERT INTO audit_runs (run_id, audit_unit_id, rule_id, rule_version, state, actor, chat_task, test_run, deadline, worker_host, worker_pid)
      VALUES ($1, $2, $3, $4, 'running', $5, $6,$7,now()+$8*interval '1 millisecond',$9,$10) ON CONFLICT (run_id) DO NOTHING`,
    [id, task.audit_unit_id, task.rule_id, task.rule_version, actor ?? null, chatArtifact ? JSON.stringify({ task, artifact: chatArtifact, receipt, product, ...snapshot }) : null, testRun, leaseMs,workerHost,process.pid]);
    return result.rowCount === 1;
  }

  async finish(id: string, result: Awaited<ReturnType<typeof auditUnit>>, attempt?: string) {
    const { prediction, trace } = result;
    await this.pool.query(`UPDATE audit_runs SET state=$2, prediction=$3::jsonb, trace=$4::jsonb, finished_at=now()
      WHERE run_id=$1 AND state='running' AND ($5::uuid IS NULL OR EXISTS (
        SELECT 1 FROM audit_batch_items WHERE run_id=$1 AND attempt_id=$5 FOR UPDATE
      ))`, [id, prediction.execution_status, JSON.stringify(prediction), JSON.stringify(trace), attempt ?? null]);
  }

  private async listPage(sql: string, order: string, values: unknown[], request?: PageRequest, all = false) {
    await this.ensureTable();
    if (!request) {
      const { rows } = await this.pool.query(`${sql} ORDER BY ${order} ${all ? '' : 'LIMIT 100'}`, values);
      return { items: rows, total: rows.length };
    }
    const offset = values.length + 1;
    const size = offset + 1;
    const { rows: [result] } = await this.pool.query(`
      WITH filtered AS MATERIALIZED (${sql}), counted AS (SELECT count(*)::int AS total FROM filtered)
      SELECT counted.total, ARRAY(
        SELECT to_jsonb(filtered) FROM filtered ORDER BY ${order}
        LIMIT $${size} OFFSET LEAST($${offset}::int, (greatest(counted.total - 1, 0) / $${size}::int) * $${size}::int)
      ) AS items FROM counted`, [...values, (request.page - 1) * request.pageSize, request.pageSize]);
    return { ...pageWindow(result.total, request), items: result.items as any[] };
  }

  async history(state?: string, query = '', actor?: string, label?: string, matchingUnits: string[] = [], request?: PageRequest, rule?: string, exportAll = false, recent = false) {
    await this.reconcileRuns();
    const sql = `SELECT r.run_id, r.audit_unit_id, r.rule_id, r.rule_version, r.state, r.created_at, r.finished_at, r.actor, r.test_run,
      r.chat_task#>>'{task,metadata,product_name}' AS product_name, r.chat_task#>>'{task,metadata,sku}' AS sku,
      r.prediction->>'label' AS label, r.prediction->>'applicability' AS applicability, r.prediction->>'latency_ms' AS latency_ms,
      mr.decision AS manual_decision, mr.reviewer_name AS manual_reviewer, mr.supplier_case_id AS manual_supplier_case_id
      FROM audit_runs r
      LEFT JOIN LATERAL (
        SELECT decision, reviewer_name, supplier_case_id FROM audit_run_reviews
        WHERE run_id=r.run_id ORDER BY created_at DESC, id DESC LIMIT 1
      ) mr ON true
      WHERE r.archived_at IS NULL AND ($1::text IS NULL OR r.state=$1)
        AND ($2='' OR r.audit_unit_id=ANY($5::text[]) OR strpos(lower(concat_ws(' ',r.run_id,r.audit_unit_id,r.rule_id,r.rule_version,
          r.chat_task#>>'{task,metadata,sku}',r.chat_task#>>'{task,metadata,product_name}')),lower($2))>0)
        AND ($3::text IS NULL OR r.actor=$3) AND ($4::text IS NULL OR coalesce(mr.decision,r.prediction->>'label')=$4 OR r.prediction->>'label'=$4)
      AND ($6::text IS NULL OR r.rule_id=$6) AND (NOT $7::boolean OR r.created_at >= now() - interval '24 hours')`;
    const values = [state ?? null, query, actor ?? null, label ?? null, matchingUnits, rule ?? null, recent];
    if (exportAll) return { items: (await this.pool.query(`${sql} ORDER BY r.created_at DESC, r.run_id`, values)).rows };
    return this.listPage(sql, 'created_at DESC, run_id', values, request);
  }

  async recordRunReview(input: {
    id: string; runId: string; reviewer: string; reviewerName: string;
    decision: ManualReviewDecision; note: string; supplierCaseId?: string | null;
  },openCase?:(client:PoolClient)=>Promise<{id:string}>): Promise<AuditRunReview> {
    await this.ensureTable();
    const write=async (client:PoolClient|Pool,supplierCaseId?:string|null)=>{
      const {rows:[row]}=await client.query<AuditRunReview>(
        `INSERT INTO audit_run_reviews(id,run_id,reviewer,reviewer_name,decision,note,supplier_case_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [input.id,input.runId,input.reviewer,input.reviewerName,input.decision,input.note,supplierCaseId??null]);
      return row;
    };
    if(!openCase) return write(this.pool,input.supplierCaseId);
    return pgTransaction(this.pool,async client=>{
      await client.query('SELECT run_id FROM audit_runs WHERE run_id=$1 FOR UPDATE',[input.runId]);
      const {id}=await openCase(client);
      const previous=(await client.query<AuditRunReview>(
        `SELECT * FROM audit_run_reviews WHERE run_id=$1 AND supplier_case_id=$2
           AND reviewer=$3 AND decision=$4 AND note=$5 ORDER BY created_at DESC LIMIT 1`,
        [input.runId,id,input.reviewer,input.decision,input.note])).rows[0];
      return previous??write(client,id);
    });
  }

  async runReviews(runId: string): Promise<AuditRunReview[]> {
    await this.ensureTable();
    return (await this.pool.query<AuditRunReview>(
      'SELECT id,run_id,reviewer,reviewer_name,decision,note,supplier_case_id,created_at FROM audit_run_reviews WHERE run_id=$1 ORDER BY created_at DESC,id DESC LIMIT 20',
      [runId])).rows;
  }

  async recentRetryableRuns(owner: string) {
    await this.reconcileRuns();
    return (await this.pool.query(`SELECT run_id,audit_unit_id,rule_id,rule_version,
        chat_task#>>'{task,metadata,product_name}' AS product_name
      FROM audit_runs WHERE actor=$1 AND state='error' AND archived_at IS NULL AND NOT test_run
        AND chat_task->'task' IS NOT NULL AND chat_task->'receipt' IS NULL
        AND NOT EXISTS (SELECT 1 FROM audit_runs newer WHERE newer.actor=$1 AND newer.chat_task->>'retry_of'=audit_runs.run_id::text
          AND newer.state IN ('running','completed'))
      ORDER BY created_at DESC,run_id LIMIT 5`,[owner])).rows;
  }

  async recentReviewsForActor(actor: string) {
    await this.ensureTable();
    return (await this.pool.query<AuditRunReview & { rule_id: string; rule_version: string }>(
      `SELECT rev.id,rev.run_id,rev.reviewer,rev.reviewer_name,rev.decision,rev.note,rev.supplier_case_id,rev.created_at,r.rule_id,r.rule_version
       FROM audit_run_reviews rev JOIN audit_runs r ON r.run_id=rev.run_id
       WHERE r.actor=$1 AND r.archived_at IS NULL AND rev.created_at >= now() - interval '14 days'
       ORDER BY rev.created_at DESC, rev.id DESC LIMIT 24`,
      [actor])).rows;
  }

  async archiveTestRun(id: string) {
    await this.ensureTable();
    const result = await this.pool.query(`UPDATE audit_runs SET archived_at=now()
      WHERE run_id=$1 AND test_run AND state<>'running' AND archived_at IS NULL`, [id]);
    return result.rowCount === 1;
  }

  async recentFailures() {
    await this.reconcileRuns();
    const { rows: [result] } = await this.pool.query("SELECT count(*)::int AS total FROM audit_runs WHERE archived_at IS NULL AND state='error' AND created_at >= now() - interval '24 hours'");
    return result.total as number;
  }

  async staffActivity(keys: string[]) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`SELECT actor,count(*)::int AS runs,max(created_at) AS last_run
      FROM audit_runs WHERE actor=ANY($1::text[]) AND archived_at IS NULL AND NOT test_run GROUP BY actor`, [keys]);
    return new Map<string, { runs: number; last_run: string }>(rows.map(row => [row.actor, row]));
  }

  async auditSummary(actor: string, today = false) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`WITH latest AS (
      SELECT DISTINCT ON (audit_unit_id) prediction FROM audit_runs WHERE actor=$1 AND state='completed' AND archived_at IS NULL AND NOT test_run
      AND (NOT $2::boolean OR finished_at >= date_trunc('day',now(),'Asia/Shanghai'))
      ORDER BY audit_unit_id, finished_at DESC NULLS LAST, created_at DESC, run_id DESC
    )
    SELECT count(*)::int AS products,
      count(*) FILTER (WHERE prediction->>'label'='pass')::int AS pass,
      count(*) FILTER (WHERE prediction->>'label'='reject')::int AS reject,
      count(*) FILTER (WHERE prediction->>'label'='ambiguous')::int AS ambiguous
      FROM latest`, [actor,today]);
    return rows[0];
  }

  async auditApprovals(actor: string, unit: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`SELECT id, unit, decision, materials, created_at FROM audit_approvals
      WHERE actor=$1 AND unit=$2 ORDER BY created_at DESC, id LIMIT 24`, [actor, unit]);
    return rows;
  }

  async auditApproval(actor: string, id: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query('SELECT id, unit, decision, materials, created_at FROM audit_approvals WHERE actor=$1 AND id=$2', [actor, id]);
    return rows[0];
  }

  async recordAuditApproval(actor: string, id: string, task: Task, decision: 'allowed' | 'skipped') {
    await this.ensureTable();
    const materials = task.materials.map(({ role, page_index }) => ({ role, page_index }));
    const { rows } = await this.pool.query(`INSERT INTO audit_approvals (id, actor, unit, decision, materials)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING RETURNING id, unit, decision, materials, created_at`,
    [id, actor, task.audit_unit_id, decision, JSON.stringify(materials)]);
    if (rows[0]) return rows[0];
    const prior = await this.auditApproval(actor, id);
    return prior?.unit === task.audit_unit_id && prior?.decision === decision ? prior : null;
  }

  async get(id: string, actor?: string) {
    await this.reconcileRuns();
    const { rows } = await this.pool.query(`SELECT * FROM audit_runs WHERE run_id=$1 AND archived_at IS NULL AND ($2::text IS NULL OR actor=$2)`, [id, actor ?? null]);
    return rows[0] ?? null;
  }

  async releaseState<State>(workspace: string): Promise<{ revision: number; state: State } | undefined> {
    await this.ensureTable();
    const { rows } = await this.pool.query('SELECT revision,state FROM competition_releases WHERE workspace=$1', [workspace]);
    return rows[0];
  }

  async saveReleaseState<State>(workspace: string, state: State, revision?: number, publishedDraft?:string) {
    await this.ensureTable();
    const body = JSON.stringify(state);
    const result = revision === undefined
      ? await this.pool.query('INSERT INTO competition_releases(workspace,state) VALUES($1,$2) ON CONFLICT DO NOTHING', [workspace, body])
      : await this.pool.query(`WITH saved AS (
          UPDATE competition_releases SET state=$2,revision=revision+1 WHERE workspace=$1 AND revision=$3 RETURNING workspace
        ), resolved AS (
          UPDATE rule_feedback SET status='resolved',resolution='修订后的规则已上线。',handled_at=now()
          WHERE draft_id=$4 AND status='accepted' AND EXISTS (SELECT 1 FROM saved)
        ) SELECT workspace FROM saved`, [workspace, body, revision,publishedDraft ?? null]);
    return result.rowCount === 1;
  }

  async recordImport(workspace: string, id: string, report: unknown) {
    await this.ensureTable();
    await this.pool.query('INSERT INTO competition_imports(id,workspace,report) VALUES($1,$2,$3)', [id, workspace, JSON.stringify(report)]);
  }

  async lastImport(workspace: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query('SELECT id,report FROM competition_imports WHERE workspace=$1 ORDER BY created_at DESC,id DESC LIMIT 1', [workspace]);
    return rows[0] ?? null;
  }

  async predictions(units: { audit_unit_id: string; rule_id: string; rule_version: string; artifact_version: string }[]) {
    await this.reconcileRuns();
    const { rows } = await this.pool.query<{ prediction: Prediction }>(`SELECT DISTINCT ON (r.audit_unit_id) r.prediction FROM audit_runs r
      JOIN jsonb_to_recordset($1::jsonb) u(audit_unit_id text,rule_id text,rule_version text,artifact_version text)
      ON r.audit_unit_id=u.audit_unit_id AND r.rule_id=u.rule_id AND r.rule_version=u.rule_version
      AND r.prediction->>'artifact_version'=u.artifact_version
      WHERE r.state IN ('completed','error') AND r.archived_at IS NULL AND NOT r.test_run
      ORDER BY r.audit_unit_id, r.finished_at DESC, r.run_id`, [JSON.stringify(units)]);
    return rows.map((entry) => entry.prediction);
  }

  async importRule(workspace: string, rule: Rule) {
    await this.ensureTable();
    const values = [workspace, rule.rule_id, JSON.stringify(rule)];
    const created = await this.pool.query(`INSERT INTO competition_rules(workspace,rule_id,source) VALUES ($1,$2,$3::jsonb)
      ON CONFLICT (workspace,rule_id) DO UPDATE SET archived_at=NULL,source=excluded.source
      WHERE competition_rules.archived_at IS NOT NULL`, values);
    if (created.rowCount) return 'imported';
    const { rows } = await this.pool.query<{ same: boolean }>('SELECT source=$3::jsonb AS same FROM competition_rules WHERE workspace=$1 AND rule_id=$2', values);
    return rows[0]?.same ? 'reused' : 'conflict';
  }

  async competitionRules(workspace: string, ruleId?: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query<{ source: Rule }>(`SELECT source FROM competition_rules
      WHERE workspace=$1 AND archived_at IS NULL AND ($2::text IS NULL OR rule_id=$2) ORDER BY rule_id`, [workspace, ruleId]);
    return rows.map((row) => row.source);
  }

  async competitionStatus(workspace: string) {
    return (await this.competitionPage(workspace, '', '',undefined,true)).items;
  }

  async competitionPage(workspace: string, query: string, state: string, request?: PageRequest, all = false) {
    return this.listPage(`SELECT r.rule_id, r.source->>'title' AS title, r.source->>'version' AS version,
      b.id, b.state, b.attempt, b.result, b.error_code, b.error_message,b.retry_of,b.resumed
      ${competitionRows} AND ($2='' OR coalesce(b.state,'not_built')=$2)
        AND ($3='' OR strpos(lower(concat_ws(' ',r.rule_id,r.source->>'title',b.id)),lower($3))>0)`,
      'rule_id', [workspace, state, query], request,all);
  }

  async readyCompetitionBuild(workspace: string, id: string) {
    await this.ensureTable();
    const { rows: [row] } = await this.pool.query(`SELECT r.rule_id, r.source->>'title' AS title,
      r.source->>'version' AS version, b.result ${competitionRows} AND b.id=$2 AND b.state='built'`, [workspace, id]);
    return row;
  }

  async competitionCounts(workspace: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query<{ state: string; count: number }>(
      `SELECT coalesce(b.state, 'not_built') AS state, count(*)::int AS count ${competitionRows} GROUP BY 1`, [workspace]);
    return { not_built: 0, queued: 0, running: 0, built: 0, error: 0,
      ...Object.fromEntries(rows.map(({ state, count }) => [state, count])) };
  }

  async editCompetitionRule(workspace: string, before: Rule, after: Rule) {
    await this.ensureTable();
    const result = await this.pool.query(`UPDATE competition_rules SET source=$4::jsonb
      WHERE workspace=$1 AND rule_id=$2 AND source=$3::jsonb AND archived_at IS NULL`,
    [workspace, before.rule_id, JSON.stringify(before), JSON.stringify(after)]);
    return result.rowCount === 1;
  }

  async archiveCompetitionRule(workspace: string, id: string) {
    await this.ensureTable();
    const result = await this.pool.query(`WITH removed AS (
      UPDATE competition_rules SET archived_at=now() WHERE workspace=$1 AND rule_id=$2 AND archived_at IS NULL RETURNING rule_id
    ), cancelled AS (
      UPDATE competition_builds SET archived_at=now() WHERE workspace=$1 AND rule_id IN (SELECT rule_id FROM removed) AND state='queued'
    ) SELECT rule_id FROM removed`, [workspace, id]);
    return result.rowCount === 1;
  }

  async archiveBuild(workspace: string, id: string) {
    await this.ensureTable();
    const result = await this.pool.query(`UPDATE competition_builds SET archived_at=now()
      WHERE workspace=$1 AND id=$2 AND state<>'running' AND archived_at IS NULL`, [workspace, id]);
    return result.rowCount === 1;
  }

  async queueBuilds(workspace: string, jobs: { id: string; rule_id: string; signature: string; legacy_signature: string; input: BuildJob['input'] }[]) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`INSERT INTO competition_builds(id,workspace,rule_id,signature,input,state,retry_of)
      SELECT j.id,$1,j.rule_id,j.signature,j.input,'queued',
        (SELECT prior.id FROM competition_builds prior WHERE prior.workspace=$1 AND prior.rule_id=j.rule_id
          AND prior.signature IN (j.signature,j.legacy_signature) AND prior.state='error'
          ORDER BY (prior.signature=j.signature) DESC,prior.created_at DESC,prior.id DESC LIMIT 1)
      FROM jsonb_to_recordset($2::jsonb) j(id uuid,rule_id text,signature text,legacy_signature text,input jsonb)
      WHERE EXISTS (SELECT 1 FROM competition_rules r WHERE r.workspace=$1 AND r.rule_id=j.rule_id
        AND r.archived_at IS NULL AND r.source=j.input->'rule')
      ON CONFLICT (workspace,rule_id,signature) WHERE state<>'error' AND archived_at IS NULL DO NOTHING RETURNING id`, [workspace, JSON.stringify(jobs)]);
    return rows.length;
  }

  async withBatchLease(workspace: string, work: (signal:AbortSignal) => Promise<void>) {
    await this.withWorkspaceLease('audit-batches:' + workspace, async signal => {
      await this.resetBatchItems(workspace);
      if (!signal.aborted) await work(signal);
    });
  }

  async withBuildLease(workspace: string, work: (signal:AbortSignal) => Promise<void>) {
    await this.withWorkspaceLease(workspace, async signal => {
      await this.pool.query("UPDATE competition_builds SET state='queued',resumed=true,updated_at=now() WHERE workspace=$1 AND state='running'", [workspace]);
      if (!signal.aborted) await work(signal);
    });
  }

  private async withWorkspaceLease(workspace: string, work: (signal:AbortSignal) => Promise<void>) {
    await this.ensureTable();
    const client = await this.pool.connect();
    const lock = 'hashtextextended($1,0)';
    let acquired = false, disconnected = false, failed = false;
    const lease = new AbortController();
    const onError = () => { disconnected = true; lease.abort(); };
    client.on('error', onError);
    try {
      acquired = (await client.query(`SELECT pg_try_advisory_lock(${lock}) AS acquired`, [workspace])).rows[0].acquired;
      if (acquired && !lease.signal.aborted) await work(lease.signal);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      try {
        if (acquired && !disconnected) await client.query(`SELECT pg_advisory_unlock(${lock})`, [workspace]);
      } catch (error) {
        disconnected = true;
        if (!failed) throw error;
      } finally {
        client.removeListener('error', onError);
        client.release(disconnected || failed);
      }
    }
  }

  async claimBuild(workspace: string) {
    const { rows } = await this.pool.query<BuildJob>(`UPDATE competition_builds SET state='running',attempt=attempt+1,updated_at=now()
      WHERE id=(SELECT b.id FROM competition_builds b JOIN competition_rules r USING(workspace,rule_id)
        WHERE b.workspace=$1 AND b.state='queued' AND b.archived_at IS NULL AND r.archived_at IS NULL AND b.input->'rule'=r.source
        ORDER BY b.created_at,b.rule_id LIMIT 1)
        AND state='queued' AND archived_at IS NULL
      RETURNING id,rule_id,input`, [workspace]);
    return rows[0];
  }

  async finishBuild(id: string, result: unknown, failure?: AuditError) {
    await this.pool.query(`UPDATE competition_builds SET state=$2,result=$3::jsonb,error_code=$4,error_message=$5,updated_at=now()
      WHERE id=$1 AND state='running'`, [id, failure ? 'error' : 'built', JSON.stringify(result), failure?.code, failure?.message]);
  }

  async catalogImportCount(actor: string, keys: string[]) {
    await this.ensureTable();
    return (await this.pool.query<{count:number}>(
      'SELECT count(*)::int AS count FROM employee_audit_products WHERE actor=$1 AND import_key=ANY($2::text[])',[actor,keys])).rows[0].count;
  }

  async importProducts(actor: string, rows: {id:string; key:string; source:Record<string,string>}[]) {
    await this.ensureTable();
    const result = await this.pool.query<{id:string;import_key:string;source:Record<string,string>;ready:boolean}>(`
      WITH changed AS (
        INSERT INTO employee_audit_products(id,actor,import_key,source)
        SELECT id,$1,key,source FROM jsonb_to_recordset($2::jsonb) AS product(id uuid,key text,source jsonb)
        ON CONFLICT(actor,import_key) DO UPDATE SET source=excluded.source RETURNING id,actor,import_key,source,task
      )
      SELECT c.id,c.import_key,c.source,coalesce(jsonb_array_length(coalesce(h.task,r.chat_task->'task',c.task)->'materials'),0)>0 AS ready
      FROM changed c LEFT JOIN o2_product_material_heads h ON h.owner=c.actor AND h.product_unit='product-'||c.id
      LEFT JOIN audit_runs r ON r.run_id=h.run_id`,[actor,JSON.stringify(rows)]);
    const byKey = new Map(result.rows.map(row=>[row.import_key,row]));
    return rows.map(row=>byKey.get(row.key)!);
  }

  async products(actor: string) {
    await this.ensureTable();
    const {rows} = await this.pool.query<{id:string; source:Record<string,string>; task:Task|null; revision:string|null}>(
      `SELECT p.id,p.source,coalesce(h.revision,h.run_id) AS revision,coalesce(h.task,r.chat_task->'task',p.task) || jsonb_build_object('audit_unit_id','product-'||p.id) AS task
      FROM employee_audit_products p LEFT JOIN o2_product_material_heads h ON h.owner=p.actor AND h.product_unit='product-'||p.id
      LEFT JOIN audit_runs r ON r.run_id=h.run_id WHERE p.actor=$1 ORDER BY p.id`,[actor]);
    return rows;
  }

  async product(actor: string, id: string) {
    await this.ensureTable();
    const {rows} = await this.pool.query<{id:string;source:Record<string,string>;task:Task|null}>(
      'SELECT id,source,task FROM employee_audit_products WHERE actor=$1 AND id=$2',[actor,id]);
    return rows[0];
  }

  async removePendingProduct(actor: string, id: string) {
    await this.ensureTable();
    return pgTransaction(this.pool,async client=>{
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2))',[JSON.stringify([actor,'product-'+id])]);
      const result = await client.query(`DELETE FROM employee_audit_products p WHERE p.actor=$1 AND p.id=$2 AND p.task IS NULL
        AND NOT EXISTS(SELECT 1 FROM o2_product_material_heads h WHERE h.owner=p.actor AND h.product_unit='product-'||p.id)`,[actor,id]);
      return result.rowCount===1;
    });
  }

  async previousProductTask(actor: string | undefined, unit: string, material: string, page?: string) {
    await this.ensureTable();
    const {rows} = await this.pool.query<{task:Task;actor:string}>(`SELECT chat_task->'task' AS task, actor FROM audit_runs
      WHERE audit_unit_id=$1 AND ($2::text IS NULL OR actor=$2) AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(chat_task->'task'->'materials') AS source
        WHERE source->>'material_id'=$3 AND ($4::text IS NULL OR source->>'page_index'=$4)
      ) ORDER BY created_at DESC LIMIT 1`,[unit,actor ?? null,material,page ?? null]);
    return rows[0];
  }

  async saveProduct(actor: string, id: string, task: Task, revision: string | null,
    catalog?: { key:string; source:Record<string,string>; create:boolean }) {
    await this.ensureTable();
    try {
      return await pgTransaction(this.pool, async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2))',[JSON.stringify([actor,task.audit_unit_id])]);
        if (catalog?.create) {
          const inserted = await client.query(
            'INSERT INTO employee_audit_products(id,actor,import_key,source) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
            [id,actor,catalog.key,JSON.stringify(catalog.source)]);
          if (!inserted.rowCount) {
            const existing = await client.query('SELECT 1 FROM employee_audit_products WHERE id=$1 AND actor=$2',[id,actor]);
            if (existing.rowCount) return true;
            throw new AuditError('revision_conflict','商品清单已有这个 SKU 和规则，请选择对应商品更新。');
          }
        }
        const { rows } = await client.query<{ revision: string | null }>(
          'SELECT coalesce(revision,run_id) AS revision FROM o2_product_material_heads WHERE owner=$1 AND product_unit=$2',
          [actor,task.audit_unit_id]);
        if ((rows[0]?.revision ?? null) !== revision) {
          throw new AuditError('revision_conflict','商品材料已更新，请重新打开商品后再保存。');
        }
        const updated = await client.query(`WITH product AS (
          UPDATE employee_audit_products SET task=$3,source=COALESCE($6::jsonb,source),import_key=COALESCE($7::text,import_key)
          WHERE actor=$1 AND id=$2 RETURNING id
        ) INSERT INTO o2_product_material_heads(owner,product_unit,task,revision)
          SELECT $1,$4,$3,$5 FROM product ON CONFLICT(owner,product_unit)
          DO UPDATE SET task=excluded.task,revision=excluded.revision,run_id=NULL,accepted_at=clock_timestamp()`,
          [actor,id,JSON.stringify(task),task.audit_unit_id,randomUUID(),catalog ? JSON.stringify(catalog.source) : null,catalog?.key ?? null]);
        return updated.rowCount === 1;
      });
    } catch (error) {
      if (catalog && (error as {code?:string} | null)?.code==='23505')
        throw new AuditError('revision_conflict','商品清单已有这个 SKU 和规则，请选择对应商品更新。');
      throw error;
    }
  }

  async createBatch(workspace: string, actor: string, id: string, items: {task:Task;visual:boolean;artifact:string;run_id:string}[]) {
    await this.ensureTable();
    await this.pool.query(`WITH batch AS (INSERT INTO audit_batches(id,workspace,actor) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING RETURNING id)
      INSERT INTO audit_batch_items(batch_id,ordinal,task,visual,artifact,run_id)
      SELECT batch.id,item.ordinal,item.task,item.visual,item.artifact,item.run_id FROM batch,
      jsonb_to_recordset($4::jsonb) AS item(ordinal integer,task jsonb,visual boolean,artifact text,run_id uuid)`,
    [id,workspace,actor,JSON.stringify(items.map((item,ordinal)=>({...item,ordinal})))]);
  }

  async batch(workspace: string, actor: string, id?: string) {
    await this.ensureTable();
    const {rows} = await this.pool.query(`SELECT id,created_at,cancelled_at FROM audit_batches
      WHERE workspace=$1 AND actor=$2 AND ($3::uuid IS NULL OR id=$3)
      ORDER BY creation_seq DESC NULLS LAST,created_at DESC,id LIMIT 1`,[workspace,actor,id ?? null]);
    const batch = rows[0];
    if (!batch) return null;
    const items = (await this.pool.query(`SELECT run_id,state,prediction,progress,task->>'audit_unit_id' AS audit_unit_id,
      task->'metadata'->>'product_name' AS product_name,task->'metadata'->>'sku' AS sku
      FROM audit_batch_items WHERE batch_id=$1 ORDER BY ordinal`,[batch.id])).rows;
    return {...batch,items};
  }

  async exportBatch(workspace: string, id: string, actor?: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query<{ expected_count: number; predictions: Prediction[] }>(
      `SELECT count(i.run_id)::int AS expected_count,
        COALESCE(jsonb_agg(i.prediction ORDER BY i.ordinal) FILTER (WHERE i.prediction IS NOT NULL), '[]') AS predictions
       FROM audit_batches b LEFT JOIN audit_batch_items i ON i.batch_id=b.id
       WHERE b.id=$1 AND b.workspace=$2 AND ($3::text IS NULL OR b.actor=$3) GROUP BY b.id`,
      [id,workspace,actor ?? null]);
    return rows[0];
  }

  async batches(workspace: string, actor: string) {
    await this.ensureTable();
    return (await this.pool.query(`SELECT b.id,b.created_at,b.cancelled_at,count(*)::int AS total,
      count(*) FILTER (WHERE i.state IN ('completed','error','cancelled'))::int AS finished
      FROM audit_batches b JOIN audit_batch_items i ON i.batch_id=b.id
      WHERE workspace=$1 AND actor=$2 GROUP BY b.id
      ORDER BY b.creation_seq DESC NULLS LAST,b.created_at DESC,b.id LIMIT 50`,[workspace,actor])).rows;
  }

  async cancelBatch(workspace: string, actor: string, id: string) {
    await this.ensureTable();
    const {rows} = await this.pool.query<{run_id:string}>(`WITH selected AS (
      UPDATE audit_batches b SET cancelled_at=coalesce(cancelled_at, now()) WHERE id=$1 AND workspace=$2 AND actor=$3 RETURNING b.id
    ) UPDATE audit_batch_items i SET state='cancelled' FROM selected
      WHERE i.batch_id=selected.id AND i.state IN ('queued','running') RETURNING i.run_id`,[id,workspace,actor]);
    return rows.map(row=>row.run_id);
  }

  async cancelStaffBatches(workspace:string,actor:string) {
    await this.ensureTable();
    const {rows}=await this.pool.query<{run_id:string}>(`WITH selected AS (
      UPDATE audit_batches b SET cancelled_at=now() WHERE b.workspace=$1 AND b.actor=$2 AND b.cancelled_at IS NULL
        AND EXISTS (SELECT 1 FROM audit_batch_items i WHERE i.batch_id=b.id AND i.state IN ('queued','running'))
      RETURNING b.id
    ) UPDATE audit_batch_items i SET state='cancelled' FROM selected
      WHERE selected.id=i.batch_id AND i.state IN ('queued','running') RETURNING i.run_id`,[workspace,actor]);
    return rows.map(row=>row.run_id);
  }

  async retryBatchItems(workspace: string, actor: string, id: string) {
    await this.ensureTable();
    return (await this.pool.query<{task:Task;visual:boolean;artifact:string}>(`SELECT i.task,i.visual,i.artifact
      FROM audit_batch_items i JOIN audit_batches b ON i.batch_id=b.id
      WHERE b.id=$1 AND b.workspace=$2 AND b.actor=$3 AND i.state IN ('error','cancelled') ORDER BY i.ordinal`,[id,workspace,actor])).rows;
  }

  async batchOpen(workspace: string, actor: string, id: string) {
    const {rows} = await this.pool.query('SELECT id FROM audit_batches WHERE id=$1 AND workspace=$2 AND actor=$3 AND cancelled_at IS NULL',[id,workspace,actor]);
    return rows.length > 0;
  }

  async resetBatchItems(workspace: string) {
    await this.pool.query(`UPDATE audit_batch_items i SET state='queued',attempt_id=NULL,progress='[]' FROM audit_batches b
      WHERE i.batch_id=b.id AND b.workspace=$1 AND b.cancelled_at IS NULL AND i.state='running'`,[workspace]);
  }

  async nextBatchItem(workspace: string) {
    const { rows } = await this.pool.query<{ actor:string;run_id:string; batch_id:string; task:Task; visual:boolean; artifact:string; attempt_id:string }>(
      `WITH next AS (
        SELECT i.batch_id,i.ordinal,b.actor FROM audit_batch_items i JOIN audit_batches b ON b.id=i.batch_id
        WHERE b.workspace=$1 AND b.cancelled_at IS NULL AND i.state='queued'
        ORDER BY b.creation_seq NULLS FIRST,b.created_at,b.id,i.ordinal LIMIT 1 FOR UPDATE OF i SKIP LOCKED
      ) UPDATE audit_batch_items i SET state='running',attempt_id=$2 FROM next
        WHERE i.batch_id=next.batch_id AND i.ordinal=next.ordinal AND i.state='queued'
        RETURNING next.actor,i.run_id,i.batch_id,i.task,i.visual,i.artifact,i.attempt_id`,[workspace,randomUUID()]);
    return rows[0];
  }

  async finishBatchItem(id: string, attempt: string, state: 'completed'|'error', prediction?: Prediction) {
    await this.pool.query(`UPDATE audit_batch_items SET state=$2,prediction=$3 WHERE run_id=$1 AND attempt_id=$4 AND state='running'`,
      [id,state,prediction ? JSON.stringify(prediction) : null,attempt]);
  }

  async batchItemProgress(id:string, attempt:string, progress:{text:string;at:string}[]) {
    await this.pool.query(`UPDATE audit_batch_items SET progress=$3 WHERE run_id=$1 AND attempt_id=$2 AND state='running'`,
      [id,attempt,JSON.stringify(progress)]);
  }

  async restartBatchRun(id: string, actor: string, leaseMs: number, attempt: string) {
    await this.pool.query(`UPDATE audit_runs SET state='running',prediction=NULL,trace=NULL,finished_at=NULL,
      deadline=now()+$3*interval '1 millisecond',worker_host=$4,worker_pid=$5
      WHERE run_id=$1 AND actor=$2 AND (state='running' OR prediction->>'error_code' IN ('audit_interrupted','cancelled'))
       AND EXISTS (SELECT 1 FROM audit_batch_items WHERE run_id=$1 AND attempt_id=$6 FOR UPDATE)`,
      [id,actor,leaseMs,workerHost,process.pid,attempt]);
  }

  async workspace(actor: string) {
    await this.ensureTable();
    return (await this.pool.query('SELECT state FROM employee_workspace WHERE actor=$1', [actor])).rows[0]?.state ?? {};
  }

  async saveWorkspace(actor: string, changes: Record<string, unknown>, migrate = false) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`INSERT INTO employee_workspace(actor,state) VALUES($1,$2::jsonb)
      ON CONFLICT(actor) DO UPDATE SET state=CASE WHEN $3::boolean
        THEN excluded.state || employee_workspace.state ELSE employee_workspace.state || excluded.state END RETURNING state`,
    [actor, JSON.stringify(changes), migrate]);
    return rows[0].state;
  }

  async readNotices(actor: string, keys: string[]) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`INSERT INTO employee_workspace(actor,state)
      VALUES($1,jsonb_build_object('inbox',to_jsonb($2::text[])))
      ON CONFLICT(actor) DO UPDATE SET state=jsonb_set(employee_workspace.state,'{inbox}',(
        SELECT coalesce(jsonb_agg(key ORDER BY last_seen),'[]'::jsonb) FROM (
          SELECT key,max(ord) AS last_seen
          FROM jsonb_array_elements_text(coalesce(employee_workspace.state->'inbox','[]'::jsonb) || (excluded.state->'inbox'))
          WITH ORDINALITY AS items(key,ord) GROUP BY key ORDER BY last_seen DESC LIMIT 300
        ) latest
      )) RETURNING state->'inbox' AS inbox`, [actor, keys]);
    return rows[0].inbox;
  }

  async recordRuleFeedback(id: string, actor: string, author: string,
    rule: { rule_id: string; rule_version: string; artifact_version: string; title: string }, note: string,
    auditFeedback?: { kind: string; run_id: string; audit_unit_id: string; product_unit: string; sku?: string; evidence: unknown[]; expected?: string; note: string }) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`INSERT INTO rule_feedback
      (id, actor, author, rule_id, rule_version, artifact_version, title, note, audit_feedback, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)
      ON CONFLICT (id) DO UPDATE SET id=excluded.id
      WHERE rule_feedback.actor=excluded.actor AND rule_feedback.rule_id=excluded.rule_id
        AND rule_feedback.rule_version=excluded.rule_version AND rule_feedback.artifact_version=excluded.artifact_version
        AND rule_feedback.note=excluded.note AND rule_feedback.audit_feedback IS NOT DISTINCT FROM excluded.audit_feedback
      RETURNING id`, [id, actor, author, rule.rule_id, rule.rule_version, rule.artifact_version, rule.title, note,
      auditFeedback ? JSON.stringify(auditFeedback) : null, auditFeedback?.kind === 'accurate' ? 'resolved' : 'pending']);
    return rows[0] ?? null;
  }

  async ruleFeedback(status?: string, actor?: string, query = '', request?: PageRequest) {
    return this.listPage(`SELECT id, author, rule_id, rule_version, artifact_version, title, note, audit_feedback, created_at, status, draft_id, resolution, handled_at
      FROM rule_feedback WHERE ($1::text IS NULL OR status=$1) AND ($2::text IS NULL OR actor=$2)
        AND ($3='' OR strpos(lower(concat_ws(' ',author,rule_id,title,note)),lower($3))>0)
      `, 'created_at DESC,id DESC', [status ?? null, actor ?? null, query], request);
  }

  async pendingFeedbackCount() {
    await this.ensureTable();
    return (await this.pool.query(`SELECT count(*)::int AS count FROM rule_feedback WHERE status='pending'`)).rows[0].count;
  }

  async feedbackById(id: string, actor?: string) {
    await this.ensureTable();
    return (await this.pool.query(`SELECT id,author,rule_id,rule_version,artifact_version,title,note,audit_feedback,created_at,status,draft_id,resolution,handled_at
      FROM rule_feedback WHERE id=$1 AND ($2::text IS NULL OR actor=$2)`, [id, actor ?? null])).rows[0];
  }

  async feedbackForEmployee(actor:string, ids:string[]) {
    await this.ensureTable();
    return (await this.pool.query(`SELECT id,status,resolution,handled_at FROM rule_feedback
      WHERE actor=$1 AND id=ANY($2::uuid[])`,[actor,ids])).rows;
  }

  async resolveFeedback(id: string, status: 'resolved' | 'ignored', note: string) {
    await this.ensureTable();
    return (await this.pool.query(`UPDATE rule_feedback SET status=$2,resolution=$3,handled_at=now()
      WHERE id=$1 AND status='pending' RETURNING id,status`, [id, status, note])).rows[0];
  }

  async acceptFeedback(id: string, draft: string, title: string, body: string, version: string, artifact: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`WITH claimed AS (
      UPDATE rule_feedback SET status='accepted',draft_id=$2::uuid,handled_at=now()
      WHERE id=$1 AND status='pending' RETURNING rule_id, id
    )
    INSERT INTO rule_drafts(id,rule_code,title,body,status,source)
    SELECT $2::uuid,rule_id,$3,$4,'draft',jsonb_build_object('version',$5::text,'artifact',$6::text,'feedback_id',id)
    FROM claimed RETURNING *`, [id, draft, title, body, version, artifact]);
    return rows[0];
  }

  async listDrafts(query: string, deleted: boolean, owner?: string, request?: PageRequest, submitted = false) {
    return this.listPage(`SELECT id, rule_code, title, status, revision, updated_at, source, executor,
        employee_owner IS NOT NULL AND $4::boolean AS employee_submission FROM rule_drafts
      WHERE (archived_at IS NOT NULL)=$2 AND ($1='' OR strpos(lower(concat_ws(' ', rule_code, title, body, source->>'version', source->>'artifact')), lower($1))>0)
        AND (employee_owner IS NOT DISTINCT FROM $3::text OR $4::boolean AND NOT $2 AND status='review')
      `, 'updated_at DESC, id', [query, deleted, owner ?? null, submitted], request);
  }

  async draft(id: string, owner?: string, submitted = false) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`SELECT d.*, f.note AS feedback_note FROM rule_drafts d
      LEFT JOIN rule_feedback f ON f.id::text=d.source->>'feedback_id'
      WHERE d.id=$1 AND d.archived_at IS NULL AND (d.employee_owner IS NOT DISTINCT FROM $2::text OR $3::boolean AND d.status='review')`, [id, owner ?? null,submitted]);
    return rows[0] ?? null;
  }

  async draftHistory(id: string, owner?: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`WITH accessible AS (
      SELECT * FROM rule_drafts WHERE id=$1 AND employee_owner IS NOT DISTINCT FROM $2::text
    )
    SELECT snapshot FROM (
      SELECT revision, to_jsonb(d) AS snapshot FROM accessible d
      UNION ALL SELECT prior.revision, prior.snapshot FROM rule_draft_revisions prior JOIN accessible d ON d.id=prior.draft_id
    ) AS history ORDER BY revision DESC`, [id, owner ?? null]);
    return rows.map(row => row.snapshot);
  }

  async createDraft(id: string, draft: RuleDraft, source?: RuleSource, owner?: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`INSERT INTO rule_drafts(id, rule_code, title, body, status, source, employee_owner, executor)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [id, draft.rule_code, draft.title, draft.body, draft.status, source ?? null, owner ?? null,draft.executor ?? null]);
    return rows[0];
  }

  async updateDraft(id: string, revision: number, draft: RuleDraft, owner?: string) {
    return this.reviseDraft(id, revision, owner, 'rule_code=$4, title=$5, body=$6, status=$7, executor=CASE WHEN $9::boolean THEN $8 ELSE executor END',
      'archived_at IS NULL AND (source IS NULL OR rule_code=$4)', [draft.rule_code, draft.title, draft.body, draft.status,draft.executor ?? null,draft.executor!==undefined]);
  }

  async setDraftDeleted(id: string, revision: number, deleted: boolean, owner?: string) {
    return Boolean(await this.reviseDraft(id, revision, owner, 'archived_at=CASE WHEN $4::boolean THEN now() ELSE NULL END',
      '(archived_at IS NULL)=$4', [deleted]));
  }

  private async reviseDraft(id: string, revision: number, owner: string | undefined, fields: string, condition: string, values: unknown[]) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`WITH old AS MATERIALIZED (
      SELECT id, revision, to_jsonb(d) AS snapshot FROM rule_drafts d WHERE id=$1 AND revision=$2 AND employee_owner IS NOT DISTINCT FROM $3::text
    ), changed AS (
      UPDATE rule_drafts SET ${fields}, updated_at=now(), revision=revision+1
      WHERE id=$1 AND revision=$2 AND employee_owner IS NOT DISTINCT FROM $3::text AND ${condition} RETURNING *
    ), archived AS (
      INSERT INTO rule_draft_revisions(draft_id, revision, snapshot)
      SELECT old.id, old.revision, old.snapshot FROM old JOIN changed USING(id)
    ), feedback AS (
      UPDATE rule_feedback f SET status=CASE WHEN d.archived_at IS NULL THEN 'accepted' ELSE 'pending' END,
        resolution=CASE WHEN d.archived_at IS NULL THEN NULL ELSE '草稿已撤回，等待重新处理。' END
      FROM changed d JOIN old USING(id)
      WHERE f.draft_id=d.id AND f.status IN ('accepted','pending')
        AND (old.snapshot->>'archived_at' IS NULL) <> (d.archived_at IS NULL)
    )
    SELECT * FROM changed`, [id, revision, owner ?? null, ...values]);
    return rows[0] ?? null;
  }
}
