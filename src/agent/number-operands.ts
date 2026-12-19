import {AuditError} from '../config.ts';
import {type Dimension,canonicalUnit,scale,normalize,unitPattern,fieldUnit,assertDeclarationUnit,countUnit} from './quantity.ts';
import {compareMeasurements} from '../react-operators.ts';
import type {ToolArgs} from '../react-tool-registry.ts';
import type {ImageSource} from '../audit-evidence-registry.ts';
import type {AuditHandoff} from './audit-handoff.ts';

type Selection={source_id:string; index?:number; pattern?:string; group?:number};
type Part={start:number;end:number;digits:string;unit:string};
type Parameter='expected'|'minimum'|'maximum'|'threshold';
type Origin={quote_id:string;index:number;start?:number;end?:number};
type Operand={value:string;source_id?:string;index?:number;metadata_field?:string;literal?:string;origin?:Origin};
type Clauses=Record<string,string>;
const rulePosition={type:'object',additionalProperties:false,properties:{
  quote_id:{type:'string',pattern:'^Q[1-9][0-9]*$'},index:{type:'integer',minimum:1}},
  required:['quote_id','index']};
export const parameterRefs={type:'object',additionalProperties:false,
  properties:Object.fromEntries(['expected','minimum','maximum','threshold'].map(k=>[k,rulePosition])),
  description:'Disambiguate a rule constant by frozen clause and one-based position in that clause. Keep the literal in the matching argument.'};
const fail=(code:string,message:string):never=>{throw new AuditError(code,message);};
const operationDimensions=new Map<string,Dimension>([
  ['capacity_equal','capacity'],['net_le_gross','mass'],['relative_tolerance','mass'],['percent_sum_100','percent'],
]);
const unitOf=(v:string)=>unitPattern.exec(v)?.[1].toLowerCase()??'';
const separators=/^\s*(?:[~～–—\-]|至|到)\s*$/u;
const display=(p:Part)=>p.digits+(p.unit?' '+p.unit:'');

// Work on character offsets. An equal-looking substring elsewhere in the row
// cannot legitimize a selector that clipped this particular number.
function parts(source:string) {
  const rows:Part[]=[];
  for(const m of source.matchAll(/[+-]?\d+(?:\.\d+)?/gu)) {
    let start=m.index;
    const previous=rows.at(-1);
    const end=start+m[0].length;
    // A written unit can appear on either side of a range separator. A
    // second minus after the separator still belongs to the signed value.
    const gap=previous?source.slice(previous.end,start).replace(unitPattern,''):'';
    const hyphen=previous&&m[0].startsWith('-')&&!gap.trim();
    if(hyphen) start++;
    const unit=unitOf(source.slice(end));
    const row={start,end,digits:source.slice(start,end),unit};
    if(previous&&(hyphen||separators.test(gap))) {
      previous.unit ||= unit;
      row.unit ||= previous.unit;
    }
    rows.push(row);
  }
  return rows;
}

// The same lexical boundary applies to a printed reading and a frozen constant.
// Never treat digits inside an unsupported decimal, thousands group or exponent as a value.
function partialNumber(text:string,row:Part) {
  const before=text.slice(Math.max(0,row.start-3),row.start),after=text.slice(row.end,row.end+5);
  return /(?:\d,|\.|\d[eE][+-]?)$/u.test(before)||/^(?:\.\d|,\d{3}\b|[eE][+-]?\d)/u.test(after);
}

/** Index every candidate in its own frozen sentence. Offsets refer to the
 * normalized sentence, never to a fabricated crop of the uploaded page. */
