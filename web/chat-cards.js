import { api, apiPath, element, readableRuleReferences, refreshSession, ruleVersionLabel } from './states.js';
import { auditAlignment, auditEvidence, auditFeedback, auditMeta, auditPresentation, displayVerdict, materialCaptions } from './audit-result.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const verdicts = { pass:'通过', reject:'驳回', ambiguous:'待确认' };
const applicability = { applicable:'适用', not_applicable:'不适用', unknown:'待确认' };
const supplierStates = { to_send:'待发送', waiting:'待回件', review:'待复核', closed:'已结单', cancelled:'已取消' };
const batchStates = { queued:'排队中', running:'审单中', completed:'已完成', error:'执行失败', cancelled:'已取消' };
const caseRoot = '/api/chat/supplier';
const batchRoot = '/api/audit-batches/';
const mediaLink = (id, preview = false) => apiPath('/api/chat/files/' + encodeURIComponent(id) + (preview ? '?preview=1' : ''));
const urlWith = (path, params) => path + '?' + new URLSearchParams(params);

function button(label, work, className = 'chat-action') {
  const item = element('button',label,className);
  item.type='button';
  item.addEventListener('click',work);
  return item;
}

function link(label, url) {
  const item=element('a',label,'chat-action');
  item.href=url;
  return item;
}

function status() {
  const state=element('p','','chat-card-status');
  state.setAttribute('role','status');
  return state;
}

function heading(title, state, tone) {
  const head=element('header','','chat-card-head');
  head.append(element('h3',title));
  if (state) {
    const badge=element('span',state,'chat-card-state');
    if (tone) badge.dataset.tone=tone;
    head.append(badge);
  }
  return head;
}

function confirmAction(at, preview, work) {
  const previous = at.parentElement.querySelector('.chat-card-confirm');
  if (previous) previous.remove();
  const card = element('div','','chat-card-confirm chat-approval-row');
  card.append(element('strong','确认操作'));
  const fields = element('dl','','chat-approval-preview');
  for (const [label,value] of [['操作对象',preview.target],['当前状态',preview.current],['执行结果',preview.after],['影响',preview.risk]]) {
    if (value) fields.append(element('dt',label),element('dd',value));
  }
  const controls = element('div','','actions');
  const skip=button('跳过',()=>{card.remove(); at.focus();});
  controls.append(skip,button('确认执行',()=>{card.remove(); work();},'chat-action chat-save'));
  card.append(fields,controls);
  at.parentElement.append(card);
  skip.focus();
}

function field(label, input) {
  const wrapper=element('label',label,'chat-card-field');
  wrapper.append(input);
  return wrapper;
}

function submit(label) {
  const control=element('button',label,'chat-action chat-save');
  control.type='submit';
  return control;
}

function actionState(root, feedback, signal) {
  let busy=false;
  return async (label, work) => {
    if (busy || signal.aborted) return;
    busy=true;
    root.setAttribute('aria-busy','true');
    const controls=[...root.querySelectorAll('button, input, select, textarea')].filter(control=>!control.disabled);
    for (const control of controls) control.disabled=true;
    feedback.textContent=label;
    try {
      await work();
      if (!signal.aborted) feedback.textContent='';
    } catch (error) {
      if (!signal.aborted) feedback.textContent=error.message;
    } finally {
      busy=false;
      root.removeAttribute('aria-busy');
      for (const control of controls) control.disabled=false;
    }
  };
}

export function proofSource(unit, proof, run) {
  return apiPath(urlWith('/api/material',{unit,id:proof.material_id,page:proof.page_index,...(run && {run})}));
}

export function annotateImage(frame, proof, index) {
  if (!Array.isArray(proof.bbox) || proof.bbox.length!==4) return;
  const [x1,y1,x2,y2]=proof.bbox;
  const box=element('i','','chat-proof-box');
  if (index!==undefined) box.append(element('span','#'+(index+1),'chat-proof-number'));
  Object.assign(box.style,{left:(x1*100)+'%',top:(y1*100)+'%',width:((x2-x1)*100)+'%',height:((y2-y1)*100)+'%'});
  frame.append(box);
}

