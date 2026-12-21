import {isDeepStrictEqual} from 'node:util';
import {identity} from './task-contract.ts';
import {randomUUID} from 'node:crypto';
import type {Amendment,Interpretation,TaskContext} from './task-context.ts';
import {invalid,ValidationError} from './tool-problems.ts';

// A rejected edit never updates the task. The next call can explicitly include
// its well-formed rows. Every reference is checked again in the ordinary stage.
type Pending={key:string;revision:number;context:string;rows:Interpretation[];declarations:NonNullable<Amendment['declarations']>;sources:NonNullable<Amendment['sources']>};
export class ReadingRepair {
  private pending=new Map<string,Pending>();
  get available(){return this.pending.size>0;}
  clear(){this.pending.clear();}
  stage<T>(task:TaskContext,issue:string,args:Record<string,unknown>,apply:(patch:Amendment)=>T):T {
    const patch={...args} as Amendment;
    const previous=this.pending.get(issue);
    const current=task.forIssue(issue);
    // A provisional edit can itself supply the missing date. An incomplete
    // task must never mint or restore a reusable reading group.
    const context=(previous||patch.interpretations?.length||patch.declarations)&&current.snapshot().review_date
      ?identity([current.fingerprint(),current.snapshot().attachments,current.sourceDirectory().map(s=>s.ref),
        [...current.observations.keys()],current.intent,current.outputs.get(issue)]):undefined;
    if(args.reuse_readings!==undefined){
      if(!context||!previous||args.reuse_readings!==previous.key||task.version!==previous.revision||context!==previous.context)
        return invalid('source_retired','上次整理的材料已经变化，请核对当前引用。','reuse_readings');
      // A field can be repeated only with the same value and provenance.
      const citations=(sources:Pending['sources'],name:string)=>Object.fromEntries(Object.entries(sources).filter(([path])=>{
        const field=path.replace(/^(?:metadata|declarations)\./,'');
        return field===name||field.startsWith(name+'.');
      }));
      for(const [name,value] of Object.entries(previous.declarations)){
        const supplied=Object.hasOwn(patch.declarations??{},name);
        const refs=citations(patch.sources??{},name);
        if(patch.remove?.includes(name)||(supplied||Object.keys(refs).length)&&
          (!isDeepStrictEqual(value,patch.declarations?.[name])||!isDeepStrictEqual(citations(previous.sources,name),refs)))
          return invalid('fact_conflict','修正该字段时请单独提交完整修改，勿同时复用其他来源。','reuse_readings');
      }
      if(Object.keys(previous.declarations).length) {
        patch.declarations={...previous.declarations,...patch.declarations};
        patch.sources={...previous.sources,...patch.sources};
      }
      if(previous.rows.length) patch.interpretations=[...new Map([...previous.rows,...patch.interpretations??[]]
        .map(row=>[identity(row),row])).values()];
      if((patch.interpretations?.length??0)>32) return invalid('argument_invalid','请减少本次合并的材料条目。','interpretations');
    }
    try{
      const result=apply(patch);
      this.pending.delete(issue);
      return result;
    }catch(err){
      this.pending.delete(issue);
      if(context&&err instanceof ValidationError&&err.issues.length&&!patch.retire_files?.length&&!patch.remove?.length) {
        const indices=err.issues.map(p=>/^interpretations\.(\d+)\./.exec(p.field_path)?.[1]);
        const rejected=new Set(indices.map(Number));
        const rows=indices.every(x=>x!==undefined)?patch.interpretations?.filter((_,i)=>!rejected.has(i))??[]:[];
        // Do not salvage a partial nested value. A disjoint top-level field must
        // independently validate on a detached copy, with its complete sources.
        const declarations:Pending['declarations']=Object.create(null);
        const sources:Pending['sources']=Object.create(null);
        for(const [name,value] of Object.entries(patch.declarations??{}).slice(0,32)) {
          const belongs=(k:string)=>k===name||k.startsWith(name+'.');
          if(err.issues.some(p=>belongs(p.field_path))) continue;
          const refs=Object.fromEntries(Object.entries(patch.sources??{}).filter(([k])=>
            belongs(k)||belongs(k.replace(/^(?:metadata|declarations)\./,''))));
          try { task.stage({declarations:{[name]:value},sources:refs},issue); }
          catch {continue;}
          declarations[name]=value;
          Object.assign(sources,refs);
        }
        const keys=Object.keys(declarations);
        if(rows.length||keys.length) {
          const key=randomUUID();
          this.pending.set(issue,structuredClone({key,revision:task.version,context,rows,declarations,sources}));
          const first=err.issues[0];
          first.reuse_readings=key;
          if(keys.length) first.reusable_fields=keys;
          if(rows.length) first.reusable_indices=patch.interpretations!.flatMap((_,i)=>rejected.has(i)?[]:[i]);
          first.repair_options=['用 reuse_readings 沿用列出的字段或条目，补上修正的部分后整体复核。',...first.repair_options];
        }
      }
      throw err;
    }
  }
}
