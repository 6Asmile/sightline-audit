import {traceJson} from './agent/decision-trace.ts';
import { actionId } from './action-id.ts';
import { workerHost, exitedWorkers } from './worker-owner.ts';
import type { IntakeFile } from './chat-intake.ts';
import type { SupplierBrief } from './supplier.ts';
import { createHash, randomUUID } from 'node:crypto';
import { Pool, type PoolClient, type PoolConfig } from 'pg';
import { AuditError } from './config.ts';
import { pgTransaction, poolOptions } from './postgres.ts';

export type ChatMode = 'full' | 'llm' | 'manual' | 'dialogue';
export type ChatFile = { id: string; name: string; media_type: string; size: number; pages?: number };
export type ChatStep = { kind: string; at: string; tool?: string; ok?: boolean; detail?: string; cancelled?: true;
  approval?:{origin:'operation'|'pause'|'policy';call_ref:string;binding?:string;issue?:string;revision?:number;
    arg_digest?:string;invocation_ref?:string;outcome?:'allowed'|'skipped'|'expired'|'blocked'} };
type TurnEnd={intent?:string;clarification:boolean;refused:string[];elapsed_ms:number;
  pending_issues?:string[];failure_code?:string;saved_drafts?:string[];
  delivery?:{id:string;intent?:string;status:string}[]};
type AuditReceipt = {run: string; issue?:string; pending?:string[]; answer: string; step: ChatStep};
export type ApprovalPreview = { target: string; current_state: string; after_state: string; risk?: string };
export type ChatApproval = { id: string; tool: string; detail: string; preview?: ApprovalPreview };
export type ChatSession = {
  id: string; title: string; mode: ChatMode; model: string; fork_id: string | null; updated_at: Date;
  pinned_at: Date | null; archived_at: Date | null;
};
export type ChatTurn = {
  id: string; prompt: string; answer: string; files: ChatFile[]; steps: ChatStep[]; mode: ChatMode; model: string;
  state: 'running' | 'completed' | 'error' | 'cancelled'; error: string | null; started_at: Date; finished_at: Date | null;
};

export type ChatSubmission = { prompt: string } & (
  { kind: 'append'; files: string[]; mode: ChatMode; model: string; product?: string } |
  { kind: 'replace'; target: string }
);

export type SupplierCase = { id: string; brief: SupplierBrief; state: 'to_send' | 'waiting' | 'review' | 'closed' | 'cancelled';
  revision: number; receipt: ChatFile | null; review_note: string; review_note_en: string | null; recheck_run_id: string | null; recheck_error: string | null; recheck_pending: boolean; recheck_page: number | null; updated_at: Date };
export type OperatorSupplierCase = SupplierCase & { owner: string; employee: string };
const caseFields = 'id,brief,state,revision,receipt,review_note,review_note_en,recheck_run_id,recheck_error,recheck_page,updated_at,(recheck_until > now()) IS TRUE AS recheck_pending';
const stripRolePrefix = (owner: string) => owner.replace(/^~(?:employee|operator)~/, '');

type SupplierChange = { name: string; type: string; bytes: Buffer; pages?: number } |
  { accept: boolean; note: string; noteEn?: string; verifiedRun?: string } | { action: 'sent' | 'cancel' };

function supplierAction(owner:string, id:string, revision:number, change:SupplierChange) {
  const input = 'bytes' in change ? { name:change.name, type:change.type, digest:createHash('sha256').update(change.bytes).digest('hex') } :
    'accept' in change ? {accept:change.accept,note:change.note,noteEn:change.noteEn} : change;
  return actionId('supplier',owner,id,revision,input);
}

async function logCaseTurn(client: PoolClient, id: string, prompt: string, answer: string, tool: string, files: ChatFile[] = []) {
  const at = new Date().toISOString();
  const steps = [{ kind: 'tool_start', tool, at }, { kind: 'tool_end', tool, ok: true, at }, { kind: 'supplier_case', tool, detail: id, at }];
  await client.query(`INSERT INTO o2_chat_turns(id,session_id,prompt,answer,files,steps,mode,model,state,deadline,finished_at)
    VALUES ($1,$2,$3,$4,$5,$6,'manual','rule','completed',now(),now())`,
    [randomUUID(),id,prompt,answer,JSON.stringify(files),JSON.stringify(steps)]);
  await client.query('UPDATE o2_chat_sessions SET updated_at=now() WHERE id=$1',[id]);
}

const fields = 'id,title,mode,model,fork_id,updated_at,pinned_at,archived_at';
const turnFields = 'id,prompt,answer,files,steps,mode,model,state,error,started_at,finished_at';
const missing = () => new AuditError('chat_missing', '此会话已不存在。');

// Recover only receipts atomically written to this very turn. A checkpoint may already contain some cards.
function interruptedTurn(state: 'error' | 'cancelled', messageParameter: '$2' | '$3') {
  const unfinished="audit_receipts='[]' OR coalesce(jsonb_array_length(audit_receipts->-1->'pending'),0)>0";
  return `state=CASE WHEN ${unfinished} THEN '${state}' ELSE 'completed' END,
    error=CASE WHEN ${unfinished} THEN ${messageParameter}::text ELSE NULL END, finished_at=now(),
    answer=coalesce((SELECT string_agg(r->>'answer', E'\\n' ORDER BY n)
      FROM jsonb_array_elements(audit_receipts) WITH ORDINALITY AS receipts(r,n)), answer)
      || CASE WHEN coalesce(jsonb_array_length(audit_receipts->-1->'pending'),0)>0
         THEN E'\\n\\n还有 ' || jsonb_array_length(audit_receipts->-1->'pending')::text || ' 项未登记。' ELSE '' END,
    steps=steps || coalesce((SELECT jsonb_agg(r->'step' ORDER BY n)
      FROM jsonb_array_elements(audit_receipts) WITH ORDINALITY AS receipts(r,n)
      WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(steps) s
        WHERE s->>'kind'='audit_result' AND strpos(s->>'detail', r->>'run')>0)), '[]'::jsonb)`;
}

const titleSuffix = /(?: \([1-9]\d*\)| · 分支(?: [1-9]\d*)?)+$/u;

function titleParts(title: string) {
  const suffix = title.match(titleSuffix)?.[0] ?? '';
  const number = [...suffix.matchAll(/ \(([1-9]\d*)\)| · 分支(?: ([1-9]\d*))?/gu)]
    .reduce((last, part) => Math.max(last + 1, Number(part[1] ?? part[2] ?? 1)), 0);
  return Number.isSafeInteger(number+1) ? {base:title.slice(0,title.length-suffix.length),number} : {base:title,number:0};
}

async function lockSessionTitles(client: PoolClient, owner: string) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2))',[owner]);
}