function completeConstant(text:string,row:Part) {
  const left=text.slice(0,row.start),right=text.slice(row.end);
  const date=[...text.matchAll(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?/gu)]
    .some(m=>row.start<m.index+m[0].length&&m.index<row.end);
  if(date||partialNumber(text,row)||/^[A-Za-z_]/.test(right)&&!row.unit) return false;
  return !/(?:[A-Za-z]\d*[-_/]?|[A-Za-z][-_]\d+[-_/])$/u.test(left);
}
export function constantsFor(quotes:Clauses,values:unknown[]) {
  const wanted=new Set(values.flatMap(v=>typeof v==='string'||typeof v==='number'?
    normalize(String(v)).trim().match(/^[+-]?\d+(?:\.\d+)?/u)?.[0]??[]:[]));
  if(!wanted.size) return [];
  return Object.entries(quotes).flatMap(([quote_id,q])=>{
    const text=normalize(q);
    return parts(text).flatMap((row,i)=>wanted.has(row.digits)&&completeConstant(text,row)?
      [{quote_id,index:i+1,...row}]:[]);
  });
}
export function numericOptions(text:string) {
  return parts(normalize(text)).slice(0,12).flatMap((_,i)=>{
    try { return [{index:i+1,value:selected({source_id:'',index:i+1},text).value}]; }
    catch { return []; }
  });
}

function selected(s:Selection,text:string):Operand {
  const source=normalize(text);
  const list=parts(source);
  let i=s.index===undefined?0:s.index-1;
  if(s.pattern) {
    if(/[+*}]\s*[+*{]|\([^)]*[+*][^)]*\)[+*{]/u.test(s.pattern))
      fail('invalid_selector','Use an index or one bounded pattern with a capture group.');
    let span:[number,number]|undefined;
    try {span=new RegExp(s.pattern,'du').exec(source.slice(0,1500))?.indices?.[s.group??1];}
    catch {fail('invalid_selector','Use a valid capture group or a one-based number index.');}
    if(!span) return fail('selector_no_match','No capture in '+s.source_id+'. Choose the numeric index instead.');
    const left=span[0],right=span[1];
    i=list.findIndex(p=>p.start<right&&p.end>left);
    if(s.index!==undefined&&s.index!==i+1)
      fail('invalid_selector','The index and capture select different spans. Use one numeric index.');
    const row=list[i];
    if(!row||left>row.start||right<row.end||source.slice(left,row.start).trim()||
      !['',row.unit].includes(source.slice(row.end,right).trim().toLowerCase()))
      fail('partial_quantity','Select a complete number, including every digit and its sign. The recorded unit is retained.');
  } else if(s.index===undefined&&list.length>1)
    fail('selector_ambiguous',s.source_id+' contains '+list.length+' numbers. Select the one-based index.');
  const row=list[i];
  if(!row) return fail('selector_no_match','No number at this index in '+s.source_id+'. Found '+list.length+'.');
  const before=source.slice(0,row.start),after=source.slice(row.end);
  const suffix=/^\s*([a-z]+|[\p{Script=Han}])/iu.exec(after)?.[1];
  // All components of a date and all alphanumeric identifier fragments stay
  // non-quantitative. An index cannot opt a clipped number into arithmetic.
  const inDate=[...source.matchAll(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?/gu)]
    .some(m=>row.start<m.index+m[0].length&&m.index<row.end);
  if(inDate||/(?:[a-z]\d*[-/]?|[a-z][-_]\d+[-_/])$/iu.test(before)&&(!row.unit||row.digits.startsWith('-'))||
     partialNumber(source,row)||/^\.(?!\s)/u.test(after)||!row.unit&&suffix&&!countUnit(suffix)&&!separators.test(suffix))
    fail('invalid_quantity','Ambiguous numeric notation or unsupported unit. Inspect a clearer source.');
  return {source_id:s.source_id,index:i+1,value:display(row)};
}

function scalar(value:unknown) {
  if(typeof value==='number'&&!Number.isSafeInteger(value)&&(!Number.isFinite(value)||Number.isInteger(value)))
    fail('invalid_quantity','Use a string for an exact large integer.');
  if(typeof value!=='string'&&typeof value!=='number') return fail('operator_arguments','Use one numeric value with its original unit.');
  const text=normalize(String(value)).trim();
  const match=/^([+-]?\d{1,18}(?:\.\d{1,12})?)\s*(.*)$/u.exec(text);
  const unit=match?.[2].toLowerCase()??'';
  if(!match||(unit&&!scale.has(unit))) return fail('invalid_quantity','Use a complete supported measurement.');
  return {digits:match[1],unit};
}

