import { AuditError } from '../config.ts';

// Only trusted task data and publication metadata may fill these values.
export type VersionWindow = {effective_from?:string;effective_until?:string};
export type VersionContext = Partial<Record<'historical'|'product'|'requested'|'platform',Readonly<Record<string,string>>>> & {
  windows?:Readonly<Record<string,VersionWindow>>;
};
export type PublishedVersion = {version:string;window?:VersionWindow};
export function checkDate(value:string) {
  const date=new Date(value);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)||!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==value)
    throw new AuditError('invalid_review_date','请核对日期，使用年-月-日。');
  return value;
}

export function versionWindow(source:VersionWindow,override?:VersionWindow):VersionWindow|undefined {
  const from=override?.effective_from??source.effective_from,until=override?.effective_until??source.effective_until;
  if(from===undefined&&until===undefined) return;
  if(from!==undefined) checkDate(from);
  if(until!==undefined) checkDate(until);
  if(from&&until&&from>until) throw new AuditError('invalid_version_dates','规则生效时间晚于失效时间。');
  return {effective_from:from,effective_until:until};
}

export function availability(window:VersionWindow|undefined,day?:string) {
  if(day!==undefined) checkDate(day);
  if(!window||!day) return 'undated';
  if(window.effective_from&&day<window.effective_from || window.effective_until&&day>window.effective_until) return 'outside';
  return 'within';
}

// Never infer a preferred version from number, publication order or content similarity.
export function versionOptions(rule:string,versions:PublishedVersion[],day?:string,ctx:VersionContext={}) {
  const alternatives=versions.map(({version,window})=>({version,...window,validity:availability(window,day)}));
  const eligible=alternatives.filter(v=>v.validity!=='outside');
  const sources=(['historical','product','requested','platform'] as const)
    .flatMap(source=>{
      const version=ctx[source]?.[rule];
      return typeof version==='string'?[{source,version,available:eligible.some(v=>v.version===version)}]:[];
    });
  const selected=new Set(sources.map(v=>v.version));
  const status=!eligible.length?'unavailable':sources.some(v=>!v.available)||selected.size>1?'conflict':
    sources.length?'specified':eligible.length===1?'unique':'unresolved';
  return {rule,status,sources,alternatives};
}
