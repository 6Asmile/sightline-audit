
import {fieldNames} from '../chat-materials.ts';

export const normalize = (s:string) => s.normalize('NFKC').toLowerCase().trim();
const words = new Intl.Segmenter('zh',{granularity:'word'});
// Shared vocabulary is only used for recall. It does not indicate intent or applicability.
const synonyms = new Map<string,string[]>();
for (const group of [
  ['证书','报告','证明','证明文件'],['盒子','外盒','包装','外包装'],['吊牌','吊签','附签'],
  ['款号','型号','机型'],['期限','到期','有效期','过期'],['一致','相同','匹配','对应'],
  ['失效','作废'],['件数','数量'],['厂商','主体','联系方'],['货品','商品','产品'],
]) for (const word of group) synonyms.set(word,group);

function terms(text:string) {
  const result = new Map<string,number>();
  const add=(k:string,w:number)=>result.set(k,Math.max(w,result.get(k)??0));
  const normalized=normalize(text);
  for (const {segment,isWordLike} of words.segment(normalized)) {
    if (!isWordLike) continue;
    if (segment.length>1) add(segment,1);
    for (const alias of synonyms.get(segment)??[]) add(alias,.45);
  }
  for (const [part] of normalized.matchAll(/\p{Script=Han}+/gu)) {
    for (let i=0;i<part.length-1;i++) add(part.slice(i,i+2),.65);
  }
  return result;
}

type Document = {title:string;text:string;fields:string[];roles:string[];focus:string[]};
export type DiscoveryQuery = {text:string;context?:string;fields?:string[];roles?:string[]};

/** Source pointers only. A preview never carries a read proof or votes for a result. */
export function describeMatches(query:DiscoveryQuery) {
  const requested=terms(query.text);
  const labels=new Set([...query.fields??[],...query.roles??[]].map(normalize));
  return (clauses:string[], fields:string[], roles:string[])=>{
    const overlap=(values:string[])=>values.filter(key=>[key,fieldNames[key]].some(k=>k&&
      (labels.has(normalize(k))||query.text.includes(normalize(k)))));
    const candidates=clauses.map((raw,i)=>{
      const matched=[...terms(raw).keys()].filter(k=>requested.has(k));
      return {raw,i,matched};
    });
    const best=candidates.reduce((a,b)=>b.matched.length>a.matched.length?b:a);
    return {clause:best.i+1,excerpt:best.raw.trim().slice(0,140),matched:best.matched.slice(0,5),
      fields:overlap(fields),roles:overlap(roles)};
  };
}
type Scores = ReadonlyMap<number,number>;
export interface Retriever {
  score(query:DiscoveryQuery,index:RuleIndex): Scores;
}
export type RuleIndex = ReturnType<typeof createRuleIndex>;

export function createRuleIndex(documents:Document[]) {
  const frequency=new Map<string,number>();
  const df=new Map<string,number>();
  let wordsCount=0;
  const entries=documents.map(doc=>{
    const attrs=[...doc.fields,...doc.roles].flatMap(k=>[k,fieldNames[k]??'']).join(' ');
    const weights=new Map<string,number>();
    for(const [text,boost] of [[doc.title,3],[doc.text,1.5],[attrs,1]] as const)
      for(const [token,w] of terms(text)) weights.set(token,Math.max(w*boost,weights.get(token)??0));
    for(const token of weights.keys()) frequency.set(token,(frequency.get(token)??0)+1);
    const body=[doc.title,doc.text,...doc.focus].join('\n');
    const tf=new Map<string,number>();
    let length=0;
    for(const {segment,isWordLike} of words.segment(normalize(body))) {
      if(!isWordLike || segment.length<2) continue;
      tf.set(segment,(tf.get(segment)??0)+1);
      length++;
    }
    for(const token of tf.keys()) df.set(token,(df.get(token)??0)+1);
    wordsCount+=length;
    return {body,weights,tf,length,fields:doc.fields,roles:doc.roles};
  });
  return {entries,frequency,df,average:wordsCount/entries.length||1};
}

