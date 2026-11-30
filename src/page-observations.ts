import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import type { ImageContent } from '@earendil-works/pi-ai';
import { nativeBox } from './annotation-box.ts';
import { projectDir } from './config.ts';
import { evaluateObservation, type ObservationPlan } from './observations.ts';
import { literalFieldValues, type sourceText } from './ocr-verification.ts';
import { bboxOk, type Evidence, type Task, type Verdict } from './protocol.ts';

type PageRead=ReturnType<typeof sourceText>;
type Inspect=(index:number,prompt:string)=>Promise<object|undefined>;
type APage={task:Task;plan:ObservationPlan;inspect:Inspect;ocr:(index:number)=>Promise<PageRead>;
  image:(index:number)=>Promise<ImageContent>};

function locateFrameBoundary(image:ImageContent, frame:number[]) {
  const python=process.platform==='win32'?'python':'python3';
  const scan=spawnSync(python,['-I','-B',resolve(projectDir,'scripts','material-geometry.py'),JSON.stringify(frame)],{
    input:Buffer.from(image.data,'base64'),encoding:'utf8',timeout:1800,maxBuffer:1024,
  });
  if (scan.status===0) {
    try { return nativeBox(JSON.parse(scan.stdout)); } catch { return undefined; }
  }
}

const evidence=(task:Task,index:number,fact:string,bbox?:number[])=>{
  const {material_id,page_index}=task.materials[index];
  return {material_id,page_index,fact,...(bbox && {bbox})};
};
function conclusion(plan:ObservationPlan,label:Verdict['label'],code:string,reason:string,items:Evidence[]):Verdict {
  return {label,applicability:'applicable',reason_code:code,reason,
    evidence:items.map(item=>({...item,rule_quote:plan.source_quote}))};
}

const contextFor=(task:Task,index:number)=>(task.metadata.material_context as
  Record<string,{source_type?:string;is_standard_front_view?:boolean;face_id?:string}>|undefined)?.[task.materials[index].material_id];

