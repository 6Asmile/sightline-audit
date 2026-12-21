import type {ImageSource} from '../audit-evidence-registry.ts';
import {AuditError} from '../config.ts';
import type {Task} from '../protocol.ts';
import type {ToolArgs,ToolResult} from '../react-tool-registry.ts';
import type {resolveNumbers} from './number-operands.ts';
import type {EvidenceRef} from '../audit-evidence-registry.ts';
import {verifyWithdrawals,type WithdrawalProof} from './check-withdrawal.ts';
import {measurement} from './quantity.ts';
import {identity} from './task-contract.ts';

// The subject identifies what is checked. A revision additionally binds the
// actual readings and the result. Neither is supplied by the calling model.
type Selection={source_id:string;span?:[number,number];index?:number};
type Slot=Selection&{role:string;dimension?:string};
type Binding={requirement:string;subject:string;revision:string;slots:Slot[];replaces?:string;origins?:string[];constrained?:true};
export type RegisteredCheck={id:string;active:boolean;name:string;operation?:string;target?:string;
  source_ids:string[];quote_id?:string;fields?:string[];result:ToolResult;binding?:Binding};
type Image=(id:string)=>ImageSource;
type Numbers=ReturnType<typeof resolveNumbers>;
type CheckScope={task:Task;image:Image;issue?:string;artifact?:string;quote?:string;origins?:string[]};
const digest=(v:unknown)=>identity(JSON.parse(JSON.stringify(v)));
const invalid=(msg:string):never=>{throw new AuditError('check_replacement_invalid',msg);};
const moved='Keep every original field, operand position, source page and region. Start a separate check for a different subject.';

function slotsFor(args:ToolArgs,result:ToolResult,selected?:Selection[]) {
  const slots:Slot[]=[];
  const operands=result.operands as Numbers|undefined;
  if(operands) {
    const take=(role:string,n:Numbers['values'][number])=>{
      if(n.source_id) slots.push({role,source_id:n.source_id,index:n.index,dimension:measurement(n.value)?.unit?.dimension});
    };
    operands.values.forEach((v,i)=>take('value.'+i,v));
    operands.bounds.forEach((v,i)=>take(args.minimum!==undefined&&i===0?'minimum':'maximum',v));
  } else {
    const rows:Selection[]=selected??((args.source_ids??[]) as string[]).map(source_id=>({source_id}));
    rows.forEach((s,i)=>slots.push({...s,role:'value.'+i}));
    if(typeof args.carrier_source_id==='string') slots.push({role:'carrier',source_id:args.carrier_source_id});
    for(const [i,record] of ((args.records??[]) as Record<string,string>[]).entries())
      for(const k of Object.keys(record).sort()) if(k.endsWith('_source_id'))
        slots.push({role:'record.'+i+'.'+k,source_id:record[k]});
  }
  return slots;
}

function anchor(slot:Slot,image:Image) {
  const row=image(slot.source_id);
  const text=row.fact.normalize('NFKC');
  const label=/^([^:=\n]{1,64})[:=]\s*/u.exec(text);
  // A selector may narrow a single labelled reading to its complete value.
  // Different fields or individual fragments within a value stay distinct.
  const value=label&&text.slice(label[0].length).trim();
  const whole=slot.span&&value&&!/[:=,;，；、\n]/u.test(value)&&
    row.fact.slice(...slot.span).normalize('NFKC').trim()===value;
  // Index alone cannot distinguish reordered columns in a re-read row.
  // Preserve the labels and separators while allowing a corrected number.
  const pattern=/[+-]?\d+(?:\.\d+)?/gu;
  const layout=slot.index&&(text.match(pattern)?.length??0)>1
    ?text.replace(pattern,'#').replace(/\s+/gu,' ').trim():undefined;
  const fingerprint=[layout,slot.role,row.material_id,row.page_index,row.role,
    label?.[1].trim(),slot.index,slot.dimension,whole?undefined:slot.span];
  return {fingerprint,box:row.bbox,label:label?.[1].trim(),
    area:row.bbox??[row.observed_region,row.fact]};
}

function sameRegion(old:Slot,current:Slot,image:Image) {
  const a=anchor(old,image),b=anchor(current,image);
  if(digest(a.fingerprint)!==digest(b.fingerprint)) return false;
  if(digest(a.area)===digest(b.area)) return true;
  // A better crop needs both a stable field label and a contained footprint.
  // A shared page or one intersecting pixel cannot establish continuity.
  const x=a.box,y=b.box;
  if(!a.label||!b.label||!x||!y) return false;
  // Two readers may bound the very same labelled line a little differently.
  // Require the entire text, field, page and role, not just a nearby box.
  const l=image(old.source_id),r=image(current.source_id);
  if(l.kind!==r.kind&&l.state==='readable'&&r.state==='readable'&&
      l.fact.normalize('NFKC').trim()===r.fact.normalize('NFKC').trim()){
    const area=(b:number[])=>(b[2]-b[0])*(b[3]-b[1]);
    const overlap=Math.max(0,Math.min(x[2],y[2])-Math.max(x[0],y[0]))*
      Math.max(0,Math.min(x[3],y[3])-Math.max(x[1],y[1]));
    if(overlap>0&&overlap>=.85*(area(x)+area(y)-overlap))return true;
  }
  if(!y.every((v,i)=>i<2?v>=x[i]:v<=x[i])) return false;
  return (y[2]-y[0])*(y[3]-y[1])>=(x[2]-x[0])*(x[3]-x[1])*0.5;
}

