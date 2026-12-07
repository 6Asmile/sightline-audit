import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAssistantMessageEventStream, normalizeContext } from '@earendil-works/pi-ai';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { AuditError, config } from '../src/config.ts';
import { toolIntent } from '../src/chat-intent.ts';
import { translateSupplier } from '../src/chat.ts';
import { createRunDeadline } from '../src/run-deadline.ts';
import { resilientStream } from '../src/runtime-transport.ts';
import { runAgent } from '../src/runtime.ts';

const hasCode = (code: string) => (error: unknown) => error instanceof AuditError && error.code === code;

test('an audit question about uploaded materials waits for confirmation', () => {
  assert.equal(toolIntent('能否按 R050 核验已上传的原图？','audit_uploaded_product',undefined,true),'confirm');
  assert.equal(toolIntent('能否按 R050 审核？','audit_uploaded_product'),'confirm');
  assert.equal(toolIntent('这个商品审核还缺什么？','run_product_audit'),'denied');
  assert.equal(toolIntent('请说明一下，先不要审核。','audit_uploaded_product',undefined,true),'denied');
  assert.equal(toolIntent('请先查询 R050，再正式审核附件。','audit_uploaded_product',undefined,true),'confirm');
});

test('the model budget stops ticking while concurrent approvals are pending', async () => {
  const deadline = createRunDeadline(80);
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  try {
    const a = deadline.waitForApproval(() => first.promise);
    const b = deadline.waitForApproval(() => second.promise);
    first.resolve();
    await a;
    await delay(105);
    assert.equal(deadline.signal.aborted,false);
    second.resolve();
    await b;
    await delay(105);
    assert.equal(deadline.signal.reason?.name,'TimeoutError');
  } finally { deadline.close(); }
});

test('runAgent reports an expired deadline as timeout and a user abort as cancellation', async t => {
  const dir = await mkdtemp(join(tmpdir(),'o2-runtime-timeout-'));
  t.after(() => rm(dir,{force:true,recursive:true}));
  const cfg = config({OPENAI_API_KEY:'fixture',OPENAI_BASE_URL:'http://127.0.0.1:1/v1'});
  cfg.data = dir;
  const options = { role:'rule' as const, system:'fixture', prompt:'fixture' };
  const expired = AbortSignal.abort(new DOMException('limit','TimeoutError'));
  await assert.rejects(runAgent(cfg,{...options,signal:expired}),hasCode('model_timeout'));
  await assert.rejects(runAgent(cfg,{...options,deadline:expired,sessionTimeoutMs:10}),hasCode('session_timeout'));
  await assert.rejects(runAgent(cfg,{...options,signal:AbortSignal.abort()}),hasCode('cancelled'));
});

test('supplier translation uses the active conversation model, falls back, and explains timeouts', async () => {
  const cfg = config({OPENAI_API_KEY:'fixture',OPENAI_BASE_URL:'http://127.0.0.1:1/v1',AUDIT_VISION_MODEL:'fixture-vision',AUDIT_RULE_MODEL:'fixture-rule'});
  const seen: unknown[] = [];
  const translate: typeof runAgent = async (_cfg, options) => {
    seen.push([options.role,options.modelId,options.reasoningMode]);
    if (options.role==='rule') throw new AuditError('model_failed','connection reset');
    return { text:'Please retake page 1.',turns:1,modelId:'fixture-vision',sessionId:'fixture' };
  };
  assert.equal(await translateSupplier(cfg,'请补拍第 1 页',undefined,'vision',translate),'Please retake page 1.');
  assert.deepEqual(seen,[['vision','fixture-vision','off']]);
  seen.length = 0;
  await translateSupplier(cfg,'请补拍第 1 页',undefined,undefined,translate);
  assert.deepEqual(seen.map(row=>(row as string[])[0]),['rule','vision']);
  await assert.rejects(translateSupplier(cfg,'请补拍',undefined,undefined,async () => {
    throw new AuditError('model_timeout','模型运行超时');
  }),{code:'model_timeout',message:'英文翻译超时，可重试或直接手动填写英文说明。'});
});

test('first-stream resets retry only before output and preserve streaming after text starts', async () => {
  const model = { api:'openai-completions', provider:'fixture', id:'model' } as Parameters<StreamFn>[0];
  const message: AssistantMessage = {role:'assistant', api:model.api, provider:model.provider, model:model.id, content:[], stopReason:'error', timestamp:0,
    usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
  const collect = async (stream: StreamFn) => {
    const events = [];
    for await (const event of await stream(model,normalizeContext({messages:[]}))) events.push(event);
    return events;
  };
  let attempts = 0;
  const retries: string[] = [];
  const failThenSucceed: StreamFn = () => {
    const stream = createAssistantMessageEventStream();
    if (++attempts===1) stream.push({type:'error',reason:'error',error:{...message,errorMessage:'ECONNRESET during TLS handshake'}});
    else stream.push({type:'done',reason:'stop',message:{...message,stopReason:'stop'}});
    return stream;
  };
  const result = await collect(resilientStream(failThenSucceed,2000,code=>retries.push(code),'before-output'));
  assert.equal(result.at(-1)?.type,'done');
  assert.deepEqual(retries,['transport_retry']);

  attempts = 0;
  const partial: StreamFn = () => {
    attempts++;
    const stream = createAssistantMessageEventStream();
    stream.push({type:'text_delta',contentIndex:0,delta:'已读',partial:{...message,content:[{type:'text',text:'已读'}]}});
    stream.push({type:'error',reason:'error',error:{...message,errorMessage:'fetch failed'}});
    return stream;
  };
  assert.deepEqual((await collect(resilientStream(partial,2000,undefined,'before-output'))).map(event=>event.type),['text_delta','error']);
  assert.equal(attempts,1);
});

test('B001 parallel versions are distinct from archived versions', async () => {
  const modulePath = new URL('../web/rule-versions.js',import.meta.url).href;
  const {ruleVersionState,ruleVersionHistoryLabel} = await import(modulePath);
  const three = {artifact_version:'v3.0',active:true};
  const threeOne = {artifact_version:'v3.1',active:true};
  const archived = {artifact_version:'v2.1',active:false};
  assert.equal(ruleVersionState(three,three.artifact_version),'当前生效');
  assert.equal(ruleVersionState(threeOne,three.artifact_version),'并行生效');
  assert.equal(ruleVersionState(three,threeOne.artifact_version),'并行生效');
  assert.equal(ruleVersionState(archived,three.artifact_version),'历史归档');
  assert.equal(ruleVersionHistoryLabel([threeOne,archived]),'其他生效与历史版本（2）');
  assert.equal(ruleVersionHistoryLabel([archived]),'历史版本（1）');
});
