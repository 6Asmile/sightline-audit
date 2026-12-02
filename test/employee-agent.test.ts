import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { readCatalogTable } from '../src/chat-intake.ts';
import { toolIntent } from '../src/chat-intent.ts';
import { config } from '../src/config.ts';
import { applyProfiles, presets, resolveChatModel, type Profile } from '../src/model-profiles.ts';
import { recognizeImage } from '../src/models.ts';

test('auto OCR falls back after native 401, including for a selected conversation model', async t => {
  const requests: {path:string;key?:string;model:string}[] = [];
  const mock = createServer(async (request,response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part);
    const body=JSON.parse(Buffer.concat(parts).toString());
    requests.push({path:request.url!,key:request.headers.authorization,model:body.model});
    if (request.url?.startsWith('/native/')) { response.writeHead(401).end(); return; }
    response.end(JSON.stringify({
      choices:[{message:{content:JSON.stringify({lines:[{text:'SKU 123',bbox_2d:[100,200,600,700]}]})}}],
      usage:{prompt_tokens:9,completion_tokens:6},
    }));
  });
  mock.listen(0,'127.0.0.1');
  await once(mock,'listening');
  t.after(() => mock.close());
  const address=mock.address();
  assert.ok(address && typeof address!=='string');
  const root='http://127.0.0.1:'+address.port;
  const native:Profile={...presets[0],nativeUrl:root+'/native',url:root+'/native/chat',key:'stale'};
  const vision:Profile={id:'custom-fixture',name:'测试视觉供应商',kind:'compatible',url:root+'/v1',key:'vision',
    vision:'vision-default',rule:'text-default',ocr:'',models:[{id:'vision-picked',role:'vision'}]};
  const image={type:'image',mimeType:'image/png',data:'YQ=='} as const;
  const base=config({});
  const health:string[][]=[];
  base.model.onHealth=(model,id,code)=>{if (code) health.push([model.providerId ?? '',id,code]);};
  const profiles={active:vision.id,ocr:'auto',fixed:false,profiles:[native,vision]};
  const cfg=applyProfiles(base,profiles);
  const expected={content:[{lines:[{text:'SKU 123',bbox:[.1,.2,.6,.7]}]}],usage:{input:9,output:6}};
  assert.deepEqual(await recognizeImage(cfg,image),{model:'vision-default',...expected});
  const selection=resolveChatModel(applyProfiles(base,{...profiles,active:native.id}),'custom-fixture:vision:vision-picked');
  assert.deepEqual(await recognizeImage(selection.cfg,image),{model:'vision-picked',...expected});
  assert.deepEqual(requests.map(row=>[row.key,row.model]),[
    ['Bearer stale',native.ocr],['Bearer vision','vision-default'],['Bearer stale',native.ocr],['Bearer vision','vision-picked'],
  ]);
  assert.deepEqual(health,[[native.id,native.ocr,'ocr_http_401'],[native.id,native.ocr,'ocr_http_401']]);
  await assert.rejects(recognizeImage(applyProfiles(base,{...profiles,ocr:native.id}),image),{code:'ocr_http_401'});
  assert.equal(requests.length,5);
  assert.equal(presets.find(item=>item.kind==='deepseek')?.vision,'');
  assert.equal(presets.find(item=>item.kind==='deepseek')?.rule,'deepseek-chat');
});

test('employee tool intent distinguishes an action, a query, and a veto', () => {
  const cases = [
    ['mark_supplier_case_sent','标记这张补拍单已发给供应商','先别标记为已发'],
    ['cancel_supplier_case','取消这张补拍单','不要取消这张补拍单'],
    ['submit_rule_feedback','反馈一下 B001 规则问题','先别提交规则反馈'],
    ['retry_audit_run','重试失败审单','暂缓重试失败审单'],
    ['import_catalog_products','导入刚才的 Excel 商品清单','先不要导入清单'],
  ];
  for (const [tool,action,veto] of cases) {
    assert.equal(toolIntent(action,tool),'requested',tool);
    assert.equal(toolIntent('如何'+action+'？',tool),'denied',tool);
    assert.equal(toolIntent(veto,tool),'denied',tool);
  }
  assert.equal(toolIntent('请提交 R001 的规则反馈：包装标签模糊时需要补拍哪个角度？','submit_rule_feedback'),'requested');
  assert.equal(toolIntent('先别提交规则反馈：包装标签模糊时需要补拍哪个角度？','submit_rule_feedback'),'denied');
  assert.equal(toolIntent('请查询规则反馈进度','list_my_rule_feedback'),'read');
  assert.equal(toolIntent('请查今日待办','get_my_workbench_summary'),'read');
});

test('catalog intake preserves sparse XLSX columns and quoted CSV data and enforces the row cap', async () => {
  const row={audit_unit_id:'',sku:'00017',product_name:'包装, 大号',rule_id:'R001'};
  const table='sku,rule_id,product_name\r\n00017,R001,"包装, 大号"\r\n';
  assert.deepEqual(await readCatalogTable('catalog.csv', Buffer.from('\uFEFF'+table)),[row]);
  await assert.rejects(readCatalogTable('catalog.csv',Buffer.from('sku\n'+'A\n'.repeat(501))),{code:'bad_request'});
  const sheet='<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>sku</t></is></c><c r="C1" t="inlineStr"><is><t>rule_id</t></is></c><c r="E1" t="inlineStr"><is><t>product_name</t></is></c></row><row><c r="A2" t="inlineStr"><is><t>00017</t></is></c><c r="C2" t="inlineStr"><is><t>R001</t></is></c><c r="E2" t="inlineStr"><is><t>包装, 大号</t></is></c></row></sheetData></worksheet>';
  const file=spawnSync(process.platform==='win32'?'python':'python3',['-c',
    'import sys,zipfile; z=zipfile.ZipFile(sys.stdout.buffer,"w"); z.writestr("xl/worksheets/sheet1.xml",sys.stdin.read()); z.close()'],{input:sheet});
  assert.equal(file.status,0);
  assert.deepEqual(await readCatalogTable('catalog.xlsx',file.stdout),[row]);
});
