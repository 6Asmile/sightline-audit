// Shared schema fragments keep the same field meanings across Pi tools.
const text=(maxLength:number)=>({type:'string',minLength:1,maxLength});
const citation={source:text(180),quote:text(1000)};
const fragment={type:'object',properties:citation,required:['source','quote'],additionalProperties:false};
export const refs={type:'array',maxItems:32,items:text(100),uniqueItems:true};
export const intent={type:'string',enum:['consult','preview','audit'],description:'按用户要求可标明咨询、仅草拟或正式审核，不代表用户批准。'};
export const sourceSchema={
  type:'object',maxProperties:256,description:'字段路径对应原话。source 选来源目录中对应的消息或已读申报资料引用。message 仅表示最新消息。分散内容可用 fragments，数组元素可按 .序号.字段 分别引用。',
  additionalProperties:{...fragment,properties:{...citation,fragments:{type:'array',items:fragment,maxItems:24}}}
};
export const interpretations={
  type:'array',maxItems:32,description:'非逐字的理解或材料身份。引用原话 citations 或同页观察 observation_refs。来源冲突可分别记录，不确定时标记 uncertain。传入完整列表，空列表撤销。',
  items:{type:'object',properties:{key:text(160),meaning:text(240),rationale:text(240),
    citations:{type:'array',items:fragment,minItems:1,maxItems:8},file:text(120),page:{type:'integer',minimum:1},role:text(80),
    observation_refs:refs,related_files:refs,uncertain:{type:'boolean'}},
    required:['key','meaning','rationale'],additionalProperties:false}
};
export const inquiries={
  type:'array',maxItems:12,description:'可随时改写的核验假设，refs 来自当前事实或观察。',
  items:{type:'object',properties:{topic:text(240),refs,status:{type:'string',enum:['open','supported','conflict','discarded']},question:text(240)},
    required:['topic','refs','status'],additionalProperties:false}
};
export const choiceProperties={
  supporting:refs,open_question:text(240),
  clauses:{type:'array',maxItems:16,uniqueItems:true,description:'选择依据在所读规则中的原句序号，从 1 开始。',items:{type:'integer',minimum:1}},
  alternatives:{type:'array',maxItems:8,description:'仍需斟酌或已排除的其他候选正文引用及关键差异。',
    items:{type:'object',properties:{ref:text(100),difference:text(280)},required:['ref','difference'],additionalProperties:false}},
};
export const gap={
  type:'object',properties:{missing:text(240),impact:text(240),checked:refs,can_investigate:{type:'boolean'},user_required:{type:'boolean'}},
  required:['missing','impact'],additionalProperties:false,
  description:'说明哪些判断受影响，已核对的事实或观察引用，现有资料可否继续查证，是否只能由用户决定。'
};
