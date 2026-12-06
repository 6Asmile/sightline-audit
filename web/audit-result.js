import { icon } from './icons.js';
import { installSegmentIndicators, motionReduced } from './motion.js';
import { api, declarationLabels, element, readableRuleReferences } from './states.js';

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
    target.append(text.slice(from,match.index),element('mark',match[0],'reason-focus'));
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
  ['有效期','有效期'],['日期','日期'],['容量','容量'],['高度','高度'],['成分','成分'],['版本','版本']]);
const declarationValues = new Map([['true','是'],['false','否'],['front','正面'],['back','背面'],['left','左侧'],
  ['right','右侧'],['top','顶部'],['bottom','底部'],['color','彩色'],['grayscale','灰度']]);

function declarationText(value) {
  if (Array.isArray(value)) return value.map(declarationText).join('、');
  if (value && typeof value==='object') return Object.entries(value).map(([key,field])=>
    (declarationLabels.get(key) ?? visibleText(key))+' '+declarationText(field)).join('；');
  return declarationValues.get(String(value)) ?? visibleText(value);
}

function comparisonRow(list, source, label, value, badge) {
  const row=element('li','','proof-comparison-row');
  if (source || badge) {
    const tags=element('div','','proof-row-tags');
    if (source) tags.append(element('span',source,'proof-row-source'));
    if (badge) tags.append(element('span',badge,'proof-row-badge'));
    row.append(tags);
  }
  const text=element('p','','proof-row-value');
  if (label) text.append(element('strong',label+'：'));
  highlightReason(text,value);
  row.append(text);
  list.append(row);
}

const sameLevelConflict = /same_(?:level|priority)_conflict|rule_(?:source_)?conflict/u;
const rulePriorityNote = /同级要求|未指定例外|未指定优先|未定义阈值|形成澄清项/u;
const comparisonProcedure = /^[^，。；]{1,28}(?:精确|逐字|严格)(?:比较|比对|核对)(?:[，。；]|$)/u;
const issueBadges = new Map([
  ['reject',{actual:'✕ 不符',rule:'✕ 未满足规定'}],
  ['ambiguous',{actual:'⚡ 待核实',rule:'⚡ 规则处置要求'}],
  ['pass',{actual:'✓ 符合',rule:'✓ 已符合规定'}],
]);

function uniqueQuotes(items) {
  return [...new Map(items.filter(item=>quoteKey(item.rule_quote))
    .map(item=>[quoteKey(item.rule_quote),visibleText(item.rule_quote)])).values()];
}

function conflictRequirements(prediction, quotes) {
  if (!sameLevelConflict.test(prediction.reason_code ?? '') &&
      !/同级.{0,16}(?:要求|冲突)|(?:规则|条款).{0,12}相互冲突/u.test(prediction.reason ?? '')) return [];
  const directives=quotes.filter(quote=>!rulePriorityNote.test(quote));
  return directives.length>1 ? directives : [];
}

function describeFact(item) {
  const match=item.fact.trim().match(/^([^：:\s]{1,10})(?:[：:]\s*|\s+)([^。；]+)$/u);
  const field=factLabels.get(match?.[1]);
  return {...item,field,value:visibleText(field ? match[2] : item.fact)};
}

function materialConflict(facts, reason, status) {
  if (status!=='ambiguous' || !/冲突|不一致|不同|分别/u.test(reason)) return;
  return [...Map.groupBy(facts.filter(item=>item.field),item=>item.field)].find(([field,items])=>reason.includes(field) &&
    new Set(items.map(item=>item.material_id+'@'+item.page_index)).size>1 && new Set(items.map(item=>item.value)).size>1);
}