function ruleExcerpt(result, ctx) {
  const detail=element('details','','chat-card-details');
  const source=element('div');
  detail.append(element('summary','查看规则原文'),source);
  let loading=false;
  detail.addEventListener('toggle',async()=>{
    if (!detail.open || loading || source.dataset.loaded) return;
    loading=true;
    source.textContent='正在读取规则…';
    try {
      const task=await api(urlWith('/api/task',{unit:result.id}));
      if (ctx.signal.aborted) return;
      if (result.artifact_version && task.version!==result.artifact_version) {
        const quotes=[...new Set((result.evidence ?? []).map(proof=>proof.rule_quote).filter(Boolean))];
        source.textContent=quotes.length ? quotes.join('\n\n') : '这次审单使用的规则原文暂不可读取。';
      } else source.textContent=task.rule;
      source.dataset.loaded='1';
    } catch (error) { if (!ctx.signal.aborted) source.textContent=error.message; }
    finally { loading=false; }
  });
  return detail;
}

function openSupplierForm(result, materials, ctx) {
  const form=element('form','','chat-card-form');
  const page=element('select');
  materials.forEach((material,index)=>page.append(new Option(ctx.proofPage(material),String(index))));
  const issue=element('select');
  for (const [value,label] of [
    ['conflict','两份材料的信息不一致'],
    ['missing','缺少材料或字段'],
    ['blurred','文字模糊看不清'],
    ['cropped','画面被裁切不完整'],
    ['mismatch','无法对应到具体商品'],
  ]) issue.append(new Option(label,value));
  const note=element('textarea');
  note.required=true;
  note.maxLength=500;
  note.rows=2;
  const language=element('select');
  language.append(new Option('中英双语','bilingual'),new Option('仅中文','zh'));
  const english=element('textarea');
  english.maxLength=1200;
  english.rows=2;
  const translation=element('details','','chat-card-details');
  translation.append(element('summary','填写英文说明'),field('英文说明',english));
  const syncLanguage=()=>{translation.hidden=language.value==='zh';};
  language.addEventListener('change',syncLanguage);
  syncLanguage();
  const feedback=status();
  const save=submit('建立补证单');
  const run=actionState(form,feedback,ctx.signal);
  const requestId=crypto.randomUUID();
  form.append(field('商品原页',page),field('补拍原因',issue),field('需要拍清的内容',note),field('供应商语言',language),translation,save,feedback);
  form.addEventListener('submit',event=>{
    event.preventDefault();
    void run('正在建立补证单…',async()=>{
      const material=materials[Number(page.value)];
      const noteText=note.value.trim();
      if (!noteText) throw new Error('请说明需要拍清的内容。');
      const bilingual=language.value==='bilingual';
      const note_en=bilingual ? (english.value.trim() || (await api(caseRoot+'/translate',{note:noteText})).note_en) : undefined;
      if (ctx.signal.aborted) return;
      const row=await api(caseRoot,{
        unit:result.id, artifact_version:result.artifact_version, material:material.material_id,
        page:material.page_index, issue:issue.value, note:noteText, language:language.value,
        ...(bilingual && {note_en, note_source:noteText}),
        request_id:requestId, conversation_id:ctx.session, turn_id:ctx.turn,
      });
      if (!ctx.signal.aborted) {
        ctx.addCase(row.id);
        form.remove();
      }
    });
  });
  return form;
}