export function checkState(check:RegisteredCheck,withdrawn=false) {
  return {status:withdrawn?'misapplied':check.active?'active':'superseded',
    executed:check.result.ok,complete:check.result.ok&&check.result.passed!==null,
    satisfied:typeof check.result.passed==='boolean'?check.result.passed:null};
}

function declared(task:Task,path:string) {
  return path.split('.').reduce<unknown>((v,k)=>v&&typeof v==='object'&&Object.hasOwn(v,k)?(v as ToolArgs)[k]:undefined,task.metadata);
}

function revision(task:Task,c:RegisteredCheck,b:Omit<Binding,'revision'>,image:Image) {
  const {binding,active,...data}=c;
  const fields=c.fields?.map(path=>[path,path==='review_date'?task.review_date:declared(task,path)]);
  return digest([task.audit_unit_id,task.sample_id,task.rule_id,task.rule_version,data,b,fields,c.source_ids.map(image)]);
}

function assertSuccessor(parent:RegisteredCheck,child:RegisteredCheck,image:Image) {
  const a=parent.binding,b=child.binding;
  if(!parent.active||!a||!b||a.requirement!==b.requirement||digest(a.origins??[])!==digest(b.origins??[])||
    a.slots.length!==b.slots.length||a.slots.some((s,i)=>!sameRegion(s,b.slots[i],image))||
    child.result.passed===null||child.result.reason==='invalid_quantity')
    return invalid(moved);
  // No reordering by local id, even for two readings of the same rectangle.
  // With multiple operands and no surviving anchor, correspondence is unknown.
  const ids=new Set(a.slots.map(s=>s.source_id));
  const common=a.slots.filter((s,i)=>s.source_id===b.slots[i]?.source_id).length;
  if(b.slots.some((s,i)=>ids.has(s.source_id)&&a.slots[i]?.source_id!==s.source_id)||
    ids.size>1&&!common) invalid(moved);
}

export function registerCheck(scope:CheckScope,check:RegisteredCheck,args:ToolArgs,selected?:Selection[],parent?:RegisteredCheck) {
  const {task,image}=scope;
  const slots=slotsFor(args,check.result,selected);
  const {source_ids,selectors,replaces_check_id,repairs_range,carrier_source_id,records,...fixed}=args;
  // A duplicate of the bound field is not an additional literal constraint.
  if(check.target&&check.fields?.includes(check.target)&&fixed.expected!==undefined&&
     fixed.expected===declared(task,check.target)) delete fixed.expected;
  for(const key of ['minimum','maximum']) if(typeof fixed[key]==='object') delete fixed[key];
  const groups=(records as {group:string}[]|undefined)?.map(row=>row.group);
  const requirement=digest([scope.issue,task.rule_id,task.rule_version,scope.artifact,scope.quote,check.name,
    check.fields,fixed,groups]);
  const subject=digest([requirement,slots.map(slot=>{
    const {fingerprint,area}=anchor(slot,image);
    return [fingerprint,area];
  })]);
  const binding:Omit<Binding,'revision'>={requirement,subject,slots,...fixed.expected!==undefined&&{constrained:true},...scope.origins?.length&&{origins:scope.origins},...parent&&{replaces:parent.id}};
  check.binding={...binding,revision:revision(task,check,binding,image)};
  if(parent) {
    if(!parent.binding) return invalid(moved);
    const {revision:expected,...prior}=parent.binding;
    if(revision(task,parent,prior,image)!==expected) return invalid(moved);
    assertSuccessor(parent,check,image);
  }
  // Nothing above mutates the ledger. The caller commits synchronously.
  return check;
}

export function verifyChecks(task:Task,checks:RegisteredCheck[],sources:ImageSource[],passing:boolean,withdrawn:WithdrawalProof[]=[],refs:EvidenceRef[]=[]) {
  if(!withdrawn.length&&!checks.some(c=>c.binding)) return; // Earlier immutable drafts have no revision chain.
  const fail=():never=>{throw new AuditError('audit_snapshot_mismatch','核验对象、依据或计算结果发生变化，请重新核对。');};
  const byId=new Map(sources.map(x=>[x.id,x]));
  const image=(id:string)=>byId.get(id)??fail();
  const active=new Map<string,RegisteredCheck>();
  for(const [i,c] of checks.entries()) {
    if(!c.binding||c.id!=='C'+(i+1)||!c.result.ok) return fail();
    const {revision:recorded,...binding}=c.binding;
    if(revision(task,c,binding,image)!==recorded) return fail();
    if(!binding.slots.every(slot=>c.source_ids.includes(slot.source_id))) return fail();
    if(binding.replaces) {
      const prior=active.get(binding.replaces);
      if(!prior) return fail();
      assertSuccessor({...prior,active:true},c,image);
      active.delete(prior.id);
    }
    active.set(c.id,c);
  }
  const removed=verifyWithdrawals(checks,withdrawn,refs,image);
  for(const id of removed) if(!active.delete(id)) return fail();
  if(checks.some(c=>c.active!==active.has(c.id)||(passing&&c.active&&c.result.passed===false))) fail();
}