async function sessionTitle(client: PoolClient, owner: string, requested: string, options: { exclude?: string; fork?: boolean; archived?: boolean } = {}) {
  const { base, number } = titleParts(requested.trim());
  const { rows } = await client.query<{title:string}>(
    'SELECT title FROM o2_chat_sessions WHERE owner=$1 AND NOT internal AND deleted_at IS NULL AND ($2::uuid IS NULL OR id<>$2) AND (archived_at IS NOT NULL)=$3',
    [owner,options.exclude ?? null,options.archived ?? false]);
  const numbered = (name: string, value: number) => {
    const suffix = ' ('+value+')';
    return name.slice(0,80-suffix.length).replace(/[\uD800-\uDBFF]$/u,'')+suffix;
  };
  const canonical = (title: string) => {
    const part = titleParts(title);
    return part.number ? numbered(part.base,part.number) : part.base;
  };
  const used = new Set(rows.map(({title})=>canonical(title)));
  const desired = options.fork ? base : canonical(requested.trim());
  if (!used.has(desired) && (!options.fork || !rows.some(({title})=>titleParts(title).base===base))) return desired;
  const last = rows.reduce((highest,{title})=>{
    const part = titleParts(title);
    const suffixLength = String(part.number).length + 3;
    return part.base === base || part.number && part.base === base.slice(0,80-suffixLength)
      ? Math.max(highest,part.number) : highest;
  },number);
  for (let next=last+1; ; next++) {
    const candidate = numbered(base,next);
    if (!used.has(candidate)) return candidate;
  }
}

export class ChatStore {
  private pool:Pool;
  private ready?: Promise<unknown>;
  private retiring = new Set<Promise<void>>();

  constructor(settings?:PoolConfig) {
    this.pool=new Pool(poolOptions('AUDIT_PG_CHAT_POOL_SIZE', 8, settings));
    this.observe(this.pool);
  }
  private observe(pool:Pool) {
    pool.on('error',()=>{ if(this.pool===pool) this.ready=undefined; });
  }
  async prepareDatabase(settings:PoolConfig) {
    const next=new ChatStore(settings);
    try {await next.open();return next;}
    catch(error) {await next.close();throw error;}
  }
  reconfigure(next:ChatStore) {
    const old=this.pool;
    this.pool=next.pool;
    this.ready=next.ready;
    this.observe(this.pool);
    const closing=old.end().catch(()=>{}).finally(()=>this.retiring.delete(closing));
    this.retiring.add(closing);
  }

  private async open() {
    const pool = this.pool;
    await (this.ready ??= pool.query(`
      CREATE TABLE IF NOT EXISTS o2_chat_sessions (
        id uuid PRIMARY KEY, owner text NOT NULL, title text NOT NULL, mode text NOT NULL,
        model text NOT NULL, fork_id uuid, updated_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE o2_chat_sessions ADD COLUMN IF NOT EXISTS pinned_at timestamptz;
      ALTER TABLE o2_chat_sessions ADD COLUMN IF NOT EXISTS internal boolean NOT NULL DEFAULT false;
      ALTER TABLE o2_chat_sessions ADD COLUMN IF NOT EXISTS archived_at timestamptz;
      ALTER TABLE o2_chat_sessions ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
      CREATE INDEX IF NOT EXISTS o2_chat_sessions_owner_idx ON o2_chat_sessions(owner,updated_at DESC);
      CREATE TABLE IF NOT EXISTS o2_supplier_cases (
        id uuid PRIMARY KEY REFERENCES o2_chat_sessions(id), owner text NOT NULL, request_key text NOT NULL,
        brief jsonb NOT NULL, state text NOT NULL DEFAULT 'to_send', revision integer NOT NULL DEFAULT 1,
        receipt jsonb, review_note text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(owner,request_key)
      );
      ALTER TABLE o2_supplier_cases ADD COLUMN IF NOT EXISTS recheck_run_id uuid, ADD COLUMN IF NOT EXISTS recheck_error text;
      ALTER TABLE o2_supplier_cases ADD COLUMN IF NOT EXISTS recheck_host text, ADD COLUMN IF NOT EXISTS recheck_pid integer,
        ADD COLUMN IF NOT EXISTS recheck_until timestamptz, ADD COLUMN IF NOT EXISTS review_note_en text,
        ADD COLUMN IF NOT EXISTS recheck_page integer;
      CREATE TABLE IF NOT EXISTS o2_supplier_actions (
        id uuid PRIMARY KEY, case_id uuid NOT NULL REFERENCES o2_supplier_cases(id) ON DELETE CASCADE,
        outcome jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE o2_supplier_cases ALTER COLUMN state SET DEFAULT 'to_send';
      ALTER TABLE o2_chat_sessions ADD COLUMN IF NOT EXISTS read_grants text[] NOT NULL DEFAULT '{}';
      CREATE TABLE IF NOT EXISTS o2_chat_turns (
        id uuid PRIMARY KEY, session_id uuid NOT NULL REFERENCES o2_chat_sessions(id),
        seq bigserial NOT NULL, prompt text NOT NULL, answer text NOT NULL DEFAULT '', files jsonb NOT NULL,
        steps jsonb NOT NULL DEFAULT '[]', mode text NOT NULL, model text NOT NULL,
        state text NOT NULL, error text, started_at timestamptz NOT NULL DEFAULT now(),
        finished_at timestamptz, deadline timestamptz NOT NULL
      );
      ALTER TABLE o2_chat_turns ADD COLUMN IF NOT EXISTS worker_host text, ADD COLUMN IF NOT EXISTS worker_pid integer,
        ADD COLUMN IF NOT EXISTS replaced_by uuid, ADD COLUMN IF NOT EXISTS product_ref text;
      ALTER TABLE o2_chat_turns ADD COLUMN IF NOT EXISTS audit_receipts jsonb NOT NULL DEFAULT '[]';
      ALTER TABLE o2_chat_turns ADD COLUMN IF NOT EXISTS audit_resume text,
        ADD COLUMN IF NOT EXISTS resume_ids uuid[] NOT NULL DEFAULT '{}';
      CREATE TABLE IF NOT EXISTS o2_chat_approvals (
        turn_id uuid NOT NULL REFERENCES o2_chat_turns(id), request_id text NOT NULL,
        tool text NOT NULL, detail text NOT NULL, rememberable boolean NOT NULL,
        state text NOT NULL DEFAULT 'pending', expires_at timestamptz NOT NULL, decided_at timestamptz,
        PRIMARY KEY(turn_id,request_id)
      );
      ALTER TABLE o2_chat_approvals ADD COLUMN IF NOT EXISTS preview jsonb;
      CREATE INDEX IF NOT EXISTS o2_chat_turns_order_idx ON o2_chat_turns(session_id,seq);
      CREATE UNIQUE INDEX IF NOT EXISTS o2_chat_turns_running_idx ON o2_chat_turns(session_id) WHERE state='running';
      CREATE TABLE IF NOT EXISTS o2_chat_files (
        id uuid PRIMARY KEY, session_id uuid NOT NULL REFERENCES o2_chat_sessions(id),
        owner text NOT NULL, name text NOT NULL, media_type text NOT NULL, size integer NOT NULL, bytes bytea NOT NULL
      );
      ALTER TABLE o2_chat_files ADD COLUMN IF NOT EXISTS expires_at timestamptz;
      CREATE INDEX IF NOT EXISTS o2_chat_files_owner_idx ON o2_chat_files(owner);
      CREATE INDEX IF NOT EXISTS o2_chat_files_expiring_idx ON o2_chat_files(expires_at) WHERE expires_at IS NOT NULL;
    `).catch(error => {
      if (this.pool === pool) this.ready = undefined;
      throw error;
    }));
  }

  private async transaction<T>(work: (client: PoolClient) => Promise<T>) {
    await this.open();
    return pgTransaction(this.pool, work);
  }

  async list(owner: string) {
    await this.open();
    return (await this.pool.query<ChatSession>(`SELECT ${fields} FROM o2_chat_sessions WHERE owner=$1 AND NOT internal AND deleted_at IS NULL ORDER BY updated_at DESC,id`, [owner])).rows;
  }