export function assertDimensions(values:string[],operation:string) {
  const units=values.map(v=>scale.get(scalar(v).unit));
  const dimensions=new Set(units.filter(Boolean));
  const required=operationDimensions.get(operation);
  if(dimensions.size>1||(required&&dimensions.size&&!dimensions.has(required)))
    fail('unit_mismatch','Measurements use different dimensions or do not match the operation. Keep the original units.');
  if(required&&required!=='percent'&&!dimensions.size)
    fail('unit_missing','The operation needs quantities with verified units.');
  if(dimensions.size&&!dimensions.has('percent')&&units.includes(undefined))
    fail('unit_missing','Do not assume a unit for a bare number. Cite measurements and declarations with explicit units.');
}

export const oneSided=new Map([['greater_than','minimum'],['at_least','minimum'],['less_than','maximum'],['at_most','maximum']]);

export function resolveNumbers(args:ToolArgs,source:(id:string)=>ImageSource,readField:(key:string)=>unknown,
  frozenText:string,declarations:AuditHandoff['declarations']=[],quotes?:Clauses) {
  const ids=args.source_ids as string[];
  const inputs=new Map(ids.map(id=>[id,source(id)]));
  const used=new Set<string>();
  const taken=new Set<string>();
  const fromImage=(s:Selection)=>{
    const line=inputs.get(s.source_id);
    if(!line) return fail('source_required','List every cited image or OCR reference in source_ids.');
    if(line.state!=='readable') fail('source_unreadable',s.source_id+' is not readable. Inspect a clearer region.');
    const n=selected(s,line.fact);
    const key=n.source_id+':'+n.index;
    if(taken.has(key)) fail('operator_arguments','Each operand needs a distinct measurement.');
    taken.add(key);
    used.add(s.source_id);
    return n;
  };
  const origins=(args.parameter_refs??{}) as Partial<Record<Parameter,Origin>>;
  for(const k of Object.keys(origins)) if(args[k]===undefined||typeof args[k]==='object')
    fail('rule_parameter_unbound','A rule position must accompany its literal argument, not an image.');
  const literal=(key:Parameter,value:unknown,dimension?:string):Operand=>{
    const raw=scalar(value);
    const origin=origins[key];
    if(origin) {
      const located=constantsFor(quotes??{},[value]).find(r=>r.quote_id===origin.quote_id&&r.index===origin.index);
      if(!located||raw.digits!==located.digits||raw.unit&&canonicalUnit(raw.unit)!==canonicalUnit(located.unit))
        return fail('rule_parameter_unbound','The frozen position does not contain this complete quantity and unit.');
      return {literal:String(value),value:display(located),origin:{...origin,start:located.start,end:located.end}};
    }
    const candidates=constantsFor(quotes??{'':frozenText},[value]).filter(p=>
      !raw.unit||canonicalUnit(p.unit)===canonicalUnit(raw.unit));
    // Prefer an explicit unit matching this parameter over item numbers or unrelated dimensions.
    // Two scales in that dimension still need an explicit unit. Never override a supplied one.
    const typed=!raw.unit&&dimension?candidates.filter(p=>scale.get(p.unit)===dimension):[];
    const matches=typed.length?typed:candidates;
    if(!matches.length) fail('rule_parameter_unbound','Use an exact rule constant. For printed limits cite {source_id,index} in minimum and maximum.');
    if(!raw.unit&&new Set(matches.map(x=>canonicalUnit(x.unit))).size>1)
      fail('unit_missing','The rule uses this number with different units. Cite the unit with the literal.');
    const local=matches.filter(m=>m.quote_id===args.quote_id);
    const choices=local.length?local:matches;
    if(choices.length!==1)
      return fail('rule_parameter_unbound','Several positions match. Cite the intended clause and numeric position in parameter_refs.');
    const {quote_id,index,start,end}=choices[0];
    const unit=raw.unit||choices[0].unit;
    return {literal:String(value),value:raw.digits+(unit?' '+unit:''),...(quote_id&&{origin:{quote_id,index,start,end}})};
  };
  const declaration=(key:string):Operand=>{
    const raw=readField(key);
    if(raw==null) return fail('metadata_missing','Choose a declared field from inspect_task_context.');
    const n=scalar(raw);
    const fact=declarations.find(d=>d.key===key);
    if(fact) assertDeclarationUnit(fact);
    const implied=fact?.unit??fieldUnit(key)?.name??'';
    if(n.unit&&scale.has(implied)&&canonicalUnit(n.unit)!==canonicalUnit(implied))
      fail('unit_mismatch','The declared field and its value disagree on the unit. Verify the declaration.');
    const unit=n.unit||(scale.has(implied)?implied:'');
    return {metadata_field:key,value:n.digits+(unit?' '+unit:'')};
  };
  const op=String(args.operation);
  const side=oneSided.get(op);
  const range=op==='value_in_range'||!!side;
  if(side&&(args[side]===undefined||args[side==='minimum'?'maximum':'minimum']!==undefined))
    fail('operator_arguments','Supply only the '+side+' from the rule or a cited source.');
  if(op!=='value_in_range'&&(args.include_minimum!==undefined||args.include_maximum!==undefined))
    fail('operator_arguments','Endpoint flags apply to two-sided intervals only.');
  if(args.threshold!==undefined&&op!=='absolute_tolerance'&&op!=='relative_tolerance')
    fail('operator_arguments','threshold is for a tolerance operation only.');
  const key=args.metadata_field as string|undefined;
  if((key||range)&&args.expected!==undefined)
    fail('operator_arguments','Use only one target. For ranges choose measured sources or metadata_field, without expected.');
  if(!range&&(args.minimum!==undefined||args.maximum!==undefined))
    fail('operator_arguments','Only a range uses minimum and maximum.');
  const bounds=range?(['minimum','maximum'] as const).flatMap(k=>{
    const v=args[k];
    return v===undefined?[]:[typeof v==='object'&&v?fromImage(v as Selection):literal(k,v)];
  }):[];
  if(range&&!bounds.length) fail('range_incomplete','A closed interval needs both limits. Do not invent missing bounds.');
  const selectors=(args.selectors as Selection[]|undefined)??ids.filter(id=>!used.has(id)).map(source_id=>({source_id}));
  if(range&&key&&selectors.length) fail('operator_arguments','For a declared target list only the sources of the limits, without measured selectors.');
  const values=range&&key?[declaration(key)]:selectors.map(fromImage);
  if(!values.length||ids.some(id=>!used.has(id))) fail('source_required','Select each measured value and remove unused sources.');
  const target=range?undefined:key?declaration(key):args.expected!==undefined?literal('expected',args.expected,operationDimensions.get(String(args.operation))):undefined;
  const absolute=op==='absolute_tolerance';
  const threshold=args.threshold!==undefined?literal('threshold',args.threshold,absolute?scale.get(scalar(values[0].value).unit):'percent'):undefined;
  if(threshold&&!absolute) assertDimensions([threshold.value],'percent_sum_100');
  const ratio=op==='ratio_percent';
  if(ratio&&target) assertDimensions([target.value],'percent_sum_100');
  // Explicit zero is scale-invariant in the multiplicative unit registry.
  const all=[...values,...bounds.filter(b=>!(b.literal!==undefined&&!scalar(b.value).unit&&compareMeasurements(b.value,'0')===0)),
    ...(target&&!ratio?[target]:[])];
  // An incomplete request is never a successful comparison. Preserve its actual
  // measurements so a later explicit withdrawal can be independently checked.
  if(absolute&&threshold) all.push(threshold);
  if(range&&!side&&bounds.length===1) {
    const limit=bounds[0];
    // An unscaled origin is invariant under the supported multiplicative
    // conversions. Do not infer a scale for any nonzero unlabelled quantity.
    assertDimensions(all.map(n=>n.value),String(args.operation));
    const side=args.minimum===undefined?'maximum':'minimum';
    const comparisons=values.map(value=>compareMeasurements(value.value,limit.value));
    return {values,bounds,target,threshold,partial:{side,limit,values,comparisons}};
  }
  assertDimensions(all.map(n=>n.value),String(args.operation));
  return {values,bounds,target,threshold};
}

