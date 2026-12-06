import { readableRuleReferences } from './states.js';

const locateText = text => String(text ?? '').normalize('NFKC').replace(/\s+/gu,'');
export const ruleQuoteKey = text => locateText(text).replace(/[。！？!?；;]+$/u,'');

const actionPatterns = new Map([
  ['prohibit',/(?:不得|禁止|严禁|不可|不自行)[^，。；;、（(]{1,32}/gu],
  ['require',/(?:须有|(?<![对相响反适供])应当?|必须|要求(?=\s*[A-Z0-9])|展示|须(?!知))[^，。；;、（(]{1,36}/gu],
]);
const notePatterns = new Map([
  ['priority',/同级要求|未指定例外|未指定优先|未规定优先|未定义阈值|形成澄清项/u],
  ['procedure',/^[^，。；]{1,28}(?:精确|逐字|严格)(?:比较|比对|核对)(?:[，。；]|$)/u],
]);

export function ruleActions(text) {
  const matches = [];
  for (const [kind,pattern] of actionPatterns) {
    for (const match of text.matchAll(pattern)) {
      const value=match[0].trimEnd();
      const start=match.index, end=start+value.length;
      if (!matches.some(other=>start<other.end && end>other.start)) matches.push({kind,value,start,end});
    }
  }
  return matches.sort((a,b)=>a.start-b.start);
}

function sourceParts(text) {
  const body=String(text ?? '');
  const parts=[];
  let depth=0, start=0, number=0;
  const append=end=>{
    const text=body.slice(start,end);
    if (text) parts.push({text,index:parts.length,reference:text.trim()?'原文第 '+(++number)+' 句':''});
    start=end;
  };
  for (let i=0;i<body.length;i++) {
    const char=body[i];
    if ('（(['.includes(char)) depth++;
    if ('）)]'.includes(char)) depth=Math.max(0,depth-1);
    if (depth===0 && (/[。！？；!?;\n]/u.test(char) || char==='.' && (i===body.length-1 || /\s/u.test(body[i+1])))) append(i+1);
  }
  append(body.length);
  return parts;
}

export function ruleSource(text, quotes) {
  const parts=sourceParts(text);
  let source='';
  const spans=parts.map(part=>{
    const start=source.length;
    source+=locateText(part.text);
    return {part,start,end:source.length};
  });
  const entries=new Map();
  for (const value of quotes) {
    const key=ruleQuoteKey(value);
    if (!key || entries.has(key)) continue;
    const start=source.indexOf(key);
    const unique=start>=0 && source.indexOf(key,start+1)===-1;
    const matched=unique ? spans.filter(span=>span.end>start && span.start<start+key.length).map(span=>span.part) : [];
    const note=[...notePatterns].find(([,pattern])=>pattern.test(value))?.[0];
    entries.set(key,{key,text:value,parts:matched,note,reference:matched.map(part=>part.reference).join('、')});
  }
  return {parts,entries};
}

export function auditSourceContent(source, highlighted, selected) {
  const content=document.createElement('section');
  content.className='audit-rule-original';
  const active=new Set(highlighted);
  if(selected!=null) active.add(selected);
  for (const part of source.parts) {
    const text=readableRuleReferences(part.text,{verdicts:true});
    if (!active.has(part.index)) {content.append(text);continue;}
    const mark=document.createElement('mark');
    mark.dataset.rulePart=String(part.index);
    if (part.index===selected) mark.dataset.ruleFocus='';
    mark.textContent=text;
    content.append(mark);
  }
  return content;
}
