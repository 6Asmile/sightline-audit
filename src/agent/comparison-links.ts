import {problem,ValidationError} from './tool-problems.ts';
import type {EvidenceRef,ImageSource} from '../audit-evidence-registry.ts';
import type {ReactToolState} from '../react-tools.ts';
import type {VerifiedClaim} from './evidence-scope.ts';

type Checks=ReactToolState['checks'];
export type ComparisonRef={check_id:string;passed?:boolean;replaces_claim?:string};
export const comparisonSchema={type:'array',maxItems:32,uniqueItems:true,
  description:'Only for a direct image-to-declaration comparison with use.comparison. Cite all its image inputs under the same clause. Outcome is read from the check. A corrected visual claim can reference its repair obligation id.',
  items:{type:'object',additionalProperties:false,required:['check_id'],properties:{
    check_id:{type:'string',pattern:'^C[1-9][0-9]*$'},passed:{type:'boolean'},replaces_claim:{type:'string',pattern:'^[a-f0-9]{24}$'}
  }}};
const fail=(index:number,id:string,reason:string):never=>{
  throw new ValidationError('comparison_refs['+index+']: '+reason,[
    problem('comparison_invalid','comparison_refs.'+index+'.check_id',id)
  ],'comparison_invalid');
};

// All operands, clauses and outcomes are copied from executed checks. No
// model-authored fact, free text or check result is treated as a page reading.
export function comparisonOptions(checks:Checks,refs:EvidenceRef[]) {
  return checks.flatMap(c=>{
    if(!c.active||!c.result.ok||typeof c.result.passed!=='boolean'||!c.fields?.length||
      !c.target||!c.fields.includes(c.target)||!c.source_ids.length||!c.quote_id||
      !c.source_ids.every(id=>refs.some(r=>r.source_id===id&&r.quote_id===c.quote_id))) return [];
    return [{check_id:c.id,passed:c.result.passed,source_ids:[...c.source_ids],fields:[...c.fields],quote_id:c.quote_id}];
  });
}
// Describe the actual registered operands. This projection confers no authority.
const categories=new Map([
  ['check_text_and_id','text'],['check_unit_math','measurement'],['check_date_calendar','calendar'],
  ['check_applicability','applicability'],['check_carrier_and_conflict','consistency'],['analyze_image_geometry','geometry'],
]);
export function checkUse(c:Checks[number]) {
  const evidence_refs=c.source_ids.map(source_id=>({source_id,quote_id:c.quote_id}));
  const [link]=comparisonOptions([c],evidence_refs);
  return {ref:c.id,kind:'check',check_type:categories.get(c.name)??'condition',
    outcome:c.result.passed??c.result.applicability??null,clause:c.quote_id,
    verified:c.active&&c.result.ok&&c.result.passed!==null,subject:c.binding?.subject,
    relation:link?'declaration':c.source_ids.length>1?'observations':
    c.target?'measurement':c.name==='check_applicability'?'applicability':'condition',
    ...(link&&{comparison:{check_id:c.id,passed:link.passed}}),
    active:c.active,operation:c.operation??c.name,field:c.target,evidence_refs,positions:c.binding?.slots,
    allowed_uses:!c.active?[]:link?['calculation','comparison_refs']:['calculation']};
}

export function linkComparisons(checks:Checks,refs:EvidenceRef[],requested:ComparisonRef[]) {
  if(!requested.length) return [];
  const options=comparisonOptions(checks,refs);
  const seen=new Set<string>();
  return requested.map((r,i)=>{
    if(seen.has(r.check_id)) return fail(i,r.check_id,'The same check was linked twice.');
    const check=options.find(c=>c.check_id===r.check_id);
    if(!check) {
      const item=checks.find(c=>c.id===r.check_id);
      if(!item?.active||!item.result.ok||typeof item.result.passed!=='boolean')
        return fail(i,r.check_id,'This check is missing, superseded or has no verified boolean outcome.');
      if(!item.target||!item.fields?.includes(item.target))
        return fail(i,r.check_id,'This check does not compare an image to a declaration. Only direct declaration comparisons belong here. The original check remains active.');
      return fail(i,r.check_id,'Cite every input image source under the same clause as the active check.');
    }
    if(r.passed!==undefined&&check.passed!==r.passed) return fail(i,r.check_id,'The reported outcome differs from the active check.');
    seen.add(r.check_id);
    return {...check,...(r.replaces_claim&&{replaces_claim:r.replaces_claim})};
  });
}
export type LinkedComparison=ReturnType<typeof linkComparisons>[number];

// A second reading of the same field (OCR and vision) may share a check.
// A different field on the same page must have its own verified operand.
export function comparesField(operands:string[],ids:string[],sources:ImageSource[],values:unknown) {
  const rows=new Map(sources.map(r=>[r.id,r]));
  const same=(a:ImageSource,b:ImageSource)=>{
    if(a.id===b.id) return true;
    const x=a.bbox,y=b.bbox;
    if(a.kind===b.kind||a.material_id!==b.material_id||a.page_index!==b.page_index||!x||!y||
        Math.min(x[2],y[2])<=Math.max(x[0],y[0])||Math.min(x[3],y[3])<=Math.max(x[1],y[1])) return false;
    const text=(s:ImageSource)=>s.fact.normalize('NFKC').trim();
    const left=text(a),right=text(b);
    if(left===right) return true;
    // Use the actual extracted operand, not a label match or a substring
    // inside a different identifier. No model-provided pattern runs here.
    const contains=(line:string,value:string)=>{
      const word=/[\p{L}\p{N}]/u;
      for(let i=line.indexOf(value);i>=0;i=line.indexOf(value,i+1))
        if(!word.test(line[i-1]??'')&&!word.test(line[i+value.length]??'')) return true;
      return false;
    };
    return Array.isArray(values)&&values.some(v=>{
      if(typeof v!=='string') return false;
      const value=v.normalize('NFKC').trim();
      return value&&contains(left,value)&&contains(right,value);
    });
  };
  return operands.every(id=>ids.includes(id))&&ids.every(id=>{
    const source=rows.get(id);
    return source?.state==='readable'&&operands.some(key=>{
      const input=rows.get(key);
      return !!input&&same(source,input);
    });
  });
}

// A local fact can replace the visual part of a mixed assertion only if
// every original observation is still present and subject to page review.
export function localSupport(ids:string[],sources:ImageSource[],claims:VerifiedClaim[]) {
  return ids.length>0&&ids.every(id=>sources.some(s=>s.id===id&&s.state==='readable')&&
    claims.some(c=>c.kind==='observed'&&c.source_ids.includes(id)));
}
