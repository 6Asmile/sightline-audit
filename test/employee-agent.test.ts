import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { readCatalogTable } from '../src/chat-intake.ts';
import { capabilities, accessDecision, userLimits } from '../src/chat-intent.ts';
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
  const lines=[{text:'SKU 123',bbox:[.1,.2,.6,.7]}];
  const expected={content:[{lines}],lines,usage:{input:9,output:6},
    fallback:{from:'dashscope_native',to:'vision',code:'ocr_http_401',message:'OCR HTTP 401'}};
  assert.deepEqual(await recognizeImage(cfg,image),{model:'vision-default',...expected});
  const selection=resolveChatModel(applyProfiles(base,{...profiles,active:native.id}),'custom-fixture:vision:vision-picked');
  assert.deepEqual(await recognizeImage(selection.cfg,image),{model:'vision-picked',...expected});
  assert.deepEqual(requests.map(row=>[row.key,row.model]),[
    ['Bearer stale',native.ocr],['Bearer vision','vision-default'],['Bearer stale',native.ocr],['Bearer vision','vision-picked'],
  ]);
  assert.deepEqual(health,[[native.id,native.ocr,'ocr_http_401'],[native.id,native.ocr,'ocr_http_401']]);
  await assert.rejects(recognizeImage(applyProfiles(base,{...profiles,ocr:native.id}),image),{code:'ocr_http_401'});
  assert.equal(requests.length,5);
  assert.equal(presets.find(item=>item.kind==='deepseek')?.vision,'deepseek-flash');
  assert.equal(presets.find(item=>item.kind==='deepseek')?.rule,'deepseek-flash');
});

test('employee tool access separates reads, mandatory confirmation and vetoes', () => {
  function access(request:string,tool:string,accept?:boolean,phase:'propose'|'execute'='propose') {
    return accessDecision(capabilities.get(tool),'employee','full',userLimits(request),phase,undefined,accept);
  }
  assert.equal(access('执行操作','unregistered'), 'denied');
  const cases = [
    ['mark_supplier_case_sent','标记这张补拍单已发给供应商','先别标记为已发'],
    ['cancel_supplier_case','取消这张补拍单','不要取消这张补拍单'],
    ['submit_rule_feedback','反馈一下 B001 规则问题','先别提交规则反馈'],
    ['retry_audit_run','重试失败审单','暂缓重试失败审单'],
    ['import_catalog_products','导入刚才的 Excel 商品清单','先不要导入清单'],
  ];
  for (const [tool,action,veto] of cases) {
    assert.equal(access(action,tool),'confirm',tool);
    assert.equal(access('如何'+action+'？',tool,undefined,'execute'),'denied',tool);
    assert.equal(access(veto,tool),'denied',tool);
  }
  assert.equal(access('请提交 R001 的规则反馈：包装标签模糊时需要补拍哪个角度？','submit_rule_feedback'),'confirm');
  assert.equal(access('先别提交规则反馈：包装标签模糊时需要补拍哪个角度？','submit_rule_feedback'),'denied');
  assert.equal(access('请查询规则反馈进度','list_my_rule_feedback'),'read');
  assert.equal(access('请查今日待办','get_my_workbench_summary'),'read');
});

test('catalog intake preserves sparse XLSX columns and quoted CSV data and enforces the row cap', async () => {
  const row={audit_unit_id:'',sku:'00017',product_name:'包装, 大号',rule_id:'R001'};
  const table='sku,rule_id,product_name\r\n00017,R001,"包装, 大号"\r\n';
  assert.deepEqual(await readCatalogTable('catalog.csv', Buffer.from('\uFEFF'+table)),[row]);
  await assert.rejects(readCatalogTable('catalog.csv',Buffer.from('sku\n'+'A\n'.repeat(501))),{code:'bad_request'});
  const sheet='<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>sku</t></is></c><c r="C1" t="inlineStr"><is><t>rule_id</t></is></c><c r="E1" t="inlineStr"><is><t>product_name</t></is></c></row><row><c r="A2" t="inlineStr"><is><t>00017</t></is></c><c r="C2" t="inlineStr"><is><t>R001</t></is></c><c r="E2" t="inlineStr"><is><t>包装, 大号</t></is></c></row></sheetData></worksheet>';
  const file=spawnSync(process.platform==='win32'?'python':'python3',['-X','utf8','-c',
    'import sys,zipfile,io; output=io.BytesIO(); z=zipfile.ZipFile(output,"w"); z.writestr("xl/worksheets/sheet1.xml",sys.stdin.read()); z.close(); sys.stdout.buffer.write(output.getvalue())'],{input:sheet});
  assert.equal(file.status,0);
  assert.deepEqual(await readCatalogTable('catalog.xlsx',file.stdout),[row]);
});

