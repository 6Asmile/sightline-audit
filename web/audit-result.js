import { icon } from './icons.js';
import { installSegmentIndicators, motionReduced } from './motion.js';
import { api, declarationLabels, element, readableRuleReferences } from './states.js';
import { ruleActions, ruleQuoteKey, ruleSource } from './audit-source.js';

export const verdictRegistry = new Map([
  ['pass', { title:'通过', action:'conversation' }],
  ['reject', { title:'驳回', action:'supplier' }],
  ['ambiguous', { title:'待确认', action:'supplier' }],
]);
export const auditPresentation = new Map([
  ...verdictRegistry,
  ['not_applicable', { title:'无需核验', action:'conversation' }],
]);
export function displayVerdict(result) {
  return result?.applicability==='not_applicable' ? 'not_applicable' : result?.label;
}
const applicabilityLabels = new Map([['applicable','适用'],['not_applicable','不适用'],['unknown','待确认']]);
const applicabilityPrefix = /^(?:经核对[，,、]\s*)?(?:(?:[A-Z]\d+(?:\s*@\s*\d+(?:\.\d+)*)?\s*(?:规则)?|(?:本|该|当前)?规则)(?:对(?:该|本)商品)?\s*(?:不?适用)|适用性(?:为|[:：])\s*(?:适用|不适用|待确认))[。！？；：，,;.!?]\s*/u;
const reasonCues = new Map([
  ['reject',/不符|不满足|不匹配|不一致|冲突|缺少|缺失|超出|超过|不足|过期|无效|漏标|未标|位于[^。；]{1,18}之外/u],
  ['ambiguous',/冲突|矛盾|不一致|无法裁定|无法确认|无法确定|无法辨认|无法判断|看不清|被遮挡|待核实|尚不明确/u],
]);

function button(label, run, style = 'button small') {
  const control=element('button',label,style);
  control.type='button'; control.addEventListener('click',run);
  return control;
}

export function auditMeta(prediction, sha, { full = false } = {}) {
  const info=element('dl','','result-identity');
  for (const [label,value] of [['规则',`${prediction.rule_id} · ${prediction.rule_version}`],
    ['适用性',applicabilityLabels.get(prediction.applicability)],['产物版本',prediction.artifact_version],['SHA-256',sha]]) {
    const item=element('div'); const content=element('dd');
    const compact = full ? value : label === 'SHA-256' && sha ? sha.slice(0,6) + '…' + sha.slice(-6)
      : label === '产物版本' && value?.length > 18 ? value.slice(0,14) + '…' : value;
    const field = element(label === 'SHA-256' ? 'code' : 'span', compact || '未记录');
    if (compact !== value && value) field.title = value;
    content.append(field);
    if (label === 'SHA-256' && sha) {
      let reset;
      const copy = button('', async () => {
        try {
          await navigator.clipboard.writeText(sha);
          copy.replaceChildren(icon('check'));
          copy.setAttribute('aria-label','已复制完整 SHA-256');
          clearTimeout(reset);
          reset = setTimeout(() => {
            copy.replaceChildren(icon('copy'));
            copy.setAttribute('aria-label','复制完整 SHA-256');
          },1800);
        } catch {
          const full = element('code',sha);
          field.replaceWith(full);
          const range = document.createRange();
          range.selectNodeContents(full);
          getSelection()?.removeAllRanges();
          getSelection()?.addRange(range);
        }
      },'result-identity-copy');
      copy.append(icon('copy'));
      copy.title = sha;
      copy.setAttribute('aria-label','复制完整 SHA-256');
      content.append(copy);
    }
    item.append(element('dt',label),content); info.append(item);
  }
  return info;
}

export function coreAuditReason(reason, verdict) {
  const text=String(reason ?? '').trim();
  const core=text.replace(applicabilityPrefix,'') || text;
  const sentences=core.match(/[^。！？]+[。！？]?/gu)?.map(sentence=>sentence.trim()) ?? [];
  const cue=reasonCues.get(verdict);
  const selected=(cue && sentences.find(sentence=>cue.test(sentence))) || sentences[0] || core;
  const clauses=selected.split('；');
  const decision=cue ? clauses.findIndex(part=>cue.test(part)) : -1;
  return visibleText(clauses.slice(Math.max(0,decision)).join('；').replace(/^但/u,''));
}

function highlightReason(target,text) {
  const marks = /“[^”]+”|「[^」]+」|"[^"]+"|‘[^’]+’|\b\d{4}-\d{2}-\d{2}\b|\b[A-Z]{2,}(?:-[A-Z0-9]+)*-(?:\d[A-Z0-9-]*)?|(?:[0-9]+(?:\.[0-9]+)?)[ ]?(?:毫米|厘米|千克|毫升|mm|cm|kg|mL|%|％)|(?:缺少|未找到)[ ]*[^，。；、： ]{2,12}/gu;
  let from = 0;
  for (const match of text.matchAll(marks)) {
    const mark=element('mark',match[0],'reason-focus');
    if (/^[A-Z]{1,10}-[A-Z0-9-]{1,19}$/u.test(match[0])) mark.dataset.reasonToken='';
    target.append(text.slice(from,match.index),mark);
    from = match.index + match[0].length;
  }
  target.append(text.slice(from));
}

export const auditMaterialNames = {label_photos:'标签照片',package_photos:'包装照片',
  product_photos:'商品照片',tag_photos:'附签照片',certificate_pages:'证明文件'};

