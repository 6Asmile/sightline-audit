// Shared schema fragments keep the same field meanings across Pi tools.
const text=(maxLength:number)=>({type:'string',minLength:1,maxLength});
const citation={source:text(180),quote:text(1000)};
const fragment={type:'object',properties:citation,required:['source','quote'],additionalProperties:false};
export const refs={type:'array',maxItems:32,items:text(100),uniqueItems:true};
export const factRefs={...refs,description:'事实或观察引用。'};
export const issueRef={type:'string',maxLength:120,description:'单项省略，多项用 issues.id。'};
export const intent={type:'string',enum:['consult','preview','audit'],description:'咨询、预览或正式审核。'};
export const intentBasis={type:'object',properties:{...citation,reason:text(240)},required:['source','quote','reason'],
  additionalProperties:false,description:'引用当前消息与改判依据。'};
export const sourceSchema={
  type:'object',maxProperties:256,description:'与 declarations 或 metadata 同名的原文出处。用消息或已读申报引用，message 指最新消息，支持 fragments 和 .序号.字段。',
  additionalProperties:{...fragment,properties:{...citation,fragments:{type:'array',items:fragment,maxItems:24}}}
};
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
  alternatives:{type:'array',maxItems:8,description:'仍需斟酌或已排除的其他候选正文引用及关键差异。',
    items:{type:'object',properties:{ref:text(100),difference:text(280)},required:['ref','difference'],additionalProperties:false}},
};
export const gap={
  type:'object',properties:{missing:text(240),impact:text(240),checked:factRefs,can_investigate:{type:'boolean'},user_required:{type:'boolean'}},
  required:['missing','impact'],additionalProperties:false,
  description:'说明哪些判断受影响，已核对的事实或观察引用，现有资料可否继续查证，是否只能由用户决定。'
};
