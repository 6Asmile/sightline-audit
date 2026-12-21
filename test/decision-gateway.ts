import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Pool} from 'pg';
import {build} from '../src/artifacts.ts';
import {config} from '../src/config.ts';
import {jsonl} from '../src/protocol.ts';
import {startWorkbench} from '../src/workbench.ts';
import {authPayload,testCaptcha} from './auth-fixture.ts';

// Only this isolated loopback gateway chooses the next tool. The application, version
// checks, Pi sessions, submitted drafts, receipts, images and PostgreSQL are real.
export type Packet=Record<string,any>;
type Call={name:string;args:object;next?:Call};
export type Answer=Call|string;
export const call=(name:string,args:object):Call=>({name,args});
// Two independent Pi calls in one model response. The server must reject
// the second operation if the first did not establish a valid revision.
export function reviewThenCommit({draft_id,...review}:Packet):Call{
  return {...call('update_audit_task',review),next:call('commit_audit',{draft_id})};
}
export function texts(content:unknown):string[] {
  if(typeof content==='string') return [content];
  return Array.isArray(content)?content.flatMap(c=>typeof c.text==='string'?[c.text]:[]):[];
}
export function parsed(text:string) {
  try {return JSON.parse(text);} catch {return;}
}
export const returns=(p:Packet):Packet[]=>p.input.filter((m:Packet)=>m.type==='function_call_output')
  .flatMap((m:Packet)=>texts(m.output).map(parsed)).filter(Boolean);
const userData=(p:Packet)=>p.input.filter((m:Packet)=>m.role==='user')
  .flatMap((m:Packet)=>texts(m.content).map(parsed)).filter(Boolean);
export function assignment(p:Packet) {
  return userData(p).find((v:Packet)=>v.task?.materials&&v.assignment&&v.quotes);
}
export const hasTool=(packet:Packet,name:string)=>packet.tools?.some((t:Packet)=>t.name===name);
function issue(title:string,rule_text:string) {
  return {rule_id:'EV-'+randomUUID().replaceAll('-','').slice(0,9).toUpperCase(),version:'1.0',title,rule_text};
}
export const exhibit=()=>{
  const passage=issue('剧场通行牌入场闸口','剧场通行牌须注明观众入场的闸口。');
  const seat=issue('观众席区域','剧场通行牌须标出座席区域。');
  const extra=issue('乐谱装订','演出用总谱首页须标出声部。');
  return {passage,seat,extra};
};
type Rules=ReturnType<typeof exhibit>;
export function printTicket(line:string,top=54) {
  const result=spawnSync('python',['-B','-c',[
    'import sys','from PIL import Image,ImageDraw,ImageFont','img=Image.new("RGB",(480,200),"#ecf5ff")',
    'd=ImageDraw.Draw(img)','d.rectangle((12,12,468,188),outline="navy",width=4)',
    'd.text((36,int(sys.argv[2])),sys.argv[1],font=ImageFont.load_default(size=32),fill="navy")',
    'img.save(sys.stdout.buffer,format="PNG")',
  ].join('\n'),line,String(top)]);
  assert.equal(result.status,0,result.stderr?.toString());
  return result.stdout;
}
export type Driver=(p:Packet)=>Answer;
export class Script {
  readonly packets:Packet[]=[];
  readonly main:Packet[]=[];
  readonly specialist:Packet[]=[];
  readonly decisions:string[]=[];
  readonly actions:Driver[]=[];
  readonly rules:Rules;
  error?:unknown;
  constructor(rules:Rules){this.rules=rules;}
  respond(p:Packet):Answer {
    this.packets.push(p);
    if(hasTool(p,'find_audit_rules')) {
      this.main.push(p);
      const fn=this.actions.shift();
      if(!fn) return '核对结束。';
      const answer=fn(p);
      if(typeof answer!=='string') this.decisions.push(answer.name);
      return answer;
    }
    if(hasTool(p,'submit_verdict')) {
      this.specialist.push(p);
      const input=assignment(p);
      assert.ok(input,'specialist must receive the task, assignment and original sources');
      const {task,quotes,assignment:a}=input;
      assert.equal(p.tools.length,11);
      const quote=Object.keys(quotes).find(q=>input.rule_text.includes(quotes[q]));
      assert.ok(quote);
      const previous=returns(p);
      const gate=task.rule_id===this.rules.passage.rule_id;
      const {material_id,page_index}=task.materials[0];
      if(!previous.length) return call('inspect_image_region',{material_id,page_index,question:gate?'入场闸口写在哪里？':'座席区域写在哪里？'});
      const id=previous.at(-1)?.facts?.[0]?.id;
      assert.ok(id,'expected registered observation: '+JSON.stringify(previous.at(-1)).slice(0,300));
      return call('submit_verdict',{applicability:'applicable',label:'pass',reason_code:'visible',
        reason:gate?'通行牌印有入场闸口。':'通行牌标出了座席区域。',
        evidence_refs:[{quote_id:quote,source_id:id}],
        review:{examined:gate?'闸口':'座席区域',questions:gate?['座席区域还没核对']:[],conflicts:[],
          fact_refs:gate?[]:a.declarations.map((f:Packet)=>f.ref)},
        claims:[{kind:'observed',extent:'page',subject:gate?'闸口':'座席区域',source_ids:[id]}]});
    }
    const review=userData(p).find(Array.isArray);
    if(review) return JSON.stringify({supported:review.map(()=>true)});
    assert.ok(JSON.stringify(p.input).includes('input_image'),'visual tool must receive the original image');
    return JSON.stringify({facts:[{fact:'GATE A   ZONE D',state:'readable',bbox_2d:[60,230,905,550]}]});
  }
}

