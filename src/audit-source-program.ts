import type { ImageContent } from '@earendil-works/pi-ai';
import { nativeBox } from './annotation-box.ts';
import type { AuditProgram } from './audit-contract.ts';
import { compileB001 } from './b001-sop.ts';
import { aggregateConflicts, conflictObservation, hasPagedCertificates } from './b001-conflicts.ts';
import { evaluateObservation, observationPrompt } from './observations.ts';
import { checkCarrierReadings, checkSupplementIdentity, extractExactFields, extractLiteralFields, literalFieldValues, type sourceText } from './ocr-verification.ts';
import { readPageObservations } from './page-observations.ts';
import { bboxOk, pythonImageResult, type Evidence, type Task, type Verdict } from './protocol.ts';
import { isoDate, normalizeModel, restoreSources, verificationPrompt, verifyReadings, type Verification } from './verification.ts';
import { carrierObservation, confirmMissingCarrier, labelEdgeObservation, labelObservation, modelFieldObservation, observePackaging, packagingObservation, reviewB001, reviewLabel } from './visual-review.ts';

type PageReads=ReturnType<typeof sourceText>;
type Inspect=(prompt:string,indexes:number[])=>Promise<object|undefined>;
type ProgramInput={task:Task; rule:string; program:AuditProgram; image:(index:number)=>Promise<ImageContent>;
  ocr:(index:number)=>Promise<PageReads>; inspect:Inspect};
type Reading={field:string;state:string;image_index?:number;bbox_2d?:number[];value?:string};
type Point=[number,number];

function pagePoint(value:unknown):value is Point {
  return Array.isArray(value) && value.length===2 &&
    value.every(coordinate=>typeof coordinate==='number' && Number.isFinite(coordinate) && coordinate>=0 && coordinate<=1000);
}

function insidePolygon(point:Point, vertices:Point[]) {
  const [x,y]=point;
  let inside=false;
  for (let i=0,j=vertices.length-1;i<vertices.length;j=i++) {
    const [ax,ay]=vertices[j],[bx,by]=vertices[i];
    if ((x-ax)*(by-ay)===(y-ay)*(bx-ax) && x>=Math.min(ax,bx) && x<=Math.max(ax,bx) &&
        y>=Math.min(ay,by) && y<=Math.max(ay,by)) return false;
    if ((ay>y)!==(by>y) && x<(bx-ax)*(y-ay)/(by-ay)+ax) inside=!inside;
  }
  return inside;
}

function pointBounds(points:Point[]) {
  const x=points.map(point=>point[0]),y=points.map(point=>point[1]);
  return nativeBox([Math.max(0,Math.min(...x)-14),Math.max(0,Math.min(...y)-14),
    Math.min(1000,Math.max(...x)+14),Math.min(1000,Math.max(...y)+14)]);
}

function pages(task:Task,roles?:string[]) {
  return task.materials.flatMap((item,index)=>!roles || roles.includes(item.role)?[index]:[]);
}

async function scan(input:ProgramInput,indexes:number[]) {
  const result:PageReads=[];
  for (let start=0;start<indexes.length;start+=4) result.push(...(await Promise.all(indexes.slice(start,start+4).map(input.ocr))).flat());
  return result;
}

function seal(items:Evidence[]) {
  return [...new Map(items.map(item=>[JSON.stringify(item),item])).values()];
}

function result(label:Verdict['label'],code:string,reason:string,evidence:Evidence[]):Verdict {
  return {label,applicability:'applicable',reason_code:code,reason,evidence:seal(evidence)};
}

function quoteLine(line:PageReads[number],rule:string):Evidence {
  return {material_id:line.material_id,page_index:line.page_index,fact:line.text,bbox:line.bbox,rule_quote:rule};
}

function fromPage(task:Task,index:number,fact:string,bbox:number[]|undefined,rule:string):Evidence {
  const {material_id,page_index}=task.materials[index];
  return {material_id,page_index,fact,...(bbox && {bbox}),rule_quote:rule};
}

function uniqueReading(lines:PageReads,label:string,pattern:RegExp,words=1) {
  const hits=literalFieldValues(lines,label,pattern,words);
  return hits.length && new Set(hits.map(hit=>hit.value)).size===1 ? hits[0] : undefined;
}

