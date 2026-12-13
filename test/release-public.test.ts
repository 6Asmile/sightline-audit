import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import { build } from '../src/artifacts.ts';
import { Releases } from '../src/releases.ts';
import { config } from '../src/config.ts';
import { auditInputs } from '../src/operations.ts';
import { atomicWrite, official, packagePath } from '../src/protocol.ts';
import { startWorkbench } from '../src/workbench.ts';
import { adminPath, authPayload, testCaptcha } from './auth-fixture.ts';
import { WorkbenchAuth } from '../src/auth.ts';

test('release polling exposes a finished check only after the matching worker unlocks switching', { timeout: 5000 }, async () => {
  const finishing = Promise.withResolvers<void>();
  const unlock = Promise.withResolvers<void>();
  const checked = Promise.withResolvers<void>();
  const job = { id: randomUUID(), version: randomUUID(), scope: 'focused', state: 'running' as const };
  let saved = false;
  let delayed = false;
  const store = {
    async releaseState() {
      // Pause only the final telemetry read, after the transaction is visible to a poller.
      if (saved && !delayed) {
        delayed = true;
        finishing.resolve();
        await unlock.promise;
      }
      return { revision: 2, state: { candidates: [], switches: [], job: { ...job, state: saved ? 'done' : 'running' } } };
    },
  };
  const releases = new Releases(config(), undefined, '.', {} as never, [], store as never, { record() {} } as never);
  releases['runCheck'] = async () => { await checked.promise; saved = true; };
  releases['launch'](config(), job, {} as never, {} as never, {} as never, {} as never);
  try {
    assert.equal((await releases.list()).job?.state, 'running');
    checked.resolve();
    await finishing.promise;
    await assert.rejects(releases.switch(job.version), { code: 'check_busy' });
    const poll = releases.list().then(result => ({ state: result.job?.state, busy: releases.busy }));
    await new Promise<void>(resolve => setImmediate(resolve));
    unlock.resolve();
    assert.deepEqual(await poll, { state: 'done', busy: false });
  } finally {
    checked.resolve();
    unlock.resolve();
    await releases.close();
  }
});

const real = process.env.AUDIT_PRODUCT_REAL === '1';
test('public release lifecycle with live inference', { skip: !real, timeout: 300_000 }, async () => {
  const cfg = config();
  assert.ok(cfg.model.key, 'configured model key required');
  cfg.model.vision = 'qwen3-vl-plus';
  cfg.model.rule = 'qwen-plus';
  const root = await mkdtemp(join(tmpdir(), 'o2-release-live-'));
  cfg.data = root;
  const schema = 'o2_live_' + randomUUID().replaceAll('-', '');
  const database = new Pool();
  let app;
  try {
    await database.query(`CREATE SCHEMA ${schema}`);
    process.env.PGOPTIONS = `-c search_path=${schema}`;
    const input = packagePath(cfg, '03_公开开发集', 'inputs', 'audit_inputs.jsonl');
    const artifacts = join(root, 'baseline');
    const frozen = await build(cfg, packagePath(cfg, '04_最小对接样例', 'rules.jsonl'), packagePath(cfg, '04_最小对接样例', 'config.json'), artifacts);
    const unit = auditInputs(cfg, input).find(([task]) => task.rule_id === 'R060')![0];
    app = await startWorkbench(cfg, { input, artifacts, port: 0, captchaCode: testCaptcha });
    const url = app.url;
    let cookie = '';
    async function api(path: string, body?: unknown, method = body ? 'POST' : 'GET') {
      const endpoint = adminPath(path);
      if (body && path === '/api/auth/register') body = await authPayload(url, endpoint, body as Record<string, unknown>);
      const response = await fetch(url + endpoint, { method, headers: { cookie, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      const data = await response.json();
      assert.ok(response.ok, `${method} ${path}: ${JSON.stringify(data)}`);
      if (path === '/api/auth/register') cookie = response.headers.get('set-cookie')!.split(';')[0];
      return data;
    }
    const { invite } = await new WorkbenchAuth(cfg.data, '').issueOperatorInvite('qa-live');
    await api('/api/auth/register', { username: 'qa-live', password: 'temporary-fixture-password', invite });
    const baseline = await api('/api/task?unit=' + unit.audit_unit_id);
    await api('/api/releases/plugins', { id: 'evidence', enabled: false }, 'PATCH');
    const feedback = await api('/api/releases/sample-feedback');
    assert.equal(feedback.base_artifact_sha256, frozen.digest);
    feedback.items = [{
      packet_id: randomUUID(), audit_unit_id: unit.audit_unit_id, teacher_source: 'public release fixture',
      teacher_proposal: '复核原文：本规则及任务附件未定义\u201c较小\u201d的尺寸范围或判别方法。',
    }];
    const version = await api('/api/releases/candidate', { feedback });
    assert.equal(version.action, 'changed');
    const job = await api('/api/releases/check', { id: version.id, scope: 'focused' });
    for (;;) {
      const current = await api('/api/releases');
      if (current.job.state === 'running') { await delay(800); continue; }
      assert.equal(current.job.state, 'done', JSON.stringify(current.job));
      break;
    }
    const report = await api('/api/releases/report/' + job.id);
    const release = { version, report, original_rule_artifact: baseline.version, active_run: null as unknown, rollback_run: null as unknown };
    const evidenceDir = process.env.AUDIT_ACCEPTANCE_OUTPUT;
    const save = async () => {
      if (evidenceDir) await atomicWrite(join(evidenceDir, 'real-public-release.json'), JSON.stringify(release, null, 2) + '\n');
    };
    await save();
    const enabled = Object.fromEntries(report.plugins.map((plugin: { id: string; enabled: boolean }) => [plugin.id, plugin.enabled]));
    assert.deepEqual(enabled, { quality: true, evidence: false });
    assert.equal(report.comparison.gate.promotion_eligible, true, JSON.stringify({ fixed: report.comparison.fixed_ids, newErrors: report.comparison.new_error_ids, gate: report.comparison.gate }));
    await api('/api/releases/active', { id: version.id }, 'PATCH');
    const active = await api('/api/runs', { audit_unit_id: unit.audit_unit_id, run_id: randomUUID() });
    assert.equal(active.prediction.execution_status, 'completed');
    assert.notEqual(active.prediction.artifact_version, baseline.version);
    assert.deepEqual(active.trace.policy_checks, ['threshold_gap']);
    const old = await api('/api/releases/active', { id: 'baseline' }, 'PATCH');
    assert.equal(old.digest, frozen.digest);
    const rollback = await api('/api/runs', { audit_unit_id: unit.audit_unit_id, run_id: randomUUID() });
    assert.equal(rollback.prediction.execution_status, 'completed');
    assert.equal(rollback.prediction.artifact_version, baseline.version);
    release.active_run = active;
    release.rollback_run = rollback;
    await save();
    assert.equal(official(cfg, 'hash', [artifacts]), frozen.digest);
    if (evidenceDir) assert.ok(await readFile(join(evidenceDir, 'real-public-release.json'), 'utf8'));
  } finally {
    if (app) { app.close(); await app.closed; }
    await database.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await database.end();
    await rm(root, { recursive: true, force: true });
  }
});
