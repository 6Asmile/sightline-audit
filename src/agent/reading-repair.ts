import {randomUUID} from 'node:crypto';
import type {Amendment,Interpretation,TaskContext} from './task-context.ts';
import {invalid,ValidationError} from './tool-problems.ts';

// A rejected edit never updates the task. The next call can explicitly include
// its well-formed rows. Every reference is checked again in the ordinary stage.
type Pending={key:string;revision:number;context:string;rows:Interpretation[]};
export class ReadingRepair {
  private pending=new Map<string,Pending>();
  clear(){this.pending.clear();}
  stage<T>(task:TaskContext,issue:string,args:Record<string,unknown>,apply:(patch:Amendment)=>T):T {
    const patch={...args} as Amendment;
    const previous=this.pending.get(issue);
    const current=task.forIssue(issue);
    // A provisional edit can itself supply the missing date. An incomplete
    // task must never mint or restore a reusable reading group.
    const context=(previous||patch.interpretations?.length)&&current.snapshot().review_date
      ?current.fingerprint():undefined;
    if(args.reuse_readings!==undefined){
      if(!context||!previous||args.reuse_readings!==previous.key||task.version!==previous.revision||context!==previous.context)
        return invalid('source_retired','上次整理的材料已经变化，请核对当前引用。','reuse_readings');
      patch.interpretations=[...previous.rows,...patch.interpretations??[]];
      if(patch.interpretations.length>32) return invalid('argument_invalid','请减少本次合并的材料条目。','interpretations');
    }
    try{
      const result=apply(patch);
      this.pending.delete(issue);
      return result;
    }catch(err){
      if(err instanceof ValidationError&&patch.interpretations?.length&&err.issues.length){
        const indices=err.issues.map(p=>/^interpretations\.(\d+)\./.exec(p.field_path)?.[1]);
        if(indices.every(x=>x!==undefined)){
          const rejected=new Set(indices.map(Number));
          const rows=patch.interpretations.filter((_,i)=>!rejected.has(i));
          this.pending.delete(issue);
          if(context&&rows.length) {
            const key=randomUUID();
            this.pending.set(issue,{key,revision:task.version,context,rows:structuredClone(rows)});
            const first=err.issues[0];
            first.reuse_readings=key;
            first.reusable_indices=patch.interpretations.flatMap((_,i)=>rejected.has(i)?[]:[i]);
            first.repair_options=['用 reuse_readings 引用可复用项，只传修正后的条目，合并后重新校验。',...first.repair_options];
          }
        }
      }
      throw err;
    }
  }
}