async function readFields(input:ProgramInput,check:Verification) {
  const {task,rule,inspect}=input;
  const packaging=pages(task,['package_photos']);
  const indexes=pages(task);
  const verify=(payload:object)=>verifyReadings(check,payload,task,rule);
  let lines:PageReads=[];
  let extraction:object|undefined;
  if (check.kind==='exact') {
    lines=await scan(input,indexes);
    extraction=extractExactFields(check,task,lines);
  } else if (check.kind==='primary_model' || check.kind==='language_phrase') {
    lines=await scan(input,packaging);
    extraction=extractLiteralFields(check,task,lines,true);
  } else if (check.kind==='batch_date') {
    lines=await scan(input,packaging);
    const hit=uniqueReading(lines,'批次号',/^[0-9][A-Za-z0-9_-]{3,31}$/u);
    if (hit) extraction={readings:[{...hit.line,field:'batch_code',state:'readable',value:hit.value}]};
  } else if (check.kind==='withdrawal') {
    const labels={issued:'签发日',valid_from:'有效起始日',valid_until:'有效截止日'};
    lines=await scan(input,pages(task,['certificate_pages']));
    const readings=Object.entries(labels).flatMap(([field,label])=>{
      const hit=uniqueReading(lines,label,/^\d{4}-\d{2}-\d{2}$/u);
      return hit ? [{...hit.line,field,state:'readable',value:hit.value}] : [];
    });
    if (readings.length===Object.keys(labels).length && new Set(readings.map(row=>JSON.stringify([row.material_id,row.page_index]))).size===1)
      extraction={readings};
  } else if (check.kind==='weight_tolerance') {
    const context=task.metadata.material_context as Record<string,{face_id?:string}>|undefined;
    lines=await scan(input,packaging);
    const hits=['front','back'].map(face=>uniqueReading(lines.filter(line=>context?.[line.material_id]?.face_id===face),
      '标称重量',/^[+-]?\d+(?:\.\d+)?\s*(?:kg|g|千克|克)$/i,2));
    if (hits.every(hit=>hit!==undefined)) extraction={readings:hits.map((hit,index)=>({
      ...hit!.line,field:index===0?'front_weight':'back_weight',state:'readable',value:hit!.value,
    }))};
  } else if (check.kind==='threshold_carrier') {
    lines=await scan(input,packaging);
  }
  const literal=extraction && verify(extraction);
  if (literal && extraction) {
    const readings=(extraction as {readings?:{state:string;value?:string;material_id:string;page_index:number;bbox?:number[]}[]}).readings ?? [];
    const compact=(value:string)=>value.normalize('NFKC').replace(/\s+/gu,'');
    return {...literal,evidence:literal.evidence.map(proof=>{
      const reading=readings.find(item=>item.state==='readable' && item.value && item.material_id===proof.material_id &&
        item.page_index===proof.page_index && JSON.stringify(item.bbox)===JSON.stringify(proof.bbox) &&
        compact(proof.fact).includes(compact(item.value)));
      const line=reading && lines.find(item=>item.material_id===proof.material_id && item.page_index===proof.page_index &&
        JSON.stringify(item.bbox)===JSON.stringify(proof.bbox) && compact(item.text).includes(compact(reading.value!)));
      return line ? quoteLine(line,rule) : proof;
    })};
  }
  if (!indexes.length || indexes.length>8) return;
  const ocrContext=lines.length ? '同页 OCR 只用于确认实际文字，不能单独推断载体或物理遮挡。'+
    JSON.stringify(lines.map(({material_id,page_index,text})=>({image_index:task.materials.findIndex(page=>page.material_id===material_id&&page.page_index===page_index)+1,text}))) : '';
  const request=check.kind==='threshold_carrier' ? carrierObservation : verificationPrompt(check,true);
  const tableGuidance=check.kind==='component_pairs' ? [
    '表格额外输出 layout（matrix 或 list）。对于矩阵，每个配对的 bbox_2d 圈交叉格，并额外给 row_header_bbox_2d 及 column_header_bbox_2d，分别圈实际行标题、列标题。',
  ].join('\n') : '';
  const raw=await inspect([rule,request,tableGuidance,ocrContext].filter(Boolean).join('\n\n'),indexes);
  if (!raw) return;
  const restored=restoreSources(raw,check,task);
  if (check.kind==='component_pairs') return verify(await includeMatrixHeaders(input,restored));
  if (check.kind!=='threshold_carrier') return verify(restored);
  let observed=checkCarrierReadings(restored,lines);
  const readings=(observed as {readings?:Reading[]}).readings;
  if (Array.isArray(readings) && readings.length===2 && readings.some(row=>row?.state==='missing') &&
      !lines.some(row=>/^型号\s*(?:[:：]|$)/u.test(row.text.normalize('NFKC').trim()))) {
    const unclear=readings.find(row=>row?.state==='unreadable');
    if (unclear?.field==='outer_model' || unclear?.field==='tag_model') {
      const confirmed=await confirmMissingCarrier(unclear.field,task.materials,(index,prompt)=>inspect(prompt,[index]));
      if (confirmed) observed={readings:readings.map(row=>row===unclear ? confirmed : row)};
    }
  }
  return verify(observed);
}

