import { api, apiPath, element, errorView, stateView } from './states.js';

export const capabilities = {
  applicability: '适用条件', text_exact: '原文与顺序', model_norm: '型号归一化', date_calendar: '公历日期',
  identifier_format: '编号与格式', unit_math: '数值与单位', visual_matrix: '图形与跨页', carrier_threshold: '标签载体',
};
export const entryNames = { audit:'单件审单', batch:'批量审单', chat_audit:'会话审单', chat:'Agent 会话',
  supplier:'供应商重审', build:'规则构建', release:'发布验证', annotation:'标注提取' };
export const percent = value => typeof value === 'number' && Number.isFinite(value) ? (value * 100).toFixed(2) + '%' : '—';

export function definitionList(rows) {
  const list = element('dl', '', 'inspection-facts');
  for (const [label, value] of rows) {
    const row=element('div');
    row.append(element('dt',label),element('dd',value == null || value === '' ? '—' : String(value)));
    list.append(row);
  }
  return list;
}

function textList(title, values) {
  if (!values?.length) return null;
  const section=element('section','','inspection-group');
  const list=element('ul');
  for (const value of [...new Set(values)]) list.append(element('li',value));
  section.append(element('h3',title),list);
  return section;
}

export function ruleExecution(rule, execution, button, operator) {
  if (!execution) return null;
  const { plan, sop, models, measured, dependencies }=execution;
  const surface=element('div','','rule-execution');
  const details=element('details','','inspection-disclosure');
  details.append(element('summary','查看分步核对'));
  const eligibility=plan?.applicability?.map(({field,operator,expected,quote})=>
    field + (operator === 'integerAbove' ? ' > ' : ' = ') + String(expected) + ' · ' + quote) ?? [];
  const stages={applicability:'适用条件', priority_conflicts:'材料冲突优先', confirmed_violation:'明确违规',
    decision_relevant_unknown:'关键证据未知', all_requirements_met:'全部要求满足'};
  for (const group of [
    textList('适用条件',eligibility),
    textList('归一化规则',sop?.normalization ?? plan?.normalization?.map(code=>capabilities[code] ?? code)),
    textList('判定优先级',sop?.decision_order?.map(code=>stages[code] ?? code) ?? plan?.priorities),
    textList('核对要点',[...sop?.facts_to_check ?? [],...execution.guidance ?? [],...plan?.observation?.fields?.map(item=>item.description) ?? []]),
    textList('逐条原文',plan?.source_quotes ?? sop?.source_quotes),
    textList('语义澄清',plan?.clarifications?.map(row=>row.quote)),
  ]) if (group) details.append(group);
  if (details.childElementCount === 1) details.append(element('p','这版规则暂无分步核验条目','muted'));
  const policy=element('details','','inspection-disclosure');
  policy.append(element('summary','构建依赖与评估'));
  policy.append(definitionList([
    ['视觉模型',models?.vision],['OCR 模型',models?.ocr],['OCR 识别方式',models?.ocrTask],
    ['该产物准确率',measured?.accuracy ? percent(Number(measured.accuracy)) : null],
    ['该产物机审率',measured?.machine_review_rate ? percent(Number(measured.machine_review_rate)) : null],
  ]));
  if (dependencies?.length) {
    const list=element('ul','','inspection-dependencies');
    for (const dependency of dependencies) {
      const item=element('li'), hash=element('code',dependency.sha256.slice(0,12));
      hash.title=dependency.sha256;
      const label=element('span',(capabilities[dependency.capability] ?? dependency.capability)+(dependency.version?' · '+dependency.version:''));
      if (dependency.requires?.length) label.append(element('small','依赖 '+dependency.requires.map(code=>capabilities[code]??code).join('、'),'muted'));
      item.append(label,hash);
      list.append(item);
    }
    policy.append(list);
  }
  if (operator) {
    const result=element('div');
    policy.append(button('查看规则影响',async event=>{
      const control=event.currentTarget;
      control.disabled=true;
      stateView(result,'loading',{compact:true});
      try {
        const report=await api('/api/workflow/impact?'+new URLSearchParams({rule:rule.rule_id}));
        const row=report.rows.find(item=>item.affected);
        if (!row) stateView(result,'empty',{title:'这条规则尚未导入构建任务',compact:true});
        else result.replaceChildren(definitionList([['重建范围',row.rule_id+' · '+row.title],
          ['引用能力',row.dependencies.map(code=>capabilities[code]??code).join('、')],
          ['保留已有产物的规则',report.rows.filter(item=>!item.affected && item.sha256).length]]));
      } catch (error) { errorView(result,error,{compact:true}); }
      finally {control.disabled=false;}
    }),result);
  }
  surface.setAttribute('data-optional-detail','');
  surface.append(details,policy);
  return surface;
}

