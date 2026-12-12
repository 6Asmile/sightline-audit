import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { config } from '../src/config.ts';
import { ContextPages, RunBudget, assertActionBudget, currentBudget, estimateContent } from '../src/agent/budget.ts';
import { DefaultSlidingCompactor, assertPinnedState } from '../src/context/compactor.ts';
import { ToolRegistry } from '../src/react-tool-registry.ts';
import { Telemetry } from '../src/telemetry.ts';
import { runAgent, type RunEvent } from '../src/runtime.ts';
import {reviewOpportunity,type CompletionState} from '../src/agent/task-progress.ts';
import {SessionManager} from '@earendil-works/pi-coding-agent';

const limits={window:128000,output:16384,maxTokens:240000,maxToolCalls:12,timeout:60000};
const photo={type:'image' as const,mimeType:'image/png',data:'AQID'};
test('delivery receipts require the original object or complete, contiguous, actually delivered pages',()=>{
  const budget=new RunBudget(limits);
  let accepted=0;
  const short={type:'text' as const,text:'正文'};
  budget.pages.track(short,()=>accepted++);
  budget.prepareTool('copy',[{...short}]);
  assert.equal(accepted,0);
  budget.prepareTool('original',[short]);
  budget.prepareTool('original',[short]);
  assert.equal(accepted,1);
  const original={type:'text' as const,text:'文'.repeat(6700)};
  budget.pages.track(original,()=>accepted++);
  const preview=budget.prepareTool('lookup',[original]);
  const ref=JSON.stringify(preview).match(/ref=([0-9a-f]+)/)![1];
  const page=(offset:number)=>budget.pages.read(ref,offset);
  const middle=page(3200);
  budget.prepareTool('last',page(6400));
  budget.prepareTool('first',page(0));
  budget.prepareTool('fake',structuredClone(middle));
  budget.prepareTool('overlap',page(1000));
  assert.equal(accepted,1);
  budget.checkRequest(budget.capacity-600);
  assert.match(JSON.stringify(budget.prepareTool('refold',middle)),/read_context_page/);
  assert.equal(accepted,1);
  budget.checkRequest(1000);
  budget.prepareTool('middle',page(3200));
  budget.prepareTool('repeat',middle);
  assert.equal(accepted,2);
  const retired={type:'text' as const,text:'旧材料'};
  budget.pages.track(retired,()=>accepted++);
  budget.pages.invalidate();
  budget.prepareTool('stale',[retired]);
  assert.equal(accepted,2);
});