function auditCard(result, ctx) {
  const root=element('section','','chat-tool-card');
  root.dataset.card='audit_result';
  const status=displayVerdict(result);
  const head=heading('审核结果',auditPresentation.get(status)?.title ?? (result.error ? '执行失败' : '审核结束'),status ?? 'error');
  root.append(head);
  const reference=[
    result.applicability && applicability[result.applicability],
    result.rule && result.version && ruleVersionLabel(result.rule,result.version),
  ].filter(Boolean).join(' · ');
  if (reference) root.append(element('p',reference,'chat-card-meta'));
  const proofs=result.evidence ?? [];
  if (auditPresentation.has(status)) {
    const comparison=element('div','','chat-audit-comparison');
    const show=(row,prediction)=> {
      const materials=row.materials ?? result.materials;
      const {grid,headline}=auditAlignment(row,prediction,prediction.evidence ?? [],materials?.length ? materialCaptions(materials) : ctx.proofPage);
      comparison.replaceChildren(headline,grid);
    };
    show({}, {...result,rule_id:result.rule,rule_version:result.version});
    root.append(comparison);
    if (result.run_id) void api('/api/runs/'+encodeURIComponent(result.run_id)).then(row=>{
      if (!ctx.signal.aborted && row.prediction?.execution_status==='completed') show(row,row.prediction);
    }).catch(()=>{});
  } else if (result.reason) root.append(element('p',readableRuleReferences(result.reason,{verdicts:true})));
  if (result.rule && result.version && result.artifact_version) root.append(auditMeta({rule_id:result.rule,rule_version:result.version,
    artifact_version:result.artifact_version,applicability:result.applicability},result.artifact_sha256));
  if (result.verified_items?.length) root.append(element('p',readableRuleReferences(result.verified_items.join(' · '),{verdicts:true}),'chat-card-meta'));
  if (result.id) root.append(ruleExcerpt(result,ctx));
  if (result.run_id) {
    const record=element('details','','chat-card-details');
    record.append(element('summary','审核记录编号'),element('code',result.run_id));
    root.append(record);
  }
  if (proofs.length) root.append(auditEvidence(proofs,{url:item=>proofSource(result.id,item,result.run_id),caption:ctx.proofPage,
    tone:status,onExpand:figure=>ctx.showAuditEvidence(figure)}));
  if (!ctx.isOperator && result.run_id && verdicts[result.label]) root.append(auditFeedback(result.run_id,{...result,evidence:proofs}));
  const actions=element('div','','actions');
  if (!ctx.isOperator && result.run_id) {
    const proof = button('在右侧查看取证对比',()=>window.dispatchEvent(new CustomEvent('o2:agent-result',{detail:{runId:result.run_id}})));
    proof.dataset.revealAgent = '';
    actions.append(proof);
  }
  if (result.id) actions.append(button('重新审单',()=>ctx.prefill('请重新审单，商品引用为 '+result.id+'。')));
  const materials=result.materials?.length ? result.materials : proofs;
  if (result.id && result.artifact_version && result.label!=='pass' && materials.length) {
    const open=button('发起补拍',()=>{
      open.remove();
      root.append(openSupplierForm(result,materials,ctx));
      root.querySelector('.chat-card-form select')?.focus();
    });
    actions.append(open);
  }
  root.append(actions);
  return root;
}

