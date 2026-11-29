import type { ImageContent } from '@earendil-works/pi-ai';
import { textLines } from './annotation-box.ts';
import type { Evidence, Task, Verdict } from './protocol.ts';
import { dateParts, normalizeModel, type Verification } from './verification.ts';

type Line = { text: string; bbox: number[]; material_id: string; page_index: number };

// Re-anchor only literal transcriptions whose contents are present on the same page.
export function anchorTranscriptions(evidence: Evidence[], lines: Line[]) {
  const compact = (value:string) => value.normalize('NFKC').replace(/\s+/g,'');
  const fields = /(?:主型号|兼容型号|覆盖型号|型号|材料编号|签发日|有效起始日|有效截止日)\s*[:：]\s*[A-Za-z0-9][A-Za-z0-9 -]{0,63}/gu;
  const result = evidence.flatMap(item => {
    const page = lines.filter(line=>line.material_id===item.material_id && line.page_index===item.page_index);
    const localClause = item.fact.match(/^(?:证明文件|包装正面标签)(?:中)?(?:可见|含|显示)[^，,；;。]+(?=[，,；;。](?:与申报|但包装|但证明|与另一页))/u)?.[0];
    const factText = localClause ?? item.fact;
    const readings = [...factText.matchAll(fields)].map(match=>match[0].trim());
    if (!readings.length || /不一致|比对|申报|推测|遮挡|未见|缺失|作废/.test(factText)) return [item];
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
    if (row?.state !== 'readable') return row;
    const page = lines.filter((line) => line.material_id === row.material_id && line.page_index === row.page_index);
    // OCR can corroborate the text. It cannot determine which enclosure carries it.
    if (!page.length || page.some((line) => /^型号\s*[:：]/.test(line.text))) return row;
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
