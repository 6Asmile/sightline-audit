import {sha256} from '../protocol.ts';

type WirePart={type?:string;role?:string;call_id?:string;tool_call_id?:string;tool_use_id?:string;
  id?:string;output?:unknown;content?:unknown;functionResponse?:WirePart;parts?:WirePart[]};

// Record only identities and a digest of what reached a successful request.
// Do not traverse tool data as messages. A quoted ID inside user text is not
// a tool result. Missing provider IDs cannot be matched by name or order.
export class ToolDelivery {
  private readonly outstanding=new Map<string,string>();
  private readonly seen=new Set<string>();
  proposed(provider:string|undefined,invocation:string) {
    if(!provider) return;
    if(this.seen.has(provider)){
      this.outstanding.delete(provider);
      return;
    }
    this.seen.add(provider);
    this.outstanding.set(provider,invocation);
  }
  get pending(){return this.outstanding.size>0;}
  received(body:string){
    const rows:{provider_call_ref:string;invocation_ref:string;result_digest:string}[]=[];
    let wire;
    try {wire=JSON.parse(body);} catch {return rows;}
    const accept=(id:unknown,value:unknown)=>{
      if(typeof id!=='string'||value===undefined) return;
      const ref=sha256(id),matches=this.outstanding.get(ref);
      if(!matches) return;
      rows.push({provider_call_ref:ref,invocation_ref:matches,result_digest:sha256(JSON.stringify(value))});
      this.outstanding.delete(ref);
    };
    for(const list of [wire?.input,wire?.messages,wire?.contents]) {
      if(!Array.isArray(list)) continue;
      for(const m of list as WirePart[]) {
        if(m?.type==='function_call_output') accept(m.call_id,m.output);
        if(m?.role==='tool') accept(m.tool_call_id,m.content);
        for(const content of [m?.content,m?.parts]) if(Array.isArray(content)) for(const part of content) {
          if(part?.type==='tool_result') accept(part.tool_use_id,part.content);
          if(part?.functionResponse) accept(part.functionResponse.id,part.functionResponse.response);
        }
      }
    }
    return rows;
  }
}