export type LabOptions={
  cases?:Rules; general?:string; images?:{primary:string;secondary:string};
  script?:(cases:Rules)=>Script; pool?:import('../src/agent/request-meter.ts').RequestPool;
  preparePool?:(url:string)=>import('../src/agent/request-meter.ts').RequestPool;
  standardLimits?:boolean;
  initialTurns?:number;
  documents?:ReadonlyMap<string,Buffer>;
  ruleOrder?:(keyof Rules)[];
  beforeReply?:(driver:Script)=>Promise<void>|undefined;
  fault?:(packet:Packet)=>number|'disconnect'|undefined;
  breakStream?:(result:Answer)=>'headers'|'partial'|'output'|undefined;
  usage?:{input_tokens:number;output_tokens:number;total_tokens:number;input_tokens_details:{cached_tokens:number}};
};
export async function startLab(compactor='sliding',options:LabOptions={}) {
  const root=await mkdtemp(join(tmpdir(),'theatre-pi-'));
  const schema='theatre_'+randomUUID().replaceAll('-','');
  const db=new Pool(),old=process.env.PGOPTIONS;
  const rules=options.cases??exhibit();
  const driver=()=>options.script?.(rules)??new Script(rules);
  let script=driver();
  let app:Awaited<ReturnType<typeof startWorkbench>>|undefined;
  const mock=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const chunk of req) chunks.push(chunk);
    let result:Answer;
    let streaming=true;
    try {
      assert.equal(req.url,'/v1/responses');
      const packet=JSON.parse(Buffer.concat(chunks).toString());
      streaming=packet.stream!==false&&packet.stream!==undefined;
      const status=options.fault?.(packet);
      if(status==='disconnect'){res.destroy();return;}
      if(status) {
        res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'local failure',code:'offline_fixture'}}));
        return;
      }
      if(options.beforeReply) await options.beforeReply(script);
      result=script.respond(packet);
    } catch(error) {
      script.error??=error;
      res.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'Unexpected local request'}}));
      return;
    }
    const item=typeof result==='string'
      ?{type:'message',id:'msg_'+randomUUID(),role:'assistant',status:'completed',content:[{type:'output_text',text:result,annotations:[]}]}
      :{type:'function_call',id:'fc_'+randomUUID(),call_id:'call_'+randomUUID(),name:result.name,arguments:JSON.stringify(result.args),status:'completed'};
    const output=typeof result!=='string'&&result.next?[item,{...item,id:'fc_'+randomUUID(),call_id:'call_'+randomUUID(),
      name:result.next.name,arguments:JSON.stringify(result.next.args)}]:[item];
    if(!streaming) {
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({status:'completed',output,usage:options.usage}));
      return;
    }
    const events=[...output.map((item,output_index)=>({type:'response.output_item.done',output_index,item})),
      {type:'response.completed',response:{id:'resp_'+randomUUID(),status:'completed',output,usage:options.usage}}];
    const phase=options.breakStream?.(result);
    if(phase) {
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.flushHeaders();
      const push=(event:unknown)=>res.write('data: '+JSON.stringify(event)+'\n\n');
      if(phase==='output') push(events[0]);
      if(phase==='partial') {
        push({type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',arguments:'',content:[]}});
        if(item.type==='function_call') push({type:'response.function_call_arguments.delta',output_index:0,delta:'{"open":'});
        else {
          push({type:'response.content_part.added',output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}});
          push({type:'response.output_text.delta',output_index:0,content_index:0,delta:'正在核对'});
        }
      }
      await sleep(45);
      res.destroy();
      return;
    }
    res.writeHead(200,{'content-type':'text/event-stream'}).end(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''));
  });
  const close=async()=>{
    if(app){app.close();await app.closed;}
    mock.close();
    mock.closeAllConnections();
    if(old===undefined) delete process.env.PGOPTIONS;
    else process.env.PGOPTIONS=old;
    await db.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
    await db.end();
    await rm(root,{recursive:true,force:true});
  };
  try {
    await db.query('CREATE SCHEMA '+schema);
    process.env.PGOPTIONS='-c search_path='+schema;
    mock.listen(0,'127.0.0.1');
    await once(mock,'listening');
    const addr=mock.address();
    assert.ok(addr&&typeof addr!=='string');
    const local='http://127.0.0.1:'+addr.port+'/v1';
    const cfg=config({AUDIT_PACKAGE_DIR:process.env.AUDIT_PACKAGE_DIR,AUDIT_DATA_DIR:root,OPENAI_API_KEY:'offline-only',
      OPENAI_BASE_URL:local,DASHSCOPE_BASE_URL:local,AUDIT_MODEL_PROTOCOL:'openai_responses',AUDIT_OCR_ADAPTER:'vision',
      AUDIT_CONTEXT_COMPACTOR:compactor,AUDIT_VISION_MODEL:'stage-vision',AUDIT_RULE_MODEL:'stage-reader',
      ...(!options.standardLimits&&{AUDIT_CHAT_MAX_TURNS:'23',AUDIT_CHAT_MAX_CALLS:'50'})});
    if(options.initialTurns!==undefined) cfg.chatInitialTurns=options.initialTurns;
    const pool=options.preparePool?.(local+'/responses')??options.pool;
    if(pool) Object.assign(cfg,{requestPool:pool});
    const src=join(root,'rules.jsonl'),settings=join(root,'config.json'),artifacts=join(root,'artifacts'),input=join(root,'tasks.jsonl');
    const ticket=printTicket(options.images?.primary??'GATE A   ZONE D'),score=printTicket(options.images?.secondary??'VIOLA');
    await writeFile(src,jsonl(options.ruleOrder?.map(k=>rules[k])??[rules.passage,rules.seat,rules.extra]));
    await writeFile(settings,JSON.stringify({general:options.general??'按剧场发出的条文核对凭证。'}));
    await writeFile(join(root,'separate.png'),score);
    await writeFile(input,jsonl([{audit_unit_id:'theatre-inventory',sample_id:'orchestra',rule_id:rules.extra.rule_id,
      rule_version:rules.extra.version,review_date:'2027-03-04',metadata:{},materials:[
        {material_id:'music',page_index:1,relative_path:'separate.png',media_type:'image/png',role:'package_photos'}]}]));
    await build(cfg,src,settings,artifacts);
    app=await startWorkbench(cfg,{input,artifacts,port:0,settingsFile:join(root,'empty.env'),captchaCode:testCaptcha});
    let url=app.url;
    const path='/api/auth/register';
    const profile={username:'stage-auditor',password:'Aa7-'+randomUUID()};
    const response=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify(await authPayload(url,path,profile))});
    assert.equal(response.status,201);
    let cookie=response.headers.getSetCookie()[0].split(';',1)[0];
    async function api(route:string,data?:unknown) {
      const r=await fetch(url+route,{method:data===undefined?'GET':'POST',headers:{cookie,'content-type':'application/json'},
        body:data===undefined?undefined:JSON.stringify(data)});
      const body=await r.json();
      assert.ok(r.ok,route+' '+JSON.stringify(body).slice(0,280));
      return body;
    }
    async function open(mode='full',names=['ticket']) {
      script=driver();
      const path='/api/chat/'+(await api('/api/chat',{mode,model:'vision'})).id;
      const files:Record<string,string>={};
      for(const name of names) {
        const r=await fetch(url+path+'/upload?name='+name+'.png',{method:'POST',headers:{cookie},body:new Uint8Array(options.documents?.get(name)??(name==='ticket'||name.startsWith('primary-')?ticket:score))});
        assert.equal(r.status,201);files[name]=(await r.json()).id;
      }
      return {path,files,script,
        send:(prompt:string)=>api(path+'/send',{turn_id:randomUUID(),mode,model:'vision',files:Object.values(files),prompt}),
        async wait(pending=false) {
          for(let i=0;i<350;i++){
            if(script.error) throw script.error;
            const row=await api(path);
            if(pending&&row.approvals.length) return row;
            const last=row.turns.at(-1);
            if(last&&last.state!=='running') {
              if(script.error) throw script.error;
              assert.ok(!pending,'expected approval '+JSON.stringify(last.steps.slice(-5)).slice(-650));
              return last;
            }
            await sleep(40);
          }
          throw Error('The isolated workbench did not finish');
        },
        async records(turn:string) {
          return (await db.query('SELECT d.id,d.issue,d.saved,d.revision,d.result,d.committed_at IS NOT NULL AS committed,'+
            " r.actor=d.actor AND r.trace=d.result->'trace' AND r.prediction=d.result->'prediction' AND r.chat_task=d.saved AS aligned,"+
            ' r.run_id,r.chat_task,r.prediction FROM '+schema+
            '.o2_audit_drafts d LEFT JOIN '+schema+'.audit_runs r ON d.id=r.run_id WHERE d.turn_id=$1 ORDER BY d.revision',[turn])).rows;
        },
      };
    }
    // Restart only the isolated workbench. Authentication and draft storage
    // must survive; the mock, session permissions and request budget are distinct.
    async function restart(fresh?:LabOptions['pool']){
      app!.close();
      await app!.closed;
      if(fresh) Object.assign(cfg,{requestPool:fresh});
      app=await startWorkbench(cfg,{input,artifacts,port:0,settingsFile:join(root,'empty.env'),captchaCode:testCaptcha});
      url=app.url;
      const login='/api/auth/login';
      const signed=await fetch(url+login,{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify(await authPayload(url,login,profile))});
      assert.equal(signed.status,200);
      cookie=signed.headers.getSetCookie()[0].split(';',1)[0];
    }
    const ledger=async(turn:string)=>(await db.query('SELECT state,audit_receipts,audit_resume IS NOT NULL AS resumable FROM '+schema+
      '.o2_chat_turns WHERE id=$1',[turn])).rows[0];
    const approvals=async(turn:string)=>(await db.query('SELECT request_id,tool,state,decided_at FROM '+schema+
      '.o2_chat_approvals WHERE turn_id=$1 ORDER BY expires_at',[turn])).rows;
    return {get url(){return url;},api,get cookie(){return cookie;},close,open,rules,ticket,restart,ledger,approvals};
  } catch(error) {await close();throw error;}
}
export type Lab=Awaited<ReturnType<typeof startLab>>;
export type Chat=Awaited<ReturnType<Lab['open']>>;