// Keep the public operand shape stable for existing clients. New provenance
// is recorded alongside the calculation; explicit selectors also travel with
// their own operand so the caller can confirm the exact position it chose.
export function measuredInputs(values:ReturnType<typeof resolveNumbers>,selected:unknown) {
  const parameters:{path:string;origin:Origin;value:string}[]=[];
  const describe=(item:Operand|undefined,path:string)=>{
    if(!item?.origin) return item;
    const {origin,...operand}=item;
    parameters.push({path,origin,value:item.value});
    return selected?item:operand;
  };
  const {bounds,target,threshold}=values;
  const operands={...values,bounds:bounds.map((b,i)=>describe(b,'bounds.'+i)),
    target:describe(target,'target'),threshold:describe(threshold,'threshold')};
  return {operands,...(parameters.length&&{parameter_sources:parameters})};
}

// Capture the target even when a separate limit fails to parse. Positions,
// not just the containing row, distinguish multiple measurements in a line.
export function rangeTarget(args:ToolArgs,source:(id:string)=>ImageSource) {
  if(args.operation!=='value_in_range'||args.metadata_field||!Array.isArray(args.source_ids)) return;
  const identify=(s:Selection)=>{
    try {return operandKey(selected(s,source(s.source_id).fact));}
    catch {return undefined;}
  };
  const bounds=[args.minimum,args.maximum].filter((s):s is Selection=>!!s&&typeof s==='object'&&'source_id' in s);
  const limits=new Set(bounds.map(identify));
  const entries=Array.isArray(args.selectors)?args.selectors:args.source_ids
    .filter(id=>!bounds.some(s=>s.source_id===id)).map(source_id=>({source_id}));
  // A malformed attempt can repeat its bounds in the measured list. Ignore
  // those exact positions, including on a row that also contains a reading.
  const targets=new Set<string>();
  for(const selector of entries) {
    const key=identify(selector);
    if(key&&!limits.has(key)) targets.add(key);
  }
  return targets.size?[...targets].sort():undefined;
}