  async create(owner: string, title: string, mode: ChatMode, model: string) {
    return this.transaction(async client => {
      await lockSessionTitles(client,owner);
      const name = await sessionTitle(client,owner,title);
      const { rows: [session] } = await client.query<ChatSession>(
        'INSERT INTO o2_chat_sessions(id,owner,title,mode,model) VALUES ($1,$2,$3,$4,$5) RETURNING '+fields,
        [randomUUID(),owner,name,mode,model]);
      return session;
    });
  }

  async fileNames(owner: string, ids: string[]) {
    if (!ids.length) return new Map<string,string>();
    await this.open();
    const result = await this.pool.query<{id:string;name:string}>(
      'SELECT id,name FROM o2_chat_files WHERE owner=$1 AND id=ANY($2::uuid[])',[owner,ids]);
    return new Map(result.rows.map(row=>[row.id,row.name]));
  }

  async supplierCases(owner: string, state?: 'waiting' | 'review' | 'closed', detailed = false) {
    await this.open();
    if (detailed) return (await this.pool.query<Pick<SupplierCase,'id'|'state'|'revision'|'brief'|'receipt'|'updated_at'>>(
      `SELECT id,state,revision,brief-'letter' AS brief,receipt,updated_at FROM o2_supplier_cases
       WHERE owner=$1 AND ($2::text IS NULL OR state=$2) ORDER BY updated_at DESC,id LIMIT 50`,[owner,state ?? null])).rows;
    return (await this.pool.query(`SELECT id,state,updated_at,
      jsonb_build_object('unit',brief->>'unit','product',brief->>'product','note',brief->>'note','rule',brief->>'rule','version',brief->>'version','issue',brief->>'issue') AS brief
      FROM o2_supplier_cases WHERE owner=$1 ORDER BY updated_at DESC,id`,[owner])).rows;
  }

  async supplierTodos(owner: string) {
    await this.open();
    return (await this.pool.query<{id:string;state:'to_send'|'waiting'|'review';rule_id:string;rule_version:string;total:number}>(
      `SELECT id,state,rule_id,rule_version,total FROM (
        SELECT id,state,brief->>'rule' AS rule_id,brief->>'version' AS rule_version,
          count(*) OVER(PARTITION BY state)::int AS total,
          row_number() OVER(PARTITION BY state ORDER BY updated_at DESC,id) AS position
        FROM o2_supplier_cases WHERE owner=$1 AND state IN ('to_send','waiting','review')
      ) ranked WHERE position<=5 ORDER BY state,position`,[owner])).rows;
  }

  async supplierCase(owner: string, id: string) {
    await this.open();
    const result = await this.pool.query<SupplierCase>(`SELECT ${caseFields} FROM o2_supplier_cases WHERE owner=$1 AND id=$2`,[owner,id]);
    if (!result.rows[0]) throw missing();
    return result.rows[0];
  }

  async supplierCaseById(id: string): Promise<OperatorSupplierCase> {
    await this.open();
    const result = await this.pool.query<SupplierCase & { owner: string }>(
      `SELECT owner,${caseFields} FROM o2_supplier_cases WHERE id=$1`, [id]);
    const row = result.rows[0];
    if (!row) throw missing();
    return { ...row, employee: stripRolePrefix(row.owner) };
  }

  async allSupplierCases(options: { state?: string; employee?: string; query?: string } = {}) {
    await this.open();
    const state = options.state || null;
    const employee = options.employee?.trim().toLowerCase() || '';
    const query = options.query?.trim().toLowerCase() || '';
    const [{ rows: items }, { rows: summary }] = await Promise.all([
      this.pool.query<SupplierCase & { owner: string }>(`SELECT owner,id,state,revision,brief-'letter' AS brief,receipt,review_note,review_note_en,
        recheck_run_id,recheck_error,recheck_page,updated_at,(recheck_until > now()) IS TRUE AS recheck_pending
        FROM o2_supplier_cases
        WHERE ($1::text IS NULL OR state=$1)
          AND ($2='' OR lower(regexp_replace(owner,'^~(?:employee|operator)~',''))=$2)
          AND ($3='' OR strpos(lower(concat_ws(' ',regexp_replace(owner,'^~(?:employee|operator)~',''),brief->>'rule',brief->>'version',brief->>'unit',brief->>'note',review_note)),$3)>0)
        ORDER BY CASE state WHEN 'review' THEN 0 WHEN 'waiting' THEN 1 WHEN 'to_send' THEN 2 WHEN 'closed' THEN 3 ELSE 4 END,
          updated_at DESC, id LIMIT 200`, [state, employee, query]),
      this.pool.query<{ state: string; count: number }>('SELECT state,count(*)::int AS count FROM o2_supplier_cases GROUP BY state'),
    ]);
    const counts = { to_send: 0, waiting: 0, review: 0, closed: 0, cancelled: 0, total: 0 };
    for (const row of summary) {
      if (row.state in counts) counts[row.state as keyof typeof counts] = row.count;
      counts.total += row.count;
    }
    return { items: items.map((row) => ({ ...row, employee: stripRolePrefix(row.owner) })), counts };
  }

  async supplierCaseSummary() {
    await this.open();
    const { rows } = await this.pool.query<{ state: string; count: number }>(
      "SELECT state,count(*)::int AS count FROM o2_supplier_cases WHERE state IN ('to_send','waiting','review') GROUP BY state");
    const counts = { to_send: 0, waiting: 0, review: 0 };
    for (const row of rows) if (row.state in counts) counts[row.state as keyof typeof counts] = row.count;
    return { ...counts, pending: counts.to_send + counts.waiting + counts.review };
  }