type Indexed = RuleIndex['entries'][number];
function scores(index:RuleIndex,compute:(row:Indexed)=>number) {
  const values=new Map<number,number>();
  index.entries.forEach((row,i)=>{
    const score=compute(row);
    if (score>0) values.set(i,score);
  });
  return values;
}
const lexical:Retriever={score({text},index) {
  const tokens=terms(text);
  return scores(index,row=>{
    let score=0;
    for(const [token,w] of tokens)
      score+=w*(row.weights.get(token)??0)*Math.log(1+(index.entries.length+.5)/((index.frequency.get(token)??0)+.5));
    return score;
  });
}};
const bm25:Retriever={score({text},index) {
  const tokens=terms(text);
  const k=1.2,b=.75;
  return scores(index,row=>{
    let score=0;
    for(const [token,w] of tokens) {
      const tf=row.tf.get(token);
      if(!tf) continue;
      const idf=Math.log((index.entries.length+1)/(index.df.get(token)!+.5));
      score+=w*idf*tf*(k+1)/(tf+k*(1-b+b*row.length/index.average));
    }
    return score;
  });
}};
const structure:Retriever={score({text,fields=[],roles=[]},index) {
  const supplied=(keys:string[])=>new Set(keys.map(normalize));
  const queryFields=supplied(fields),queryRoles=supplied(roles);
  const matches=(values:string[],requested:Set<string>)=>values.filter(key=>
    [key,fieldNames[key]].some(k=>k && (requested.has(normalize(k))||text.includes(normalize(k))))).length;
  return scores(index,row=>matches(row.fields,queryFields)+matches(row.roles,queryRoles));
}};

// Opt-in synchronous embedding adapter. No model, downloads or network client are created here.
export function vectorRetriever(embed:(text:string)=>readonly number[]):Retriever {
  const vectors=new WeakMap<Indexed,readonly number[]>();
  function unit(text:string) {
    const features=embed(text),magnitude=Math.sqrt(features.reduce((sum,x)=>sum+x*x,0));
    if(!Number.isFinite(magnitude)||!magnitude) return [];
    return features.map(x=>x/magnitude);
  }
  return {score({text},index) {
    const query=unit(text);
    return scores(index,row=>{
      const features=vectors.get(row)??unit(row.body);
      vectors.set(row,features);
      if(features.length!==query.length) return 0;
      return query.reduce((score,x,i)=>score+x*features[i],0);
    });
  }};
}

export function defaultRetrievers() {
  return new Map<string,Retriever>([['lexical',lexical],['bm25',bm25],['structure',structure]]);
}

// Equal scores share a rank. Identifiers, version numbers and input order confer no bonus.
export function rankRules(query:DiscoveryQuery,index:RuleIndex,retrievers:ReadonlyMap<string,Retriever>) {
  const votes=new Map<number,number>();
  // A repeated header in background material must not drown out the user's search.
  const {context,...focus}=query;
  const channels=context&&focus.text ? [focus,{text:context}] : [{...focus,text:focus.text||context||''}];
  for(const [channel,request] of channels.entries()) for(const retriever of retrievers.values()) {
    // Long OCR passages participate locally in overlapping windows. One vote per
    // strategy and document prevents repetitions on a page multiplying its rank.
    const best=new Map<number,number>();
    for(let offset=0;;offset+=1850) {
      const text=request.text.slice(offset,offset+2000);
      for(const [i,score] of retriever.score({...request,text},index))
        if(Number.isFinite(score)&&score>(best.get(i)??0)) best.set(i,score);
      if(offset+2000>=request.text.length) break;
    }
    const ranked=[...best].filter(([i,s])=>
      Number.isInteger(i) && index.entries[i] && Number.isFinite(s) && s>0).sort((a,b)=>b[1]-a[1]);
    let rank=0;
    ranked.forEach(([i,s],position)=>{
      if(position===0||ranked[position-1][1]!==s) rank=position+1;
      votes.set(i,(votes.get(i)??0)+(channel===0?1:.5)*(s/ranked[0][1])/(60+rank));
    });
  }
  return [...votes.keys()].sort((a,b)=>votes.get(b)!-votes.get(a)! ||
    index.entries[a].body.localeCompare(index.entries[b].body,'zh'));
}
