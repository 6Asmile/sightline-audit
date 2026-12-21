import {problem,ValidationError} from './tool-problems.ts';
// Shared schema fragments keep the same field meanings across Pi tools.
const text=(maxLength:number)=>({type:'string',minLength:1,maxLength});
const citation={source:text(180),quote:text(1000)};
const fragment={type:'object',properties:citation,required:['source','quote'],additionalProperties:false};
export const refs={type:'array',maxItems:32,items:text(100),uniqueItems:true};
export const factRefs={...refs,description:'事实或观察引用。'};
export const issueRef={type:'string',maxLength:120,description:'单项省略，多项用 issues.id。'};
export const intent={type:'string',enum:['consult','preview','audit'],description:'咨询、保存草稿、正式登记。查阅不改变已确定的目标。'};
export const intentBasis={type:'object',properties:{...citation,reason:text(240)},required:['source','quote','reason'],
  additionalProperties:false,description:'改变 intent 时引用最新消息原话，source 用 message 或当前消息引用。操作不变可省略。'};
export const sourceSchema={
  type:'object',maxProperties:256,description:'与本次 declarations 或 metadata 的值逐项同名配对。message 指最新消息，审核日期用 review_date。',
  additionalProperties:{...fragment,properties:{...citation,fragments:{type:'array',items:fragment,maxItems:24}}}
};
// Keep the exact user span (including its unit) with the supplied value.
// Both input shapes enter the same TaskContext validation and revision logic.
export const factEntries={type:'array',minItems:1,maxItems:256,
  description:'只填变更的申报。按条给 key、value、source、quote，原文含单位。审核基准日期键为 review_date，message 指最新原话。权限和目标不属于申报。',
  items:{type:'object',additionalProperties:false,required:['key','value','source','quote'],
    properties:{key:text(160),value:{},...sourceSchema.additionalProperties.properties}}};
type Entry={key:string;value:unknown;source:string;quote:string;fragments?:unknown[]};
export function normalizeEdit(input:Record<string,unknown>,intent?:string,reviewRef?:string) {
  // The locator identifies an outstanding draft. An edit can cite it but
  // cannot retain that draft or silently accept a different revision.
  if(input.review_ref!==undefined&&input.retain===undefined&&input.facts){
    if(!reviewRef||reviewRef!==input.review_ref)
      throw new ValidationError('请确认修改对应的草稿。',[
        problem('supplement_reference','review_ref',undefined,reviewRef?[reviewRef]:[])],'revision_conflict');
    const {review_ref,...changes}=input;
    input=changes;
  }
  const conflict=(paths:string[])=>{
    throw new ValidationError('请分开提交互斥的修改。冲突字段为 '+paths.join('、'),
      paths.map(k=>problem('incompatible_edit',k)),'revision_conflict');
  };
  if(input.retain!==undefined||input.review_ref!==undefined){
    const {intent:echo,intent_basis,...edit}=input;
    const extra=Object.keys(edit).filter(k=>!['issue','retain','review_ref'].includes(k));
    if(echo!==undefined&&(echo!==intent||echo==='consult')) extra.push('intent');
    if(intent_basis&&!echo) extra.push('intent_basis');
    if(extra.length) conflict(extra);
    return edit;
  }
  if(!input.facts) return input;
  const {facts,...edit}=input;
  const overlap=['sources','declarations','review_date'].filter(k=>Object.hasOwn(edit,k));
  if(overlap.length) conflict(overlap);
  const sources:Record<string,unknown>=Object.create(null),declarations:Record<string,unknown>=Object.create(null);
  for(const [i,{key,value,...span}] of (facts as Entry[]).entries()){
    if(!key.trim()||key.trim()!==key||Object.hasOwn(sources,key)||key.split('.').some(k=>!k||Object.hasOwn(Object.prototype,k)||k==='prototype')||
      Array.isArray(edit.remove)&&edit.remove.includes(key)) conflict(['facts.'+i+'.key']);
    sources[key]=span;
    if(key==='review_date'){
      if(typeof value!=='string'||edit.use_default_date) conflict(['facts.'+i+'.value']);
      edit.review_date=value;
    } else declarations[key]=value;
  }
  return {...edit,sources,...(Object.keys(declarations).length&&{declarations})};
}
export const interpretations={
  type:'array',maxItems:32,description:'图片用 observation_refs，原文可引用已读行，文件和页码自动恢复。跨文件比较只列各文件观察，不指定单页或角色。空列表撤销全部。',
  items:{type:'object',properties:{key:text(160),meaning:text(240),rationale:text(240),
    citations:{type:'array',items:fragment,minItems:1,maxItems:8},file:text(120),page:{type:'integer',minimum:1},role:text(80),
    observation_refs:{...refs,description:'用已读观察编号，跨文件比对每份限一页。'},related_files:{...refs,description:'其他已提供附件。'},uncertain:{type:'boolean'}},
    required:['key','meaning','rationale'],additionalProperties:false}
};
export const inquiries={
  type:'array',maxItems:12,description:'可随时改写的核验假设，refs 来自当前事实或观察。',
  items:{type:'object',properties:{topic:text(240),refs:factRefs,status:{type:'string',enum:['open','supported','conflict','discarded']},question:text(240)},
    required:['topic','refs','status'],additionalProperties:false}
};
export const choiceProperties={
  supporting:factRefs,open_question:text(240),
  clauses:{type:'array',maxItems:16,uniqueItems:true,description:'选择依据在所读规则中的原句序号，从 1 开始。',items:{type:'integer',minimum:1}},
  alternatives:{type:'array',maxItems:8,description:'仅列全文已读的其他版本，用 ref 或完整 key，注明差异。',
    items:{type:'object',properties:{ref:text(100),difference:text(280)},required:['ref','difference'],additionalProperties:false}},
};
export const gap={
  type:'object',properties:{missing:text(240),impact:text(240),checked:factRefs,can_investigate:{type:'boolean'},user_required:{type:'boolean'}},
  required:['missing','impact'],additionalProperties:false,
  description:'说明哪些判断受影响，已核对的事实或观察引用，现有资料可否继续查证，是否只能由用户决定。'
};