test('provider catalog separates legacy templates, supports duplicate presets and preserves same-target secrets', async () => {
  const {mergeProfiles,publicProfiles,defaultProfiles,presetCatalog}=await import('../src/model-profiles.ts');
  const cfg=config({OPENAI_BASE_URL:'https://api.openai.com/v1',OPENAI_API_KEY:'legacy-key'});
  const old=defaultProfiles(cfg);
  const [active]=old.profiles;
  assert.equal(presetCatalog[0].id,'custom');
  assert.ok(presetCatalog.length>=22);
  assert.equal(old.profiles.length,1);
  const legacyDashscope=presets[0];
  const migrated=mergeProfiles({...old,profiles:[
    {...active,key:'legacy-key',protocol:undefined},
    {id:legacyDashscope.id,name:legacyDashscope.name,kind:legacyDashscope.kind,url:legacyDashscope.url,
      nativeUrl:legacyDashscope.nativeUrl,vision:legacyDashscope.vision,rule:legacyDashscope.rule,ocr:legacyDashscope.ocr,models:[]},
    {id:'deepseek',name:'DeepSeek',kind:'deepseek',url:'https://api.deepseek.com',vision:'deepseek-flash',rule:'deepseek-flash',ocr:'',models:[]},
  ]},old,true);
  assert.deepEqual(migrated.profiles.map(row=>row.id),[active.id,'deepseek']);
  assert.equal(migrated.profiles[1].vision,'deepseek-flash');
  const copy={...active,id:'custom-copy',key:'copy-key',note:'采购',visionLabel:'商品图',headers:{'X-Project':'private-role'}};
  const extended=mergeProfiles({...migrated,profiles:[...migrated.profiles,copy]},migrated);
  const view=publicProfiles(extended);
  assert.equal(view.profiles[2].headers?.['x-project'],'••••••••');
  assert.ok(!JSON.stringify(view).includes('private-role') && !JSON.stringify(view).includes('copy-key'));
  assert.equal(mergeProfiles(view,extended).profiles[2].headers?.['x-project'],'private-role');
  assert.equal(mergeProfiles(view,extended).profiles[2].key,'copy-key');
  view.profiles[2].url='https://other.example.com/v1';
  const changed=mergeProfiles(view,extended);
  assert.equal(changed.profiles[2].key,undefined);
  assert.equal(changed.profiles[2].headers,undefined);
  for (const headers of [{'Host':'bad'},{'Content-Length':'0'},{'X-Test':'good\r\nbad'}])
    assert.throws(()=>mergeProfiles({...extended,profiles:[extended.profiles[0],{...copy,headers}]},extended),{code:'bad_request'});
  assert.throws(()=>mergeProfiles({...extended,profiles:[extended.profiles[0],{...copy,extraBody:{messages:[]}}]},extended),{code:'bad_request'});
  assert.equal(resolveChatModel(applyProfiles(cfg,extended),'custom-copy:vision:'+copy.vision).id,copy.vision);
});