  async remindSupplierCase(id: string, revision: number, operatorName: string, note: string): Promise<OperatorSupplierCase> {
    return this.transaction(async client => {
      const current = (await client.query<SupplierCase & { owner: string }>(`SELECT owner,${caseFields} FROM o2_supplier_cases WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!current) throw missing();
      if (current.revision !== revision) throw new AuditError('revision_conflict', '补证单已更新，请刷新后查看。');
      if (current.state === 'closed' || current.state === 'cancelled')
        throw new AuditError('revision_conflict', '已结束的补证单无需督办。');
      const tagged = `【运营督办 · ${operatorName}】${note}`;
      const { rows: [updated] } = await client.query<SupplierCase & { owner: string }>(`UPDATE o2_supplier_cases
        SET review_note=$2, revision=revision+1, updated_at=now()
        WHERE id=$1 RETURNING owner,${caseFields}`, [id, tagged]);
      await logCaseTurn(client, id, '运营督办提醒', tagged, 'operator_remind');
      return { ...updated, employee: stripRolePrefix(updated.owner) };
    });
  }

  async openSupplierCase(owner: string, key: string, brief: SupplierBrief, transaction?:PoolClient) {
    const save=async (client:PoolClient) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[owner + ':' + key]);
      const existing = (await client.query<SupplierCase>(`SELECT ${caseFields} FROM o2_supplier_cases WHERE owner=$1 AND request_key=$2`,[owner,key])).rows[0];
      if (existing) return existing;
      const product = brief.product ?? brief.unit;
      const pageKey = JSON.stringify([owner,product,brief.material,brief.page]);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1))',[pageKey]);
      const { rows:[open] } = await client.query<SupplierCase>(`SELECT ${caseFields} FROM o2_supplier_cases WHERE owner=$1
        AND coalesce(brief->>'product',brief->>'unit')=$2 AND brief->>'material'=$3 AND brief->>'page'=$4
        AND state IN ('to_send','waiting','review') ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
        [owner,product,brief.material,String(brief.page)]);
      if (open) {
        if (open.brief.artifact===brief.artifact && open.brief.issue===brief.issue && open.brief.note===brief.note &&
            open.brief.noteEn===brief.noteEn) return open;
        if (open.state!=='to_send') throw new AuditError('revision_conflict','这页已有补拍单在跟进，请打开对应的补拍记录。');
        const {rows:[updated]}=await client.query<SupplierCase>(`UPDATE o2_supplier_cases
          SET brief=$3,revision=revision+1,updated_at=now(),review_note='',review_note_en=NULL
          WHERE id=$1 AND owner=$2 RETURNING ${caseFields}`,[open.id,owner,JSON.stringify(brief)]);
        await logCaseTurn(client,open.id,'更新供应商补拍要求',brief.letter,'open_supplier_case');
        return updated;
      }
      const id = randomUUID();
      await lockSessionTitles(client,owner);
      const title = await sessionTitle(client,owner,('补证 · '+brief.rule+' · '+brief.note).slice(0,80));
      await client.query("INSERT INTO o2_chat_sessions(id,owner,title,mode,model) VALUES ($1,$2,$3,'llm','vision')",
        [id,owner,title]);
      const row = (await client.query<SupplierCase>(`INSERT INTO o2_supplier_cases(id,owner,request_key,brief,state) VALUES ($1,$2,$3,$4,'to_send') RETURNING ${caseFields}`,
        [id,owner,key,JSON.stringify(brief)])).rows[0];
      await logCaseTurn(client,id,'根据选定原页起草供应商补件要求',brief.letter,'open_supplier_case');
      return row;
    };
    if(transaction) await this.open();
    return transaction?save(transaction):this.transaction(save);
  }

  async linkRecheck(owner: string, id: string, revision: number, runId: string, conclusion: string, failed: boolean) {
    await this.transaction(async client => {
      const {rows:[current]} = await client.query<{recheck_run_id:string|null}>(
        "SELECT recheck_run_id FROM o2_supplier_cases WHERE owner=$1 AND id=$2 AND state='review' AND revision=$3 FOR UPDATE",
        [owner,id,revision]);
      if (!current) throw new AuditError('revision_conflict','补拍记录已更新，本次结论仍在审单记录中。');
      await client.query(`UPDATE o2_supplier_cases SET recheck_run_id=$2,recheck_error=$3,recheck_until=NULL WHERE id=$1`,
        [id,runId,failed ? conclusion : null]);
      if (current.recheck_run_id !== runId) await logCaseTurn(client,id,'核对供应商回件',conclusion,'recheck_supplier_receipt');
    });
  }

  async startReceiptReview(owner:string,id:string,revision:number,leaseMs:number,page?:number) {
    await this.open();
    const result = await this.pool.query(`UPDATE o2_supplier_cases
      SET recheck_host=$4,recheck_pid=$5,recheck_until=now()+$6*interval '1 millisecond',recheck_error=NULL,recheck_page=$7
      WHERE owner=$1 AND id=$2 AND revision=$3 AND state='review' AND coalesce(recheck_until,now())<=now()`,
      [owner,id,revision,workerHost,process.pid,leaseMs,page ?? null]);
    return result.rowCount===1;
  }

  async noteRecheckError(owner: string,id: string,revision: number,message: string) {
    await this.open();
    await this.pool.query("UPDATE o2_supplier_cases SET recheck_error=$4,recheck_until=NULL WHERE owner=$1 AND id=$2 AND revision=$3 AND state='review'",
      [owner,id,revision,message]);
  }

  async priorSupplierChange(owner: string, id: string, revision: number, change: SupplierChange) {
    await this.open();
    const {rows:[row]} = await this.pool.query<{outcome:SupplierCase}>(`SELECT a.outcome FROM o2_supplier_actions a
      JOIN o2_supplier_cases c ON c.id=a.case_id WHERE a.id=$1 AND c.owner=$2`, [supplierAction(owner,id,revision,change),owner]);
    return row?.outcome;
  }

  async changeSupplierCase(owner: string, id: string, revision: number, change: SupplierChange, actingTurn?: string) {
    const operation = supplierAction(owner,id,revision,change);
    return this.transaction(async client => {
      const current = (await client.query<SupplierCase>(`SELECT ${caseFields} FROM o2_supplier_cases WHERE id=$1 AND owner=$2 FOR UPDATE`,[id,owner])).rows[0];
      if (!current) throw missing();
      const {rows:[previous]} = await client.query<{outcome:SupplierCase}>('SELECT outcome FROM o2_supplier_actions WHERE id=$1',[operation]);
      if (previous) return previous.outcome;
      if (revision !== current.revision) throw new AuditError('revision_conflict','补证单已更新，请刷新后查看。');
      await client.query('SELECT id FROM o2_chat_sessions WHERE id=$1 FOR UPDATE',[id]);
      await this.reconcile(client,id);
      if ((await client.query("SELECT id FROM o2_chat_turns WHERE session_id=$1 AND state='running' AND id IS DISTINCT FROM $2::uuid",[id, actingTurn ?? null])).rowCount)
        throw new AuditError('chat_busy','会话正在运行，请在本轮结束后更新补证单。');
      let receipt = current.receipt;
      let next: SupplierCase['state'];
      let note = '';
      let noteEn: string | null = null;
      if ('action' in change) {
        if (current.state === 'closed' || current.state === 'cancelled' || change.action === 'sent' && current.state !== 'to_send')
          throw new AuditError('revision_conflict','补拍进度已更新，请重新打开。');
        next = change.action === 'sent' ? 'waiting' : 'cancelled';
        note = current.review_note;
        noteEn = current.review_note_en;
        await logCaseTurn(client,id,change.action === 'sent' ? '确认已发给供应商' : '取消补拍',
          change.action === 'sent' ? '等待供应商回件。' : '本次补拍已取消。','supplier_progress');
      } else if ('bytes' in change) {
        if (current.state !== 'waiting' && current.state !== 'to_send') throw new AuditError('revision_conflict','当前没有待补交的材料。');
        receipt = await this.insertFile(client,owner,id,change.name,change.type,change.bytes);
        if (change.pages) receipt.pages=change.pages;
        next = 'review';
        await logCaseTurn(client,id,'登记供应商回件','已登记「' + change.name + '」。请对照原页及待核字段复核回件。','register_supplier_receipt',[receipt]);
      } else {
        if (current.state !== 'review' || !receipt) throw new AuditError('revision_conflict','请先登记回件，再填写复核意见。');
        if (change.verifiedRun) {
          if (current.recheck_run_id !== change.verifiedRun)
            throw new AuditError('revision_conflict','复核结果已更新，请重新查看后确认。');
          const product = current.brief.product ?? current.brief.unit;
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2))',[JSON.stringify([owner,product])]);
          const {rows:[head]} = await client.query(`SELECT coalesce(h.revision,h.run_id) AS revision,
            coalesce(h.task,r.chat_task->'task') AS task FROM o2_product_material_heads h LEFT JOIN audit_runs r USING(run_id)
            WHERE h.owner=$1 AND h.product_unit=$2`,[owner,product]);
          const {rows:[verified]} = await client.query("SELECT chat_task->'receipt' AS receipt,chat_task->'task' AS task FROM audit_runs WHERE run_id=$1 AND actor=$2",[change.verifiedRun,owner]);
          if (!verified?.receipt || (verified.receipt.base ?? null) !== (head?.revision ?? null))
            throw new AuditError('revision_conflict','这件商品已有新材料，请用最新材料重新复核。');
          const task = {...verified.task,audit_unit_id:product,
            rule_id:head?.task?.rule_id ?? verified.task.rule_id,rule_version:head?.task?.rule_version ?? verified.task.rule_version};
          await client.query(`INSERT INTO o2_product_material_heads(owner,product_unit,run_id,task,revision) VALUES($1,$2,$3,$4,$3)
            ON CONFLICT(owner,product_unit) DO UPDATE SET run_id=excluded.run_id,task=excluded.task,
              revision=excluded.revision,accepted_at=clock_timestamp()`,[owner,product,change.verifiedRun,JSON.stringify(task)]);
        }
        next = change.accept ? 'closed' : 'to_send';
        note = change.note;
        noteEn = change.noteEn ?? null;
        await logCaseTurn(client,id,'提交员工复核意见',(change.accept ? '员工已确认收件并结单。' : '员工要求重新补件。') + '\n' + note,'review_supplier_receipt');
      }
      const updated = (await client.query<SupplierCase>(`UPDATE o2_supplier_cases SET state=$3,receipt=$4,review_note=$5,review_note_en=$6,recheck_run_id=CASE WHEN $3='closed' THEN recheck_run_id ELSE NULL END,revision=revision+1,updated_at=now(),recheck_error=NULL,recheck_until=NULL,recheck_page=NULL
        WHERE id=$1 AND owner=$2 RETURNING ${caseFields}`,[id,owner,next,JSON.stringify(receipt),note,noteEn])).rows[0];
      await client.query('INSERT INTO o2_supplier_actions(id,case_id,outcome) VALUES($1,$2,$3)',[operation,id,JSON.stringify(updated)]);
      return updated;
    });
  }

