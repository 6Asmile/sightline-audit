import type { ImageContent } from '@earendil-works/pi-ai';
import { textLines } from './annotation-box.ts';
import { bboxOk, type Evidence, type Task, type Verdict } from './protocol.ts';
import { dateParts, normalizeModel, requiredFields, type Field, type Verification } from './verification.ts';

type Line = { text: string; bbox: number[]; material_id: string; page_index: number };

// Re-anchor only literal transcriptions whose contents are present on the same page.
export function anchorTranscriptions(evidence: Evidence[], lines: Line[], separateComparisons = false, literalOnly = false) {
  const compact = (value:string) => value.normalize('NFKC').replace(/\s+/g,'');
  if (literalOnly) return evidence.map(item => {
    const hits = lines.filter(line=>line.material_id===item.material_id && line.page_index===item.page_index &&
      compact(line.text)===compact(item.fact));
    return hits.length===1 ? {...item,bbox:hits[0].bbox} : item;
  });
  const fields = /(?:主型号|兼容型号|覆盖型号|型号|材料编号|签发日|有效起始日|有效截止日)\s*[:：]\s*[A-Za-z0-9][A-Za-z0-9 -]{0,63}/gu;
  const result = evidence.flatMap(item => {
    const page = lines.filter(line=>line.material_id===item.material_id && line.page_index===item.page_index);
    const localClause = item.fact.match(/^(?:证明文件|包装正面标签)(?:中)?(?:可见|含|显示)[^，,；;。]+(?=[，,；;。](?:与申报|但包装|但证明|与另一页))/u)?.[0];
    const hasVisualClaim = /附签|外包装|遮挡|裁切|反光|未见|缺失|作废|不可读|连接|边框|边界|同一标签/.test(item.fact);
    const comparison = separateComparisons && /申报|审核基准日|包装编号/.test(item.fact) &&
      /一致|匹配|相符|涵盖|包含|覆盖|归一化|区间/.test(item.fact) &&
      !hasVisualClaim;
    const factText = separateComparisons && !hasVisualClaim ? (comparison ? item.fact : localClause ?? item.fact)
      .replace(/[“”‘’'"「」『』]/gu,'')
      .replace(/(主型号|兼容型号|覆盖型号|型号|材料编号|签发日|有效起始日|有效截止日)\s*(?:字段(?:的)?值\s*为?\s*|为\s*)[:：]?\s*/gu,'$1：')
      : localClause ?? item.fact;
    const readings = [...factText.matchAll(fields)].map(match=>match[0].trim());
    if (!readings.length || !comparison && /不一致|比对|申报|推测|遮挡|未见|缺失|作废/.test(factText)) return [item];
    const anchored = readings.map(fact=>({fact, hits:page.filter(line=>compact(line.text)===compact(fact))}));
    if (anchored.some(row=>row.hits.length!==1)) return [item];
    return anchored.map(({fact,hits:[line]})=>({...item,fact,bbox:line.bbox}));
  });
  return [...new Map(result.map(item=>[JSON.stringify(item),item])).values()];
}

export function sourceText(image: ImageContent, recognized: unknown[], task: Task, index: number): Line[] {
  const { material_id, page_index } = task.materials[index];
  return textLines(image, recognized).map((line) => ({ ...line, material_id, page_index }));
}

export function literalFieldValues(lines: Line[], field: string, valid: RegExp, words = 1) {
  const escaped = field.replace(/[.*+?^$()[\]{}|\\]/g, '\\$&');
  const label = new RegExp('(?:^|[\\s|；])' + escaped + '(?:\\s*[:：]\\s*|\\s+|$)', 'u');
  const results: {value: string; line: Line}[] = [];
  for (const origin of lines) {
    const text = origin.text.normalize('NFKC').trim();
    if (/^(?:档案号|运输记录|批次备注)(?:\s|[:：]|$)/.test(text)) continue;
    const match = label.exec(text);
    if (!match) continue;
    const body = text.slice(match.index + match[0].length).trim().split(/\s+(?=[\p{Script=Han}]{1,16}[:：])/u)[0];
    const parts = body.split(/[\s|；]+/u);
    const token = parts.slice(0,words).join(' ');
    const value = valid.test(token) ? token : parts[0];
    if (valid.test(value)) {
      results.push({value, line:origin});
      continue;
    }
    if (body) continue;
    const [left,top,right,bottom] = origin.bbox;
    const height = bottom-top;
    const neighbors = lines.filter(line => line !== origin && line.material_id === origin.material_id && line.page_index === origin.page_index)
      .map(line => ({line, value:line.text.normalize('NFKC').trim()}))
      .filter(({line,value}) => {
        if (!valid.test(value)) return false;
        const [x,y,endX,endY] = line.bbox;
        const beside = x >= right-.01 && x-right <= Math.max(.08,4*height) && Math.min(bottom,endY)-Math.max(top,y) >= .4*height;
        const beneath = y >= bottom-.01 && y-bottom <= height && Math.min(right,endX)-Math.max(left,x) >= .3*(right-left);
        return beside || beneath;
      });
    if (neighbors.length === 1) {
      const [x,y,endX,endY] = neighbors[0].line.bbox;
      results.push({value:neighbors[0].value,line:{...origin,bbox:[Math.min(left,x),Math.min(top,y),Math.max(right,endX),Math.max(bottom,endY)]}});
    }
  }
  return results;
}

const exactFieldLabels: Partial<Record<Field,string[]>> = {
  material_number:['材料编号'], count:['件数','数量'], support_url:['支持地址'],
  zh_name:['产品名称'], en_name:['Product Name'], capacity:['容量','标称容量'],
  net:['净重'], gross:['总重','毛重'], min_height:['可调高度最小值','最小高度'],
  max_height:['可调高度最大值','最大高度'], fill_a:['填充物 1','练习填充物 1'],
  fill_b:['填充物 2','练习填充物 2'], fill_c:['填充物 3','练习填充物 3'],
  production:['生产日期','生产日'], document_version:['版本','文件版本'],
  batch:['数字批次号','批次号'], batch_min:['范围起点','批次范围起点'],
  batch_max:['范围终点','批次范围终点'], model:['型号','主型号'],
};
const dateValue=/^\d{4}-\d{1,2}-\d{1,2}$/u;
const quantityValue=/^[+-]?\d+(?:\.\d+)?\s*(?:件|m[lL]|[lL]|[kK]?[gG]|cm|mm|毫升|升|克|千克|厘米|毫米|%)?$/u;
const numericFields=new Set<Field>(['count','capacity','net','gross','min_height','max_height','fill_a','fill_b','fill_c']);
const lineSpan=(items:Line[]):number[]=>[
  Math.min(...items.map(line=>line.bbox[0])),Math.min(...items.map(line=>line.bbox[1])),
  Math.max(...items.map(line=>line.bbox[2])),Math.max(...items.map(line=>line.bbox[3])),
];
export function extractExactFields(check: Extract<Verification,{kind:'exact'}>, task:Task, all: Line[]) {
  const certificate=['validity','version'].includes(check.program);
  const role=(line:Line)=>task.materials.find(page=>page.material_id===line.material_id&&page.page_index===line.page_index)?.role;
  const lines=all.filter(line=>check.program==='batch_range' || (certificate?role(line)==='certificate_pages':role(line)==='package_photos'));
  if (!lines.length) return;
  const unique=(hits:{value:string;line:Line}[])=>new Set(hits.map(hit=>hit.value)).size===1 ? hits[0] : undefined;
  const read=(field:Field)=>{
    const labels=field==='start'?(certificate?['有效起始日']:['启用日']):field==='end'?(certificate?['有效截止日']:['截止日']):exactFieldLabels[field];
    if (field==='wording') {
      const phrase=check.parameters?.phrase;
      if (!phrase) return;
      for (const page of Map.groupBy(lines,line=>line.material_id+':'+line.page_index).values()) {
        const sorted=[...page].sort((a,b)=>a.bbox[1]-b.bbox[1]);
        for (let i=0;i<sorted.length;i++) {
          const nearby=[sorted[i]];
          for (let count=0;count<3;count++) {
            if (nearby.map(line=>line.text.normalize('NFKC').replace(/\s/gu,'')).join('').includes(phrase)) {
              return {value:phrase,line:{...nearby[0],bbox:lineSpan(nearby)}};
            }
            const next=sorted[i+count+1], last=nearby.at(-1)!;
            if (check.program!=='six_chars'||!next||next.bbox[1]-last.bbox[3]>.07||
              Math.min(next.bbox[2],last.bbox[2])-Math.max(next.bbox[0],last.bbox[0])<=0) break;
            nearby.push(next);
          }
        }
      }
      return;
    }
    const scope=check.program!=='batch_range'?lines:lines.filter(line=>role(line)===(field==='batch'?'package_photos':'certificate_pages'));
    if (check.program==='height' && (field==='min_height'||field==='max_height')) {
      const ranges=scope.flatMap(line=>{
        const matched=/(?:可调高度(?:区间|范围)?|高度范围)[\s:：]+([0-9]+(?:\.\d+)?)\s*(mm|cm|厘米|毫米)?\s*(?:[—–~-]|至)\s*([0-9]+(?:\.\d+)?)\s*(mm|cm|厘米|毫米)/iu.exec(line.text.normalize('NFKC'));
        return matched ? [{line,value:field==='min_height'?matched[1]+(matched[2]??matched[4]):matched[3]+matched[4]}]:[];
      });
      const range=unique(ranges);
      if (range) return range;
    }
    if (!labels) return;
    const pattern=numericFields.has(field) ? quantityValue : ['start','end','production'].includes(field) ? dateValue
      : field==='material_number'?/^[\p{L}\d]+(?:[-_][\p{L}\d]+)*$/u : /^\S.{0,119}$/u;
    return unique(labels.flatMap(name=>literalFieldValues(scope,name,pattern,numericFields.has(field)?2:field==='zh_name'||field==='en_name'?6:1)));
  };
  const readings=requiredFields(check).map(field=>{
    const hit=read(field);
    return hit ? {field,state:'readable',value:hit.value,...hit.line}:undefined;
  });
  return readings.every(Boolean)?{readings}:undefined;
}

export function extractLiteralFields(check: Verification, task: Task, lines: Line[], layoutAware = false) {
  const read = (field: string, value: string, line: Line) => ({ ...line, field, state: value ? 'readable' : 'unreadable', value });
  if (check.kind === 'primary_model') {
    if (layoutAware) {
      const candidates = literalFieldValues(lines, '主型号', /^[A-Za-z0-9][A-Za-z0-9._/ -]{1,62}$/, 8);
      if (candidates.length && new Set(candidates.map(item => normalizeModel(item.value))).size === 1)
        return { readings:[read('primary_model',candidates[0].value,candidates[0].line)] };
    }
    const matches = lines.flatMap((line) => {
      const match = /^主型号\s*[:：]\s*(.*?)\s*$/.exec(line.text);
      return match ? [read('primary_model', match[1], line)] : [];
    });
    return matches.length === 1 ? { readings: matches } : undefined;
  }
  if (check.kind === 'language_phrase') {
    const mode = task.metadata.language_mode;
    if (!['中英文', '双语', '中文', '英文'].includes(String(mode))) return undefined;
    const englishLines = lines.filter((line) => /^keep dry$/i.test(line.text.normalize('NFKC').trim()));
    const chosenEnglish = englishLines.find((line) => line.text.normalize('NFKC').trim() === 'Keep dry') ?? englishLines[0];
    const chosenChinese = lines.find((line) => line.text.normalize('NFKC').trim() === '保持干燥');
    if ((mode !== '中文' && !chosenEnglish) || (mode !== '英文' && !chosenChinese)) return undefined;
    const location = chosenEnglish ?? chosenChinese;
    if (!location) return undefined;
    return { readings: [read('english_phrase', chosenEnglish?.text ?? '', chosenEnglish ?? location),
      read('chinese_phrase', chosenChinese?.text ?? '', chosenChinese ?? location)] };
  }
}

export function checkCarrierReadings(raw: object, lines: Line[]) {
  const readings = (raw as { readings?: unknown }).readings;
  if (!Array.isArray(readings)) return raw;
  return { readings: readings.map((row) => {
    if (!row || !['readable','missing'].includes(row.state)) return row;
    const page = lines.filter((line) => line.material_id === row.material_id && line.page_index === row.page_index);
    // OCR can corroborate the text. It cannot determine which enclosure carries it.
    const model = page.filter(line=>/^型号\s*(?:[:：]|$)/u.test(line.text.normalize('NFKC').trim()));
    if (row.state==='missing') {
      const area = row.bbox;
      if (!bboxOk(area) || !model.some(({bbox:[left,top,right,bottom]})=>{
        const x=(left+right)/2, y=(top+bottom)/2;
        return x>=area[0] && x<=area[2] && y>=area[1] && y<=area[3];
      })) return row;
    } else if (!page.length || model.length) return row;
    return { ...row, state: 'unreadable', value: undefined };
  }) };
}

export function checkSupplementIdentity(verdict: Verdict, occludedIndex: unknown, task: Task, lines: Line[], rule: string, verifyMatch = false, verifyUnknown = false): Verdict {
  if (verdict.applicability !== 'applicable' || typeof occludedIndex !== 'number' || !Number.isInteger(occludedIndex)) return verdict;
  const main = task.materials[occludedIndex - 1];
  if (main?.role !== 'package_photos') return verdict;
  const alternates = task.materials.filter((item) => item.role === 'package_photos' && item !== main);
  if (!alternates.length) return verdict;
  const numbers = [main, ...alternates].map((page) => {
    const matches = lines.filter((line) => line.material_id === page.material_id && line.page_index === page.page_index);
    const hits = matches.flatMap((line) => {
      const id = /^材料编号\s*[:：]\s*(QLAB-[0-9]{6})\s*$/.exec(line.text.normalize('NFKC').trim())?.[1];
      return id ? [{ line, id }] : [];
    });
    return hits.length === 1 ? hits[0] : undefined;
  });
  const mainNumber = numbers[0];
  if (!mainNumber) return verdict;
  const cite = (line: Line, fact: string) => ({ material_id: line.material_id, page_index: line.page_index, fact, bbox: line.bbox, rule_quote: rule });
  const mainEvidence = (verdict.evidence ?? []).filter((item) => item.material_id === main.material_id && item.page_index === main.page_index);
  if (verifyMatch && typeof task.metadata.target_field === 'string') {
    const target = task.metadata.target_field.normalize('NFKC').trim();
    const targetLine = (page: Task['materials'][number]) => {
      const hits = lines.filter((line) => line.material_id === page.material_id && line.page_index === page.page_index)
        .flatMap((line) => {
          const reading = /^([^:]+):\s*(.*)$/.exec(line.text.normalize('NFKC').trim());
          return reading?.[1].trim() === target ? [{ line, value: reading[2].trim() }] : [];
        });
      return hits.length === 1 ? hits[0] : undefined;
    };
    const marked = targetLine(main);
    const options = alternates.map((page, index) => ({
      number: numbers[index + 1], reading: targetLine(page),
    })).filter(({ reading }) => reading?.value && !/^[\[\]{}?*\s]+$|^\{.*\}$/.test(reading.value));
    const matched = marked && options.find(({ number }) => number?.id === mainNumber.id);
    if (marked && matched?.number && matched.reading) return {
      label: 'pass', applicability: 'applicable', reason_code: 'supplement_business_id_match',
      reason: '主视图的目标字段被遮挡，补图显示相同材料编号和同名目标字段的可读值。',
      evidence: [...mainEvidence, cite(mainNumber.line, `材料编号：${mainNumber.id}`),
        cite(matched.number.line, `材料编号：${matched.number.id}`),
        cite(matched.reading.line, `${target}：${matched.reading.value}`)],
    };
    const unknown = verifyUnknown && marked && options.find(({ number }) => !number);
    if (unknown && unknown.reading) return {
      label: 'ambiguous', applicability: 'applicable', reason_code: 'supplement_identity_unconfirmed',
      reason: '主视图的目标字段被遮挡。补图能读出同名字段，关联编号无法确认，无法核实补图身份。',
      evidence: [cite(mainNumber.line,`材料编号：${mainNumber.id}`),cite(unknown.reading.line,`${target}：${unknown.reading.value}`)],
    };
  }
  if (!numbers.slice(1).every((value) => value && value.id !== mainNumber.id)) return verdict;
  const numbersEvidence = numbers.flatMap((value) => value ? [{
    material_id: value.line.material_id, page_index: value.line.page_index,
    fact: `图中可读材料编号为 ${value.id}。`, bbox: value.line.bbox, rule_quote: rule,
  }] : []);
  return { label: 'reject', applicability: 'applicable', reason_code: 'supplement_business_id_mismatch',
    reason: '主视图目标字段被遮挡，已有补图均显示与主视图不同的材料编号，未提供同一标签的合格补图。',
    evidence: [...mainEvidence, ...numbersEvidence],
  };
}

export function certificateCoversDeclaredModel(lines: Line[], declared: unknown) {
  if (typeof declared !== 'string' || !normalizeModel(declared)) return false;
  const records = lines.flatMap(({ text }) => {
    const models = /^覆盖型号\s*:\s*(.+)$/.exec(text.normalize('NFKC').trim())?.[1];
    return models ? [models] : [];
  });
  return records.length === 1 && records[0].split(/[,、;/]/).some((item) => normalizeModel(item) === normalizeModel(declared));
}

export function b001OtherFieldsMatch(packaging: Line[], certificate: Line[], task: Task, carrierBox: number[]) {
  const unique = (lines: Line[], expression: RegExp) => {
    const matches = lines.flatMap((line) => {
      const match = expression.exec(line.text.normalize('NFKC').trim());
      return match ? [{ line, value: match[1] }] : [];
    });
    return matches.length === 1 ? matches[0] : undefined;
  };
  if ([...packaging, ...certificate].some(({ text }) => /作废/.test(text))) return false;
  const identifier = /^材料编号\s*:\s*(.*?)\s*$/;
  const onPackage = unique(packaging, identifier);
  const onCertificate = unique(certificate, identifier);
  if (!onPackage || !/^QLAB-[0-9]{6}$/.test(onPackage.value) || onPackage.value !== onCertificate?.value
    || !certificateCoversDeclaredModel(certificate, task.metadata.declared_model)) return false;
  const box = onPackage.line.bbox;
  if (box[0] < carrierBox[0] || box[1] < carrierBox[1] || box[2] > carrierBox[2] || box[3] > carrierBox[3]) return false;
  const start = unique(certificate, /^有效起始日\s*:\s*(\d{4}-\d{2}-\d{2})$/)?.value;
  const end = unique(certificate, /^有效截止日\s*:\s*(\d{4}-\d{2}-\d{2})$/)?.value;
  const review = task.review_date;
  const valid = (date: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    return m && dateParts(Number(m[1]), Number(m[2]), Number(m[3]));
  };
  return !!(start && end && valid(start) && valid(end) && valid(review) && start <= review && review <= end);
}
