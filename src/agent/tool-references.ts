import {AuditError} from '../config.ts';
import type {ImageSource} from '../audit-evidence-registry.ts';
import type {ToolArgs,ToolResult} from '../react-tool-registry.ts';
import type {ReactToolState} from '../react-tools.ts';
import {constantsFor,numericOptions} from './number-operands.ts';
import {checkUse,comparisonOptions} from './comparison-links.ts';

export type TextSelector={source_id:string;row?:number;column?:number;quote?:string;start?:number;end?:number;pattern?:string;group?:number};
const invalid=(reason:string):never=>{throw new AuditError('invalid_selector',reason);};

// Count actual delimiters, including empty fields. Offsets are into the
// original (un-normalized) UTF-16 source, shared by all text selectors.
function* cells(text:string){
  let i=0,row=1,column=1;
  for(const match of text.matchAll(/\r\n|[\r\n\t|]|$/gu)){
    const cell=text.slice(i,match.index),raw=cell.trim();
    const start=i+cell.indexOf(raw);
    if(raw) yield {row,column,start,end:start+raw.length};
    if(match[0]==='\t'||match[0]==='|') column++;
    else {row++;column=1;}
    i=match.index+match[0].length;
  }
}
export function textSpan(text:string,s:TextSelector):[number,number]|undefined {
  if(s.row!==undefined||s.column!==undefined){
    if(s.row===undefined||s.column===undefined||s.start!==undefined||s.end!==undefined||
       s.pattern!==undefined||s.group!==undefined) return invalid('Provide both row and column without offsets or a capture pattern.');
    for(const cell of cells(text)) if(cell.row===s.row&&cell.column===s.column){
      if(s.quote===undefined||text.slice(cell.start,cell.end)===s.quote) return [cell.start,cell.end];
      break;
    }
    throw new AuditError('selector_no_match','The selected cell is empty, missing or differs from the quoted source.');
  }
  if(s.start===undefined&&s.end===undefined&&s.quote===undefined) {
    if(s.group!==undefined&&!s.pattern) invalid('Choose a capture pattern before specifying a group.');
    return;
  }
  if(s.pattern!==undefined||s.group!==undefined) return invalid('Choose literal offsets or a capture pattern, not both.');
  const start=s.start??(s.quote?text.indexOf(s.quote):-1);
  if(s.quote&&s.start===undefined&&start>=0&&text.lastIndexOf(s.quote)!==start)
    throw new AuditError('selector_ambiguous','The text occurs more than once. Supply its exact start position.');
  const end=s.end??start+(s.quote?.length??0);
  const pair=(n:number)=>n>0&&n<text.length&&/[\uD800-\uDBFF]/u.test(text[n-1])&&/[\uDC00-\uDFFF]/u.test(text[n]);
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>=end||end>text.length||
      pair(start)||pair(end)||!text.slice(start,end).trim()||s.quote!==undefined&&s.quote!==text.slice(start,end))
    throw new AuditError('selector_no_match','The exact text or character range is not in '+s.source_id+'. Check the original offsets.');
  return [start,end];
}

export function readingReference(s:ImageSource) {
  const ranges=Array.from(s.fact.slice(0,1500).matchAll(/[^:：=\t\n|；;，,]+/gu)).slice(0,12)
    .flatMap(m=>{
      const v=m[0].trim(),start=m.index+m[0].indexOf(v);
      return v&&v!==s.fact&&start+v.length<1500?[{start,end:start+v.length}]:[];
    });
  const positions=[];
  if(s.state==='readable'&&/[\t|\r\n]/.test(s.fact)) for(const cell of cells(s.fact)){
    positions.push(cell);
    if(positions.length===24) break;
  }
  return {ref:s.id,kind:s.kind,state:s.state,material:s.material_id,page:s.page_index,bbox:s.bbox,
    ...(positions.length&&{cells:positions}),
    ...(s.state==='readable'?{ranges,numbers:numericOptions(s.fact),allowed_uses:['evidence_refs','source_ids','selectors']}:
    {allowed_uses:['evidence_refs']})};
}

export function availableReferences(state:ReactToolState,args:ToolArgs) {
  const sources=new Set(Array.isArray(args.source_ids)?args.source_ids:[]);
  const refs=(Array.isArray(args.evidence_refs)?args.evidence_refs:[]).filter(x=>x&&typeof x.source_id==='string');
  const options=constantsFor(state.evidence.context().quotes,[args.minimum,args.maximum,args.expected,args.threshold]);
  const index=state.evidence.index();
  const matches=index.filter(s=>sources.has(s.id));
  return {readings:(matches.length?matches:index).slice(-8).map(readingReference),
    constants:options.slice(0,16),constant_count:options.length,
    checks:state.checks.filter(c=>c.active).slice(-8).map(checkUse),
    comparisons:comparisonOptions(state.checks,refs).slice(-8)};
}

export function withReferences(state:ReactToolState,args:ToolArgs,result:ToolResult) {
  if(result.ok||!['unit_missing','unit_mismatch','rule_parameter_unbound','invalid_quantity','selector_no_match',
    'selector_ambiguous','partial_quantity','invalid_selector','operator_arguments','comparison_invalid',
    'evidence_scope_mismatch','claim_revision_required','source_required','source_unreadable'].includes(String(result.error_code))) return result;
  return {...result,available:{...result.available as object,...availableReferences(state,args)}};
}
