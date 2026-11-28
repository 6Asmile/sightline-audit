import { Pool } from 'pg';
import { AuditError } from './config.ts';
import type { Prediction, Task } from './protocol.ts';
import type { auditUnit } from './audit.ts';
import type { BuildExecutor, Rule } from './artifacts.ts';
import { pageWindow, type PageRequest } from './pagination.ts';

type RuleSource = { version: string; artifact: string };
export type RuleDraft = { title: string; rule_code: string; body: string; status: 'draft' | 'review' };
const competitionRows = `FROM competition_rules r
  LEFT JOIN LATERAL (SELECT id, state, attempt, result, error_code, error_message, retry_of, resumed FROM competition_builds
    WHERE workspace=r.workspace AND rule_id=r.rule_id AND archived_at IS NULL AND input->'rule'=r.source
    ORDER BY created_at DESC, id DESC LIMIT 1) b ON true
  WHERE r.workspace=$1 AND r.archived_at IS NULL`;

export type BuildJob = { id: string; rule_id: string; input: { rule: Rule; general: string; supplement: string; vision: string; ocr: string; ocrTask: string;
  executor?: BuildExecutor } };

export async function databaseStatus(pool?: Pool) {
  const connection = pool ?? new Pool({ connectionTimeoutMillis: 1800, max: 1 });
  try {
    const { rows } = await connection.query("SELECT current_setting('server_version') AS version");
    return { reachable: true, version: rows[0].version as string };
  } catch {
    return { reachable: false };
  } finally {
    if (!pool) await connection.end();
  }
}

export class PgRuns {
  private readonly pool = new Pool({ connectionTimeoutMillis: 1800, max: 5 });
  private ready?: Promise<unknown>;

  constructor(onIdleError?: () => void) {
    this.pool.on('error', () => { this.ready = undefined; onIdleError?.(); });
  }

  status() { return databaseStatus(this.pool); }
  close() { return this.pool.end(); }