async function includeMatrixHeaders(input:ProgramInput,raw:object) {
  type Pair={component_id?:unknown;model?:unknown;bbox_2d?:unknown;row_header_bbox_2d?:unknown;column_header_bbox_2d?:unknown};
  type Table={layout?:string;image_index?:number;bbox?:number[];pairs?:Pair[]};
  const {tables}=raw as {tables?:Table[]};
  if (!Array.isArray(tables)) return raw;
  return {tables:await Promise.all(tables.map(async table=>{
    if (table?.layout!=='matrix' || !Array.isArray(table.pairs)) return table;
    const index=Number(table.image_index)-1;
    const lines=input.task.materials[index]?.role==='certificate_pages' ? await input.ocr(index) : [];
    const header=(value:unknown)=>{
      if (typeof value!=='string') return;
      const matches=lines.filter(line=>line.text.normalize('NFKC').trim()===value.normalize('NFKC').trim());
      return matches.length===1 ? matches[0].bbox : undefined;
    };
    const combined=(boxes:number[][])=>[
      Math.min(...boxes.map(box=>box[0])),Math.min(...boxes.map(box=>box[1])),
      Math.max(...boxes.map(box=>box[2])),Math.max(...boxes.map(box=>box[3])),
    ];
    const pairs=table.pairs.map(pair=>{
      const cell=nativeBox(pair?.bbox_2d), row=header(pair?.component_id) ?? nativeBox(pair?.row_header_bbox_2d);
      const column=header(pair?.model) ?? nativeBox(pair?.column_header_bbox_2d);
      const bbox=cell && row && column && row[0]<cell[0] && column[1]<cell[1] ? combined([cell,row,column]) : undefined;
      return {...pair,bbox,bbox_2d:undefined};
    });
    const spans=pairs.flatMap(pair=>pair.bbox?[pair.bbox]:[]);
    const bbox=bboxOk(table.bbox) && spans.length ? combined([table.bbox,...spans]) : undefined;
    return {...table,bbox,pairs};
  }))};
}

async function readLabels(input:ProgramInput) {
  const {task,rule,inspect}=input;
  const conclusions:Verdict[]=[];
  for (const index of pages(task,['package_photos','tag_photos'])) {
    let observed=await inspect(labelObservation,[index]);
    if ((observed as {relation?:string}|undefined)?.relation==='same') {
      const lines=await input.ocr(index);
      const token=/^[\p{L}\d][\p{L}\d._/-]{1,72}$/u;
      const model=uniqueReading(lines,'型号',token);
      const number=uniqueReading(lines,'材料编号',token);
      if (model && number) {
        const image=await input.image(index);
        const region=await pythonImageResult('label-frames.py',[],JSON.stringify({image:image.data,
          boxes:[model.line.bbox,number.line.bbox]}),2500,1024);
        const bounds=region===undefined ? undefined : JSON.parse(region);
        if (bboxOk(bounds)) {
          conclusions.push(result('reject','separate_labels','型号与材料编号分别位于两个独立标签框。',[
            fromPage(task,index,'两个清楚闭合的标签框分别承载型号与材料编号。',bounds,rule),
          ]));
          continue;
        }
      }
      const edges=await inspect(labelEdgeObservation+
        '\n另查两行之间是否有独立闭合的下沿和上沿。两条边线之间看得到间隙，并且各与自己框的左右边相接时，separating_borders 填 two。确认两行同在一张完整外框内且没有两条独立边时填 none。其余填 unknown。'+
        '把 separating_borders、edge_obscured、bbox_2d 一起放进同一个 JSON 对象。'+
        '确认有两个独立框时，bbox_2d 框住两个完整的框。',[index]) as
        {edge_obscured?:boolean;separating_borders?:string;bbox_2d?:number[]}|undefined;
      if (edges?.edge_obscured!==false || !['two','none'].includes(edges.separating_borders ?? ''))
        observed={relation:'unknown',bbox_2d:edges?.bbox_2d};
      else if (edges.separating_borders==='two') observed={relation:'separate',bbox_2d:edges.bbox_2d};
    }
    const checked=observed && reviewLabel(observed,task.materials[index],rule);
    if (checked) conclusions.push(checked);
  }
  const states=new Set(conclusions.map(item=>item.label));
  if (states.size===1) return conclusions[0];
  if (states.has('pass') && !states.has('reject')) return conclusions.find(item=>item.label==='pass');
  if (conclusions.length) return result('ambiguous','label_views_conflict','不同源页未形成一致的标签边界证据。',conclusions.flatMap(item=>item.evidence));
}