  async rename(owner: string, id: string, title: string) {
    return this.transaction(async client => {
      await lockSessionTitles(client,owner);
      const {rows:[current]} = await client.query<ChatSession>('SELECT archived_at FROM o2_chat_sessions WHERE owner=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',[owner,id]);
      if (!current) throw missing();
      const name = await sessionTitle(client,owner,title,{exclude:id,archived:Boolean(current.archived_at)});
      const { rows: [session] } = await client.query<ChatSession>(
        'UPDATE o2_chat_sessions SET title=$3,updated_at=now() WHERE owner=$1 AND id=$2 AND deleted_at IS NULL RETURNING '+fields,
        [owner,id,name]);
      if (!session) throw missing();
      return session;
    });
  }

  async organize(owner: string, id: string, { pinned, archived }: { pinned?: boolean; archived?: boolean }) {
    return this.transaction(async client => {
      if (archived !== undefined) await lockSessionTitles(client,owner);
      const {rows:[current]} = await client.query<Pick<ChatSession,'title'|'archived_at'>>(
        'SELECT title,archived_at FROM o2_chat_sessions WHERE owner=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',[owner,id]);
      if (!current) throw missing();
      const name = archived !== undefined && archived !== Boolean(current.archived_at)
        ? await sessionTitle(client,owner,current.title,{exclude:id,archived}) : current.title;
      const { rows: [session] } = await client.query<ChatSession>(`
      UPDATE o2_chat_sessions SET
        title = $5,
        pinned_at = CASE WHEN $3::boolean IS NULL THEN pinned_at WHEN $3 THEN COALESCE(pinned_at, now()) ELSE NULL END,
        archived_at = CASE WHEN $4::boolean IS NULL THEN archived_at WHEN $4 THEN COALESCE(archived_at, now()) ELSE NULL END
      WHERE owner=$1 AND id=$2 AND deleted_at IS NULL RETURNING ${fields}`, [owner, id, pinned ?? null, archived ?? null,name]);
      return session;
    });
  }

  async removeArchived(owner: string, id: string) {
    return this.transaction(async client => {
      const {rows:[session]} = await client.query<{archived_at: Date|null; deleted_at: Date|null}>(
        'SELECT archived_at,deleted_at FROM o2_chat_sessions WHERE owner=$1 AND id=$2 AND NOT internal FOR UPDATE',[owner,id]);
      if (!session) throw missing();
      if (session.deleted_at) return { id };
      if (!session.archived_at) throw new AuditError('chat_busy','请先归档会话。');
      await this.reconcile(client,id);
      const state = await client.query(`SELECT 1 FROM o2_chat_turns WHERE session_id=$1 AND state='running'
        UNION ALL SELECT 1 FROM o2_supplier_cases WHERE id=$1 AND state<>'closed'`,[id]);
      if (state.rowCount) throw new AuditError('chat_busy','请等本轮任务和供应商补拍结束后再删除。');
      await client.query('UPDATE o2_chat_sessions SET deleted_at=now() WHERE id=$1',[id]);
      return { id };
    });
  }

  private async reconcile(query: Pick<PoolClient, 'query'>, id: string) {
    await query.query(`WITH expired AS (
      UPDATE o2_chat_approvals a SET state='expired',decided_at=now() FROM o2_chat_turns t
      WHERE t.id=a.turn_id AND t.session_id=$1 AND a.state='pending' AND a.expires_at<=now() RETURNING a.turn_id
    ) UPDATE o2_chat_turns SET ${interruptedTurn('error', '$2')}
      WHERE session_id=$1 AND state='running' AND deadline<=now()`,[id, '本轮回复已中断，请重新发送。']);
  }

  async assertSession(owner: string, id: string) {
    await this.open();
    if (!(await this.pool.query('SELECT 1 FROM o2_chat_sessions WHERE id=$1 AND owner=$2 AND deleted_at IS NULL', [id, owner])).rowCount) throw missing();
  }

  async detail(owner: string, id: string) {
    await this.open();
    const { rows: [session] } = await this.pool.query<ChatSession>(`SELECT ${fields} FROM o2_chat_sessions WHERE owner=$1 AND id=$2 AND deleted_at IS NULL`, [owner, id]);
    if (!session) throw missing();
    await this.reconcile(this.pool, id);
    const { rows: turns } = await this.pool.query<ChatTurn>(`SELECT ${turnFields} FROM o2_chat_turns WHERE session_id=$1 AND replaced_by IS NULL ORDER BY seq`, [id]);
    const pending=(await this.pool.query<ChatApproval & {rememberable:boolean;expires_at:string}>(
      `SELECT a.request_id AS id,a.tool,a.detail,a.preview,a.rememberable,a.expires_at FROM o2_chat_approvals a
      JOIN o2_chat_turns t ON t.id=a.turn_id WHERE t.session_id=$1 AND t.state='running' AND a.state='pending'`,[id])).rows;
    return { session, turns, pending };
  }