function supplierCard(id,ctx) {
  const root=element('section','','chat-tool-card');
  root.dataset.card='supplier_case';
  const feedback=status();
  const run=actionState(root,feedback,ctx.signal);
  root.append(heading('供应商补证'),feedback);
  const rootPath=ctx.isOperator ? '/api/supplier-cases' : caseRoot;
  const path=rootPath+'/'+id;
  let rechecked, timer, rendered;
  ctx.signal.addEventListener('abort',()=>clearTimeout(timer),{once:true});
  function poll(rechecking) {
    clearTimeout(timer);
    if (!rechecking || ctx.signal.aborted) return;
    timer=setTimeout(()=>{
      void refresh(true).catch(error=>{
        if (ctx.signal.aborted) return;
        feedback.textContent=error.message;
        poll(true);
      });
    },1800);
  }
  async function refresh(fromPoll = false) {
    if (ctx.signal.aborted) return;
    const row=await api(path);
    if (ctx.signal.aborted) return;
    if (row.recheck_run_id && row.state==='review' && !row.rechecking && rechecked?.run_id!==row.recheck_run_id) {
      const record=await api('/api/runs/'+encodeURIComponent(row.recheck_run_id)).catch(()=>null);
      if (ctx.signal.aborted) return;
      if (record?.prediction) rechecked=asResult({...record.prediction,run_id:record.run_id,materials:record.materials});
    }
    if (fromPoll && JSON.stringify(row)===rendered && (!row.recheck_run_id || rechecked?.run_id===row.recheck_run_id)) { poll(row.rechecking); return; }
    if (fromPoll) feedback.textContent='';
    render(row);
  }
  function render(row) {
    if (ctx.signal.aborted) return;
    rendered=JSON.stringify(row);
    poll(row.rechecking);
    const noteDraft=root.querySelector('.chat-card-form textarea')?.value;
    const pageDraft=root.querySelector('.chat-card-form input[type=number]')?.value;
    const brief=row.brief;
    const metaText=[row.employee && '员工：'+row.employee, ruleVersionLabel(brief.rule,brief.version), '原页第 '+brief.page+' 页'].filter(Boolean).join(' · ');
    const body=[heading('供应商补证',supplierStates[row.state]),
      element('p',metaText,'chat-card-meta'),
      element('p',brief.note),
      feedback];
    const actions=element('div','','actions');
    actions.append(button(brief.language==='bilingual'?'复制中英补件函':'复制补件函',()=>void run('正在复制…',async()=>{
      await navigator.clipboard.writeText([brief.letter,row.review_note && '请补充：'+row.review_note,
        row.review_note_en && 'Please also provide: '+row.review_note_en].filter(Boolean).join('\n\n'));
      if (!ctx.signal.aborted) actions.querySelector('button').textContent='已复制';
    })),link(ctx.isOperator ? '在补正管理打开' : '在补证中心打开','#supplier?id='+encodeURIComponent(id)));
    const change=(operation,params={})=>urlWith(path+'/'+operation,{revision:row.revision,...params});
    const target='补拍单 '+id+' · '+brief.rule+'@'+brief.version;
    if (!ctx.isOperator && row.state==='to_send') actions.append(button('标记已发出',event=>confirmAction(event.currentTarget,{
      target,current:supplierStates[row.state],after:'待回件',risk:'生成中英补拍函，供你发给供应商。',
    },()=>void run('正在更新…',async()=>{render(await api(change('sent'),{}));})),'chat-action chat-save'));
    if (['to_send','waiting','review'].includes(row.state) && !row.rechecking) {
      actions.append(button('取消补拍',event=>{
        const work=()=>void run('正在取消…',async()=>{ render(await api(change('cancel'),{})); });
        if (!ctx.isOperator) confirmAction(event.currentTarget,{target,current:supplierStates[row.state],
          after:'已取消，不再跟进回件',risk:'已收到的材料会保留。'},work);
        else if (window.confirm('取消这次补拍？已收到的材料会保留。')) work();
      }));
    }
    body.push(actions);
    if (!ctx.isOperator && (row.state==='waiting' || row.state==='to_send')) {
      const intake=element('div','','chat-card-drop');
      const input=element('input');
      input.type='file';
      input.accept='image/*,.pdf,.docx,.xlsx,.txt';
      input.setAttribute('aria-label','选择供应商回件');
      const upload=file=>void run('正在登记回件…',async()=>{
        if (file.size>8*1024*1024) throw new Error('单个文件不能超过 8 MB。');
        const receiptPath=apiPath(change('receipt',{name:file.name}));
        const upload=()=>fetch(receiptPath,{method:'POST',body:file,
          signal:AbortSignal.any([ctx.signal,AbortSignal.timeout(45000)])});
        let response=await upload();
        if (response.status===401 && !ctx.signal.aborted && await refreshSession() && !ctx.signal.aborted)
          response=await upload();
        const data=await response.json();
        if (!response.ok) throw new Error(data.message);
        if (!ctx.signal.aborted) render(data);
      });
      input.addEventListener('change',()=>{if(input.files[0]) upload(input.files[0]);});
      intake.addEventListener('dragover',event=>{event.preventDefault();intake.dataset.drag='true';});
      intake.addEventListener('dragleave',()=>delete intake.dataset.drag);
      intake.addEventListener('drop',event=>{
        event.preventDefault();
        delete intake.dataset.drag;
        if(event.dataTransfer.files[0]) upload(event.dataTransfer.files[0]);
      });
      intake.append(element('p','拖入回件，或选择文件'),input);
      body.push(intake);
    }
    if (row.receipt) {
      const receipt=row.receipt;
      const previewUrl=ctx.isOperator ? apiPath('/api/supplier-cases/'+encodeURIComponent(id)+'/receipt') : undefined;
      const previewable=/^image\/(?:png|jpeg|webp|bmp)$/.test(receipt.media_type) || receipt.media_type==='application/pdf';
      const file=previewable
        ? button('预览回件',()=>ctx.showFile(previewUrl ? {...receipt,previewUrl} : receipt))
        : link('下载回件',previewUrl ?? mediaLink(receipt.id));
      body.push(element('p',receipt.name,'chat-card-meta'),file);
    }
    if (row.state==='review' && row.receipt) {
      const form=element('form','','chat-card-form');
      const note=element('textarea');
      note.required=true;
      note.maxLength=500;
      note.rows=2;
      if (noteDraft!==undefined) note.value=noteDraft;
      const controls=element('div','','actions');
      const accept=submit('确认结单');
      const reject=submit('要求重补');
      const visual=/^(image\/|application\/pdf$)/.test(row.receipt.media_type);
      const eligible=!visual || Boolean(
        rechecked && rechecked.run_id===row.recheck_run_id &&
        ['pass','reject'].includes(rechecked.label) && rechecked.applicability==='applicable' &&
        rechecked.evidence?.some(item=>item.material_id===row.receipt.id)
      );
      if (visual) {
        let page;
        if (row.receipt.media_type==='application/pdf') {
          page=element('input');
          page.type='number';
          page.min='1';
          if (row.receipt.pages) page.max=String(row.receipt.pages);
          page.value=pageDraft ?? String(row.recheck_page ?? 1);
          form.append(field('回件页码',page));
        }
        const recheck=button(row.rechecking?'正在用回件重审':'用回件重审',()=>void run('正在提交回件重审…',async()=>{
          const next=await api(change('recheck',{background:'1'}),page ? {page:Number(page.value)} : {});
          if (!ctx.signal.aborted) render(next);
        }));
        recheck.disabled=Boolean(row.rechecking);
        controls.append(recheck);
        accept.disabled=!eligible || Boolean(row.rechecking);
      }
      controls.append(accept,reject);
      form.append(field('复核意见',note),controls);
      form.addEventListener('submit',event=>{
        event.preventDefault();
        const text=note.value.trim();
        const accepted=event.submitter===accept;
        const work=()=>void run(accepted?'正在结单…':'正在提交重补要求…',async()=>{
          if(!text) throw new Error('请填写复核意见。');
          const args={accept:accepted,note:text,...(accepted && visual && row.recheck_run_id ? {run_id:row.recheck_run_id} : {})};
          if (!accepted && brief.language==='bilingual') {
            const translated=await api(rootPath+'/translate',{note:text});
            args.note_en=translated.note_en;
            args.note_source=text;
          }
          if (!ctx.signal.aborted) render(await api(change('review'),args));
        });
        if (ctx.isOperator || !text) { work(); return; }
        confirmAction(event.submitter ?? accept,{target,current:supplierStates[row.state],
          after:(accepted ? '结单' : '退回并等待重补')+' · '+text,
          risk:accepted ? '通过核验的回件将作为后续审核材料。' : '请将新的复核意见交给供应商。'},work);
      });
      if (row.recheck_error) body.push(element('p',row.recheck_error,'chat-card-status'));
      body.push(form);
    }
    if (row.review_note) body.push(element('p',row.review_note));
    if (rechecked && row.recheck_run_id===rechecked.run_id) {
      const outcome=element('details','','chat-card-details');
      outcome.open=row.state==='review';
      outcome.append(element('summary','回件重审结果'),auditCard(rechecked,ctx));
      body.push(outcome);
    }
    else if (row.recheck_run_id) body.push(button('查看回件审单结果',()=>void run('正在读取审单结果…',async()=>{
      const record=await api('/api/runs/'+encodeURIComponent(row.recheck_run_id));
      if (!ctx.signal.aborted) { rechecked=asResult({...record.prediction,run_id:record.run_id,materials:record.materials});render(row); }
    })));
    if (!ctx.signal.aborted) root.replaceChildren(...body);
  }
  void run('正在读取补证单…',async()=>{await refresh();});
  return root;
}

