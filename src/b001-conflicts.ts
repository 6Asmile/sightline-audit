import { nativeBox } from './annotation-box.ts';
import type { B001Sop } from './b001-sop.ts';
import type { Evidence, Material, Task, Verdict } from './protocol.ts';
import { dateParts } from './verification.ts';
import { literalFieldValues, sourceText } from './ocr-verification.ts';

export const conflictObservation = (certificate: boolean, paged = false) => [
  '只记录此页上看清的内容。每行对应一份独立证书或一个独立物理标签，不能把不同的对象合并。',
  certificate ? '逐份抄写本页可见的材料编号、有效起始日、有效截止日。续页缺少任何字段时对应键填 null，仍保留该行。同页出现多份证明则各自记录。'
    : '每个标签只取明确标为材料编号的字段，型号、序列号、物流记录、档案号和批次备注均排除。只记录当前商品或包装的印贴标签及固定附签，能确认属于当前包装时 linked 为 true。',
  '看见明确作废标记填 void 为 true，完整可见且无作废标记填 false，无法确定填 null。不要把旧年份当作作废。',
  '只输出 JSON，键 records 为数组。每条含 number（材料编号原文或 null）、void、linked、start、end（原文日期或 null）、bbox_2d（该对象位置或 null，左上右下 0 至 1000）。',
  ...(certificate && paged?['若同一页有多条记录，每条另填可逐字抄写的证书或证明编号 record_id；没有则置 null。另填页内印刷页码 printed_page，无则填 null。', '另外输出 page_void：全页清楚可见且没有作废标记填 false；有作废填 true；页面遮挡或不可读到无法判断时填 null。即使本页没有材料编号，也必须填写 page_void。']:[]),
].join('\n');

type RecordOnPage = { material: Material; printedPage?:number; number?: string; start?: string; end?: string; bbox?: number[];
  numberBox?: number[]; startBox?: number[]; endBox?: number[] };
type Certificate = { number: string; start: string; end: string; evidence: Evidence[] };
const date = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.normalize('NFKC').trim());
  if (match && dateParts(Number(match[1]), Number(match[2]), Number(match[3]))) return match[0];
};

type PageRead = ReturnType<typeof sourceText>;
function documentKey(material:Material, task?:Task) {
  const context=task?.metadata.material_context as Record<string,{document_id?:unknown}> | undefined;
  const declared=context?.[material.material_id]?.document_id;
  if (typeof declared==='string' && declared.trim()) return 'declared:'+declared;
  if (material.media_type==='application/pdf') return 'pdf:'+material.relative_path;
}
function pagedDocuments(task:Task) {
  const groups=Map.groupBy(task.materials.filter(item=>item.role==='certificate_pages'),item=>documentKey(item,task));
  return new Set([...groups].flatMap(([key,items])=>key && new Set(items.map(item=>item.page_index)).size>1 ? [key] : []));
}
export function hasPagedCertificates(task:Task) { return pagedDocuments(task).size>0; }