  private async ensureTable() {
    this.ready ??= this.pool.query(`CREATE TABLE IF NOT EXISTS audit_runs (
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
    ALTER TABLE audit_runs ADD COLUMN IF NOT EXISTS actor text;
    ALTER TABLE audit_runs ADD COLUMN IF NOT EXISTS chat_task jsonb;
    CREATE INDEX IF NOT EXISTS audit_runs_created_idx ON audit_runs (created_at DESC);
    CREATE INDEX IF NOT EXISTS audit_runs_actor_created_idx ON audit_runs (actor, created_at DESC);
    ALTER TABLE audit_runs ADD COLUMN IF NOT EXISTS test_run boolean NOT NULL DEFAULT false;
    ALTER TABLE audit_runs ADD COLUMN IF NOT EXISTS archived_at timestamptz;
    CREATE TABLE IF NOT EXISTS audit_approvals (
      id uuid PRIMARY KEY, actor text NOT NULL, unit text NOT NULL,
      decision text NOT NULL CHECK (decision IN ('allowed', 'skipped')),
      materials jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS audit_approvals_unit_idx ON audit_approvals (actor, unit, created_at DESC);
    CREATE TABLE IF NOT EXISTS rule_feedback (
      id uuid PRIMARY KEY, actor text NOT NULL, author text NOT NULL,
      rule_id text NOT NULL, rule_version text NOT NULL, artifact_version text NOT NULL,
      title text NOT NULL, note text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE rule_feedback ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'pending';
    ALTER TABLE rule_feedback ADD COLUMN IF NOT EXISTS draft_id uuid;
    ALTER TABLE rule_feedback ADD COLUMN IF NOT EXISTS resolution text;
    ALTER TABLE rule_feedback ADD COLUMN IF NOT EXISTS handled_at timestamptz;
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
      this.ready = undefined;
      throw new AuditError('postgres_unavailable', '审单记录暂时无法读取，请检查数据库连接。');
    });
    await this.ready;
  }

  async chatTask(unit: string, actor: string) {
    if (!/^chat-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(unit)) return undefined;
    await this.ensureTable();
    const { rows } = await this.pool.query<{ chat_task: { task: Task; artifact: string } }>(
      'SELECT chat_task FROM audit_runs WHERE run_id=$1 AND actor=$2 AND audit_unit_id=$3', [unit.slice(5), actor, unit]);
    return rows[0]?.chat_task;
  }

  async start(id: string, task: Task, actor?: string, chatArtifact?: string, receipt?: { id: string; revision: number }, testRun = false) {
    await this.ensureTable();
    const result = await this.pool.query(`INSERT INTO audit_runs (run_id, audit_unit_id, rule_id, rule_version, state, actor, chat_task, test_run)
      VALUES ($1, $2, $3, $4, 'running', $5, $6,$7) ON CONFLICT (run_id) DO NOTHING`,
    [id, task.audit_unit_id, task.rule_id, task.rule_version, actor ?? null, chatArtifact ? JSON.stringify({ task, artifact: chatArtifact, receipt }) : null, testRun]);
    return result.rowCount === 1;
  }

  async finish(id: string, result: Awaited<ReturnType<typeof auditUnit>>) {
    const { prediction, trace } = result;
    await this.pool.query(`UPDATE audit_runs SET state=$2, prediction=$3::jsonb, trace=$4::jsonb, finished_at=now()
      WHERE run_id=$1 AND state='running'`, [id, prediction.execution_status, JSON.stringify(prediction), JSON.stringify(trace)]);
  }

  private async listPage(sql: string, order: string, values: unknown[], request?: PageRequest) {
    await this.ensureTable();
    if (!request) {
      const { rows } = await this.pool.query(`${sql} ORDER BY ${order} LIMIT 100`, values);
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
    await this.ensureTable();
    const sql = `SELECT run_id, audit_unit_id, rule_id, rule_version, state, created_at, finished_at, actor, test_run,
      chat_task#>>'{task,metadata,product_name}' AS product_name, chat_task#>>'{task,metadata,sku}' AS sku,
      prediction->>'label' AS label, prediction->>'latency_ms' AS latency_ms FROM audit_runs
      WHERE archived_at IS NULL AND ($1::text IS NULL OR state=$1)
        AND ($2='' OR audit_unit_id=ANY($5::text[]) OR strpos(lower(concat_ws(' ',run_id,audit_unit_id,rule_id,rule_version,
          chat_task#>>'{task,metadata,sku}',chat_task#>>'{task,metadata,product_name}')),lower($2))>0)
        AND ($3::text IS NULL OR actor=$3) AND ($4::text IS NULL OR prediction->>'label'=$4)
      AND ($6::text IS NULL OR rule_id=$6) AND (NOT $7::boolean OR created_at >= now() - interval '24 hours')`;
    const values = [state ?? null, query, actor ?? null, label ?? null, matchingUnits, rule ?? null, recent];
    if (exportAll) return { items: (await this.pool.query(`${sql} ORDER BY created_at DESC, run_id`, values)).rows };
    return this.listPage(sql, 'created_at DESC, run_id', values, request);
  }

  async archiveTestRun(id: string) {
    await this.ensureTable();
    const result = await this.pool.query(`UPDATE audit_runs SET archived_at=now()
      WHERE run_id=$1 AND test_run AND state<>'running' AND archived_at IS NULL`, [id]);
    return result.rowCount === 1;
  }

  async recentFailures() {
    await this.ensureTable();
    const { rows: [result] } = await this.pool.query("SELECT count(*)::int AS total FROM audit_runs WHERE archived_at IS NULL AND state='error' AND created_at >= now() - interval '24 hours'");
    return result.total as number;
  }

  async staffActivity(keys: string[]) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`SELECT actor,count(*)::int AS runs,max(created_at) AS last_run
      FROM audit_runs WHERE actor=ANY($1::text[]) AND archived_at IS NULL AND NOT test_run GROUP BY actor`, [keys]);
    return new Map<string, { runs: number; last_run: string }>(rows.map(row => [row.actor, row]));
  }

  async auditSummary(actor: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`WITH latest AS (
      SELECT DISTINCT ON (audit_unit_id) prediction FROM audit_runs WHERE actor=$1 AND state='completed'
      ORDER BY audit_unit_id, finished_at DESC NULLS LAST, created_at DESC, run_id DESC
    )
    SELECT count(*)::int AS products,
      count(*) FILTER (WHERE prediction->>'label'='pass')::int AS pass,
      count(*) FILTER (WHERE prediction->>'label'='reject')::int AS reject,
      count(*) FILTER (WHERE prediction->>'label'='ambiguous')::int AS ambiguous
      FROM latest`, [actor]);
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
    await this.ensureTable();
    const { rows } = await this.pool.query(`SELECT * FROM audit_runs WHERE run_id=$1 AND archived_at IS NULL AND ($2::text IS NULL OR actor=$2)`, [id, actor ?? null]);
    return rows[0] ?? null;
  }

  async releaseState<State>(workspace: string): Promise<{ revision: number; state: State } | undefined> {
    await this.ensureTable();
    const { rows } = await this.pool.query('SELECT revision,state FROM competition_releases WHERE workspace=$1', [workspace]);
    return rows[0];
  }

  async saveReleaseState<State>(workspace: string, state: State, revision?: number) {
    await this.ensureTable();
    const body = JSON.stringify(state);
    const result = revision === undefined
      ? await this.pool.query('INSERT INTO competition_releases(workspace,state) VALUES($1,$2) ON CONFLICT DO NOTHING', [workspace, body])
      : await this.pool.query('UPDATE competition_releases SET state=$2,revision=revision+1 WHERE workspace=$1 AND revision=$3', [workspace, body, revision]);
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
    await this.ensureTable();
    const { rows } = await this.pool.query<{ prediction: Prediction }>(`SELECT DISTINCT ON (r.audit_unit_id) r.prediction FROM audit_runs r
      JOIN jsonb_to_recordset($1::jsonb) u(audit_unit_id text,rule_id text,rule_version text,artifact_version text)
      ON r.audit_unit_id=u.audit_unit_id AND r.rule_id=u.rule_id AND r.rule_version=u.rule_version
      AND r.prediction->>'artifact_version'=u.artifact_version
      WHERE r.state IN ('completed','error') ORDER BY r.audit_unit_id, r.finished_at DESC, r.run_id`, [JSON.stringify(units)]);
    return rows.map((entry) => entry.prediction);
  }

  async importRule(workspace: string, rule: Rule) {
    await this.ensureTable();
    const values = [workspace, rule.rule_id, JSON.stringify(rule)];
    const created = await this.pool.query(`INSERT INTO competition_rules(workspace,rule_id,source) VALUES ($1,$2,$3::jsonb)
      ON CONFLICT (workspace,rule_id) DO UPDATE SET archived_at=NULL
      WHERE competition_rules.archived_at IS NOT NULL AND competition_rules.source=excluded.source`, values);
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
    return (await this.competitionPage(workspace, '', '')).items;
  }

  async competitionPage(workspace: string, query: string, state: string, request?: PageRequest) {
    return this.listPage(`SELECT r.rule_id, r.source->>'title' AS title, r.source->>'version' AS version,
      b.id, b.state, b.attempt, b.result, b.error_code, b.error_message,b.retry_of,b.resumed
      ${competitionRows} AND ($2='' OR coalesce(b.state,'not_built')=$2)
        AND ($3='' OR strpos(lower(concat_ws(' ',r.rule_id,r.source->>'title',b.id)),lower($3))>0)`,
      'rule_id', [workspace, state, query], request);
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

  async withBuildLease(workspace: string, work: () => Promise<void>) {
    await this.ensureTable();
    const client = await this.pool.connect();
    let broken: unknown;
    try {
      const lock = 'hashtextextended($1,0)';
      if (!(await client.query(`SELECT pg_try_advisory_lock(${lock}) AS acquired`, [workspace])).rows[0].acquired) return;
      try {
        await this.pool.query("UPDATE competition_builds SET state='queued',resumed=true,updated_at=now() WHERE workspace=$1 AND state='running'", [workspace]);
        await work();
      } finally { await client.query(`SELECT pg_advisory_unlock(${lock})`, [workspace]); }
    } catch (error) { broken = error; throw error; }
    finally { client.release(broken instanceof Error ? broken : undefined); }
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

  async recordRuleFeedback(id: string, actor: string, author: string,
    rule: { rule_id: string; rule_version: string; artifact_version: string; title: string }, note: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`INSERT INTO rule_feedback
      (id, actor, author, rule_id, rule_version, artifact_version, title, note)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (id) DO UPDATE SET id=excluded.id
      WHERE rule_feedback.actor=excluded.actor AND rule_feedback.rule_id=excluded.rule_id
        AND rule_feedback.rule_version=excluded.rule_version AND rule_feedback.artifact_version=excluded.artifact_version
        AND rule_feedback.note=excluded.note
      RETURNING id`, [id, actor, author, rule.rule_id, rule.rule_version, rule.artifact_version, rule.title, note]);
    return rows[0] ?? null;
  }

  async ruleFeedback(status?: string, actor?: string, query = '', request?: PageRequest) {
    return this.listPage(`SELECT id, author, rule_id, rule_version, artifact_version, title, note, created_at, status, draft_id, resolution, handled_at
      FROM rule_feedback WHERE ($1::text IS NULL OR status=$1) AND ($2::text IS NULL OR actor=$2)
        AND ($3='' OR strpos(lower(concat_ws(' ',author,rule_id,title,note)),lower($3))>0)
      `, 'created_at DESC,id DESC', [status ?? null, actor ?? null, query], request);
  }

  async pendingFeedbackCount() {
    await this.ensureTable();
    return (await this.pool.query(`SELECT count(*)::int AS count FROM rule_feedback WHERE status='pending'`)).rows[0].count;
  }

  async feedbackById(id: string) {
    await this.ensureTable();
    return (await this.pool.query('SELECT * FROM rule_feedback WHERE id=$1', [id])).rows[0];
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

  async listDrafts(query: string, deleted: boolean, owner?: string, request?: PageRequest) {
    return this.listPage(`SELECT id, rule_code, title, status, revision, updated_at, source FROM rule_drafts
      WHERE (archived_at IS NOT NULL)=$2 AND ($1='' OR strpos(lower(concat_ws(' ', rule_code, title, body, source->>'version', source->>'artifact')), lower($1))>0)
        AND employee_owner IS NOT DISTINCT FROM $3::text
      `, 'updated_at DESC, id', [query, deleted, owner ?? null], request);
  }

  async draft(id: string, owner?: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`SELECT d.*, f.note AS feedback_note FROM rule_drafts d
      LEFT JOIN rule_feedback f ON f.id::text=d.source->>'feedback_id'
      WHERE d.id=$1 AND d.archived_at IS NULL AND d.employee_owner IS NOT DISTINCT FROM $2::text`, [id, owner ?? null]);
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
    const { rows } = await this.pool.query(`INSERT INTO rule_drafts(id, rule_code, title, body, status, source, employee_owner)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [id, draft.rule_code, draft.title, draft.body, draft.status, source ?? null, owner ?? null]);
    return rows[0];
  }

  async updateDraft(id: string, revision: number, draft: RuleDraft, owner?: string) {
    return this.reviseDraft(id, revision, owner, 'rule_code=$4, title=$5, body=$6, status=$7',
      'archived_at IS NULL AND (source IS NULL OR rule_code=$4)', [draft.rule_code, draft.title, draft.body, draft.status]);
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
    )
    SELECT * FROM changed`, [id, revision, owner ?? null, ...values]);
    return rows[0] ?? null;
  }
}
