import { compareRational, decimal } from '../verification.ts';
import { AuditError } from '../config.ts';

export type Dimension='mass'|'capacity'|'length'|'percent';
type Unit={name:string;dimension:Dimension;factor:bigint;divisor:bigint};
const units=new Map<string,Unit>();
function define(dimension:Dimension,name:string,factor:bigint,divisor:bigint,...aliases:string[]) {
  for(const alias of [name,...aliases]) units.set(alias,{dimension,name,factor,divisor});
}
define('mass','kg',1000n,1n,'千克','公斤','kilogram','kilograms');
define('mass','g',1n,1n,'gram','grams','克');
define('mass','mg',1n,1000n,'毫克','milligram','milligrams');
define('length','mm',1n,1n,'毫米','millimeter','millimeters','millimetre','millimetres');
define('length','cm',10n,1n,'厘米','centimeter','centimeters','centimetre','centimetres');
define('length','m',1000n,1n,'米');
define('capacity','ml',1n,1n,'毫升','milliliter','milliliters','millilitre','millilitres');
define('capacity','l',1000n,1n,'升','liter','liters','litre','litres');
define('percent','%',1n,1n);

export const scale=new Map([...units].map(([key,u])=>[key,u.dimension]));
export const normalize=(s:string)=>s.normalize('NFKC').replaceAll('−','-');
export const getUnit=(name:string)=>units.get(normalize(name).trim().toLowerCase());
export const canonicalUnit=(name:string)=>getUnit(name)?.name??name;
export const fieldUnit=(path:string)=>path.includes('_')?getUnit(path.split('_').at(-1)!):undefined;
const pattern=[...units.keys()].sort((a,b)=>b.length-a.length).map(n=>/^[a-z]/.test(n)?n+'(?![a-z0-9/])':n).join('|');
export const unitPattern=new RegExp('^\\s*('+pattern+')','iu');
const counters=new Set(['件','个','组','套','只','包','盒','箱','袋','份','片','支','条','枚','张','对','本','瓶','台','次','pcs','pc','units','unit','pieces','piece']);
export function integerWithUnit(text:string,expected?:string){
  const token=/^[1-9]\d*\s*([\p{L}%]+)$/u.exec(text.trim())?.[1];
  if(!token) return false;
  return expected!==undefined?token===expected:counters.has(token.toLowerCase())||!!getUnit(token);
}
export const countUnit=(s:string)=>counters.has(s.toLowerCase());
const numeric=/^([+-]?\d{1,18}(?:\.\d{1,12})?)\s*([^\s\d.+-]+)?$/u;
export function measurement(text:string) {
  const match=numeric.exec(normalize(text).trim());
  if(!match) return;
  const unit=match[2]?getUnit(match[2]):undefined;
  if(match[2]&&!unit) return;
  const value=decimal(match[1]);
  if(!value) return;
  return {digits:match[1],written:match[2],unit,raw:value,
    rational:{n:value.n*(unit?.factor??1n),d:value.d*(unit?.divisor??1n)}};
}
export type QuantityFact={
  digits:string; original_unit?:string; unit:string; dimension:Dimension;
  numerator:string; denominator:string; offset:number;
};
const bad=(code='unit_mismatch'):never=>{throw new AuditError(code,'请核对原文中的完整数值和单位。');};

function exact(value:{n:bigint;d:bigint}){
  const result=Number(value.n)/Number(value.d);
  const parsed=decimal(String(result));
  if(!parsed||compareRational(parsed,value)!==0n) bad('type_mismatch');
  return result;
}

// Validate just the selected fact. A nearby number with a different unit cannot
// donate its scale. A number in a code, date or partial decimal is not a reading.
export function readDeclaration(path:string,proposal:unknown,source:string,offset:number,length:number,detached?:string) {
  const desired=fieldUnit(path);
  const proposed=measurement(String(proposal));
  if(!proposed||typeof proposal==='number'&&Number.isInteger(proposal)&&!Number.isSafeInteger(proposal))
    return bad('type_mismatch');
  if(desired&&proposed.unit&&desired.dimension!==proposed.unit.dimension) return bad();
  const count=/_(?:count|quantity)$/.test(path);
  const choices:{value:number;quantity?:QuantityFact}[]=[];
  const text=normalize(source);
  for(const match of text.matchAll(/(?<![\dA-Za-z.+-])[+-]?\d+(?:\.\d+)?/gu)) {
    const start=match.index,end=start+match[0].length;
    if(start<offset||end>offset+length) continue;
    const rest=text.slice(end);
    if(/^(?:[.,]\d|[eE][+-]?\d|[-/]\d)/u.test(rest)) continue;
    const token=unitPattern.exec(rest);
    const suffix=/^\s*([a-zA-Z]+|[\p{Script=Han}])/u.exec(rest)?.[1];
    if(!token&&suffix&&!detached&&(desired||/^[a-z]/iu.test(suffix)&&!countUnit(suffix))) continue;
    const written=token?.[1]??detached;
    const from=written?getUnit(written):undefined;
    if(detached&&(!from||token&&from.name!==canonicalUnit(detached))) continue;
    if(count&&from||proposed.unit&&!from) continue;
    const to=desired??from;
    if(to&&from&&to.dimension!==from.dimension) continue;
    if(proposed.unit&&to&&proposed.unit.dimension!==to.dimension) continue;
    if(!desired&&proposed.unit&&proposed.unit.name!==from?.name) continue;
    if(token&&from?.name!==to?.name&&end+token[0].length>offset+length) continue;
    const base=to?measurement(match[0]+(from??to).name)?.rational:undefined;
    const raw=decimal(match[0]);
    if(!raw||to&&!base) continue;
    const defined=proposed.unit??to;
    const expected={n:proposed.raw.n*(defined?.factor??1n),d:proposed.raw.d*(defined?.divisor??1n)};
    if(compareRational(base??raw,expected)!==0n) continue;
    const normalized={n:expected.n*(to?.divisor??1n),d:expected.d*(to?.factor??1n)};
    const value=exact(normalized);
    if(count&&!Number.isSafeInteger(value)) continue;
    const quantity=to?{digits:match[0],original_unit:written,unit:to.name,dimension:to.dimension,
      numerator:normalized.n.toString(),denominator:normalized.d.toString(),offset:start}:undefined;
    choices.push({value,quantity});
  }
  if(!choices.length) return bad(desired?'unit_mismatch':'type_mismatch');
  if(choices.length>1&&choices.some(c=>c.quantity)) return bad('unit_ambiguous');
  return choices[0];
}

export function assertDeclarationUnit(f:{key:string;unit?:string;original_unit?:string;value:unknown;quantity?:QuantityFact}) {
  const q=f.quantity;
  if(!q) return;
  const unit=getUnit(q.unit),expected=fieldUnit(f.key);
  const value=decimal(String(f.value)),raw=measurement(q.digits+(q.original_unit??q.unit));
  if(!unit||unit.dimension!==q.dimension||unit.name!==f.unit||f.original_unit!==q.original_unit||
      expected&&expected.name!==unit.name||!value||!raw||raw.unit?.dimension!==q.dimension||
      !/^[+-]?\d+$/.test(q.numerator)||!/^0*[1-9]\d*$/.test(q.denominator)||
      compareRational({n:BigInt(q.numerator),d:BigInt(q.denominator)},value)!==0n||
      compareRational(raw.rational,{n:value.n*unit.factor,d:value.d*unit.divisor})!==0n)
    throw new AuditError('handoff_inconsistent','申报值和单位与原始量值不一致。');
}