export function materialCaptions(materials, roleNames = auditMaterialNames) {
  const byRole = new Map(), byId = new Map();
  for (const item of materials) {
    if (!byRole.has(item.role)) byRole.set(item.role,new Map());
    const files = byRole.get(item.role);
    if (!files.has(item.material_id)) files.set(item.material_id,new Set());
    files.get(item.material_id).add(item.page_index);
    byId.set(item.material_id,item.role);
  }
  const badges = ['①','②','③','④','⑤','⑥','⑦','⑧','⑨','⑩'];
  return item => {
    const role = byId.get(item.material_id), files = byRole.get(role);
    const index = files ? [...files.keys()].indexOf(item.material_id) : -1;
    const distinct = files?.size > 1 ? ' ' + (badges[index] ?? (index+1)) : '';
    const page = files?.get(item.material_id)?.size > 1 || item.page_index > 1 ? ' · 第 ' + item.page_index + ' 页' : '';
    return (roleNames[role] || '商品材料') + distinct + page;
  };
}

const visibleText = value => readableRuleReferences(String(value ?? ''),{verdicts:true});
const factLabels = new Map([['型号','型号'],['包装型号','型号'],['联系方','联系方'],['联系方名称','联系方'],
  ['材料编号','材料编号'],['编号','编号'],['批次','批次'],['净重','净重'],['毛重','毛重'],['数量','数量'],
  ['有效期','有效期'],['日期','日期'],['容量','容量'],['高度','高度'],['成分','成分'],['版本','版本'],
  ['规格','规格'],['序列号','序列号']]);
const repeatedFieldOrder = new Map([['材料编号',0],['文件状态',1],['联系方',2]]);
const factAliases = new Map([
  [/^(?:可见)?圆形轮廓[，、；\s]*(?:其)?内部(?:为|是)?空白[。]?$/u, ['正面图案','空心圆']],
  [/未(?:见|发现)[^。]{0,60}(?:作废|VOID|状态标注)/iu, ['文件状态','未见作废或失效标记']],
  [/表面未见序列号(?:文字)?或固定标签/u, ['序列号','商品正面未见序列号']],
  [/商品背面[^。]{0,24}不可见/u, ['照片范围','未拍到商品背面及其他表面']],
  [/页面式框内印字[^。]*无法确认该编号/u, ['编号位置','图上可读编号，无法确认印在商品上还是外包装上']],
  [/正面区域完整清晰[；，][^。]{0,32}内含物/u, ['包装清单','包装正面未见「内含物」清单']],
]);
const declarationValues = new Map([['true','是'],['false','否'],['front','正面'],['back','背面'],['left','左侧'],
  ['right','右侧'],['top','顶部'],['bottom','底部'],['color','彩色'],['grayscale','灰度']]);

function declarationText(value) {
  if (Array.isArray(value)) return value.map(declarationText).join('、');
  if (value && typeof value==='object') return Object.entries(value).map(([key,field])=>
    (declarationLabels.get(key) ?? visibleText(key))+' '+declarationText(field)).join('；');
  return declarationValues.get(String(value)) ?? visibleText(value);
}

function comparisonRow(list, source, label, value, badge, {pin, open, actions, onHover}={}) {
  const row=element('li','','proof-comparison-row');
  if (onHover) row.addEventListener('pointerenter',onHover);
  const content=open ? button('',open,'proof-clause-link') : row;
  if (source || badge && !pin) {
    const tags=element('span','','proof-row-tags');
    if (source) tags.append(element('span',source,open?'proof-source-link':'proof-row-source'));
    if (badge && !pin) tags.append(element('span',badge,'proof-row-badge'));
    content.append(tags);
  }
  const text=element('span','','proof-row-value');
  if (pin) text.append(pin);
  if (label) text.append(element('strong',label+'：'));
  if (actions?.length) {
    let from=0;
    for (const action of actions) {
      const mark=element('mark',action.value,'proof-action-mark');
      mark.dataset.ruleAction=action.kind;
      text.append(value.slice(from,action.start),mark);
      from=action.end;
    }
    text.append(value.slice(from));
  } else highlightReason(text,value);
  if (pin && badge) text.append(element('span',badge,'proof-row-badge proof-inline-badge'));
  content.append(text);
  if (open) row.append(content);
  list.append(row);
}

const sameLevelConflict = /same_(?:level|priority)_conflict|rule_(?:source_)?conflict/u;
const rulePriorityNote = /同级要求|未指定例外|未指定优先|未定义阈值|形成澄清项/u;
const photoGap = /未(?:拍到|展示|拍全)|不可见|画面不足以|仅(?:有|提供|看到)|(?:其他|其余)(?:面|部位|部分)|被遮挡|模糊|看不清|缺少[^。]{0,24}(?:图|照片|视角)/u;

function ruleConflict(prediction) {
  return sameLevelConflict.test(prediction.reason_code ?? '') ||
    /同级.{0,16}(?:要求|冲突)|(?:规则|条款).{0,12}相互冲突/u.test(prediction.reason ?? '');
}
const ambiguousActions = new Map([['rule','feedback'],['materials','supplier'],['photo','supplier']]);
export function auditNextAction(prediction) {
  const status=displayVerdict(prediction);
  if (status==='ambiguous') {
    const kind=ruleConflict(prediction) ? 'rule' : photoGap.test(prediction.reason ?? '') ? 'photo' : 'materials';
    return ambiguousActions.get(kind);
  }
  return auditPresentation.get(status)?.action;
}

function uniqueQuotes(items) {
  return [...new Map(items.filter(item=>ruleQuoteKey(item.rule_quote))
    .map(item=>[ruleQuoteKey(item.rule_quote),item.rule_quote])).values()];
}

