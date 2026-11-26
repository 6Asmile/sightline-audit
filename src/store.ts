import { Pool } from 'pg';
import { AuditError } from './config.ts';
import type { Prediction, Task } from './protocol.ts';
import type { auditUnit } from './audit.ts';
import type { BuildExecutor, Rule } from './artifacts.ts';

type RuleSource = { version: string; artifact: string };
export type RuleDraft = { title: string; rule_code: string; body: string; status: 'draft' | 'review' };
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
    CREATE TABLE IF NOT EXISTS competition_builds (
      id uuid PRIMARY KEY, workspace text NOT NULL, rule_id text NOT NULL, signature text NOT NULL, input jsonb NOT NULL,
      state text NOT NULL CHECK (state IN ('queued', 'running', 'built', 'error')),
      attempt integer NOT NULL DEFAULT 0, result jsonb, error_code text, error_message text,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE competition_builds DROP CONSTRAINT IF EXISTS competition_builds_workspace_rule_id_signature_key;
    ALTER TABLE competition_builds ADD COLUMN IF NOT EXISTS retry_of uuid;
    ALTER TABLE competition_builds ADD COLUMN IF NOT EXISTS resumed boolean NOT NULL DEFAULT false;
    CREATE UNIQUE INDEX IF NOT EXISTS competition_builds_effective_idx ON competition_builds(workspace,rule_id,signature) WHERE state<>'error';
    CREATE INDEX IF NOT EXISTS competition_builds_latest_idx ON competition_builds(workspace, rule_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS competition_imports (
      id uuid PRIMARY KEY, workspace text NOT NULL, report jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS competition_imports_latest_idx ON competition_imports(workspace,created_at DESC);
    CREATE TABLE IF NOT EXISTS competition_releases (
      workspace text PRIMARY KEY, revision integer NOT NULL DEFAULT 1, state jsonb NOT NULL
    )`).catch(() => {
      this.ready = undefined;
      throw new AuditError('postgres_unavailable', '无法连接项目 PostgreSQL 或初始化运行记录表');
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

  async start(id: string, task: Task, actor?: string, chatArtifact?: string, receipt?: { id: string; revision: number }) {
    await this.ensureTable();
    const result = await this.pool.query(`INSERT INTO audit_runs (run_id, audit_unit_id, rule_id, rule_version, state, actor, chat_task)
      VALUES ($1, $2, $3, $4, 'running', $5, $6) ON CONFLICT (run_id) DO NOTHING`,
    [id, task.audit_unit_id, task.rule_id, task.rule_version, actor ?? null, chatArtifact ? JSON.stringify({ task, artifact: chatArtifact, receipt }) : null]);
    return result.rowCount === 1;
  }

  async finish(id: string, result: Awaited<ReturnType<typeof auditUnit>>) {
    const { prediction, trace } = result;
    await this.pool.query(`UPDATE audit_runs SET state=$2, prediction=$3::jsonb, trace=$4::jsonb, finished_at=now()
      WHERE run_id=$1 AND state='running'`, [id, prediction.execution_status, JSON.stringify(prediction), JSON.stringify(trace)]);
  }

  async history(state?: string, query = '', actor?: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`SELECT run_id, audit_unit_id, rule_id, rule_version, state, created_at, finished_at,
      prediction->>'label' AS label, prediction->>'latency_ms' AS latency_ms FROM audit_runs
      WHERE ($1::text IS NULL OR state=$1) AND ($2='' OR strpos(lower(concat_ws(' ', run_id, audit_unit_id, rule_id, rule_version)), lower($2))>0)
        AND ($3::text IS NULL OR actor=$3)
      ORDER BY created_at DESC, run_id LIMIT 100`, [state ?? null, query, actor ?? null]);
    return rows;
  }

  async get(id: string, actor?: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`SELECT * FROM audit_runs WHERE run_id=$1 AND ($2::text IS NULL OR actor=$2)`, [id, actor ?? null]);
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
    const created = await this.pool.query('INSERT INTO competition_rules VALUES ($1,$2,$3::jsonb) ON CONFLICT DO NOTHING', values);
    if (created.rowCount) return 'imported';
    const { rows } = await this.pool.query<{ same: boolean }>('SELECT source=$3::jsonb AS same FROM competition_rules WHERE workspace=$1 AND rule_id=$2', values);
    return rows[0]?.same ? 'reused' : 'conflict';
  }

  async competitionRules(workspace: string, ruleId?: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query<{ source: Rule }>(`SELECT source FROM competition_rules
      WHERE workspace=$1 AND ($2::text IS NULL OR rule_id=$2) ORDER BY rule_id`, [workspace, ruleId]);
    return rows.map((row) => row.source);
  }

  async competitionStatus(workspace: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`SELECT r.rule_id, r.source->>'title' AS title, r.source->>'version' AS version,
      b.id, b.state, b.attempt, b.result, b.error_code, b.error_message,b.retry_of,b.resumed FROM competition_rules r
      LEFT JOIN LATERAL (SELECT id, state, attempt, result, error_code, error_message,retry_of,resumed FROM competition_builds
        WHERE workspace=r.workspace AND rule_id=r.rule_id ORDER BY created_at DESC, id DESC LIMIT 1) b ON true
      WHERE r.workspace=$1 ORDER BY r.rule_id`, [workspace]);
    return rows;
  }

  async queueBuilds(workspace: string, jobs: { id: string; rule_id: string; signature: string; legacy_signature: string; input: BuildJob['input'] }[]) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`INSERT INTO competition_builds(id,workspace,rule_id,signature,input,state,retry_of)
      SELECT j.id,$1,j.rule_id,j.signature,j.input,'queued',
        (SELECT prior.id FROM competition_builds prior WHERE prior.workspace=$1 AND prior.rule_id=j.rule_id
          AND prior.signature IN (j.signature,j.legacy_signature) AND prior.state='error'
          ORDER BY (prior.signature=j.signature) DESC,prior.created_at DESC,prior.id DESC LIMIT 1)
      FROM jsonb_to_recordset($2::jsonb) j(id uuid,rule_id text,signature text,legacy_signature text,input jsonb)
      ON CONFLICT (workspace,rule_id,signature) WHERE state<>'error' DO NOTHING RETURNING id`, [workspace, JSON.stringify(jobs)]);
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
      WHERE id=(SELECT id FROM competition_builds WHERE workspace=$1 AND state='queued' ORDER BY created_at,rule_id LIMIT 1)
      RETURNING id,rule_id,input`, [workspace]);
    return rows[0];
  }

  async finishBuild(id: string, result: unknown, failure?: AuditError) {
    await this.pool.query(`UPDATE competition_builds SET state=$2,result=$3::jsonb,error_code=$4,error_message=$5,updated_at=now()
      WHERE id=$1 AND state='running'`, [id, failure ? 'error' : 'built', JSON.stringify(result), failure?.code, failure?.message]);
  }

  async listDrafts(query: string, deleted: boolean) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`SELECT id, rule_code, title, status, revision, updated_at, source FROM rule_drafts
      WHERE (archived_at IS NOT NULL)=$2 AND ($1='' OR strpos(lower(concat_ws(' ', rule_code, title, body, source->>'version', source->>'artifact')), lower($1))>0)
      ORDER BY updated_at DESC, id LIMIT 100`, [query, deleted]);
    return rows;
  }

  async draft(id: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query('SELECT * FROM rule_drafts WHERE id=$1 AND archived_at IS NULL', [id]);
    return rows[0] ?? null;
  }

  async draftHistory(id: string) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`SELECT snapshot FROM (
      SELECT revision, to_jsonb(d) AS snapshot FROM rule_drafts d WHERE id=$1
      UNION ALL SELECT revision, snapshot FROM rule_draft_revisions WHERE draft_id=$1
    ) AS history ORDER BY revision DESC`, [id]);
    return rows.map(row => row.snapshot);
  }

  async createDraft(id: string, draft: RuleDraft, source?: RuleSource) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`INSERT INTO rule_drafts(id, rule_code, title, body, status, source)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [id, draft.rule_code, draft.title, draft.body, draft.status, source ?? null]);
    return rows[0];
  }

  async updateDraft(id: string, revision: number, draft: RuleDraft) {
    return this.reviseDraft(id, revision, 'rule_code=$3, title=$4, body=$5, status=$6',
      'archived_at IS NULL AND (source IS NULL OR rule_code=$3)', [draft.rule_code, draft.title, draft.body, draft.status]);
  }

  async setDraftDeleted(id: string, revision: number, deleted: boolean) {
    return Boolean(await this.reviseDraft(id, revision, 'archived_at=CASE WHEN $3::boolean THEN now() ELSE NULL END',
      '(archived_at IS NULL)=$3', [deleted]));
  }

  private async reviseDraft(id: string, revision: number, fields: string, condition: string, values: unknown[]) {
    await this.ensureTable();
    const { rows } = await this.pool.query(`WITH old AS MATERIALIZED (
      SELECT id, revision, to_jsonb(d) AS snapshot FROM rule_drafts d WHERE id=$1 AND revision=$2
    ), changed AS (
      UPDATE rule_drafts SET ${fields}, updated_at=now(), revision=revision+1
      WHERE id=$1 AND revision=$2 AND ${condition} RETURNING *
    ), archived AS (
      INSERT INTO rule_draft_revisions(draft_id, revision, snapshot)
      SELECT old.id, old.revision, old.snapshot FROM old JOIN changed USING(id)
    )
    SELECT * FROM changed`, [id, revision, ...values]);
    return rows[0] ?? null;
  }
}