test('full URL, x-api-key and extensions reach probe, model list, vision OCR and Pi streaming', async t=>{
  const {fetchModelList,probeChat}=await import('../src/models.ts');
  const {runAgent}=await import('../src/runtime.ts');
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const data=await mkdtemp(join(tmpdir(),'o2-model-transport-'));
  t.after(()=>rm(data,{force:true,recursive:true}));
  const calls:{url:string; headers:Record<string,unknown>; body:any}[]=[];
  const gateway=createServer(async (request,response)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of request) chunks.push(chunk);
    const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):undefined;
    calls.push({url:request.url!,headers:request.headers,body});
    const stream = (events: {type:string;[key:string]:unknown}[]) => {
      response.writeHead(200,{'content-type':'text/event-stream'});
      response.end(events.map(event=>'event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n').join(''));
    };
    if (request.url==='/service/models?api-version=1') response.end(JSON.stringify({data:[{id:'relay-image'}]}));
    else if (request.url==='/claude/messages') {
      if (body.stream) stream([
        {type:'message_start',message:{id:'msg_fixture',type:'message',role:'assistant',model:body.model,content:[],
          stop_reason:null,stop_sequence:null,usage:{input_tokens:3,output_tokens:0}}},
        {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
        {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Claude 流式回复'}},
        {type:'content_block_stop',index:0},
        {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:3}},
        {type:'message_stop'},
      ]);
      else response.end(JSON.stringify({content:[{type:'text',text:'OK'}]}));
    } else if (request.url==='/responses') {
      const item={type:'message',id:'msg_fixture',role:'assistant',status:'completed',
        content:[{type:'output_text',text:'Responses 流式回复',annotations:[]}]};
      if (body.stream) stream([
        {type:'response.output_item.added',output_index:0,item:{...item,content:[],status:'in_progress'}},
        {type:'response.output_text.delta',output_index:0,content_index:0,delta:item.content[0].text},
        {type:'response.output_item.done',output_index:0,item},
        {type:'response.completed',response:{id:'resp_fixture',status:'completed',output:[item]}},
      ]);
      else response.end(JSON.stringify({output:[{type:'message',content:[{type:'output_text',text:'OK'}]}]}));
    } else if (request.url!=='/service/run/?api-version=1') response.writeHead(404).end();
    else if (body.model==='denied') response.writeHead(401).end();
    else if (body.stream) {
      response.writeHead(200,{'content-type':'text/event-stream'});
      response.end('data: '+JSON.stringify({id:'test',object:'chat.completion.chunk',created:1,model:body.model,
        choices:[{index:0,delta:{role:'assistant',content:'精确地址'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
    } else response.end(JSON.stringify({choices:[{message:{content:Array.isArray(body.messages[0].content)
      ? '{"lines":[{"text":"包装","bbox_2d":[100,150,200,250]}]}' : 'OK'}}]}));
  });
  gateway.listen(0,'127.0.0.1');
  await once(gateway,'listening');
  t.after(()=>gateway.close());
  const address=gateway.address();
  assert.ok(address && typeof address!=='string');
  const root='http://127.0.0.1:'+address.port;
  const profile:Profile={id:'custom-advanced',name:'Relay',kind:'compatible',url:root+'/service/run/?api-version=1',fullUrl:true,
    authHeader:'x-api-key',key:'fixture-key',vision:'relay-image',rule:'relay-text',ocr:'',models:[],
    headers:{'x-project':'audit'},extraBody:{temperature:0.2}};
  const cfg=applyProfiles({...config({}),data},{active:profile.id,ocr:'auto',fixed:false,profiles:[profile]});
  assert.equal(await probeChat(cfg.model,'relay-text',AbortSignal.timeout(5000)),200);
  assert.deepEqual(await fetchModelList(cfg.model,AbortSignal.timeout(5000)),{models:['relay-image'],status:200});
  assert.equal((await runAgent(cfg,{role:'rule',system:'test',prompt:'test'})).text,'精确地址');
  const image={type:'image',mimeType:'image/png',data:'YQ=='} as const;
  assert.deepEqual((await recognizeImage(cfg,image)).content,[{lines:[{text:'包装',bbox:[.1,.15,.2,.25]}]}]);
  assert.ok(calls.every(call=>call.headers['x-api-key']==='fixture-key' && !call.headers.authorization && call.headers['x-project']==='audit'));
  assert.ok(calls.filter(call=>call.body).every(call=>call.body.temperature===0.2));
  await assert.rejects(probeChat(cfg.model,'denied',AbortSignal.timeout(5000)),{code:'model_access_denied',status:401});
  const claude={...cfg,model:{...cfg.model,compatibleUrl:root+'/claude',fullUrl:false,protocol:'anthropic_messages' as const}};
  assert.equal(await probeChat(claude.model,'claude',AbortSignal.timeout(5000)),200);
  assert.equal(calls.at(-1)?.headers['anthropic-version'],'2023-06-01');
  assert.equal((await runAgent(claude,{role:'rule',system:'test',prompt:'test'})).text,'Claude 流式回复');
  const responses={...cfg,model:{...cfg.model,compatibleUrl:root,fullUrl:false,protocol:'openai_responses' as const}};
  assert.equal(await probeChat(responses.model,'responses',AbortSignal.timeout(5000)),200);
  assert.equal(calls.at(-1)?.body.input[0].content[0].type,'input_text');
  assert.equal((await runAgent(responses,{role:'rule',system:'test',prompt:'test'})).text,'Responses 流式回复');
});