  async branch(owner: string, id: string, through?: string, before = false) {
    return this.transaction(async (client) => {
      await lockSessionTitles(client,owner);
      const { rows: [parent] } = await client.query<ChatSession>(
        `SELECT ${fields} FROM o2_chat_sessions WHERE owner=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE`, [owner, id]);
      if (!parent) throw missing();
      await this.reconcile(client, id);
      const { rows } = await client.query<{ id: string; state: ChatTurn['state'] }>('SELECT id,state FROM o2_chat_turns WHERE session_id=$1 AND replaced_by IS NULL ORDER BY seq', [id]);
      if (rows.some((row) => row.state === 'running')) throw new AuditError('chat_busy', '请等待当前回复结束再创建分支。');
      const index = through ? rows.findIndex((row) => row.id === through) : rows.length - 1;
      if (through && index < 0) throw missing();
      const title = await sessionTitle(client,owner,parent.title,{fork:true});
      const { rows: [session] } = await client.query<ChatSession>(
        `INSERT INTO o2_chat_sessions(id,owner,title,mode,model,fork_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${fields}`,
        [randomUUID(), owner, title, parent.mode, parent.model, id]);
      const selected = rows.slice(0, Math.max(0, index + (before ? 0 : 1))).map((row) => row.id);
      await client.query(`INSERT INTO o2_chat_turns(id,session_id,prompt,answer,files,steps,mode,model,state,error,started_at,finished_at,deadline,product_ref)
        SELECT new_id,$1,prompt,answer,files,steps,mode,model,state,error,started_at,finished_at,deadline,product_ref FROM o2_chat_turns
        JOIN unnest($2::uuid[],$3::uuid[]) AS copied(old_id,new_id) ON id=old_id ORDER BY seq`,
        [session.id, selected, selected.map(() => randomUUID())]);
      return session;
    });
  }

  async uploadProductFiles(owner: string, id: string, files: IntakeFile[]) {
    await this.open();
    await this.pool.query(`INSERT INTO o2_chat_sessions(id,owner,title,mode,model,internal)
      VALUES($1,$2,'商品材料','llm','vision',true) ON CONFLICT(id) DO NOTHING`,[id,owner]);
    return this.uploadBatch(owner,id,files,false);
  }

  async productFile(owner: string, product: string, id: string) {
    await this.open();
    const {rows} = await this.pool.query<ChatFile & {bytes:Buffer}>(
      'SELECT id,name,media_type,size,bytes FROM o2_chat_files WHERE owner=$1 AND session_id=$2 AND id=$3',[owner,product,id]);
    if (!rows[0]) throw new AuditError('chat_file_missing','请选择这件商品上传的材料。');
    return rows[0];
  }

  async uploadBatch(owner: string, id: string, files: IntakeFile[], temporary = true) {
    return this.transaction(async (client) => {
      const lock = await client.query('SELECT id FROM o2_chat_sessions WHERE id=$1 AND owner=$2 AND deleted_at IS NULL FOR UPDATE', [id, owner]);
      if (!lock.rowCount) throw missing();
      const saved: ChatFile[] = [];
      for (const file of files) saved.push(await this.insertFile(client, owner, id, file.name, file.type, file.bytes, temporary));
      return saved;
    });
  }

  private async insertFile(client: PoolClient, owner: string, id: string, name: string, type: string, bytes: Buffer, temporary = false) {
    const { rows: [usage] } = await client.query<{ bytes: number }>(
        'SELECT coalesce(sum(size),0)::integer AS bytes FROM o2_chat_files WHERE session_id=$1', [id]);
    if (usage.bytes + bytes.length > 96 * 1024 * 1024) throw new AuditError('chat_file_quota', '此会话的文件空间已满，请新建会话。');
    const { rows: [file] } = await client.query<ChatFile>(
        `INSERT INTO o2_chat_files(id,session_id,owner,name,media_type,size,bytes,expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,CASE WHEN $8 THEN now()+interval '24 hours' END)
         RETURNING id,name,media_type,size`, [randomUUID(), id, owner, name, type, bytes.length, bytes, temporary]);
    return file;
  }

  async pruneUploads() {
    await this.open();
    const result = await this.pool.query(`WITH expired AS (
      SELECT f.id FROM o2_chat_files f WHERE f.expires_at <= now()
        AND NOT EXISTS (SELECT 1 FROM o2_chat_turns t WHERE t.files @> jsonb_build_array(jsonb_build_object('id',f.id::text)))
        AND NOT EXISTS (SELECT 1 FROM o2_supplier_cases c WHERE c.receipt->>'id'=f.id::text)
      ORDER BY f.expires_at LIMIT 100 FOR UPDATE OF f SKIP LOCKED
    ) DELETE FROM o2_chat_files f USING expired WHERE f.id=expired.id`);
    return result.rowCount ?? 0;
  }

  async file(owner: string, id: string) {
    await this.open();
    const { rows: [file] } = await this.pool.query<ChatFile & { bytes: Buffer }>(
      'SELECT id,name,media_type,size,bytes FROM o2_chat_files WHERE owner=$1 AND id=$2', [owner, id]);
    if (!file) throw new AuditError('chat_file_missing', '没有找到该文件。');
    return file;
  }

  /** Append the user's new instruction and newly uploaded files to this live turn only. */
  async supplement(owner:string, id:string, turn:ChatTurn, text:string, ids:string[]) {
    return this.transaction(async client=>{
      const {rows:added}=await client.query<ChatFile>(
        'UPDATE o2_chat_files SET expires_at=NULL WHERE owner=$1 AND session_id=$2 AND id=ANY($3::uuid[]) RETURNING id,name,media_type,size',
        [owner,id,ids]);
      if (added.length!==ids.length) throw new AuditError('chat_file_missing','请选择本会话的附件。');
      const files=[...turn.files,...ids.map(key=>added.find(f=>f.id===key)!)];
      const prompt=[turn.prompt,text].filter(Boolean).join('\n\n');
      if (files.length>24 || prompt.length>12000) throw new AuditError('bad_request','请拆分为多条消息。');
      const changed=await client.query(
        "UPDATE o2_chat_turns SET prompt=$3,files=$4 WHERE id=$1 AND session_id=$2 AND state='running' AND prompt=$5",
        [turn.id,id,prompt,JSON.stringify(files),turn.prompt]);
      if (!changed.rowCount) throw new AuditError('revision_conflict','这条回复已更新，请重新发送。');
      return {files,prompt,added};
    });
  }