function asResult(result) {
  const materials=result.materials ?? [];
  const evidence=(result.evidence ?? []).map(proof=>{
    const source=materials.find(material=>material.material_id===proof.material_id && material.page_index===proof.page_index);
    return {...proof,role:proof.role ?? source?.role,name:proof.name ?? source?.name};
  });
  return {id:result.audit_unit_id,run_id:result.run_id,rule:result.rule_id,version:result.rule_version,
    artifact_version:result.artifact_version,reason:result.reason,label:result.label,
    applicability:result.applicability,error:result.error_code,materials,evidence};
}

export function batchProgress(items) {
  const counts={total:items.length,completed:0,failed:0,cancelled:0};
  for (const item of items) {
    if(item.state==='completed') counts.completed++;
    if(item.state==='error') counts.failed++;
    if(item.state==='cancelled') counts.cancelled++;
  }
  return {...counts,done:counts.completed+counts.failed+counts.cancelled};
}

function batchCard(id,ctx) {
  const root=element('section','','chat-tool-card');
  root.dataset.card='audit_batch';
  const feedback=status();
  const run=actionState(root,feedback,ctx.signal);
  root.append(heading('批量审单'),feedback);
  let timer, token=0, rendered='';
  const expandedSteps=new Set();
  let expandedItems;
  let current=id;
  ctx.signal.addEventListener('abort',()=>clearTimeout(timer),{once:true});
  async function refresh() {
    const request=++token;
    clearTimeout(timer);
    try {
      const batch=await api(batchRoot+current);
      if (ctx.signal.aborted || request!==token) return;
      const counts=batchProgress(batch.items);
      const key=JSON.stringify(batch);
      if (key!==rendered) {
        rendered=key;
        const progress=element('progress');
        progress.max=counts.total;
        progress.value=counts.done;
        progress.setAttribute('aria-label','批量审单进度');
        const meta=element('p',counts.total+' 件 · 完成 '+counts.completed+' · 失败 '+counts.failed+' · 已取消 '+counts.cancelled,'chat-card-meta');
        const items=element('details','','chat-card-details');
        items.open=expandedItems ?? counts.total<=4;
        items.addEventListener('toggle',()=>{expandedItems=items.open;});
        const list=element('ul','','chat-card-items chat-card-batch-items');
        for (const row of batch.items) {
          const entry=element('li');
          entry.append(element('span',row.product_name || row.sku || row.audit_unit_id),
            element('span',verdicts[row.prediction?.label] ?? batchStates[row.state]));
          if (row.progress?.length) {
            const steps=element('details','','chat-card-details');
            steps.open=expandedSteps.has(row.run_id);
            steps.addEventListener('toggle',()=>{if (steps.open) expandedSteps.add(row.run_id); else expandedSteps.delete(row.run_id);});
            const history=element('ol');
            for (const step of row.progress) history.append(element('li',step.text));
            steps.append(element('summary',row.state==='running' ? row.progress.at(-1).text : '核验步骤'),history);
            entry.append(steps);
          }
          list.append(entry);
        }
        items.append(element('summary','查看 '+counts.total+' 件商品'),list);
        const actions=element('div','','actions');
        const target='批次 '+current;
        if (counts.done<counts.total) actions.append(button('取消批次',event=>confirmAction(event.currentTarget,{
          target,current:counts.done+' / '+counts.total+' 件已处理',after:'取消未完成项，保留已有结果',
        },()=>void mutate('cancel'))));
        if (counts.done===counts.total && counts.failed+counts.cancelled) actions.append(button('重试未完成项',event=>confirmAction(event.currentTarget,{
          target,current:(counts.failed+counts.cancelled)+' 件失败或取消',after:'建立新批次，重试未完成项',risk:'将再次调用模型。',
        },()=>void mutate('retry'))));
        if (batch.items.some(row=>row.prediction)) actions.append(link('导出结果',apiPath(batchRoot+current+'/export')));
        root.replaceChildren(heading('批量审单',counts.done===counts.total?'本批已结束':'处理中'),meta,progress,items,actions,feedback);
      }
      feedback.textContent='';
      if (counts.done<counts.total) timer=setTimeout(()=>void refresh(),1300);
    } catch (error) {
      if (ctx.signal.aborted || request!==token) return;
      feedback.replaceChildren(error.message,' ',button('重新读取',()=>void refresh()));
    }
  }
  function mutate(action) {
    clearTimeout(timer);
    token++;
    return run(action==='cancel'?'正在取消…':'正在重试…',async()=>{
      const batch=await api(batchRoot+current+'/'+action,{});
      if (!ctx.signal.aborted) {
        current=batch.id;
        rendered='';
        await refresh();
      }
    });
  }
  feedback.textContent='正在读取批次…';
  void refresh();
  return root;
}