export type PartialRange=NonNullable<ReturnType<typeof resolveNumbers>['partial']>;
export function operandKey(n:Operand) {
  return JSON.stringify([n.source_id,n.index,n.metadata_field,n.value]);
}

// Reconstruct the rule side of each measured comparison when the dependency
// graph is created and checked again. Positions are local to normalized clauses.
export function checkedParameterClauses(result:Record<string,unknown>,quotes:Clauses) {
  if(!Object.hasOwn(result,'parameter_sources')) return [];
  const invalid=():never=>fail('rule_parameter_unbound','Recheck the frozen clause, numeric position, value and unit.');
  const rows=result.parameter_sources;
  if(!Array.isArray(rows)||!rows.length) return invalid();
  const operands=result.operands as {bounds?:Operand[];target?:Operand;threshold?:Operand}|undefined;
  const paths=new Set<string>();
  return rows.map(row=>{
    const {quote_id,index,start,end}=row?.origin??{};
    if(typeof row?.path!=='string'||typeof row.value!=='string'||typeof quote_id!=='string'||
      !Object.hasOwn(quotes,quote_id)||paths.has(row.path)) return invalid();
    paths.add(row.path);
    const operand=row.path==='target'?operands?.target:row.path==='threshold'?operands?.threshold:
      /^bounds\.\d+$/.test(row.path)?operands?.bounds?.[Number(row.path.split('.')[1])]:undefined;
    if(!operand||operand.value!==row.value||operand.literal===undefined) return invalid();
    const position=constantsFor({[quote_id]:quotes[quote_id]},[row.value]).find(p=>p.index===index);
    const value=scalar(row.value);
    if(!position||position.start!==start||position.end!==end||position.digits!==value.digits||
       canonicalUnit(position.unit)!==canonicalUnit(value.unit)) return invalid();
    return quote_id as string;
  });
}