export async function readPageObservations({task,plan,inspect,ocr,image}:APage):Promise<Verdict|undefined> {
  const packages=task.materials.flatMap((item,index)=>item.role==='package_photos'?[index]:[]);
  const physical=task.materials.flatMap((item,index)=>['package_photos','product_photos','tag_photos'].includes(item.role)?[index]:[]);
  const {operator,operands,parameter}=plan.test;
  if (operator==='heightRatio' && operands[1]==='modelBounds') {
    const observations:Verdict[]=[];
    for (const index of packages) {
      if (contextFor(task,index)?.is_standard_front_view!==true) continue;
      const lines=await ocr(index);
      const observed=await inspect(index,[
        '这是任务指定的包装标准正视图。找到与型号文字同组的图形标志，只给两个实际紧贴外轮廓的矩形。',
        '待核验图形也可能是排在型号近旁的一个很小的圆、方、星或轮廓，请仔细看。标志无需另印名称。不要选背景、档案图标、字段字样或外包装框。',
        '只有透视/遮挡影响实际测量时才将 measurable 设为 false。找不到图形时 symbol_bbox_2d 填 null。',
        '只输出 JSON，键为 measurable、symbol_bbox_2d、text_bbox_2d。两框均用整图 0..1000 左上右下。'
      ].join('\n')) as {measurable?:boolean;symbol_bbox_2d?:unknown;text_bbox_2d?:unknown}|undefined;
      if (observed?.measurable!==true) continue;
      const mark=nativeBox(observed.symbol_bbox_2d);
      const model=literalFieldValues(lines,'型号',/^[A-Za-z0-9][A-Za-z0-9._/-]{1,30}$/u);
      const line=model.length===1?model[0]:undefined;
      const text=line?.line.bbox ?? nativeBox(observed.text_bbox_2d);
      if (!mark || !text) continue;
      const raw={observations:[
        {field:'symbolBounds',value:mark,evidence:[{image_index:index+1,fact:'与型号同组的图形标志位于框内。',bbox:mark}]},
        {field:'modelBounds',value:text,evidence:[{image_index:index+1,fact:line?'型号：'+line.value:'可见的型号文字位于框内。',bbox:text}]},
      ]};
      const result=evaluateObservation(plan,raw,task);
      if (result) observations.push(result);
    }
    return observations.find(item=>item.label==='reject') ?? observations.find(item=>item.label==='pass');
  }

  if (operator==='cutLine') {
    const candidates=Array.isArray(task.metadata.opening_cut_lines)?task.metadata.opening_cut_lines:[];
    for (const index of packages) {
      if (!candidates.some(item=>item?.material_id===task.materials[index].material_id &&
        (item.page_index===undefined || item.page_index===task.materials[index].page_index))) continue;
      const lines=await ocr(index);
      const model=literalFieldValues(lines,'型号',/^[A-Za-z0-9][A-Za-z0-9._/-]{1,30}$/u);
      const number=literalFieldValues(lines,'材料编号',/^[\p{L}\d-]{2,72}$/u);
      if (model.length!==1 || number.length!==1) continue;
      const make=(field:string,hit:typeof model[number],label:string)=>({field,value:hit.line.bbox,
        evidence:[{image_index:index+1,fact:label+'：'+hit.value,bbox:hit.line.bbox}]});
      const checked=evaluateObservation(plan,{observations:[
        make('modelBounds',model[0],'型号'),make('numberBounds',number[0],'材料编号'),
      ]},task);
      if (checked?.label==='reject' || packages.length===1) return checked;
    }
  }

  if (operator==='unique' && operands.includes('serials')) {
    const wanted=task.metadata.declared_quantity;
    const items=task.materials.flatMap((item,index)=>item.role==='product_photos'?[index]:[]);
    if (!Number.isSafeInteger(wanted) || wanted!==items.length || !items.length) return;
    const reads=[];
    for (const index of items) {
      const lines=await ocr(index);
      const matches=literalFieldValues(lines,'序列号',/^[A-Za-z\d][A-Za-z0-9._/-]{1,72}$/u);
      if (matches.length!==1) return;
      const {value,line}=matches[0];
      reads.push({value,evidence:{image_index:index+1,fact:'序列号：'+value,bbox:line.bbox}});
    }
    return evaluateObservation(plan,{observations:[{field:'serials',value:reads.map(item=>item.value),
      evidence:reads.map(item=>item.evidence)}]},task);
  }

  if (operands.includes('edges')) {
    const states: {state:string;proof:Evidence}[]=[];
    for (const index of packages) {
      const context=contextFor(task,index);
      if (context?.source_type && context.source_type!=='photo' || context?.face_id && context.face_id!=='front') continue;
      const observed=await inspect(index,[
        '沿包装主面的四条实际边缘逐边查看。边线出画/形状被画幅截断是 cropped，内部物体挡住为 occluded；确认四边闭合都在画面中是 complete。不是包装主面时用 unrelated。',
        '输出 JSON，键为 state（上述词之一或 unknown）和 bbox_2d（包装主面可见部分边界，0..1000）。不要把照片或标签的边界当包装边。'
      ].join('\n')) as {state?:string;bbox_2d?:unknown}|undefined;
      const frame=nativeBox(observed?.bbox_2d);
      if (!frame || !observed?.state || observed.state==='unrelated') continue;
      const clipped=frame.some((v,i)=>i<2?v<.045:v>.955)?locateFrameBoundary(await image(index),frame):undefined;
      if (clipped || observed.state==='cropped')
        states.push({state:'cropped',proof:evidence(task,index,'包装主面边线在原图边缘被裁断。',clipped ?? frame)});
      else if (observed.state==='complete')
        states.push({state:'complete',proof:evidence(task,index,'包装主面的四条边线均闭合可见。',frame)});
      else states.push({state:'unknown',proof:evidence(task,index,'包装主面边界无法完整确认。',frame)});
    }
    const complete=states.find(item=>item.state==='complete');
    if (complete) return conclusion(plan,'pass','package_edges_complete','已提供主面四边完整的包装视图。',[complete.proof]);
    if (states.length && states.every(item=>item.state==='cropped')) return conclusion(plan,'reject','package_edges_cropped',
      '所有可确认的主面视图均有边线被画幅裁去。',states.map(item=>item.proof));
    if (states.length) return conclusion(plan,'ambiguous','package_edges_unknown','尚无法确认包装主面的完整边缘。',states.map(item=>item.proof));
    return;
  }

  if (operands.includes('attached')) {
    const states: {state:string;proof:Evidence}[]=[];
    for (const index of physical) {
      const observed=await inspect(index,[
        '检查原图是否同框显示独立附签、连接件和相连的商品或包装。三者均可见才为 attached。',
        '附签完整入镜且四周都能看清没有连接件和相连载体时填 detached。未出现附签填 none。疑似连接处遮挡、出画或模糊填 unknown。',
        '输出 JSON，键为 state 和 bbox_2d（支撑状态的区域，0..1000）。'
      ].join('\n')) as {state?:string;bbox_2d?:unknown}|undefined;
      const state=observed?.state ?? 'unknown';
      states.push({state,proof:evidence(task,index,state==='attached'?'同一画面可见附签、连接件和相连的载体。':
        state==='detached'?'完整可见的附签四周未见连接件或相连的载体。':state==='none'?'该图未显示附签。':'该图无法确认附签连接。',
        nativeBox(observed?.bbox_2d))});
    }
    const attached=states.find(row=>row.state==='attached');
    if (attached) return conclusion(plan,'pass','connected_tag_visible','同一画面已显示附签、连接件和相连载体。',[attached.proof]);
    if (states.length && states.every(row=>['detached','none'].includes(row.state)))
      return conclusion(plan,'reject','connected_tag_missing','已提交的图片均未同时显示附签、连接件和相连载体。',states.map(row=>row.proof));
    if (states.length) return conclusion(plan,'ambiguous','tag_connection_unknown','这张照片看不清附签是否连着商品或包装。请把附签、连接处和相连的商品或包装一起拍进同一张照片。',states.map(row=>row.proof));
    return;
  }

  if (operator!=='numberCarrier' && !(operator==='alternatives' && operands.includes('tagNumber'))) return;
  const size=task.metadata.package_longest_edge_mm;
  if (operator==='numberCarrier' && (typeof size!=='number' || !Number.isFinite(size) || size<0 || typeof parameter!=='number')) return;
  const outerRequired=operator==='numberCarrier' && Number(size)>=Number(parameter);
  const sources:{outer:string;tag:string;proof:Evidence;number?:Evidence}[]=[];
  for (const index of physical) {
    const lines=await ocr(index);
    const identifiers=literalFieldValues(lines,'材料编号',/^[\p{L}\d-]{2,72}$/u);
    const observed=await inspect(index,[
      '分别查两个物理位置上的“材料编号”。检查外包装面上实际印制/粘贴的编号为 outer；检查独立附签的编号及其与载体的可见连接为 tag。',
      '比赛材料有时采用简化图形表达，看图中的实际边界、重叠关系和连接件。独立签卡即使投影落在包装轮廓内，也不能因空间重叠算作包装面。孔眼本身不等于连接件。' ,
      '附签是有独立边界的卡片。若有细线、扣件、绳子实际从卡片连到外包装边缘，这就是可见连接。编号在卡片上时，即使卡片与包装同框，也不能算包装面编号。',
      '两个位置分别填 present、absent 或 unknown。只在清楚看完整检查范围仍未找到时写 absent，遮挡或无法查完整时写 unknown。独立卡片确定脱离载体时 tag 为 absent。',
      '若以附签与外包装关系为证据，bbox_2d 应同时包含编号所在卡片和连接。OCR 坐标用于确认文字位置，载体由图像确认。',
      '当前源页 OCR 字段（0 到 1 归一化）：'+JSON.stringify(identifiers.map(({value,line})=>({value,bbox:line.bbox}))),
      '若完整源图只是一页文档或排版样式，编号是文档文字，没展示任何外包装面或连接件，填 document_only。画面只拍到局部、无法确认范围时才填 unreadable。',
      '输出 JSON，键 outer、tag、number_placement（outer_surface、connected_tag、detached_tag、document_only、unreadable、none 之一）、bbox_2d、fact。明确独立卡片但未见实际连接时必须填 detached_tag，而不是 outer_surface。证据框必须提供。'
    ].join('\n')) as {outer?:string;tag?:string;number_placement?:string;bbox_2d?:unknown;fact?:string}|undefined;
    if (!observed || typeof observed.fact!=='string' || !observed.fact.trim()) continue;
    const box=nativeBox(observed.bbox_2d) ?? (bboxOk(observed.bbox_2d)?observed.bbox_2d:undefined);
    const locatable=Boolean(box || identifiers.length===1);
    const placement=observed.number_placement;
    const document=placement==='document_only' && Boolean(box);
    const outer=document?'absent':placement==='outer_surface'&&locatable?'present':
      ['connected_tag','detached_tag','none'].includes(placement??'')&&observed.outer==='absent'?'absent':'unknown';
    const tag=document?'absent':placement==='connected_tag'&&locatable?'present':
      placement==='detached_tag'||placement==='none'&&observed.tag==='absent'||placement==='outer_surface'&&observed.tag==='absent'?'absent':'unknown';
    const number=identifiers.length===1?evidence(task,index,'材料编号：'+identifiers[0].value,identifiers[0].line.bbox):undefined;
    sources.push({outer,tag,proof:evidence(task,index,observed.fact.slice(0,220),box),number});
  }
  const applicable=sources.find(row=>row.outer==='present' || !outerRequired && row.tag==='present');
  if (applicable) return conclusion(plan,'pass','identifier_carrier_confirmed',
    applicable.outer==='present' ? '在外包装上看到了材料编号。' : '在与商品或包装相连的附签上看到了材料编号。',
    [applicable.proof,...(!applicable.proof.bbox && applicable.number?[applicable.number]:[])]);
  if (sources.length===physical.length && sources.length && sources.every(row=>row.outer==='absent' && (outerRequired||row.tag==='absent')))
    return conclusion(plan,'reject','identifier_carrier_missing','清晰可核验的材料中，规则要求的位置缺少可读材料编号。',sources.map(row=>row.proof));
  if (sources.length) return conclusion(plan,'ambiguous','identifier_carrier_unknown',
    (outerRequired ? '目前看不清外包装上是否有材料编号。' : '目前看不清材料编号是否位于外包装或相连的附签上。') +
    '请补拍编号和周围的完整区域。',sources.map(row=>row.proof));
}