async function readSupplement(input:ProgramInput) {
  const {task,rule,inspect}=input;
  const selected=pages(task,['package_photos']);
  const field=task.metadata.target_field;
  if (!selected.length || selected.length>8 || typeof field!=='string') return;
  const observed=await Promise.all(selected.map(async index=>{
    const raw=await inspect([
      '只观察这张图的目标字段，不关联图片或判断整单。目标值被看得见的盖条、灰块或物体挡住，填 occluded。只有目标字段及原值清楚可辨才填 readable 并逐字抄录。无法确认填 unknown，不能从其他图借值。',
      '输出 JSON 对象 state（occluded/readable/unknown）、value（仅可读时提供）、bbox_2d（框住实际字段或遮挡区域，左、上、右、下 0..1000）。',
      JSON.stringify({target_field:field}),
    ].join('\n'),[index]) as {state?:string;value?:string;bbox_2d?:number[]}|undefined;
    return {index,state:raw?.state,value:raw?.value,region:nativeBox(raw?.bbox_2d)};
  }));
  const hidden=observed.filter(row=>row.state==='occluded' && row.region);
  if (hidden.length===1) {
    const {index,region}=hidden[0];
    const proof=fromPage(task,index,'主视图的目标字段值被可见遮挡物盖住。',region,rule);
    if (selected.length===1) return result('reject','supplement_missing','目标字段确有遮挡，未提供其他包装照片。',[proof]);
    const provisional=result('ambiguous','supplement_identity_unconfirmed','主图有遮挡，需核对补图是否显示同一字段。',[proof]);
    return checkSupplementIdentity(provisional,index+1,task,await scan(input,selected),rule,true,true);
  }
  const visible=observed.find(row=>row.state==='readable' && row.region && row.value?.trim());
  if (visible && observed.every(row=>row.state==='readable')) return result('pass','target_readable',
    '提交的包装视图上目标字段可读。',[fromPage(task,visible.index,field+'：'+visible.value,visible.region,rule)]);
  if (visible) return result('ambiguous','supplement_views_unclear','部分包装视图仍无法确认目标字段状态或与可读视图的关系。',
    [fromPage(task,visible.index,field+'：'+visible.value,visible.region,rule)]);

}