function manualReviewCard(item) {
  const names={pass:'人工终审通过',reject:'人工终审驳回',ambiguous:'人工标记待确认',return_for_supplement:'退回补正'};
  const tones={pass:'pass',reject:'reject',ambiguous:'ambiguous',return_for_supplement:'ambiguous'};
  const root=element('section','','chat-tool-card');
  root.dataset.card='manual_review';
  root.append(heading('运营人工终审',names[item.decision] || item.decision,tones[item.decision]));
  if (item.note) root.append(element('p',item.note));
  const actions=element('div','','actions');
  if (item.run_id) actions.append(link('在审单台账查看','#history?run='+encodeURIComponent(item.run_id)));
  if (item.supplier_case_id) actions.append(link('查看关联补证单','#supplier?id='+encodeURIComponent(item.supplier_case_id)));
  root.append(actions);
  return root;
}

function ruleCorrectionCard(item) {
  const root=element('section','','chat-tool-card');
  root.dataset.card='rule_correction';
  root.append(heading('规则纠偏候选',item.candidate || '已生成','pass'));
  if (item.description) root.append(element('p',item.description));
  const actions=element('div','','actions');
  actions.append(link('前往版本发布验证',item.candidate ? '#releases?candidate='+encodeURIComponent(item.candidate) : '#releases'));
  if (item.run_id) actions.append(link('查看来源审单','#history?run='+encodeURIComponent(item.run_id)));
  root.append(actions);
  return root;
}

