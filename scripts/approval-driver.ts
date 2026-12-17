import {createHash} from 'node:crypto';

type Approval={id:string;tool:string;detail:string;preview?:unknown;rememberable?:boolean};
type Binding={owner:string;session:string;turn:string;revision:string};
type Decision={binding:string;allow:boolean};
type State='waiting'|'sending'|'approved'|'rejected'|'expired'|'driver_error';
type Pending=Binding&{binding:string;request:Approval;since:number;state:State;elapsed?:number};
const digest=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');

// The mailbox belongs to the operator, outside model inputs and scoring.
// A decision is valid once, for the exact request and version displayed.
export function approvalDriver(write:(event:Pending)=>void,clock=Date.now) {
  const seen=new Map<string,Pending>();
  const finish=(p:Pending,state:State)=>{
    p.state=state;
    p.elapsed=clock()-p.since;
    write(structuredClone(p));
  };
  return {
    async poll(context:Binding,approvals:Approval[],read:(binding:string)=>Decision|undefined,
      respond:(body:{id:string;allow:boolean})=>Promise<unknown>) {
      const active=new Set<string>();
      for(const request of approvals) {
        if(!request.id||!request.tool||Object.values(context).some(v=>!v)) throw Error('incomplete approval');
        const binding=digest([context,request]);
        active.add(binding);
        let p=seen.get(binding);
        if(!p){
          p={...context,binding,request:structuredClone(request),since:clock(),state:'waiting'};
          seen.set(binding,p);
          write(structuredClone(p));
        }
        if(p.state!=='waiting') continue;
        const answer=read(binding);
        if(answer?.binding!==binding||typeof answer.allow!=='boolean') continue;
        p.state='sending';
        try {
          await respond({id:request.id,allow:answer.allow});
          finish(p,answer.allow?'approved':'rejected');
        } catch(error) {
          finish(p,'driver_error');
          throw error;
        }
      }
      for(const p of seen.values()) if(p.state==='waiting'&&!active.has(p.binding)) finish(p,'expired');
      return [...seen.values()].some(p=>p.state==='waiting'||p.state==='sending');
    }
  };
}

export function supplementReady(draftInRequest:boolean,steps:{kind:string;ok?:boolean}[],committed:boolean){
  return draftInRequest&&!committed&&steps.some(s=>s.kind==='audit_draft'&&s.ok!==false);
}
