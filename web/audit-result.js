import { api, element } from './states.js';

export const verdictRegistry = new Map([
  ['pass', { title:'通过', action:'conversation' }],
  ['reject', { title:'驳回', action:'supplier' }],
  ['ambiguous', { title:'待确认', action:'supplier' }],
]);

function button(label, run, style = 'button small') {
  const control=element('button',label,style);
  control.type='button'; control.addEventListener('click',run);
  return control;
}

export function auditMeta(prediction, sha) {
  const info=element('dl','','result-identity');
  const applicable=new Map([['applicable','适用'],['not_applicable','不适用'],['unknown','待确认']]);
  for (const [label,value] of [['规则',`${prediction.rule_id} · ${prediction.rule_version}`],
    ['适用性',applicable.get(prediction.applicability)],['产物版本',prediction.artifact_version],['SHA-256',sha]]) {
    const item=element('div'); const content=element('dd');
    content.append(element(label==='SHA-256'?'code':'span',value || '未记录'));
    if (label==='SHA-256' && sha) content.append(button('复制',async event=>{
      const control=event.currentTarget;
      try { await navigator.clipboard.writeText(sha); control.textContent='已复制'; }
      catch { const range=document.createRange(); range.selectNodeContents(content.firstChild); getSelection()?.removeAllRanges(); getSelection()?.addRange(range); }
    },'text-link'));
    item.append(element('dt',label),content); info.append(item);
  }
  return info;
}

export function auditReason(reason) {
  const text=String(reason ?? '').trim();
  const first=text.match(/^.*?[。！？](?=\s*\S)/u)?.[0] ?? text;
  const short=Array.from(first).length>112 ? Array.from(first).slice(0,109).join('')+'…' : first;
  const body=element('div','','result-reason');
  body.append(element('p',short,'response'));
  if (short!==text) {
    const details=element('details','','result-reason-details');
    details.append(element('summary','完整判定说明'),element('p',text)); body.append(details);
  }
  return body;
}

export function auditEvidence(items, { url, caption, onExpand } = {}) {
  const stage=element('section','','result-evidence'); stage.setAttribute('aria-label','原图与证据');
  const groups=Map.groupBy(items.map((item,index)=>({item,index})),({item})=>`${item.material_id}@${item.page_index}`);
  const left=element('div','','result-evidence-visual'), cards=element('ol','','result-claims'), selectors=element('div','','result-page-nav');
  const canvas=element('div');
  const frames=new Map(), buttons=new Map(), claims=new Map(), markers=new Map();
  function select(index, focusCard=false) {
    const item=items[index]; if (!item) return;
    const id=`${item.material_id}@${item.page_index}`;
    for(const [key,frame] of frames) frame.hidden=key!==id;
    for(const [key,control] of buttons) control.setAttribute('aria-pressed',String(key===id));
    for(const entries of [claims,markers]) for(const [key,control] of entries) control.setAttribute('aria-pressed',String(key===index));
    if(focusCard) claims.get(index)?.focus({preventScroll:true});
  }
  function preview(rows, enlarge=false) {
    const entry=rows[0].item, name=caption(entry);
    const figure=element('figure','','result-figure');
    const header=element('figcaption',name);
    if(!enlarge && onExpand) header.append(button('放大原图',()=>onExpand(preview(rows,true))));
    const media=element('div','','result-image-scroll');
    const mat=element('div','','result-image');
    const image=element('img'); image.alt=name; image.loading='lazy';
    const failure=button('重新读取原图',()=>{failure.hidden=true; image.src=url(entry);}); failure.hidden=true;
    image.addEventListener('load',()=>{mat.dataset.ready='true'; failure.hidden=true;});
    image.addEventListener('error',()=>{delete mat.dataset.ready; failure.hidden=false;});
    mat.append(image);
    for (const {item,index} of rows) {
      const b=item.bbox;
      if(!Array.isArray(b) || b.length!==4 || !b.every(x=>Number.isFinite(x)&&x>=0&&x<=1) || b[2]<=b[0] || b[3]<=b[1]) continue;
      const marker=enlarge ? element('span','','result-marker') : button('',()=>select(index,true),'result-marker');
      marker.append(element('span','#'+(index+1))); marker.dataset.evidenceIndex=String(index);
      if(!enlarge) { marker.setAttribute('aria-label','证据 '+(index+1)); markers.set(index,marker); marker.addEventListener('pointerenter',()=>select(index)); }
      const [x,y,x2,y2]=b;
      Object.assign(marker.style,{left:x*100+'%',top:y*100+'%',width:(x2-x)*100+'%',height:(y2-y)*100+'%'});
      mat.append(marker);
    }
    image.src=url(entry); media.append(mat); figure.append(header,media,failure);
    return figure;
  }
  for(const [key,rows] of groups) {
    const control=button(caption(rows[0].item),()=>select(rows[0].index),'button page-proof');
    const frame=preview(rows); buttons.set(key,control); frames.set(key,frame);
    selectors.append(control); canvas.append(frame);
  }
  items.forEach((item,index)=>{
    const row=element('li');
    const choice=button('',()=>select(index),'result-claim');
    choice.append(element('span',`#${index+1} · ${caption(item)}`,'result-claim-page'),element('strong',item.fact));
    if(item.rule_quote) choice.append(element('span',item.rule_quote,'result-quote'));
    choice.addEventListener('pointerenter',()=>select(index)); choice.addEventListener('focus',()=>select(index));
    row.append(choice); cards.append(row); claims.set(index,choice);
  });
  if (groups.size>1) left.append(selectors);
  left.append(canvas); stage.append(left,cards); select(0);
  return stage;
}

export const feedbackActionRegistry = new Map([
  ['verdict', { title:'结论判错', fields(form, prediction) {
    const options=element('select'); options.name='expected'; options.required=true; options.setAttribute('aria-label','期望结论');
    options.append(new Option('选择期望结论',''));
    for(const [value,verdict] of verdictRegistry) if(value!==prediction.label) options.append(new Option(verdict.title,value));
    form.append(options);
  }}],
  ['evidence', { title:'证据框不准', fields(form, prediction) {
    prediction.evidence.forEach((item,index)=>{
      const label=element('label','','review-evidence-choice'), control=element('input'); control.type='checkbox';
      control.name='evidence'; control.value=index; label.append(control,element('span',`#${index+1} · ${item.fact}`)); form.append(label);
    });
  }}],
  ['rule', { title:'规则有歧义', fields() {} }],
]);

export function auditFeedback(run, prediction) {
  const region=element('section','','quick-audit-feedback');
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
  function update() { fields.replaceChildren(); feedbackActionRegistry.get(kind.value)?.fields(fields,prediction); }
  const wrong=button('✕ 判定有误',()=>{form.hidden=!form.hidden;wrong.setAttribute('aria-expanded',String(!form.hidden));if(!form.hidden)kind.focus();});
  wrong.setAttribute('aria-expanded','false');
  toolbar.append(button('✓ 结论准确',()=>save({kind:'accurate',note:'',evidence_indexes:[]})),wrong);
  kind.addEventListener('change',update); update();
  form.addEventListener('submit',event=>{
    event.preventDefault(); const data=new FormData(form); const evidence_indexes=data.getAll('evidence').map(Number);
    if(kind.value==='evidence' && !evidence_indexes.length) { outcome.textContent='请选择需要调整的证据框。';return; }
    void save({kind:kind.value,note:note.value,evidence_indexes,...(data.get('expected') && {expected:data.get('expected')})});
  });
  form.append(kind,fields,note,submit); region.append(toolbar,form,outcome); return region;
}