function completeFromOcr(source:PageRead) {
  const identifier=/^QLAB-\d{6}$/u, calendar=/^\d{4}-\d{2}-\d{2}$/u;
  const read=(field:string,pattern:RegExp)=>{
    const matches=literalFieldValues(source,field,pattern);
    return matches.length===1 ? matches[0].value : undefined;
  };
  return {number:read('材料编号',identifier),start:read('有效起始日',calendar),end:read('有效截止日',calendar)};
}
export function aggregateConflicts(sop: B001Sop, pages: { material: Material; observed: unknown }[],
  confirmed?: PageRead, task?: Task): Verdict | undefined {
  const labels: RecordOnPage[] = [];
  const certs: Certificate[] = [];
  const partial = new Map<string,RecordOnPage[]>();
  const blocked = new Set<string>();
  const cite = (row: RecordOnPage, fact: string, bbox = row.bbox): Evidence => ({ material_id: row.material.material_id,
    page_index: row.material.page_index, fact, bbox, rule_quote: sop.source_quotes[5] });
  const paged=task ? pagedDocuments(task) : new Set<string>();
  const addCertificate = (number: RecordOnPage, start: RecordOnPage, end: RecordOnPage) => {
    if (!number.number || !start.start || !end.end || start.start > end.end) return;
    certs.push({number:number.number,start:start.start,end:end.end,evidence:[
      cite(number,'材料编号：'+number.number,number.numberBox),
      cite(start,'有效起始日：'+start.start,start.startBox),
      cite(end,'有效截止日：'+end.end,end.endBox),
    ]});
  };
  for (const { material, observed } of pages) {
    const response=observed as { records?:unknown; page_void?:unknown }|null;
    const certificate=material.role==='certificate_pages';
    const document=certificate ? documentKey(material,task) : undefined;
    const source=confirmed?.filter(line=>line.material_id===material.material_id && line.page_index===material.page_index);
    let rows=Array.isArray(response?.records) ? response.records : [];
    if (document && response?.page_void===true && !rows.length) blocked.add(document);
    if (source && document && paged.has(document) && response?.page_void===false && rows.length<=1 &&
        !rows.some(row=>row?.void===true) && !source.some(line=>/作废|\bvoid\b/iu.test(line.text))) {
      rows=[{void:false,...completeFromOcr(source)}];
    }
    for (const row of rows) {
      if (!row) continue;
      if (row.void !== false || !certificate && row.linked !== true) continue;
      const raw = typeof row.number === 'string' ? row.number.normalize('NFKC').trim() : '';
      const number = raw && raw.length <= 72 && (confirmed || /^QLAB-/u.test(raw)) ? raw : undefined;
      const start = date(row.start), end = date(row.end);
      const area=nativeBox(row.bbox_2d);
      const field=(name:string,value:string) => literalFieldValues(source ?? [],name,/^[A-Za-z0-9][A-Za-z0-9-]{0,71}$/)
        .find(match=>match.value===value && (!area ||
          (match.line.bbox[0]+match.line.bbox[2])/2>=area[0]-.02 && (match.line.bbox[0]+match.line.bbox[2])/2<=area[2]+.02 &&
          (match.line.bbox[1]+match.line.bbox[3])/2>=area[1]-.02 && (match.line.bbox[1]+match.line.bbox[3])/2<=area[3]+.02));
      const numberLine=source && number ? field('材料编号',number) : undefined;
      const startLine=source && start ? field('有效起始日',start) : undefined;
      const endLine=source && end ? field('有效截止日',end) : undefined;
      if (source && (number && !numberLine || certificate && (start && !startLine || end && !endLine))) continue;
      const recordId=typeof row.record_id==='string' && /^[A-Za-z0-9][A-Za-z0-9-]{1,71}$/.test(row.record_id) && source &&
        (field('证书编号',row.record_id) || field('证明编号',row.record_id)) ? row.record_id : undefined;
      const printedPage=Number.isSafeInteger(row.printed_page) && source?.some(line=>
        new RegExp('第\\s*'+row.printed_page+'\\s*页','u').test(line.text)) ? Number(row.printed_page) : undefined;
      const group=recordId ? (document ?? 'printed')+':'+recordId : rows.length<=1 && response?.page_void!==true ? document : undefined;
      const item = { material, printedPage, number, start, end, bbox: area, numberBox:numberLine?.line.bbox,
        startBox:startLine?.line.bbox,endBox:endLine?.line.bbox };
      if (certificate) {
        if (number && start && end) addCertificate(item,item,item);
        if (group && (number || start || end)) partial.set(group,[...(partial.get(group) ?? []),item]);
      } else if (number) labels.push(item);
    }
  }
  for (const [group,rows] of partial) {
    if (blocked.has(group) || new Set(rows.map(row=>row.printedPage ?? row.material.page_index)).size < 2 || rows.some(row=>row.number && row.start && row.end)) continue;
    const numbers=rows.filter(row=>row.number), starts=rows.filter(row=>row.start), ends=rows.filter(row=>row.end);
    if (numbers.length && starts.length && ends.length && new Set(numbers.map(row=>row.number)).size===1 &&
      new Set(starts.map(row=>row.start)).size===1 && new Set(ends.map(row=>row.end)).size===1)
      addCertificate(numbers[0],starts[0],ends[0]);
  }
  const labelsByNumber = Map.groupBy(labels, row => row.number);
  const conflict = [...Map.groupBy(certs, row => row.number).values()]
    .find(rows => new Set(rows.map(row => row.start + '/' + row.end)).size > 1);
  if (labelsByNumber.size < 2 && !conflict) return;
  const labelEvidence = labelsByNumber.size < 2 ? [] : labels.map(row => cite(row, '材料编号：' + row.number,row.numberBox));
  const certEvidence = (conflict ?? []).flatMap(row => row.evidence);
  return { label:'ambiguous', applicability:'applicable', reason_code:'material_conflict',
    reason:labelEvidence.length ? '同一包装的未作废标签显示不同材料编号。' : '未作废的同号证明显示不同有效期。',
    evidence:[...new Map([...labelEvidence,...certEvidence].map(item => [JSON.stringify(item),item])).values()] };
}