async function verifyLinkedDocuments(input:ProgramInput) {
  const {task,rule,inspect}=input;
  const sop=compileB001(task.rule_version,rule);
  if (!sop) return;
  const packages=pages(task,['package_photos','tag_photos']);
  const certificates=pages(task,['certificate_pages']);
  if (!packages.length || !certificates.length) return;
  const indexes=[...packages,...certificates];
  const lines=await scan(input,indexes);
  const byIndex=(index:number)=>lines.filter(line=>line.material_id===task.materials[index].material_id &&
    line.page_index===task.materials[index].page_index);
  const paged=hasPagedCertificates(task);
  if (packages.length>1 || certificates.length>1 || paged) {
    const records=await Promise.all(indexes.map(async index=>({material:task.materials[index],
      observed:await inspect(conflictObservation(task.materials[index].role==='certificate_pages',paged),[index])})));
    const conflict=aggregateConflicts(sop,records,lines,task);
    if (conflict) return conflict;
    // Multiple candidates require an explicit same-document association before proceeding.
    return;
  }
  const [pkg]=packages,[cert]=certificates;
  if (lines.some(line=>/作废|\bvoid\b/iu.test(line.text))) return;
  const packing=byIndex(pkg),document=byIndex(cert);
  const token=/^[A-Za-z0-9][A-Za-z0-9._/-]{1,72}$/u;
  const originalIdentifier=new RegExp(sop.identifier_pattern,'u');
  const pkgNumber=uniqueReading(packing,'材料编号',token),certNumber=uniqueReading(document,'材料编号',token);
  const model=uniqueReading(packing,'型号',token),covered=uniqueReading(document,'覆盖型号',/^[A-Za-z0-9][A-Za-z0-9\s._\/、，,;；-]*$/u,12);
  const start=uniqueReading(document,'有效起始日',token),end=uniqueReading(document,'有效截止日',token);
  const proofs=[pkgNumber,certNumber,model,covered,start,end].flatMap(item=>item?[quoteLine(item.line,rule)]:[]);
  const fail=(code:string,reason:string,evidence:Evidence[])=>result('reject',code,reason,evidence);
  const quote=(hit:NonNullable<typeof pkgNumber>)=>quoteLine(hit.line,rule);
  if (pkgNumber && !originalIdentifier.test(pkgNumber.value)) return fail('identifier_format','包装材料编号不符合规则要求的格式。',[quote(pkgNumber)]);
  if (certNumber && !originalIdentifier.test(certNumber.value)) return fail('identifier_format','证明材料编号不符合规则要求的格式。',[quote(certNumber)]);
  if (pkgNumber && certNumber && pkgNumber.value!==certNumber.value)
    return fail('cross_document_identifier_mismatch','包装与证明文件的材料编号不一致。',[quote(pkgNumber),quote(certNumber)]);
  const declared=task.metadata.declared_model;
  if (typeof declared==='string' && normalizeModel(declared) && model && normalizeModel(model.value)!==normalizeModel(declared))
    return fail('packaging_model_mismatch','包装型号与申报型号不一致。',[quote(model)]);
  if (typeof declared==='string' && normalizeModel(declared) && covered &&
      !covered.value.split(/[,，、;；]/u).some(value=>normalizeModel(value)===normalizeModel(declared)))
    return fail('certificate_does_not_cover_model','证明文件未覆盖申报型号。',[quote(covered)]);
  const review=isoDate(task.review_date),startDate=isoDate(start?.value),endDate=isoDate(end?.value);
  if (start && end && (!startDate || !endDate || startDate>endDate || review && (review<startDate || review>endDate)))
    return fail('certificate_dates','证明文件日期非法或审核日期不在有效期内。',[quote(start),quote(end)]);
  if (!model && pkgNumber && !packing.some(line=>/^型号(?:\s*[:：]|\s|$)/u.test(line.text.normalize('NFKC').trim()))) {
    const field=await inspect(modelFieldObservation,[pkg]) as {state?:string;bbox_2d?:number[]}|undefined;
    const bounds=nativeBox(field?.bbox_2d);
    if (field?.state==='absent' && bounds) {
      const [left,top,right,bottom]=pkgNumber.line.bbox;
      const containsNumber=(left+right)/2>=bounds[0] && (left+right)/2<=bounds[2] &&
        (top+bottom)/2>=bounds[1] && (top+bottom)/2<=bounds[3];
      if (containsNumber) return fail('package_model_missing','完整可见的包装标签上没有型号字段。',[
        fromPage(task,pkg,'这张完整可读的包装标签显示材料编号，标签范围内没有型号字段。',bounds,rule),
      ]);
    }
  }
  const raw=await inspect(packagingObservation+'\n另记 relation: 同一标签两字段填 same，两个独立边框填 separate，不确定填 unknown。',[pkg]);
  if (!raw) return;
  const observed=observePackaging(raw,task.materials[pkg]);
  const relation=(raw as {relation?:string}).relation;
  const edge=task.metadata[sop.carrier.size_field];
  const geometry=fromPage(task,pkg,observed.carrier==='attached_tag'?
    '型号所在卡片在外包装轮廓之外，经可见连接件固定。':observed.carrier==='outer'?
    '标注字段位于可见的外包装面。':'所示照片不能确认字段的承载位置。',
    observed.carrierBox,rule);
  const carrier=reviewB001(sop,edge,observed,result('pass','carrier_checked','核对载体要求。',[geometry]),true);
  if (carrier.label==='reject') return carrier;
  if (relation==='separate') return fail('separate_labels','型号与材料编号印在两张独立标签上。',[
    fromPage(task,pkg,'型号与材料编号分别处于两个独立标签框。',observed.carrierBox,rule)]);
  if (proofs.length!==6 || !review || typeof declared!=='string' || observed.carrier==='unknown' ||
      observed.carrier==='attached_tag' && (typeof edge!=='number' || edge>=sop.carrier.min_outer_mm) ||
      observed.model==='occluded' || relation!=='same') {
    return result('ambiguous','linked_documents_incomplete','有部分字段或载体关系无法从材料中确认。',
      proofs.length ? proofs : [geometry]);
  }
  return result('pass','linked_documents_verified','包装字段、载体、材料编号、申报型号和证明有效期均符合规则。',[...proofs,geometry]);
}