function employeeCard(kind, title, badge) {
  const root = element('section','','chat-card');
  root.dataset.card = kind;
  root.append(heading(title,badge));
  return root;
}

function workbenchSummaryCard(data,ctx) {
  const root = employeeCard('workbench_summary','今日待办与补拍进度');
  const metrics = element('dl','','chat-approval-preview');
  for (const [label,value] of [
    ['待发出',data.counts?.to_send],['待回件',data.counts?.waiting],['待复核',data.counts?.review],
    ['今日已审商品',data.today?.products],['通过',data.today?.pass],['驳回',data.today?.reject],['待确认',data.today?.ambiguous],
  ]) metrics.append(element('dt',label),element('dd',String(value ?? 0)));
  root.append(metrics);
  const items = element('ul','','chat-card-items chat-employee-todos');
  for (const item of data.supplier ?? []) {
    const row=element('li');
    row.append(element('span',supplierStates[item.state]+' · '+item.rule_id+'@'+item.rule_version),
      button('查看这条补拍单',()=>ctx.prefill('请查看补拍单 '+item.id+' 的当前进度。')));
    items.append(row);
  }
  for (const item of data.failed ?? []) {
    const row=element('li');
    row.append(element('span','失败审单 · '+(item.product_name || item.audit_unit_id)),
      button('重试这条失败审单',()=>ctx.prefill('请重试失败审单 '+item.run_id+'。')));
    items.append(row);
  }
  for (const item of data.reviews ?? []) {
    const row=element('li');
    const outcome=item.decision==='return_for_supplement' ? '退回补正' : verdicts[item.decision] ?? '已处理';
    const action=item.supplier_case_id
      ? button('查看这条补拍单',()=>ctx.prefill('请查看补拍单 '+item.supplier_case_id+'。'))
      : button('查看这条终审记录',()=>ctx.prefill('请查看审单记录 '+item.run_id+' 的运营人工终审。'));
    row.append(element('span','人工终审 · '+outcome+' · '+item.rule_id+(item.note ? ' · '+item.note : '')),action);
    items.append(row);
  }
  root.append(items.childElementCount ? items : element('p','当前无需跟进。'));
  root.append(button('重新查询',()=>ctx.prefill('请重新查询我的今日待办与补拍进度。')));
  return root;
}