export function imageEvidence(url, item, caption = '') {
  const figure=element('figure','','inspection-image');
  const heading=element('figcaption',caption || '第 '+item.page_index+' 页');
  const stage=element('div','','inspection-image-stage');
  const img=element('img');
  img.alt='源材料第 '+item.page_index+' 页';
  const failed=element('p','原页读取失败，请检查评估材料。','muted');
  failed.hidden=true;
  const boxes=Array.isArray(item.bbox?.[0]) ? item.bbox : [item.bbox];
  const markers=[];
  for (const box of boxes) {
    if (!Array.isArray(box) || box.length!==4 || !box.every(n=>typeof n==='number' && n>=0 && n<=1) || box[2]<=box[0] || box[3]<=box[1]) continue;
    const marker=element('span','','evidence-box');
    const [x,y,x2,y2]=box;
    Object.assign(marker.style,{left:x*100+'%',top:y*100+'%',width:(x2-x)*100+'%',height:(y2-y)*100+'%'});
    marker.dataset.bbox=box.join(',');
    markers.push(marker);
  }
  img.addEventListener('load',()=>{stage.dataset.image='ready';});
  img.addEventListener('error',()=>{stage.hidden=true;failed.hidden=false;});
  stage.append(img,...markers);
  img.src=apiPath(url);
  figure.append(heading,stage,failed);
  return figure;
}

export function familyMetrics(rows, table, paired = false) {
  const surface=element('section','','section-body inspection-group');
  surface.append(element('h3','分规则族指标'));
  const target=element('div','','inspection-table family-table');
  const keys=['accuracy','correct_decisive_coverage','quality','machine_review_rate'];
  const heads=['规则族','商品数',...['A 准确率','U 正确覆盖','Q 结论质量','M 机审率']];
  table(target,heads,rows.map(row=>[row.group,row.candidate.all,...keys.map(key=>paired
    ? percent(row.baseline[key])+' 至 '+percent(row.candidate[key]) : percent(row.candidate[key]))]),{title:'暂无可评估的规则族'});
  target.querySelectorAll('tbody tr').forEach(row=>[...row.cells].forEach((cell,index)=>{cell.dataset.label=heads[index];}));
  surface.append(target);
  return surface;
}