function conflictRequirements(prediction, quotes) {
  if (!ruleConflict(prediction)) return [];
  const directives=quotes.filter(quote=>!rulePriorityNote.test(quote));
  return directives.length>1 ? directives : [];
}

function describeFact(item) {
  const fact=visibleText(item.fact);
  const alias=[...factAliases].find(([pattern])=>pattern.test(fact))?.[1];
  if (alias) return {...item,field:alias[0],value:alias[1]};
  const modelAndSpec=fact.match(/^(?:型号[：:]?\s*)([A-Z0-9-]+)[；;，,\s]*(?:规格[：:]?\s*)([^（(；;。]+)(?:[（(]清晰可读[）)])?$/iu);
  if (modelAndSpec) return {...item,field:'规格',model:modelAndSpec[1],value:modelAndSpec[2].trim()};
  const match=item.fact.trim().match(/^([^：:\s]{1,10})(?:[：:]\s*|\s+)([^。；]+)$/u);
  const field=factLabels.get(match?.[1]);
  return {...item,field,value:visibleText(field ? match[2] : item.fact).replace(/[；;，,。]\s*(?:清晰可读|可清楚辨认)[。]?$/u,'')};
}

function materialConflict(facts, reason, status) {
  if (status!=='ambiguous' || !/冲突|不一致|不同|分别/u.test(reason)) return;
  return [...Map.groupBy(facts.filter(item=>item.field),item=>item.field)].find(([field,items])=>reason.includes(field) &&
    new Set(items.map(item=>item.material_id+'@'+item.page_index)).size>1 && new Set(items.map(item=>item.value)).size>1);
}

export function auditSummary(prediction) {
  if (!prediction) return '';
  const evidence=prediction.evidence ?? [];
  const reason=visibleText(prediction.reason);
  const status=displayVerdict(prediction);
  const conflicts=conflictRequirements(prediction,uniqueQuotes(evidence));
  const facts=evidence.filter(item=>item.fact).map(describeFact);
  if (conflicts.length) {
    const directives=conflicts.map(quote=>'「'+visibleText(quote).replace(/^本条(?:另)?(?:规定|要求)\s*/u,'').replace(/[。；;]+$/u,'')+'」').join('与');
    const object=facts.find(item=>!item.field && item.value.length<=16 && conflicts.some(quote=>quote.includes(item.value)));
    const pattern=facts.find(item=>item.field==='正面图案');
    const premise=[object?.value,pattern && '正面有'+pattern.value].filter(Boolean).join('，');
    return (premise?premise+'，同时触发':'')+directives+'两条同级要求相互冲突，需人工裁定按哪条执行。';
  }
  if (status==='ambiguous') {
    const conflict=materialConflict(facts,reason,status);
    if (conflict) {
      const [field,items]=conflict;
      const ids=facts.filter(item=>item.field==='材料编号' && items.some(other=>other.material_id===item.material_id));
      const shared=items.every(item=>ids.some(row=>row.material_id===item.material_id && row.value===ids[0]?.value));
      const values=[...new Set(items.map(item=>'「'+item.value+'」'))].join('和');
      const subject=shared ? '同编号 '+ids[0].value+' 的证明文件' : '多份材料';
      const current=shared && items.every(item=>facts.some(row=>row.material_id===item.material_id && row.field==='文件状态'));
      return subject+(current?'均未见作废或失效标记，但':'的')+field+'分别为'+values+'，请向商家确认以哪份为准。';
    }
    const gap=photoGap.exec(reason);
    if (gap) {
      const back=/商品背面|背面及其他未展示/u.test(reason);
      const side=back ? '商品背面及其他表面' : /包装其余部分|包装其他面/u.test(reason) ? '包装其他面' : '';
      const need=back && /序列号/u.test(reason) ? '确认序列号是否标在商品本体' :
        side && /内含物/u.test(reason) ? '确认是否有「内含物」清单' : '';
      if (side && need) return '现有照片未覆盖'+side+'，请商家补拍，'+need+'。';
      const cause=reason.split(/[。！？]/u).find(part=>photoGap.test(part))?.trim();
      if (cause) return cause+'。请商家补拍相关位置。';
    }
  }
  const selected=coreAuditReason(prediction.reason,status);
  return reason.replace(applicabilityPrefix,'').trim() ? selected : visibleText(prediction.evidence?.[0]?.fact);
}

function auditScope(row, prediction, left, right) {
  const category=declarationText(row.declared?.category);
  const current=[category,row.declared?.power_supply ?? row.declared?.power_type ?? row.declared?.power_mode,row.declared?.market].filter(Boolean).map(declarationText);
  const scope=visibleText(row.rule_scope_text).match(/(?:仅当|只有)([^。；]+?)时[，,]/u)?.[1]
    ?? visibleText(prediction.reason).match(/(?:仅适用于|只适用于|仅在|只在)([^。；，、]+)/u)?.[1];
  comparisonRow(left,'商家申报','当前商品',current.join(' · ') || row.product_name || row.sku || '本次申报商品','不在本规则范围');
  comparisonRow(right,'','适用范围',scope ? '仅限'+scope : visibleText(prediction.reason) || '以本条规则的适用条件为准');
  return category ? '这件商品申报为「'+category+'」，不在本条规则的检查范围内。' : '这件商品不在本条规则的检查范围内。';
}

const proofPurpose = new Map([
  ['conflict-focus',({references})=>['满足'+references[0]+'，违反'+references[1],'核对同一处图案，'+references[0]+'要求出现，'+references[1]+'禁止出现']],
  ['conflict-condition',({reference})=>['触发'+reference+'禁令','确认商品属于'+reference+'禁令适用的对象']],
  ['compare',({field,mismatch})=>[mismatch?'两份材料不一致':'','定位'+field+'，供跨材料比对']],
  ['validity',()=>['','核实该份证明文件有效、未作废']],
  ['reject',({reference,expected,field})=>[expected?'前缀不符，应为 '+expected:'与规定不符',
    '定位'+(field ? field+'差异' : '不符的位置')+'，核对'+reference+'要求'+(expected?'的 '+expected+' 前缀':'')]],
  ['pass',({reference})=>['符合规定','定位满足'+reference+'要求的实证']],
  ['review',({reference})=>['待人工核实','回看'+reference+'涉及的材料细节']],
  ['scope',()=>['','核对商品与本条规则的适用范围']],
  ['reference',({reference})=>['','核对'+reference+'引用的材料内容']],
]);

function opposingActions(entries) {
  const actions=entries.flatMap(entry=>ruleActions(visibleText(entry.text)).map(action=>({
    ...action,entry,
    target:action.value.replace(/^(?:不得出现|禁止出现|严禁出现|不可出现|须展示|必须展示|应展示|展示)/u,''),
  })));
  return actions.filter(action=>action.target && action.target!==action.value);
}

function describePurpose(item, context) {
  const linked=item.quotes.map(quote=>context.source.entries.get(ruleQuoteKey(quote))).filter(entry=>entry && !entry.note);
  const reference=linked[0]?.reference || '所引规则';
  const positive=context.opposition.find(action=>action.kind==='require' && item.value.includes(action.target) && linked.includes(action.entry));
  const negative=positive && context.opposition.find(action=>action.kind==='prohibit' && action.target===positive.target);
  const prerequisite=context.opposition.find(action=>action.kind==='prohibit' && linked.includes(action.entry) && item.value.length>1 &&
    visibleText(action.entry.text).slice(0,action.start).includes(item.value));
  const references=[positive?.entry,negative?.entry].map(entry=>entry?.reference || '所引条款');
  const compares=item.field && context.compoundFields.has(item.field);
  const scoped=context.status==='not_applicable';
  const kind=positive && negative && references.every(ref=>ref!=='所引条款') ? 'conflict-focus' :
    prerequisite?.entry.reference ? 'conflict-condition' :
    scoped ? 'scope' : item.field==='文件状态' ? 'validity' :
    compares && context.conflictField ? 'compare' :
    context.proven ? (context.status==='ambiguous'?'review':context.status) : 'reference';
  const render=proofPurpose.get(kind) ?? proofPurpose.get('reference');
  return render({reference:prerequisite?.entry.reference || reference,references,field:item.field,
    mismatch:item.field===context.conflictField,expected:item.field==='型号' ? context.expectedPrefix : ''});
}

function sourceCard(container,title) {
  const card=element('section','','proof-alignment-cell proof-source-card');
  const list=element('ul');
  card.append(element('h3',title),list);
  container.append(card);
  return list;
}

function modelSpecDifferences(facts,declared,reason) {
  const model=visibleText(declared?.declared_model ?? declared?.model);
  if (!model || !/规格[^。]{0,42}(?:不等|不一致|不符)|不能借用/u.test(reason)) return new Map();
  const actual=facts.find(item=>item.field==='规格' && !item.model && facts.some(other=>
    other.material_id===item.material_id && other.field==='型号' && other.value===model));
  const reference=facts.find(item=>item.field==='规格' && item.model===model && item.material_id!==actual?.material_id);
  if (!actual || !reference || actual.value===reference.value) return new Map();
  const differences=new Map([[actual,['与证明不符','核对包装规格 '+actual.value+' 与证明规格 '+reference.value]],
    [reference,['与包装不符','定位申报型号 '+model+' 对应的证明规格']]]);
  for (const fact of facts) if (fact.material_id===reference.material_id && fact.model && fact.model!==model)
    differences.set(fact,['非本商品型号','区分证明文件中的其他型号']);
  return differences;
}

export function auditAlignment(row, prediction, evidence, caption, {onOpenRule,onEvidence} = {}) {
  const status=displayVerdict(prediction);
  const grid=element('div','','proof-alignment');
  grid.dataset.proofTone=status ?? 'default';
  const quotes=uniqueQuotes(evidence);
  const source=ruleSource(row.rule_text,quotes);
  const clauses=[...source.entries.values()].filter(entry=>!entry.note)
    .sort((a,b)=>(a.parts[0]?.index ?? Infinity)-(b.parts[0]?.index ?? Infinity));
  const markedParts=new Set(clauses.flatMap(entry=>entry.parts.map(({index})=>index)));
  const firstPart=markedParts.values().next().value;
  const canOpen=onOpenRule && source.parts.length;
  const openRule=(part,event)=>onOpenRule(row,prediction,source,markedParts,part,event.currentTarget);
  const pins=new Map();
  const markSelected=index=>{
    for(const [key,pin] of pins) pin.setAttribute('aria-pressed',String(key===index));
  };
  const uploads=element('div','','proof-source-cards');
  const uploadsBody=element('section','','proof-uploads');
  uploadsBody.setAttribute('aria-label','实际上传内容');
  uploadsBody.append(uploads);
  const ruleCard=element('section','','proof-alignment-cell proof-rule-card');
  const header=element('header');
  header.append(element('h3','规则规定内容'));
  if (prediction.rule_id && prediction.rule_version)
    header.append(element('span',prediction.rule_id+' · '+prediction.rule_version+' 版','proof-rule-version'));
  if (canOpen) {
    const control=button('查看规则原文出处',event=>openRule(firstPart,event),'proof-source-link proof-source-open');
    control.prepend(icon('pin'));
    header.append(control);
  }
  const right=element('ul');
  ruleCard.append(header,right);
  grid.append(uploadsBody,ruleCard);
  const headline=element('p','','response');
  const facts=evidenceGroups(evidence).map(describeFact);
  if (status==='not_applicable') {
    headline.textContent=auditScope(row,prediction,sourceCard(uploads,'商家申报'),right);
    const proofs=facts.map(item=>({...item,purpose:proofPurpose.get('scope')()[1]}));
    return {grid,headline,proofs,focusValues:[],markSelected};
  }

  const reason=visibleText(prediction.reason);
  const conflicts=conflictRequirements(prediction,quotes);
  const conflictEntries=clauses.filter(entry=>conflicts.includes(entry.text));
  const [conflictField]=materialConflict(facts,reason,status) ?? [];
  const citedInReason=({value})=>value.length>1 && reason.includes(value);
  const preferred=reasonCues.get(status);
  const relevantField=new Set(facts.map(item=>item.field).filter(field=>field && reason.split(/[。；]/u)
    .some(clause=>preferred?.test(clause) && clause.includes(field))));
  const showsIssue=item=>Boolean(preferred?.test(reason) && (conflictField && item.field===conflictField ||
    relevantField.has(item.field) && citedInReason(item) ||
    citedInReason(item) && (facts.length===1 || preferred.test(item.value)) ||
    status==='reject' && /(?:外包装|包装表面).{0,8}(?:之外|外部)|未(?:印|粘)贴/u.test(item.value) ||
    status==='ambiguous' && preferred.test(item.value)));
  const compoundFields=new Set([...Map.groupBy(facts.filter(item=>item.field),item=>item.field)]
    .filter(([,rows])=>new Set(rows.map(item=>item.material_id)).size>1).map(([field])=>field));
  const focusValues=[];
  highlightReason(headline,auditSummary(prediction));
  const expectedPrefix=status==='reject' && reason.match(/(?:前缀|开头|(?:当天|该日)及之后)[^。；]{0,24}?(?:须为|应为|必须为|应以|必须以|应使用|要求(?:为|以)?)\s*["“「]?([A-Z][A-Z0-9]*-)/u)?.[1];
  const opposition=opposingActions(conflictEntries);
  const modelDiffs=status==='reject' ? modelSpecDifferences(facts,row.declared,reason) : new Map();
  const proofs=facts.map((item,index)=>{
    const proven=status==='pass' ? item.quotes.length>0 && citedInReason(item) : showsIssue(item);
    const [badge,purpose]=modelDiffs.get(item) ?? describePurpose(item,{source,status,opposition,conflictField,compoundFields,expectedPrefix,proven});
    if (proven || badge && opposition.length || modelDiffs.has(item)) focusValues.push(item.fact);
    return {...item,index,badge,purpose};
  });

  const declarations=new Map();
  for (const [key,field] of declarationLabels) {
    const value=row.declared?.[key];
    if (value == null || declarations.has(field)) continue;
    const text=declarationText(value);
    if (!text) continue;
    declarations.set(field,text);
  }
  const groups=Map.groupBy(proofs,item=>item.material_id);
  const baseline=declarations.size===1 && declarations.has('申报型号') && groups.size>1;
  if (baseline) {
    const bar=element('p','','proof-source-baseline');
    bar.append(element('strong','商家申报'),element('span','申报型号：'+declarations.get('申报型号')));
    uploadsBody.prepend(bar);
  } else if (declarations.size || !groups.size) {
    const list=sourceCard(uploads,'商家申报');
    for (const [field,text] of declarations) {
      const matched=status==='pass' && proofs.filter(item=>item.value===text && item.field && field.endsWith(item.field)).length>=2;
      const checked=status==='pass' && reason.includes(field) && reason.includes(text);
      comparisonRow(list,'',field,text,matched?'一致':checked?'✓ 申报条件已核对':'');
    }
    if (!list.childElementCount) comparisonRow(list,'','商品',row.product_name || row.sku || '暂无可定位的材料证据');
  }

  function proofRow(list,item,{feature=false}={}) {
    let pin;
    if (onEvidence && item.boxes.length) {
      pin=button(String(item.index+1),()=>onEvidence(item.index,true),'proof-evidence-pin');
      pin.setAttribute('aria-label','定位原图证据 '+(item.index+1));
      pin.setAttribute('aria-pressed','false');
      pins.set(item.index,pin);
    }
    const value=item.model ? item.model+' · 规格 '+item.value : item.value;
    const page=caption(item).match(/第 \d+ 页$/u)?.[0];
    comparisonRow(list,feature?'':page,item.model||feature?'':item.field,value,item.badge,{pin,onHover:pin?()=>onEvidence(item.index,false):undefined});
  }
  if (groups.size===1 && !declarations.size && proofs.length>1) {
    for (const [index,item] of proofs.entries()) {
      proofRow(sourceCard(uploads,'特征 '+(index+1)+' · '+(item.field || '商品外观')),item,{feature:true});
    }
  } else {
    const bySource=[...groups.values()];
    const firstFields=bySource[0]?.map(item=>item.field);
    if (conflictField && !declarations.size && firstFields?.every(Boolean) && bySource.length>1 &&
      bySource.every(items=>items.length===firstFields.length && items.every((item,index)=>item.field===firstFields[index]))) {
      uploads.dataset.alignFields='';
      uploads.style.setProperty('--source-rows',String(firstFields.length+1));
    }
    for (const items of bySource) {
      const list=sourceCard(uploads,caption(items[0]).replace(/\s*·\s*第 \d+ 页$/u,''));
      for (const item of items) proofRow(list,item);
    }
  }
  for (const entry of clauses) {
    const text=visibleText(entry.text);
    const actions=ruleActions(text);
    const linked=proofs.filter(item=>item.badge && item.quotes.some(quote=>ruleQuoteKey(quote)===entry.key));
    const badge=(status==='pass' && linked.length && actions.some(action=>action.kind==='require')) ? '已符合' : '';
    const part=entry.parts[0]?.index;
    comparisonRow(right,entry.reference || '引用条款','',text,badge,{
      actions,open:canOpen && part!=null ? event=>openRule(part,event) : undefined,
    });
  }
  const notes=[...source.entries.values()].filter(entry=>entry.note);
  if (notes.length) {
    const note=element('li','','proof-rule-note');
    const [requirement,prohibition]=['require','prohibit'].map(kind=>opposition.find(action=>action.kind===kind));
    note.append(element('strong',conflicts.length?'为什么无法自动裁定':'核对口径说明'));
    if (requirement && prohibition && requirement.target===prohibition.target) {
      const reference=action=>action.entry.reference || '其中一条规定';
      note.append(element('p','两条要求同级，原文未规定谁优先。保留'+requirement.target+'会违反'+reference(prohibition)+'，去掉又会违反'+reference(requirement)+'，需人工确认。'));
    } else for (const entry of notes) note.append(element('p',visibleText(entry.text)));
    right.append(note);
  }
  if (!right.childElementCount) comparisonRow(right,'','','查看完整规则');
  return {grid,headline,proofs,focusValues,markSelected};
}


export function auditCredential(prediction, sha) {
  const content=element('section','','proof-credential');
  content.append(auditMeta(prediction,sha,{full:true}),element('h3','完整判定说明'),
    element('p',visibleText(prediction.reason)));
  return content;
}

function overlap(a,b) {
  return Math.max(0, Math.min(a.x+a.w,b.x+b.w)-Math.max(a.x,b.x)) *
    Math.max(0, Math.min(a.y+a.h,b.y+b.h)-Math.max(a.y,b.y));
}

export function positionEvidenceLabels(boxes, width, height) {
  const placed = [];
  const bounds = boxes.map(({bbox:[x,y,right,bottom]})=>({x:x*width,y:y*height,w:(right-x)*width,h:(bottom-y)*height}));
  return boxes.map(({index},i)=>{
    const box=bounds[i], h=16, w=String(index+1).length*6+14;
    const top=box.y>=h+4 ? box.y-h-3 : 2;
    const left=box.x, right=box.x+box.w-w;
    const candidates=[[left,top],[right,top],[left-w-3,top],[right+w+3,top],
      [left,top-h-3],[right,top-h-3],[left,top+h+3],[right,top+h+3],
      [left,box.y+box.h+3],[right,box.y+box.h+3],[left-w-8,top],[right+w+8,top]];
    let best, bestScore=Infinity;
    for (const [x,y] of candidates) {
      const spot={x:Math.max(0,Math.min(width-w,x)),y:Math.max(0,Math.min(height-h,y)),w,h};
      const score=placed.reduce((sum,other)=>sum+overlap(spot,other)*12,sumEvidenceOverlap(spot,bounds));
      if (score<bestScore) {best=spot;bestScore=score;}
      if (!score) break;
    }
    placed.push(best);
    return {...best,offsetX:best.x-box.x,offsetY:best.y-box.y};
  });
}

function sumEvidenceOverlap(spot, bounds) {
  return bounds.reduce((sum,box)=>sum+overlap(spot,box),0);
}

const materialHeadings=new Set(['证明材料','证明文件','包装照片','商品材料','商品实拍','说明文件']);
const pageKey=item=>JSON.stringify([item.material_id,item.page_index]);

function evidenceGroups(items) {
  const byFact=Map.groupBy(items.map((item,index)=>({...item,index})),
    item=>pageKey(item)+visibleText(item.fact).normalize('NFKC').replace(/\s+/g,''));
  const groups=[...byFact.values()].map(group=>({...group[0],
    indexes:group.map(item=>item.index),
    boxes:[...new Map(group.filter(item=>item.bbox).map(item=>[JSON.stringify(item.bbox),item.bbox])).values()],
    quotes:uniqueQuotes(group),
  }));
  const pages=Map.groupBy(groups,pageKey);
  const auxiliary=new Set();
  for (const group of groups) {
    if (!materialHeadings.has(visibleText(group.fact).trim())) continue;
    const match=pages.get(pageKey(group)).find(item=>item!==group &&
      !materialHeadings.has(visibleText(item.fact).trim()) && item.quotes.some(quote=>group.quotes.includes(quote)));
    if (!match) continue;
    match.indexes.push(...group.indexes);
    match.contextBoxes=[...(match.contextBoxes ?? []),...group.boxes];
    auxiliary.add(group);
  }
  const visible=groups.filter(group=>!auxiliary.has(group));
  const sources=[...Map.groupBy(visible,item=>item.material_id).values()].map(items=>items.map(item=>({item,field:describeFact(item).field}))
    .toSorted((a,b)=>(repeatedFieldOrder.get(a.field) ?? Infinity)-(repeatedFieldOrder.get(b.field) ?? Infinity)));
  const first=sources[0]?.map(({field})=>field);
  const paired=sources.length>1 && first?.length>1 && first.every(field=>repeatedFieldOrder.has(field)) &&
    sources.every(rows=>rows.length===first.length && rows.every(({field},index)=>field===first[index]));
  return paired?sources.flat().map(({item})=>item):visible;
}

function feedbackFact(item) {
  const fact=describeFact(item);
  return (fact.model?fact.model+' · ':'')+(fact.field?fact.field+'：':'')+fact.value;
}

export function auditFeedbackEvidence(evidence,indexes) {
  const selected=new Set(indexes);
  return evidenceGroups(evidence).flatMap((item,index)=>item.indexes.some(rawIndex=>selected.has(rawIndex))
    ? [{number:index+1,text:feedbackFact(item)}] : []);
}

export function auditEvidence(items, {url,caption,onExpand,onSelect,focusValues=[],tone='default'}) {
  const stage=element('section','','result-evidence');
  stage.setAttribute('aria-label','原图取证核对');
  stage.dataset.compactEvidence='';
  if (items.length>4) stage.dataset.manyEvidence='';
  stage.dataset.proofTone=tone;
  const groups=Map.groupBy(items.map((item,index)=>({item,index})),({item})=>`${item.material_id}@${item.page_index}`);
  const left=element('div','','result-evidence-visual'), cards=element('ol','','result-claims'), selectors=element('div','','result-page-nav');
  const canvas=element('div');
  const frames=new Map(), buttons=new Map(), claims=new Map(), markers=new Map();
  let activeIndex=0;
  const matchesFocus = item=>focusValues.some(value=>value && item.fact.includes(value));
  function select(index, focusCard=false) {
    const item=items[index]; if (!item) return;
    activeIndex=index;
    const id=`${item.material_id}@${item.page_index}`;
    for(const [key,frame] of frames) frame.hidden=key!==id;
    for(const [key,control] of buttons) control.setAttribute('aria-pressed',String(key===id));
    for(const [key,control] of claims) control.setAttribute('aria-pressed',String(key===index));
    for(const [key,controls] of markers) for (const control of controls) control.setAttribute('aria-pressed',String(key===index));
    onSelect?.(index);
    if (focusCard) {
      const claim=claims.get(index);
      claim?.focus({preventScroll:true});
      claim?.scrollIntoView({ behavior:motionReduced()?'auto':'smooth', block:'nearest', container:'nearest' });
    }
  }
  function preview(rows, enlarge=false) {
    const entry=rows[0].item, name=caption(entry);
    const figure=element('figure','','result-figure');
    figure.dataset.proofTone=tone;
    const header=element('figcaption',name);
    const media=element('div','','result-image-scroll');
    const mat=element('div','','result-image');
    const image=element('img'); image.alt=name; image.loading='lazy';
    const failure=button('重新读取原图',()=>{failure.hidden=true; image.src=url(entry);}); failure.hidden=true;
    image.addEventListener('error',()=>{delete mat.dataset.ready; failure.hidden=false;});
    mat.append(image);
    const boxes=[];
    for (const {item,index} of rows) for (const b of item.boxes) {
      if(!Array.isArray(b) || b.length!==4 || !b.every(x=>Number.isFinite(x)&&x>=0&&x<=1) || b[2]<=b[0] || b[3]<=b[1]) continue;
      const marker=enlarge ? element('span','','result-marker') : button('',()=>select(index,true),'result-marker');
      const badge=element('span',String(index+1)); badge.setAttribute('aria-hidden','true');
      marker.append(badge); marker.dataset.evidenceIndex=String(index);
      if (enlarge) marker.toggleAttribute('data-active',index===activeIndex);
      else {
        marker.setAttribute('aria-label','证据 '+(index+1));
        if (!markers.has(index)) markers.set(index,[]);
        markers.get(index).push(marker);
        marker.addEventListener('pointerenter',()=>select(index));
      }
      const [x,y,x2,y2]=b;
      Object.assign(marker.style,{left:x*100+'%',top:y*100+'%',width:(x2-x)*100+'%',height:(y2-y)*100+'%'});
      mat.append(marker);
      boxes.push({index,bbox:b,badge});
    }
    if (enlarge) for (const {item} of rows) for (const [x,y,x2,y2] of item.contextBoxes ?? []) {
      const context=element('span','','result-marker result-marker-context');
      Object.assign(context.style,{left:x*100+'%',top:y*100+'%',width:(x2-x)*100+'%',height:(y2-y)*100+'%'});
      mat.append(context);
    }
    const placeLabels=()=>{
      if (!image.clientWidth || !image.clientHeight) return;
      positionEvidenceLabels(boxes,image.clientWidth,image.clientHeight).forEach((spot,index)=>{
        const style=boxes[index].badge.style;
        style.left=spot.offsetX+'px'; style.top=spot.offsetY+'px'; style.width=spot.w+'px';
      });
    };
    let resize;
    image.addEventListener('load',()=>{
      mat.dataset.ready='true'; failure.hidden=true; placeLabels();
      resize ??= new ResizeObserver(()=>{
        if (!image.isConnected) {resize.disconnect(); resize=undefined; return;}
        placeLabels();
      });
      resize.observe(image);
    });
    image.src=url(entry); media.append(mat);
    if (enlarge) figure.append(header);
    figure.append(media,failure);
    return figure;
  }
  for(const [key,rows] of groups) {
    const relevant=rows.find(({item})=>matchesFocus(item));
    const control=button(caption(rows[0].item),()=>select((relevant ?? rows[0]).index),'button page-proof');
    if (groups.size > 1 && relevant && tone==='ambiguous') {
      control.dataset.issuePage = '';
    }
    const frame=preview(rows); buttons.set(key,control); frames.set(key,frame);
    selectors.append(control); canvas.append(frame);
  }
  items.forEach((item,index)=>{
    const row=element('li');
    const choice=button('',()=>select(index),'result-claim');
    const source=element('span','','result-claim-page');
    source.append(element('span',String(index+1),'result-claim-number'),element('span',caption(item)));
    choice.append(source,element('strong',(item.boxes.length?'框内内容：':'本页内容：')+
      (item.model ? item.model+' · ' : '')+(item.field?item.field+' ': '')+item.value),
      element('span','取证作用：'+item.purpose,'result-claim-purpose'));
    choice.addEventListener('pointerenter',()=>select(index)); choice.addEventListener('focus',()=>select(index));
    row.append(choice); cards.append(row); claims.set(index,choice);
  });
  const sourcebar = element('header','','result-sourcebar');
  const title=element('div','','proof-stage-title');
  title.append(element('h3','原图取证核对'),element('p','对照原图位置与识别结果，点编号可定位。'));
  const controls=element('div','','proof-stage-controls');
  if (groups.size > 1) {
    controls.append(selectors);
    installSegmentIndicators([selectors]);
  }
  if (onExpand) controls.append(button('放大原图',()=>{
    const item=items[activeIndex];
    onExpand(preview(groups.get(item.material_id+'@'+item.page_index),true));
  },'button small result-enlarge'));
  sourcebar.append(title,controls);
  stage.append(sourcebar);
  const aside = element('div','','result-evidence-aside');
  aside.append(cards);
  left.append(canvas); stage.append(left,aside); select(Math.max(0,items.findIndex(matchesFocus)));
  return {stage,select};
}

export const feedbackActionRegistry = new Map([
  ['verdict', { title:'结论判错', fields(form, prediction) {
    const options=element('select'); options.name='expected'; options.required=true; options.setAttribute('aria-label','期望结论');
    options.append(new Option('选择期望结论',''));
    for(const [value,verdict] of verdictRegistry) if(value!==prediction.label) options.append(new Option(verdict.title,value));
    form.append(options);
  }}],
  ['evidence', { title:'证据框不准', fields(form, prediction, grouped) {
    const items=grouped ? evidenceGroups(prediction.evidence) : prediction.evidence;
    items.forEach((item,index)=>{
      const label=element('label','','review-evidence-choice'), control=element('input'); control.type='checkbox';
      control.name='evidence'; control.value=(item.indexes ?? [index]).join(',');
      label.append(control,element('span',String(index+1),'result-claim-number'),
        element('span',feedbackFact(item)));
      form.append(label);
    });
  }}],
  ['rule', { title:'规则有歧义', fields() {} }],
]);

export function auditFeedback(run, prediction, { compact = false, grouped = false } = {}) {
  const region=element('section','','quick-audit-feedback');
  region.toggleAttribute('data-compact-feedback',compact);
  const header=element('div','','review-feedback-bar');
  const toolbar=element('div','','actions');
  const outcome=element('p','','quick-feedback-status'); outcome.setAttribute('role','status');
  const form=element('form','','quick-feedback-form'); form.hidden=true;
  const kind=element('select'); kind.name='kind'; kind.setAttribute('aria-label','反馈类型');
  for(const [key,action] of feedbackActionRegistry) if(key!=='evidence' || prediction.evidence?.length) kind.append(new Option(action.title,key));
  const fields=element('div','','quick-feedback-fields');
  const note=element('textarea'); note.name='note'; note.maxLength=400; note.rows=2; note.placeholder='补充说明（选填）'; note.setAttribute('aria-label','补充说明');
  const submit=element('button','提交纠错','button small primary'); submit.type='submit';
  const id=crypto.randomUUID();
  async function save(payload) {
    for(const control of region.querySelectorAll('button')) control.disabled=true;
    outcome.textContent='正在提交';
    try {
      await api('/api/runs/'+encodeURIComponent(run)+'/feedback',{id,...payload});
      toolbar.hidden=true; form.hidden=true; outcome.textContent=payload.kind==='accurate'?'已确认结论':'已提交纠错';
    } catch(error) { outcome.textContent=error.message; }
    finally { for(const control of region.querySelectorAll('button')) control.disabled=false; }
  }
  function update() { fields.replaceChildren(); feedbackActionRegistry.get(kind.value)?.fields(fields,prediction,grouped); }
  const wrong=button('判定有误',()=>{form.hidden=!form.hidden;wrong.setAttribute('aria-expanded',String(!form.hidden));if(!form.hidden)kind.focus();});
  wrong.prepend(icon('close'));
  wrong.setAttribute('aria-expanded','false');
  const accurate = button('结论准确',()=>save({kind:'accurate',note:'',evidence_indexes:[]}));
  accurate.prepend(icon('check'));
  toolbar.append(accurate,wrong);
  kind.addEventListener('change',update); update();
  form.addEventListener('submit',event=>{
    event.preventDefault(); const data=new FormData(form);
    const evidence_indexes=data.getAll('evidence').flatMap(value=>value.split(',').map(Number));
    if(kind.value==='evidence' && !evidence_indexes.length) { outcome.textContent='请选择需要调整的证据框。';return; }
    void save({kind:kind.value,note:note.value,evidence_indexes,...(data.get('expected') && {expected:data.get('expected')})});
  });
  if (compact) header.append(element('span','人工复核确认','review-feedback-label'));
  header.append(toolbar);
  form.append(kind,fields,note,submit); region.append(header,form,outcome); return region;
}