  async start(owner: string, id: string, turnId: string, submission: ChatSubmission, lease: number) {
    return this.transaction(async (client) => {
      if (submission.kind !== 'replace') await lockSessionTitles(client,owner);
      const { rows: [session] } = await client.query<ChatSession & { read_grants: string[] }>(
        `SELECT ${fields},read_grants FROM o2_chat_sessions WHERE owner=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE`, [owner, id]);
      if (!session) throw missing();
      await this.reconcile(client, id);
      const { prompt } = submission;
      const {rows:[retried]}=await client.query<ChatTurn>(
        `SELECT ${turnFields} FROM o2_chat_turns WHERE session_id=$1 AND $2=ANY(resume_ids) AND replaced_by IS NULL`,
        [id,turnId]);
      if(retried){
        if(submission.kind!=='replace'||retried.id!==submission.target||retried.prompt!==prompt)
          throw new AuditError('revision_conflict','这条消息已更新，请刷新后再试。');
        return {turn:retried};
      }
      const { rows: [previous] } = await client.query<ChatTurn & { replaced_by: string | null }>(
        `SELECT ${turnFields},replaced_by FROM o2_chat_turns WHERE session_id=$1 AND id=$2`, [id, turnId]);
      const stale = () => new AuditError('revision_conflict', '这条消息已更新，请刷新后再试。');
      if (previous) {
        if (submission.kind === 'replace') {
          const replay = await client.query('SELECT 1 FROM o2_chat_turns WHERE session_id=$1 AND id=$2 AND replaced_by=$3',
            [id, submission.target, turnId]);
          if (previous.replaced_by || previous.prompt !== prompt || !replay.rowCount) throw stale();
        }
        const { replaced_by, ...turn } = previous;
        return { turn };
      }
      if ((await client.query("SELECT 1 FROM o2_chat_turns WHERE session_id=$1 AND state='running'", [id])).rowCount)
        throw new AuditError('chat_busy', '此会话已有回复在运行。');

      let resume:string|undefined,receiptIds:string[]|undefined;
      let seq: string | null = null;
      let files: ChatFile[];
      let mode: ChatMode, model: string, product: string | null;
      if (submission.kind === 'replace') {
        const { rows: [original] } = await client.query<Pick<ChatTurn,'mode'|'model'|'files'> & {
          seq: string; replaced_by: string | null; product_ref: string | null; checkpoint:string|null; audit_receipts:AuditReceipt[]; partial:boolean;
        }>(`SELECT seq,files,mode,model,product_ref,replaced_by,
          audit_receipts,(state IN ('error','cancelled') AND prompt=$3 AND audit_receipts<>'[]') AS partial,
          CASE WHEN state='error' AND prompt=$3 THEN audit_resume END AS checkpoint
          FROM o2_chat_turns WHERE session_id=$1 AND id=$2 FOR UPDATE`,
          [id, submission.target,prompt]);
        if (!original) throw new AuditError('chat_missing', '找不到这条消息。');
        if (original.replaced_by) throw stale();
        ({ seq, files, mode, model, product_ref:product } = original);
        // A replay of a partially written turn cannot start a second set of runs.
        if(original.partial&&!original.checkpoint) throw stale();
        if(original.checkpoint) {
          receiptIds=original.audit_receipts.map(r=>r.run);
          if(session.archived_at||session.mode!==mode||session.model!==model||
             (await client.query('SELECT 1 FROM o2_chat_turns WHERE session_id=$1 AND replaced_by IS NULL AND seq>$2 LIMIT 1',[id,seq])).rowCount)
            throw stale();
          resume=original.checkpoint;
        }
      } else {
        const { rows: found } = await client.query<ChatFile>(`WITH locked AS (
          SELECT f.id FROM o2_chat_files f WHERE f.owner=$1 AND f.id=ANY($2::uuid[])
            AND (f.session_id=$3 OR EXISTS (SELECT 1 FROM o2_chat_turns t WHERE t.session_id=$3
              AND t.replaced_by IS NULL AND t.files @> jsonb_build_array(jsonb_build_object('id',f.id::text))))
            ORDER BY f.id FOR UPDATE
        ) UPDATE o2_chat_files f SET expires_at=NULL FROM locked WHERE f.id=locked.id
          RETURNING f.id,f.name,f.media_type,f.size`, [owner, submission.files,id]);
        if (found.length !== submission.files.length) throw new AuditError('chat_file_missing', '有文件已失效，请重新添加。');
        files = submission.files.map(fileId => found.find(file => file.id === fileId)!);
        ({ mode, model } = submission);
        product = submission.product ?? null;
      }
      if (!prompt && (mode === 'dialogue' || !files.length))
        throw new AuditError('bad_request', '请输入消息内容。');

      const { rows: prior } = await client.query<ChatTurn & {product_ref:string|null}>(
        `SELECT ${turnFields},product_ref FROM o2_chat_turns WHERE session_id=$1 AND replaced_by IS NULL
         AND ($2::bigint IS NULL OR seq<$2) ORDER BY seq DESC LIMIT 25`, [id, seq]);
      // Keep the original task ID and budget. The retry ID deduplicates browser
      // retransmissions, including a response lost after this transaction commits.
      const { rows: [turn] } = resume&&submission.kind==='replace'
        ?await client.query<ChatTurn>(`UPDATE o2_chat_turns SET state='running',answer='',error=NULL,finished_at=NULL,
           deadline=now()+$4*interval '1 millisecond',worker_host=$5,worker_pid=$6,
           steps=CASE WHEN steps->-1->>'kind'='task_ended'
             THEN jsonb_set(steps,'{-1,kind}','"attempt_ended"') ELSE steps END,
           resume_ids=array_append(resume_ids,$3::uuid),audit_resume=NULL
           WHERE session_id=$1 AND id=$2 AND state='error' AND replaced_by IS NULL AND audit_resume IS NOT NULL
           RETURNING ${turnFields}`,[id,submission.target,turnId,lease,workerHost,process.pid])
        :await client.query<ChatTurn>(
        `INSERT INTO o2_chat_turns(id,session_id,prompt,files,mode,model,state,deadline,product_ref,seq,worker_host,worker_pid)
         VALUES ($1,$2,$3,$4,$5,$6,'running',now()+$7*interval '1 millisecond',$8,
           COALESCE($9::bigint,nextval(pg_get_serial_sequence('o2_chat_turns','seq'))),$10,$11)
         ON CONFLICT (id) DO NOTHING RETURNING ${turnFields}`,
        [turnId,id,prompt,JSON.stringify(files),mode,model,lease,product,seq,workerHost,process.pid]);
      if (!turn) throw new AuditError('bad_request', '消息标识已被使用。');
      if (submission.kind === 'replace') {
        if(!resume) await client.query('UPDATE o2_chat_turns SET replaced_by=$1,audit_resume=NULL WHERE session_id=$2 AND id=$3', [turnId,id,submission.target]);
        await client.query('UPDATE o2_chat_sessions SET updated_at=now() WHERE id=$1', [id]);
      } else {
        const draft = !prior.length && !session.fork_id && titleParts(session.title).base === '新会话';
        const firstTitle = (prompt || files[0]?.name || '').replace(/\s+/g,' ').trim().slice(0,42);
        const title = draft && firstTitle ? await sessionTitle(client,owner,firstTitle,{exclude:id,archived:Boolean(session.archived_at)}) : session.title;
        await client.query('UPDATE o2_chat_sessions SET title=$2,mode=$3,model=$4,updated_at=now() WHERE id=$1', [id,title,mode,model]);
      }
      // Stop at a product switch, including switches back to a previously selected item.
      const selected = product ?? prior.find(row=>row.product_ref)?.product_ref;
      const change = prior.findIndex(row=>row.product_ref && row.product_ref!==selected);
      const context = change<0 ? prior : prior.slice(0,change);
      return { turn, resume, receiptIds, prior:context.reverse(), product:product ?? undefined, grants:!resume&&mode === 'manual' ? session.read_grants : [] };
    });
  }

  async waitApproval(turnId:string,approval:ChatApproval,rememberable:boolean) {
    await this.open();
    await this.pool.query(`INSERT INTO o2_chat_approvals(turn_id,request_id,tool,detail,rememberable,preview,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,now()+interval '2 minutes')`,[turnId,approval.id,approval.tool,approval.detail,rememberable,approval.preview ?? null]);
  }

  async decideApproval(turnId:string,id:string,state:'allowed'|'skipped'|'expired',prompt?:string,remember=false) {
    // Claim the pending decision exactly once. A stale request cannot grant
    // today's operation or a remembered read for a later turn.
    return this.transaction(async client=>{
      const {rows:[decision]}=await client.query<{state:string;tool:string;session_id:string;rememberable:boolean}>(`
        UPDATE o2_chat_approvals a SET decided_at=now(),
          state=CASE WHEN t.state='running' AND a.expires_at>clock_timestamp() AND t.prompt=$4
                     THEN $3::text ELSE 'expired' END
        FROM o2_chat_turns t WHERE a.turn_id=t.id AND t.id=$1 AND a.request_id=$2 AND a.state='pending'
        RETURNING a.state,a.tool,t.session_id,a.rememberable`,[turnId,id,state,prompt]);
      if(!decision||decision.state==='expired') return false;
      if(remember&&decision.rememberable&&decision.state==='allowed')
        await client.query(`UPDATE o2_chat_sessions SET read_grants=array_append(read_grants,$2::text)
          WHERE id=$1 AND deleted_at IS NULL AND NOT $2::text=ANY(read_grants)`,[decision.session_id,decision.tool]);
      return true;
    });
  }