export function auditSummary(prediction) {
  if (!prediction) return '';
  const conflicts=conflictRequirements(prediction,uniqueQuotes(prediction.evidence ?? []));
  if (conflicts.length) {
    const directives=conflicts.map(quote=>'「'+quote.replace(/^本条(?:另)?(?:规定|要求)\s*/u,'').replace(/[。；;]+$/u,'')+'」').join('与');
    return directives+'是同级规定，相互冲突，无法裁定。';
  }
  const reason=String(prediction.reason ?? '').trim();
  const status=displayVerdict(prediction);
  if (status==='ambiguous') {
    const conflict=materialConflict((prediction.evidence ?? []).filter(item=>item.fact).map(describeFact),visibleText(reason),status);
    if (conflict) {
      const [field,items]=conflict;
      return '多份材料的'+field+'不一致，分别为'+[...new Set(items.map(item=>'「'+item.value+'」'))].join('、')+'，需要人工确认。';
    }
  }
  const selected=coreAuditReason(reason,status);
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

export function auditAlignment(row, prediction, evidence, caption) {
  const status=displayVerdict(prediction);
  const grid=element('div','','proof-alignment');
  grid.dataset.proofTone=status ?? 'default';
  const [left,right]=['实际上传内容','规则规定内容'].map((title,index)=>{
    const card=element('section','','proof-alignment-cell');
    const header=element('header');
    header.append(element('h3',title));
    if (index && prediction.rule_id && prediction.rule_version)
      header.append(element('span',prediction.rule_id+' · '+prediction.rule_version+' 版','proof-rule-version'));
    const list=element('ul');
    card.append(header,list); grid.append(card);
    return list;
  });
  const headline=element('p','','response');
  if (status==='not_applicable') {
    headline.textContent=auditScope(row,prediction,left,right);
    return {grid,headline,focusValues:[],shownRules:[]};
  }

  const reason=visibleText(prediction.reason);
  const quotes=uniqueQuotes(evidence);
  const conflicts=conflictRequirements(prediction,quotes);
  const facts=evidenceGroups(evidence).map(describeFact);
  const [conflictField,conflictingFacts]=materialConflict(facts,reason,status) ?? [];
  const citedInReason=({value})=>value.length>1 && reason.includes(value);
  const preferred=reasonCues.get(status);
  const relevantField=new Set(facts.map(item=>item.field).filter(field=>field && reason.split(/[。；]/u)
    .some(clause=>preferred?.test(clause) && clause.includes(field))));
  const showsIssue=item=>Boolean(preferred?.test(reason) && (conflictField && item.field===conflictField ||
    relevantField.has(item.field) && citedInReason(item) ||
    citedInReason(item) && (facts.length===1 || preferred.test(item.value)) ||
    status==='reject' && /(?:外包装|包装表面).{0,8}(?:之外|外部)|未(?:印|粘)贴/u.test(item.value) ||
    status==='ambiguous' && preferred.test(item.value)));
  const issue=issueBadges.get(status);
  const touchedRules=new Set();
  const focusValues=[];
  highlightReason(headline,auditSummary(prediction));
  const expectedPrefix=status==='reject' && reason.match(/(?:前缀|开头|(?:当天|该日)及之后)[^。；]{0,24}?(?:须为|应为|必须为|应以|必须以|应使用|要求(?:为|以)?)\s*["“「]?([A-Z][A-Z0-9]*-)/u)?.[1];

  const declarations=new Set();
  for (const [key,field] of declarationLabels) {
    const value=row.declared?.[key];
    if (value == null || declarations.has(field)) continue;
    const text=declarationText(value);
    if (!text) continue;
    declarations.add(field);
    const checked=status==='pass' && reason.includes(field) && reason.includes(text);
    comparisonRow(left,'商家申报',field,text,checked ? '✓ 申报条件已核对' : '');
  }
  if (!declarations.size && !facts.length && (row.product_name || row.sku))
    comparisonRow(left,'商家申报','商品',row.product_name || row.sku);
  const comparisonFacts=conflictingFacts ?? facts;
  for (const item of comparisonFacts) {
    const proven=status==='pass' ? item.quotes.length>0 && citedInReason(item) : Boolean(conflicts.length || showsIssue(item));
    if (proven) {
      focusValues.push(item.fact);
      item.quotes.forEach(quote=>touchedRules.add(quoteKey(quote)));
    }
    let badge='';
    if (proven) {
      badge=conflicts.length ? '⚡ 触发规则冲突' : conflictField ? '⚡ 两份不一致' :
        expectedPrefix && item.field==='型号' ? '✕ 前缀不符，应为 '+expectedPrefix : issue?.actual;
    }
    comparisonRow(left,caption(item),item.field,item.value,badge);
  }
  if (!left.childElementCount) comparisonRow(left,'','','暂无可定位的材料证据');
  for (const [index,quote] of quotes.entries()) {
    const badge=conflicts.includes(quote) ? '⚡ 条款相互冲突' :
      !conflicts.length && !comparisonProcedure.test(quote) &&
        (touchedRules.has(quoteKey(quote)) || status==='ambiguous') ? issue?.rule : '';
    comparisonRow(right,'规定 '+(index+1),'',quote,badge);
  }
  if (!right.childElementCount) comparisonRow(right,'','','在完整规则中查看本条要求');
  return {grid,headline,focusValues,shownRules:quotes};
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

const evidenceFields = new Map([['型号','图中型号'],['包装型号','图中型号'],['联系方','文件联系方'],
  ['材料编号','文件材料编号'],['数量','图中数量'],['净重','图中净重'],['有效期','图中有效期']]);
function evidenceStatement(fact) {
  const parts=fact.trim().match(/^([^：:\s]+)(?:[：:]\s*|\s+)(.+)$/u);
  if (parts && evidenceFields.has(parts[1])) return evidenceFields.get(parts[1])+'：'+visibleText(parts[2]);
  const text=visibleText(fact);
  return text.length<=20 && !/[。；，：]/u.test(text) ? '图中文字：'+text : text;
}
const quoteKey = quote => visibleText(quote).replace(/[\s。；;]+/gu,'');

function evidenceGroups(items) {
  const byFact=Map.groupBy(items.map((item,index)=>({...item,index})),
    item=>JSON.stringify([item.material_id,item.page_index,visibleText(item.fact).normalize('NFKC').replace(/\s+/g,'')]));
  return [...byFact.values()].map(group=>({...group[0],
    indexes:group.map(item=>item.index),
    boxes:[...new Map(group.filter(item=>item.bbox).map(item=>[JSON.stringify(item.bbox),item.bbox])).values()],
    quotes:uniqueQuotes(group),
  }));
}

export function auditEvidence(items, { url, caption, onExpand, compact = false, focusValues = [], skipRule = false, shownRules = [], tone = 'default' } = {}) {
  if (compact) items=evidenceGroups(items);
  const listedRules=new Set(shownRules.map(quoteKey));
  const stage=element('section','','result-evidence'); stage.setAttribute('aria-label','原图与证据');
  stage.toggleAttribute('data-compact-evidence',compact);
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
    if(!compact && !enlarge && onExpand) header.append(button('放大原图',()=>onExpand(preview(rows,true))));
    const media=element('div','','result-image-scroll');
    const mat=element('div','','result-image');
    const image=element('img'); image.alt=name; image.loading='lazy';
    const failure=button('重新读取原图',()=>{failure.hidden=true; image.src=url(entry);}); failure.hidden=true;
    image.addEventListener('error',()=>{delete mat.dataset.ready; failure.hidden=false;});
    mat.append(image);
    const boxes=[];
    for (const {item,index} of rows) for (const b of item.boxes ?? [item.bbox]) {
      if(!Array.isArray(b) || b.length!==4 || !b.every(x=>Number.isFinite(x)&&x>=0&&x<=1) || b[2]<=b[0] || b[3]<=b[1]) continue;
      const marker=enlarge ? element('span','','result-marker') : button('',()=>select(index,true),'result-marker');
      const badge=element('span','#'+(index+1)); badge.setAttribute('aria-hidden','true');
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
    if (!compact || enlarge) figure.append(header);
    figure.append(media,failure);
    return figure;
  }
  for(const [key,rows] of groups) {
    const relevant=rows.find(({item})=>matchesFocus(item));
    const control=button(caption(rows[0].item),()=>select((relevant ?? rows[0]).index),'button page-proof');
    if (groups.size > 1 && relevant && tone==='ambiguous') {
      control.dataset.issuePage = '';
      control.append(element('span','涉及冲突','result-source-issue'));
    }
    const frame=preview(rows); buttons.set(key,control); frames.set(key,frame);
    selectors.append(control); canvas.append(frame);
  }
  items.forEach((item,index)=>{
    const row=element('li');
    const choice=button('',()=>select(index),'result-claim');
    const source=element('span','','result-claim-page');
    source.append(element('span','#'+(index+1),'result-claim-number'),element('span',caption(item)));
    choice.append(source,element('strong',compact ? evidenceStatement(item.fact) : visibleText(item.fact)));
    const quotes=(item.quotes ?? [visibleText(item.rule_quote)]).filter(text=>text && !listedRules.has(quoteKey(text)));
    if (!skipRule && quotes.length) {
      const quote = element('span',compact?'核对点：'+quotes.join(' '):quotes.join(' '),'result-quote');
      if (compact) {
        const fold = element('span','','result-quote-fold');
        fold.append(quote);
        choice.append(fold);
      } else choice.append(quote);
    }
    choice.addEventListener('pointerenter',()=>select(index)); choice.addEventListener('focus',()=>select(index));
    row.append(choice); cards.append(row); claims.set(index,choice);
  });
  if (compact) {
    const sourcebar = element('div','','result-sourcebar');
    if (groups.size > 1) {
      sourcebar.append(selectors);
      installSegmentIndicators([selectors]);
    } else sourcebar.append(element('span',caption(items[0]),'result-single-source'));
    if (onExpand) sourcebar.append(button('放大原图',()=>{
      const item=items[activeIndex];
      onExpand(preview(groups.get(item.material_id+'@'+item.page_index),true));
    },'button small result-enlarge'));
    stage.append(sourcebar);
  } else if (groups.size > 1) left.append(selectors);
  const aside = element('div','','result-evidence-aside');
  aside.append(cards);
  left.append(canvas); stage.append(left,aside); select(Math.max(0,items.findIndex(matchesFocus)));
  return stage;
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
      label.append(control,element('span','#'+(index+1)+' · '+visibleText(item.fact))); form.append(label);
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
