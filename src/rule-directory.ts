import { AuditError } from './config.ts';
import { fieldNames } from './chat-materials.ts';
import { sha256 } from './protocol.ts';
import type { loadArtifacts } from './artifacts.ts';

type Snapshot = ReturnType<typeof loadArtifacts>;
export type RuleQuery = {limit?:number; offset?:number; full?:boolean; shared?:boolean};
const words = new Intl.Segmenter('zh',{granularity:'word'});
const normalize = (s:string) => s.normalize('NFKC').toLowerCase().trim();
// Equivalent vocabulary only affects recall. No identifiers, priorities or applicability decisions.
const synonyms = new Map<string,string[]>();
for (const group of [
  ['证书','报告','证明','证明文件'],['盒子','外盒','包装','外包装'],['吊牌','吊签','附签'],
  ['款号','型号','机型'],['期限','到期','有效期','过期'],['一致','相同','匹配','对应'],
  ['失效','作废'],['件数','数量'],['厂商','主体','联系方'],['货品','商品','产品'],
]) for (const word of group) synonyms.set(word,group);

function terms(text:string) {
  const result = new Map<string,number>();
  const add=(k:string,w:number)=>result.set(k,Math.max(w,result.get(k)??0));
  for (const {segment,isWordLike} of words.segment(normalize(text))) {
    if (!isWordLike) continue;
    if (segment.length>1) add(segment,1);
    for (const alias of synonyms.get(segment)??[]) add(alias,.45);
  }
  for (const [part] of normalize(text).matchAll(/\p{Script=Han}+/gu)) {
    for (let i=0;i<part.length-1;i++) add(part.slice(i,i+2),.65);
  }
  return result;
}

function indexRules(snapshot:Snapshot) {
  const frequency = new Map<string,number>();
  const rows=snapshot.entries.map(entry=>{
    const {policy,plan}=snapshot.resolve(entry.rule_id,entry.rule_version);
    const source=policy.rule;
    const fields=source.required_metadata?.length ? source.required_metadata : plan?.metadata_fields ?? [];
    const roles:string[]=Array.isArray(source.material_role_candidates) ? source.material_role_candidates.filter(k=>typeof k==='string') : [];
    const attributes=[...fields,...roles].flatMap(k=>[k,fieldNames[k]??'']).join(' ');
    const weights=new Map<string,number>();
    for (const [text,boost] of [[source.title,3],[source.rule_text,1.5],[attributes,1]] as const)
      for (const [token,w] of terms(text)) weights.set(token,Math.max(w*boost,weights.get(token)??0));
    for (const token of weights.keys()) frequency.set(token,(frequency.get(token)??0)+1);
    const summary={rule:entry.rule_id,version:entry.rule_version,title:source.title};
    const shared={general:sha256(policy.general),supplement:sha256(policy.supplement)};
    return {summary,policy,plan,weights,fields,roles,entry,shared};
  });
  return {rows,frequency};
}
const indexes = new WeakMap<Snapshot,ReturnType<typeof indexRules>>();
export function searchRules(snapshot:Snapshot,query:string,options:RuleQuery={}) {
  let index=indexes.get(snapshot);
  if (!index) { index=indexRules(snapshot); indexes.set(snapshot,index); }
  const {rows,frequency}=index;
  const q=normalize(query).replace(/^([a-z][a-z0-9-]*\d)\s*(?:@|\s+v?)\s*(\d+(?:\.\d+)+)版?$/, '$1@$2');
  const tokens=terms(q);
  const exact=rows.filter(({summary:s})=>[s.rule,s.rule+'@'+s.version].some(key=>normalize(key)===q));
  const matches=exact.length ? exact : !q ? rows : rows.map(row=>{
    let score=0;
    for (const [term,weight] of tokens) {
      score+=weight*(row.weights.get(term)??0)*Math.log(1+(rows.length+.5)/((frequency.get(term)??0)+.5));
    }
    return {row,score};
  }).filter(item=>item.score>0).sort((a,b)=>b.score-a.score).map(item=>item.row);
  const offset=options.offset??0;
  const full=!!exact.length || options.full;
  const limit=Math.min(options.limit??(full?5:q?10:rows.length),full?8:100);
  const page=matches.slice(offset,offset+limit);
  // One copy per distinct document, even if only one of the common documents varies.
  const sent = new Set<string>();
  const mixed = options.shared && page.some(row=>row.shared.general!==page[0].shared.general ||
    row.shared.supplement!==page[0].shared.supplement);
  function once(digest:string, text:string) {
    if (sent.has(digest)) return undefined;
    sent.add(digest);
    return text;
  }
  return page.map(({summary,policy,entry,fields,roles,plan,shared})=>({
    ...summary,
    ...(full && {ref:entry.sha256.slice(0,16),artifact:entry.artifact_version,text:policy.rule.rule_text,
      required_metadata:fields,material_roles:roles,applicability:plan?.applicability,
      field_names:Object.fromEntries([...fields,...roles].map(k=>[k,fieldNames[k]??k])),
      focus:policy.clarifications?.map(c=>c.quote)}),
    ...(options.shared && {general:once(shared.general,policy.general),supplement:once(shared.supplement,policy.supplement)}),
    ...(mixed && {documents:shared}),
  }));
}
export type RuleHit = ReturnType<typeof searchRules>[number];

export class RuleBindings {
  private readonly read = new Map<string,RuleHit>();
  remember(rows:RuleHit[]) {
    for (const row of rows) if (row.text && row.ref && row.artifact) this.read.set(row.ref,row);
    return rows;
  }
  resolve(ref:string) {
    const hit=this.read.get(ref);
    if (!hit?.artifact) throw new AuditError('rule_reference_missing','请查阅这条生效规则的正文，再使用返回的引用。');
    return {rule:hit.rule,version:hit.version,artifact:hit.artifact};
  }
  clear() { this.read.clear(); }
}