  async recoverLocal() {
    await this.open();
    const reviews = exitedWorkers((await this.pool.query(
      "SELECT DISTINCT recheck_pid AS worker_pid FROM o2_supplier_cases WHERE state='review' AND recheck_until IS NOT NULL AND recheck_host=$1",
      [workerHost])).rows);
    await this.pool.query(`UPDATE o2_supplier_cases SET recheck_until=NULL,
      recheck_error='上次复核已中断。材料已保存，可以继续复核。' WHERE state='review' AND recheck_until IS NOT NULL
      AND (recheck_until<=now() OR (recheck_host=$1 AND recheck_pid=ANY($2::integer[])))`,[workerHost,reviews]);
    const abandoned = exitedWorkers((await this.pool.query(
      "SELECT DISTINCT worker_pid FROM o2_chat_turns WHERE state='running' AND worker_host=$1",[workerHost])).rows);
    if (!abandoned.length) return;
    await this.pool.query(`WITH stopped AS (
      UPDATE o2_chat_turns SET ${interruptedTurn('error', '$3')}
      WHERE state='running' AND worker_host=$1 AND worker_pid=ANY($2::integer[]) RETURNING id)
      UPDATE o2_chat_approvals SET state='expired',decided_at=now() WHERE state='pending' AND turn_id IN (SELECT id FROM stopped)`,
    [workerHost,abandoned, '上次回复已中断，可以重新发送。']);
  }

  async cancelInterrupted(id:string) {
    const {rows:[worker]} = await this.pool.query('SELECT worker_host,worker_pid FROM o2_chat_turns WHERE id=$1 AND state=\'running\'',[id]);
    if (!worker || (worker.worker_host && (worker.worker_host !== workerHost ||
        worker.worker_pid !== process.pid && !exitedWorkers([worker]).length))) return false;
    const result = await this.pool.query(`WITH stopped AS (
      UPDATE o2_chat_turns SET ${interruptedTurn('cancelled', '$2')}
      WHERE id=$1 AND state='running' RETURNING id
    ), expired AS (
      UPDATE o2_chat_approvals SET state='expired',decided_at=now() WHERE turn_id IN (SELECT id FROM stopped) AND state='pending'
    ) SELECT id FROM stopped`,[id, '已停止本轮回复。']);
    return Boolean(result.rowCount);
  }

  async checkReferenceTurn(owner:string,session:string,turn:string) {
    await this.open();
    const {rowCount}=await this.pool.query(`SELECT 1 FROM o2_chat_turns t JOIN o2_chat_sessions s ON s.id=t.session_id
      WHERE s.owner=$1 AND s.id=$2 AND t.id=$3 AND t.state<>'running'`,[owner,session,turn]);
    if (!rowCount) throw missing();
  }

  async linkReference(owner:string,session:string,turn:string,kind:'supplier_case'|'audit_batch',tool:string,id:string) {
    const step={kind,tool,detail:id,ok:true,at:new Date().toISOString()};
    await this.pool.query(`UPDATE o2_chat_turns t SET steps=t.steps || $4::jsonb FROM o2_chat_sessions s
      WHERE s.id=t.session_id AND s.owner=$1 AND s.id=$2 AND t.id=$3 AND t.state<>'running'
      AND NOT t.steps @> $5::jsonb`,
      [owner,session,turn,JSON.stringify([step]),JSON.stringify([{kind,detail:id}])]);
  }

  async checkpoint(id: string, steps: ChatStep[]) {
    await this.open();
    await this.pool.query("UPDATE o2_chat_turns SET steps=$2 WHERE id=$1 AND jsonb_array_length(steps)<=jsonb_array_length($2::jsonb) AND state='running'",[id,JSON.stringify(steps)]);
  }

  async finish(id: string, state: ChatTurn['state'], answer: string, steps: ChatStep[], error: string | null, resume?:string, end?:TurnEnd) {
    return this.transaction(async client => {
      // Lock the same row as commitDraft. A lost tool response must not hide or contradict an accepted audit.
      const {rows: [live]} = await client.query<{audit_receipts: AuditReceipt[]}>(
        "SELECT audit_receipts FROM o2_chat_turns WHERE id=$1 AND state='running' FOR UPDATE", [id]);
      if (!live) return undefined;
      const attempted = state;
      const receipts = live.audit_receipts;
      const committed=new Set(receipts.map(r=>r.issue).filter(Boolean));
      const pending=(end?.pending_issues??receipts.at(-1)?.pending??[]).filter(issue=>!committed.has(issue));
      if (receipts.length) {
        const missing = new Map(receipts.map(r => [r.run, r.step]));
        for (const step of steps) {
          if (step.kind !== 'audit_result' || !step.detail || !step.ok) continue;
          try { missing.delete(JSON.parse(step.detail).run_id); }
          catch { /* The committed card is still available. */ }
        }
        if (state !== 'completed' || !answer.trim() || missing.size)
          answer = receipts.map(r => r.answer).join('\n\n');
        steps = [...steps, ...missing.values()];
        if(pending.length) answer+='\n\n还有 '+pending.length+' 项未登记。';
        if(!pending.length){
          state = 'completed';
          error = null;
        }
      }
      if(end) {
        // Derive the final event under the receipt lock, after restoring any
        // cards lost on the way back from the tool. Include non-draft reviews.
        const runs=new Set(receipts.map(r=>r.run));
        for(const step of steps) if(step.kind==='audit_result'&&step.ok&&step.detail) {
          try {
            const id=JSON.parse(step.detail).run_id;
            if(typeof id==='string'&&id) runs.add(id);
          } catch { /* A malformed card does not create a receipt. */ }
        }
        // A turn can finish normally with one declined or pending item.
        // Keep the conversational state and the receipt-backed state distinct.
        const delivery_state=receipts.length?(pending.length?'partial':'registered'):
          pending.length?'unregistered':runs.size?'other_receipt':end.saved_drafts?.length?'draft_saved':'no_receipt';
        steps=[...steps,{kind:'task_ended',at:new Date().toISOString(),ok:state==='completed',
          detail:traceJson({...end,delivery:end.delivery?.map(i=>committed.has(i.id)?{...i,status:'registered'}:i),state,...((end.pending_issues||pending.length)&&{delivery_state,pending_issues:pending,partial:!!(pending.length&&runs.size)}),receipts:[...runs],...(attempted!==state&&{attempted_state:attempted})})}];
      }
      const {rows: [turn]} = await client.query<ChatTurn>(
        `UPDATE o2_chat_turns SET state=$2,answer=$3,steps=$4,error=$5,finished_at=now(),audit_resume=$6
         WHERE id=$1 AND state='running' RETURNING ${turnFields}`, [id, state, answer, JSON.stringify(steps), error,state==='error'?resume??null:null]);
      return turn;
    });
  }

  async close() { await Promise.all([this.pool.end(),...this.retiring]); }
}