const feedbackStates = {pending:'待运营处理',accepted:'已采纳',resolved:'已处理',ignored:'已忽略'};
function ruleFeedbackCard(data,ctx) {
  const entries = data.entries ?? [];
  const root = employeeCard('rule_feedback','我的规则反馈',String(data.total ?? entries.length)+' 条');
  const list = element('ul','','chat-card-items chat-feedback-items');
  const statuses = new Map();
  const paint = (entry, view) => {
    view.badge.textContent = feedbackStates[entry.status] ?? '状态待同步';
    view.reply.textContent = entry.resolution ? '运营回复 · '+entry.resolution : '';
    view.reply.hidden = !entry.resolution;
  };
  for (const entry of entries) {
    if (!entry?.id) continue;
    const row=element('li');
    const badge=element('span','','chat-card-state');
    const reply=element('p');
    statuses.set(entry.id,{badge,reply});
    paint(entry,{badge,reply});
    row.append(heading(entry.rule_id+'@'+entry.rule_version),badge,element('p',entry.note),reply,
      button('补充反馈',()=>ctx.prefill('请对 '+entry.rule_id+'@'+entry.rule_version+' 追加一条规则反馈：')));
    list.append(row);
  }
  root.append(list.childElementCount ? list : element('p','暂无匹配的规则反馈。'));
  const notice=status();
  const refresh=async()=>{
    const query=new URLSearchParams();
    for (const id of statuses.keys()) query.append('ids',id);
    if (!query.size || ctx.signal.aborted) return;
    try {
      const rows=await api('/api/rule-feedback?'+query);
      if (ctx.signal.aborted) return;
      for (const row of rows) paint(row,statuses.get(row.id));
      notice.textContent='';
    } catch (error) { if (!ctx.signal.aborted) notice.textContent=error.message; }
  };
  const controls=element('div','','actions');
  if (statuses.size) controls.append(button('刷新进度',()=>void refresh()));
  controls.append(button('在会话里查反馈',()=>ctx.prefill('请查询我的规则反馈与运营回复。')));
  root.append(controls,notice);
  void refresh();
  return root;
}

function catalogImportCard(data,ctx) {
  const root=employeeCard('catalog_import','商品清单导入',data.total+' 件');
  const items=element('ul','','chat-card-items');
  const ready=new Set();
  for (const item of data.items ?? []) {
    if (item.audit_ref) ready.add(item.audit_ref);
    const row=element('li');
    row.append(element('span',item.product_name || item.sku || item.audit_unit_id),
      element('span',item.audit_ref ? '可审单' : '待补材料'));
    items.append(row);
  }
  const details=element('details','','chat-card-details');
  details.open=data.total<=8;
  details.append(element('summary','查看 '+data.total+' 件商品'),items);
  root.append(details);
  const refs=[...ready];
  if (refs.length) {
    const actions=element('div','','actions');
    for (let start=0;start<refs.length;start+=50) {
      const group=refs.slice(start,start+50);
      actions.append(button(refs.length>50 ? '批量审单第 '+(start/50+1)+' 组 · '+group.length+' 件' : '在会话中发起批量审单',
        ()=>ctx.prefill('请对以下 '+group.length+' 个审核单元发起批量审单：'+group.join('、')+'。')));
    }
    root.append(actions);
    if (data.total>refs.length) root.append(element('p','仅包含材料已就绪的审核单元。'));
  }
  return root;
}

export function conversationCard(step,ctx) {
  if (step.kind==='audit_result') {
    try { return auditCard(JSON.parse(step.detail),ctx); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  if (step.kind==='manual_review') {
    try { return manualReviewCard(JSON.parse(step.detail)); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  if (step.kind==='rule_correction') {
    try { return ruleCorrectionCard(JSON.parse(step.detail)); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  if (['workbench_summary','rule_feedback','catalog_import'].includes(step.kind)) {
    let data;
    try { data=JSON.parse(step.detail); }
    catch (error) { if (error instanceof SyntaxError) return; throw error; }
    if (step.kind==='workbench_summary') return workbenchSummaryCard(data,ctx);
    if (step.kind==='rule_feedback') return ruleFeedbackCard(data,ctx);
    return catalogImportCard(data,ctx);
  }
  if (!uuid.test(step.detail)) return;
  if (step.kind==='supplier_case') return supplierCard(step.detail,ctx);
  if (step.kind==='audit_batch') return batchCard(step.detail,ctx);
}