test('Pi reader preserves receipt identity across native tool wrapping and afterToolCall',async t=>{
  const root=await mkdtemp(join(tmpdir(),'delivery-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  let accepted=0;
  const checkpoints:number[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const chunk of req) chunks.push(chunk);
    const ref=Buffer.concat(chunks).toString().match(/ref=([a-f0-9]+)/)?.[1];
    checkpoints.push(accepted);
    const request=checkpoints.length;
    const fn=request===1?{name:'read',arguments:'{}'}:{name:'read_context_page',arguments:JSON.stringify({ref,offset:(request-2)*3200})};
    const delta=request>4?{role:'assistant',content:'done'}:{role:'assistant',tool_calls:[
      {index:0,id:'tool-'+request,type:'function',function:fn},
    ]};
    res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify({
      id:String(request),object:'chat.completion.chunk',created:1,model:'mock',
      choices:[{index:0,delta,finish_reason:request>4?'stop':'tool_calls'}],
    })+'\n\ndata: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const address=server.address();
  assert.ok(address && typeof address!=='string');
  const cfg=config({OPENAI_BASE_URL:'http://127.0.0.1:'+address.port+'/v1',OPENAI_API_KEY:'mock',AUDIT_VISION_MODEL:'mock',AUDIT_DATA_DIR:root});
  const registry=new ToolRegistry();
  registry.registerPi(defineTool({name:'read',label:'read',description:'read',
    parameters:{type:'object',properties:{},additionalProperties:false},
    execute:async()=>{
      const part={type:'text' as const,text:'文'.repeat(6700)};
      currentBudget()?.pages.track(part,()=>accepted++);
      return {content:[part],details:{}};
    }}),{timeoutMs:1000});
  await runAgent(cfg,{role:'vision',system:'inspect',prompt:'read',maxTurns:6,toolRegistry:registry});
  assert.deepEqual(checkpoints,[0,0,0,0,1]);
});
test('durable telemetry links child runs without logging tool payloads or adding cumulative snapshots twice',async t=>{
  const root=await mkdtemp(join(tmpdir(),'budget-traces-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const telemetry=new Telemetry(root,()=>JSON.stringify({version:'test',models:{m:{input_per_million:3,output_per_million:10}}}));
  const parent=new RunBudget({...limits,traceId:'task-one'});
  const child=parent.run(()=>new RunBudget(limits));
  const usage={input:10,output:9,cacheRead:900,cacheWrite:5,reasoning:4};
  child.add('m',usage);
  const fields={...child.ids,time:new Date().toISOString(),model_id:'m',budget:child.snapshot()};
  telemetry.runtime('chat',{...fields,type:'model_end',usage,reasoning_tokens:usage.reasoning},'draft-one');
  telemetry.runtime('chat',{...fields,type:'tool_end',tool:'ocr_material',cached:true,usage},'draft-one');
  telemetry.runtime('chat',{...fields,type:'registry_dispatch',input:{q:'private-text'},output:{secret:'private-data'},
    arg_fields:['q'],arg_digest:'d'.repeat(64)},'draft-one');
  telemetry.runtime('chat',{...fields,type:'context_compacted',compaction:{before:20200,after:5130,emergency:true,references:3}},'draft-one');
  telemetry.runtime('chat',{...fields,type:'finish'},'draft-one');
  telemetry.record({level:'info',action:'chat.finish',message:'done',trace_id:'task-one',state:'completed'});
  await telemetry.flush();
  const logs=await new Telemetry(root).logs(undefined,'task-one');
  assert.equal(logs.length,6);
  assert.doesNotMatch(JSON.stringify(logs),/private-text|private-data/);
  const call=logs.find(row=>row.action==='model.end');
  assert.equal(call?.parent_id,parent.ids.run_id);
  assert.equal(call?.budget?.task.reasoning,4);
  assert.equal(logs.find(row=>row.compaction)?.compaction?.after,5130);
  const {usage:totals,sources}=await telemetry.metrics(24);
  assert.equal(totals.input,10);
  assert.equal(totals.output,9);
  assert.equal(totals.cache_read,900);
  assert.equal(totals.cache_write,5);
  assert.equal(totals.total_input,915);
  assert.equal(totals.unpriced_calls,1);
  assert.equal(sources[0].model_calls,1);
  assert.equal(sources[0].total_input,915);
  assert.equal(totals.ocr_calls,0);
  assert.equal(totals.model_calls,1);
  assert.deepEqual(Object.keys(totals.costs),[]);
});
test('window checks include media and cached prefixes, task totals count each nested usage once', async () => {
  const root=new RunBudget({...limits,traceId:'turn'});
  root.add('no-rate',{input:400,output:100,cacheRead:100000,cacheWrite:50,reasoning:70});
  assert.ok(estimateContent([photo])>estimateContent([{type:'text',text:photo.data}]));
  assert.throws(()=>root.checkRequest(120000),{code:'agent_context_budget'});
  root.checkRequest(102000);
  assert.equal(root.remaining,240000-550);
  await root.run(async()=>{
    const child=new RunBudget(limits);
    assert.equal(child.ids.trace_id,'turn');
    assert.equal(child.ids.parent_id,root.ids.run_id);
    child.add('no-rate',{input:400,output:100,reasoning:80});
    assert.equal(child.local.consumed,500);
    assert.equal(child.remaining,240000-1050-1024-102000);
    root.calls=limits.maxToolCalls;
    assert.throws(()=>assertActionBudget('audit'),{code:'agent_tool_budget'});
    assert.doesNotThrow(()=>assertActionBudget('commit'));
  });
  const {task,local}=root.snapshot();
  assert.equal(task.input,100850);
  assert.equal(task.consumed,1050);
  assert.equal(task.reasoning,150);
  assert.equal(task.cost_units,null);
  assert.equal(local.consumed,550);
  assert.equal(new RunBudget(limits).task.consumed,0);
  const low=new RunBudget({...limits,maxTokens:1030});
  low.run(()=>assert.throws(()=>assertActionBudget('audit'),{code:'agent_token_budget'}));
  assert.throws(()=>low.checkRequest(30),{code:'agent_token_budget'});
});

test('nested Pi calls use live rates, charge once and preserve the same task ID across tool execution',async t=>{
  const root=await mkdtemp(join(tmpdir(),'nested-meter-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const events:RunEvent[]=[];
  const onEvent=(event:RunEvent)=>events.push(event);
  let count=0;
  const server=createServer(async(req,res)=>{
    for await (const _ of req) { /* consume */ }
    const tool=++count===1;
    const delta=tool ? {role:'assistant',tool_calls:[{index:0,id:'run-child',type:'function',
      function:{name:'inspect',arguments:'{}'}}]} : {role:'assistant',content:'done'};
    res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify({
      id:String(count),object:'chat.completion.chunk',created:1,model:'mock',
      choices:[{index:0,delta,finish_reason:tool?'tool_calls':'stop'}],
      usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110},
    })+'\n\ndata: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const address=server.address();
  assert.ok(address && typeof address!=='string');
  const cfg=config({OPENAI_BASE_URL:'http://127.0.0.1:'+address.port+'/v1',OPENAI_API_KEY:'mock',
    AUDIT_VISION_MODEL:'mock',AUDIT_DATA_DIR:root,
    AUDIT_COST_RATES:JSON.stringify({version:'live',currency:'CNY',models:{mock:{input_per_million:1,output_per_million:10}}})});
  const registry=new ToolRegistry(onEvent);
  registry.register({name:'inspect',description:'inspect',parameters:{type:'object',properties:{},additionalProperties:false},
    timeoutMs:10000,idempotent:true,execute:async()=>{
      const nested=await runAgent(cfg,{role:'vision',system:'inspect',prompt:'confirm',onEvent,subagent:'child'});
      return {ok:true,text:nested.text};
    }});
  await runAgent(cfg,{role:'vision',system:'main',prompt:'verify',traceId:'user-task',maxTokens:240000,toolRegistry:registry,onEvent});
  assert.equal(count,3);
  const ends=events.filter(row=>row.type==='finish');
  assert.equal(ends.length,2);
  assert.ok(events.every(event=>event.trace_id==='user-task'));
  assert.equal(ends[0].parent_id,ends[1].run_id);
  assert.equal(ends[0].budget?.local.consumed,110);
  assert.equal(ends[1].budget?.local.consumed,220);
  assert.equal(ends[1].budget?.task.consumed,330);
  assert.equal(ends[1].budget?.task.rate,'live/CNY');
  assert.ok(Math.abs((ends[1].budget?.task.cost_units ?? 0)-0.0006)<1e-10);
});

test('emergency folding before turn eight preserves task anchors and call pairing, old pages remain retrievable',async()=>{
  const pinned={system:'system',documents:['doc'],evidence:[],quotes:{},plan:[{done:false}],task:{scope:'current',confirmed:true}};
  const long='反复核对'.repeat(7000);
  const pages=new ContextPages();
  const messages:AgentMessage[]=[
    {role:'toolResult',toolCallId:'call-1',toolName:'read',isError:false,timestamp:1,content:[{type:'text',text:long},photo]},
    {role:'toolResult',toolCallId:'call-2',toolName:'read',isError:false,timestamp:2,content:[{type:'text',text:'recent'}]},
  ];
  const compactor=new DefaultSlidingCompactor();
  const ctx={messages,pinned,pages,turn:2};
  assert.equal(compactor.shouldCompact(ctx),false);
  assert.equal(compactor.shouldCompact({...ctx,emergency:true}),true);
  const result=await compactor.compact({...ctx,emergency:true});
  assertPinnedState(pinned,result.pinned);
  assert.throws(()=>assertPinnedState(pinned,{...pinned,task:{}}));
  assert.deepEqual(result.messages,compactor.restoreView(messages));
  assert.equal(result.messages[1],messages[1]);
  const first=result.messages[0];
  assert.ok(first.role==='toolResult');
  assert.equal(first.toolCallId,'call-1');
  const refs=[...JSON.stringify(first).matchAll(/ref=([a-f0-9]+)/g)].map(m=>m[1]);
  assert.equal(refs.length,2);
  assert.deepEqual(pages.read(refs[1]),[photo]);
  let offset:number|null=0, full='';
  while (offset!==null) {
    const [part]=pages.read(refs[0],offset);
    assert.ok(part.type==='text');
    const page=JSON.parse(part.text);
    full+=page.text;
    offset=page.next;
  }
  assert.equal(full,long);
  assert.throws(()=>new ContextPages().read(refs[0]),{code:'context_reference_invalid'});
  const registry=new ToolRegistry();
  registry.pageReader(pages);
  pages.view(messages);
  registry.interrupt();
  registry.resume();
  assert.throws(()=>pages.read(refs[1]),{code:'context_reference_invalid'});
  const fresh=pages.view(messages);
  assert.doesNotMatch(JSON.stringify(fresh),/反复核对|AQID/);
  await compactor.compact({...ctx,messages:fresh,emergency:true});
  assert.equal(pages.size,0);
});

test('Pi executes stateful tools in order, bounds and reloads large results, and blocks oversized inputs before transport',async t=>{
  const root=await mkdtemp(join(tmpdir(),'budget-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const packets:string[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const chunk of req) chunks.push(chunk);
    const packet=Buffer.concat(chunks).toString();
    const ref=packet.match(/ref=([a-f0-9]+)/)?.[1];
    packets.push(packet);
    const name=packets.length===1?'read':'read_context_page';
    const delta=packets.length>2?{role:'assistant',content:'完成'}:{role:'assistant',tool_calls:[
      ...(packets.length===1?[{index:0,id:'prepare',type:'function',function:{name:'prepare',arguments:'{}'}}]:[]),
      {index:packets.length===1?1:0,id:'call-'+packets.length,type:'function',function:{name,arguments:JSON.stringify(ref?{ref,offset:3200}:{})}},
    ]};
    res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify({
      id:String(packets.length),object:'chat.completion.chunk',created:1,model:'mock',
      choices:[{index:0,delta,finish_reason:packets.length>2?'stop':'tool_calls'}],
    })+'\n\ndata: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const address=server.address();
  assert.ok(address && typeof address!=='string');
  const cfg=config({OPENAI_BASE_URL:'http://127.0.0.1:'+address.port+'/v1',OPENAI_API_KEY:'mock',AUDIT_VISION_MODEL:'mock',AUDIT_DATA_DIR:root});
  const registry=new ToolRegistry();
  const order:string[]=[];
  registry.register({name:'prepare',description:'prepare',parameters:{type:'object',properties:{},additionalProperties:false},
    timeoutMs:1000,idempotent:false,execute:async()=>{
      await new Promise(resolve=>setTimeout(resolve,15)); order.push('prepared'); return {ok:true};
    }});
  registry.register({name:'read',description:'read',parameters:{type:'object',properties:{},additionalProperties:false},
    timeoutMs:1000,idempotent:true,execute:async()=>{
      order.push('read');return {ok:true,text:'x'.repeat(3300)+'RELOADED'+'z'.repeat(550000)};
    }});
  const events:RunEvent[]=[];
  const options={role:'vision' as const,system:'read',prompt:'start',toolExecution:'sequential' as const,
    toolRegistry:registry,onEvent:(event:RunEvent)=>events.push(event)};
  await assert.rejects(runAgent(cfg,{...options,prompt:'x'.repeat(550000)}),{code:'agent_context_budget'});
  assert.equal(packets.length,0);
  const answer=await runAgent(cfg,options);
  assert.equal(answer.text,'完成');
  assert.deepEqual(order,['prepared','read']);
  assert.equal(packets.length,3);
  assert.doesNotMatch(packets[0],/read_context_page/);
  assert.match(packets[1],/read_context_page/);
  assert.doesNotMatch(packets[1],/RELOADED/);
  assert.match(packets[2],/RELOADED/);
  assert.ok(packets.every(p=>p.length<30000));
  const sizes=events.find(e=>e.type==='tool_end' && e.tool==='read')?.tool_tokens;
  assert.ok(sizes && sizes.original>128000 && sizes.delivered<=6000);
  assert.equal(events.filter(e=>e.type==='context_budget').length,3);
});

const unfinished:CompletionState={intent:'audit',material:true,candidates:false,draft:false,issue:false,
  refused:false,restricted:false,changing:false,completed:false};
test('completion decisions depend only on task state and leave consultation, clarification and permissions alone',()=>{
  for(const delta of [{intent:'consult'},{intent:undefined},{intent:'preview'},{changing:true},{completed:true},{refused:true},
    {restricted:true},{clarification:'订单希望在哪里交接？'},{material:false}] as Partial<CompletionState>[])
    assert.equal(reviewOpportunity({...unfinished,...delta}),undefined);
  assert.equal(reviewOpportunity({...unfinished,draft:true}),'pending_draft');
  assert.equal(reviewOpportunity({...unfinished,error:'page_missing'}),'tool_problem');
  const protectedParent=new RunBudget({...limits,reserveReview:true});
  protectedParent.checkRequest(3000);
  assert.ok(protectedParent.continuationReserve>3000+protectedParent.reserve);
  assert.equal(protectedParent.canReconsider(),true);
  protectedParent.calls=limits.maxToolCalls;
  assert.equal(protectedParent.canReconsider(),false);
});

test('Pi finishTurn offers at most one review, carries current data with paired tool results and creates no extra user messages',async t=>{
  const root=await mkdtemp(join(tmpdir(),'progress-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const packets:{messages:{role:string;content:string}[]}[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const part of req) chunks.push(part);
    packets.push(JSON.parse(Buffer.concat(chunks).toString()));
    const first=packets.length===1;
    const delta=first?{role:'assistant',tool_calls:[{index:0,id:'once',type:'function',function:{name:'source',arguments:'{}'}}]}:
      {role:'assistant',content:packets.length===2?'先到这里。':'还需要核实地点。'};
    res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify({
      id:String(packets.length),model:'mock',object:'chat.completion.chunk',created:1,
      choices:[{index:0,delta,finish_reason:first?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const cfg=config({OPENAI_BASE_URL:'http://127.0.0.1:'+address.port+'/v1',OPENAI_API_KEY:'mock',AUDIT_VISION_MODEL:'mock',AUDIT_DATA_DIR:root});
  const registry=new ToolRegistry();
  let calls=0;
  registry.register({name:'source',description:'source',parameters:{type:'object',properties:{},additionalProperties:false},
    timeoutMs:1000,idempotent:false,execute:async()=>{calls++;return {ok:true};}});
  const events:RunEvent[]=[];
  for(const intent of ['audit','preview','consult'] as const) {
    packets.length=0;calls=0;events.length=0;
    const manager=SessionManager.inMemory(root);
    const result=await runAgent(cfg,{role:'vision',system:'assess',prompt:'核实材料',toolRegistry:registry,sessionManager:manager,
      completionCheck:()=>({...unfinished,intent}),maxTurns:8,onEvent:e=>events.push(e),
      pinned:()=>({system:'assess',documents:['private-unabridged'],quotes:{},plan:[],evidence:[],
        task:{source:'unabridged quote'},live:{goal:'核对展区',revision:1}})});
    const check=intent==='audit';
    assert.equal(result.text,check?'还需要核实地点。':'先到这里。');
    assert.equal(calls,1);
    assert.equal(packets.length,check?3:2);
    assert.equal(events.filter(e=>e.type==='completion_check').length,Number(check));
    assert.equal(manager.getBranch().filter(e=>e.type==='message'&&e.message.role==='user').length,1);
    assert.equal(packets[1].messages.at(-1)?.role,'tool');
    assert.match(packets[1].messages.at(-1)!.content,/核对展区/);
    for(const packet of packets) {
      assert.doesNotMatch(JSON.stringify(packet.messages),/unabridged/);
      assert.equal(packet.messages.filter(m=>m.role==='user').length,1);
      for(const msg of packet.messages.filter(m=>m.role==='system')) assert.doesNotMatch(String(msg.content),/核对展区/);
    }
    if(check) assert.match(JSON.stringify(packets[2].messages),/review_open_request/);
  }
});