export function inspectWorkflow({button, table, drawer, notify, busy, refresh}) {
  const ledgerButton=document.getElementById('workflow-ledger');
  const impactButton=document.getElementById('workflow-impact');
  function exportRows(rows) {
    const keys=['rule_id','rule_version','build_status','artifact_version','artifact_sha256','trace_path','shared_capabilities',
      'build_seconds','manual_edit_count','accuracy','machine_review_rate'];
    const quote=value=>'"'+String(value??'').replaceAll('"','""')+'"';
    const body=[keys.join(','),...rows.map(row=>keys.map(key=>quote(row[key])).join(','))].join('\n')+'\n';
    const anchor=element('a');
    const url=URL.createObjectURL(new Blob(['\uFEFF',body],{type:'text/csv;charset=utf-8'}));
    anchor.href=url;anchor.download='o2-build-ledger.csv';anchor.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  ledgerButton.addEventListener('click',async()=>{
    const show=drawer('构建台账');
    try {
      const {built,measured}=await api('/api/workflow/ledger');
      const published=new Map(measured.map(row=>[row.rule_id+'@'+row.rule_version,row]));
      const bySha=new Map(measured.map(row=>[row.artifact_sha256,row]));
      for (const row of built) {
        const result=row.result;
        const measuredRow=bySha.get(result?.sha256);
        published.set(row.rule_id+'@'+row.version,{rule_id:row.rule_id,rule_version:row.version,
          build_status:row.state ?? 'not_built',artifact_version:result?.artifact_version,artifact_sha256:result?.sha256,
          shared_capabilities:result?.summary?.capabilities?.join('|'), build_seconds:result?.summary?.build_seconds,
          trace_path:row.id ? '#traces?trace='+row.id : '',accuracy:measuredRow?.accuracy,machine_review_rate:measuredRow?.machine_review_rate});
      }
      const rows=[...published.values()].sort((a,b)=>a.rule_id.localeCompare(b.rule_id));
      show(target=>{
        target.replaceChildren();
        if (rows.length) target.append(button('下载 CSV',()=>exportRows(rows),'button small'));
        const listing=element('div','','inspection-table');
        listing.id='build-ledger-rows';
        target.append(listing);
        clientPage(listing,rows,'ledger',visible=>table(listing,['规则','构建状态','依赖能力','耗时','产物摘要','准确率','机审率'],visible.map(row=>{
          const hash=element('code',row.artifact_sha256?.slice(0,12) ?? '—');hash.title=row.artifact_sha256??'';
          const states={built:'已就绪',completed:'已完成',not_built:'待构建',queued:'已排队',running:'构建中',error:'失败'};
          return [row.rule_id+' · '+row.rule_version,states[row.build_status] ?? row.build_status,
            row.shared_capabilities?.split('|').map(code=>capabilities[code]??code).join('、') ?? '—',
            row.build_seconds!=null && row.build_seconds!==''?Number(row.build_seconds).toFixed(3)+' s':'—',hash,
            row.accuracy ? percent(Number(row.accuracy)) : '—',row.machine_review_rate ? percent(Number(row.machine_review_rate)) : '—'];
        }),{title:'导入规则后可查看构建台账'}));
      });
    } catch(error){show(target=>errorView(target,error));}
  });
  impactButton.addEventListener('click',()=>{
    const show=drawer('构建变更影响');
    show(target=>{
      const select=element('select'), version=element('input'), data=element('div','','inspection-table');
      const selectField=element('label','共享能力');
      selectField.append(select);
      const versionField=element('label','新版本');
      version.placeholder='主版本.次版本.修订号';versionField.append(version);
      let current;
      let request=0;
      const submit=button('更新版本并重建受影响规则',async event=>{
        const control=event.currentTarget;
        busy(control,true);
        try{
          const changed=await api('/api/workflow/capability',{id:select.value,version:version.value.trim(),expected:current},'PATCH');
          notify('已提交 '+changed.queued+' 条构建任务');
          await load(); await refresh();
        } catch(error){notify(error.message,'error');}
        finally{busy(control,false);validate();}
      },'button primary');
      const validate=()=>{submit.disabled=!current || !/^\d+\.\d+\.\d+$/.test(version.value.trim()) || current===version.value.trim();};
      async function load(){
        const ticket=++request;
        stateView(data,'loading',{compact:true});
        try{
          const result=await api('/api/workflow/impact'+(select.value?'?'+new URLSearchParams({capability:select.value}):''));
          if(ticket!==request)return;
          const previous=select.value;
          if (!select.options.length) select.append(new Option('选择共享能力',''),...result.definitions.map(row=>new Option(capabilities[row.id]??row.id,row.id)));
          select.value=previous;
          const selected=result.definitions.find(row=>row.id===select.value);
          current=selected?.version;
          version.value=current??'';
          validate();
          if (!selected) {stateView(data,'empty',{title:'选择共享能力查看重建范围',compact:true});return;}
          const rows=[...result.rows].sort((a,b)=>Number(b.affected)-Number(a.affected));
          data.id='build-impact-rows';
          clientPage(data,rows,select.value,visible=>{ table(data,['规则','构建影响','当前产物摘要'],visible.map(row=>[row.rule_id+' · '+row.title,
            row.affected?'需要重建':row.sha256?'保留现有产物':'无需构建',
            row.sha256?element('code',row.sha256.slice(0,12)):'—']),{title:'请先导入规则'});
          const prerequisites=selected.requires.map(code=>capabilities[code]??code);
          data.prepend(element('p','当前版本 '+selected.version+' · '+rows.filter(row=>row.affected).length+' 条规则需要重建'+
            (prerequisites.length?' · 依赖 '+prerequisites.join('、'):''),'muted')); });
        }catch(error){if(ticket===request)errorView(data,error,{retry:load});}
      }
      select.addEventListener('change',load);version.addEventListener('input',validate);
      const toolbar=element('div','','inspection-toolbar');
      toolbar.append(selectField,versionField,submit);
      target.replaceChildren(toolbar,data);
      validate();void load();
    });
  });
}
import { clientPage } from './pagination.js';