async function readPolygonMarks(input:ProgramInput, plan:Extract<AuditProgram,{kind:'observations'}>['plan']) {
  const {task,inspect}=input;
  const candidates=pages(task,['package_photos','tag_photos','product_photos']);
  if (candidates.length!==1) return;
  const index=candidates[0];
  const raw=await inspect([
    '在标志区域定位闭合多边形和实心点。只读取几何，不判断合规。不要把包装、表格的边框当标志，也不要把边上的字符当点。',
    '输出 JSON：outline_vertices 是按边线顺序排列的各顶点，不重复首点；dot_centers 是同一标志区域所有实心点，包括多边形外的实心点。每个坐标为 [x,y]，以整图宽高归一到 0..1000。',
    '只有完整清晰地看见标志区域才填写 complete:true。看不清、开口、裁断时用 false。点应另列，不能为了满足规则而改变坐标。',
    plan.source_quote,
  ].join('\n'),[index]) as {complete?:boolean;outline_vertices?:unknown;dot_centers?:unknown}|undefined;
  const vertices=raw?.outline_vertices,dots=raw?.dot_centers;
  if (raw?.complete!==true || !Array.isArray(vertices) || vertices.length!==3 || !vertices.every(pagePoint) ||
      new Set(vertices.map(point=>point.join(','))).size!==vertices.length ||
      !Array.isArray(dots) || dots.length>16 || !dots.every(pagePoint) ||
      new Set(dots.map(point=>point.join(','))).size!==dots.length) return;
  const [a,b,c]=vertices;
  if ((b[0]-a[0])*(c[1]-a[1])===(b[1]-a[1])*(c[0]-a[0])) return;
  const inside=dots.filter(point=>insidePolygon(point,vertices));
  const box=pointBounds([...vertices,...dots]);
  const fact=dots.length===1
    ? '可见闭合三角形边框和一个实心点，该点在三角形'+(inside.length?'内部。':'外部。')
    : '可见闭合三角形边框，三角形内有 '+inside.length+' 个实心点，整个标志区域有 '+dots.length+' 个实心点。';
  const counts:Record<string,boolean|number>={outline:true,internalDots:inside.length,allDots:dots.length};
  return evaluateObservation(plan,{observations:plan.test.operands.map(field=>({
    field,value:counts[field],evidence:[{image_index:index+1,fact,bbox:box}],
  }))},task,true);
}

export async function examineSourceBackedProgram(input:ProgramInput):Promise<Verdict|undefined> {
  const {program,task,rule,inspect}=input;
  if (program.kind==='readings') return readFields(input,program.verification);
  if (program.kind==='label_boundaries') return readLabels(input);
  if (program.kind==='supplement_identity') return readSupplement(input);
  if (program.kind==='linked_documents') return verifyLinkedDocuments(input);
  if (program.kind!=='observations') return;
  const plan=program.plan;
  if (plan.test.operator==='containsAll' && ['outline','internalDots','allDots'].every(name=>plan.test.operands.includes(name))) {
    const marks=await readPolygonMarks(input,plan);
    if (marks) return marks;
  }
  const specific=await readPageObservations({task,plan,image:input.image,ocr:input.ocr,
    inspect:(index,prompt)=>inspect(prompt,[index])});
  if (specific) return specific;
  const indexes=pages(task);
  if (!indexes.length || indexes.length>8) return;
  const raw=await inspect(rule+'\n'+observationPrompt(plan),indexes);
  return raw ? evaluateObservation(plan,raw,task) : undefined;
}
