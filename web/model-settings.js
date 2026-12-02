import { api, element } from './states.js';
import { dismissDialog } from './motion.js';

const $ = (id) => document.getElementById(id);
const protocols = {
  openai_chat: ['OpenAI Chat Completions','/chat/completions'],
  openai_responses: ['OpenAI Responses','/responses'],
  anthropic_messages: ['Anthropic Messages','/messages'],
};
const textFields = ['name','note','website','key','url','nativeUrl','vision','visionLabel','rule','ruleLabel','ocr','ocrTask','protocol','authHeader'];
const mappingFields = ['vision','visionLabel','rule','ruleLabel','ocr','ocrTask'];
const defaults = template => ({
  presetId:template.id,kind:template.kind,name:template.name,note:template.category==='自定义' ? '' : template.note,
  website:template.website,url:template.url,nativeUrl:template.nativeUrl,fullUrl:template.fullUrl ?? false,
  protocol:template.protocol ?? 'openai_chat',authHeader:template.authHeader ?? 'bearer',
  ...Object.fromEntries(mappingFields.map(name=>[name,template[name] ?? ''])),
  models:structuredClone(template.models),
});

export function installModelSettings({ save, updateHealth }) {
  const dialog = $('model-profile-editor');
  const form = $('model-editor-form');
  const list = $('model-profile-cards');
  const ocrSelect = $('model-ocr-provider');
  const fixed = $('model-fixed');
  const grid = $('model-preset-grid');
  const search = $('model-preset-search');
  const sort = $('model-preset-sort');
  const editStatus = $('model-editor-status');
  const saveButton = $('model-save-profile');
  const field = name => form.elements.namedItem(name);
  let settings;
  let draft;
  let mode;
  let initial;
  let lastFocus;
  let saving = false;
  let editorEpoch = 0;
  let fetched = [];
  const checks = new Map();
  const testing = new Set();
  const requestState = new Map();
  const directory = () => settings?.presets ?? [];
  const templateFor = (profile) => directory().find(item=>item.id===(profile.presetId ?? profile.id));
  const rowFor = id => settings?.suppliers.profiles.find(item=>item.id===id);
  const testKey = profile => JSON.stringify([profile.url,profile.nativeUrl || '',profile.protocol ?? 'openai_chat',profile.authHeader ?? 'bearer',Boolean(profile.fullUrl),
    profile.vision,profile.rule,profile.headers ?? {},profile.extraBody ?? {}]);
  const button = (label,click,className='button small') => {
    const control=element('button',label,className);
    control.type='button';
    control.addEventListener('click',click);
    return control;
  };
  const status = (out,message='',tone='') => {
    out.textContent=message;
    out.hidden=!message;
    if (tone) out.dataset.tone=tone;
    else delete out.dataset.tone;
  };
  const diagnostic = result => result.ok ? '已连通 · '+result.latency_ms+' ms'
    : result.status && !result.message.includes('HTTP '+result.status) ? 'HTTP '+result.status+' · '+result.message : result.message;

  function badge(profile) {
    const icon=element('span',templateFor(profile)?.icon || profile.name.trim().slice(0,1) || '＋','model-badge');
    icon.setAttribute('aria-hidden','true');
    return icon;
  }

  function render(payload) {
    settings=payload;
    const {profiles,active,ocr,fixed:useSnapshot}=payload.suppliers;
    ocrSelect.replaceChildren(new Option('自动（百炼优先，失败回退视觉 OCR）','auto'),...profiles
      .filter(p=>p.configured && (p.kind==='dashscope' ? p.ocr : p.ocr || p.vision)).map(p=>new Option(p.name,p.id)));
    ocrSelect.value=ocr;
    fixed.checked=useSnapshot;
    $('add-model-profile').disabled=profiles.length>=50;
    list.replaceChildren(...[...profiles].sort((a,b)=>Number(b.id===active)-Number(a.id===active)).map(p=>profileCard(p,p.id===active)));
  }
  function profileCard(profile, active) {
    const card=element('article','','model-provider-card');
    card.dataset.active=String(active);
    const info=element('div','','model-provider-info');
    const title=element('div','','model-provider-title');
    title.append(element('h3',profile.name));
    if (active) title.append(element('span','当前生效','model-pill'));
    if (profile.note) title.append(element('span',profile.note,'model-pill quiet'));
    if (!profile.configured) title.append(element('span','未配置密钥','model-pill quiet'));
    const url=element('p',profile.url,'model-address');
    url.title=profile.url;
    const summary=element('p','视觉 '+(profile.visionLabel || profile.vision || '未配置')+' · 文本 '+(profile.ruleLabel || profile.rule || '未配置')+
      ' · '+protocols[profile.protocol ?? 'openai_chat'][0],'model-meta');
    const result=checks.get(profile.id);
    const resultLine=element('p','','model-status');
    resultLine.setAttribute('role','status');
    if (testing.has(profile.id)) status(resultLine,'正在测试连接…');
    else if (result?.key===testKey(profile)) status(resultLine,diagnostic(result.value),result.value.ok?'ok':'error');
    else status(resultLine);
    info.append(title,url,summary,resultLine);
    const actions=element('div','','model-card-actions');
    const enabled=button(active?'✓ 已启用':'▶ 启用',()=>void change(config=>{config.active=profile.id;},'已启用 '+profile.name),
      active?'button small model-enabled':'button small model-enable');
    enabled.disabled=active || !profile.configured;
    const test=button('测速',async(event)=>{
      const control=event.currentTarget;
      testing.add(profile.id);
      control.disabled=true;
      status(resultLine,'正在测试连接…');
      try {
        const value=await api('/api/settings/test',{service:'model',action:'probe',profile:profile.id});
        checks.set(profile.id,{value,key:testKey(profile)});
        if (settings?.suppliers.active===profile.id) void updateHealth();
      } catch (error) {
        checks.set(profile.id,{value:{ok:false,message:error.message},key:testKey(profile)});
      } finally {
        testing.delete(profile.id);
        const current=checks.get(profile.id);
        if (control.isConnected) {
          control.disabled=!profile.configured;
          status(resultLine,diagnostic(current.value),current.value.ok?'ok':'error');
        } else render(settings);
      }
    });
    test.title='测试连接和响应时间';
    test.setAttribute('aria-label','测速 · '+profile.name);
    test.disabled=!profile.configured || testing.has(profile.id);
    const edit=button('编辑',event=>openEditor('edit',profile,event.currentTarget));
    const copy=button('复制',event=>openEditor('copy',profile,event.currentTarget));
    copy.disabled=settings.suppliers.profiles.length>=50;
    const remove=button('删除',event=>{
      if (active) { status(resultLine,'请先启用其他供应商，再删除当前生效项。','error');return; }
      if (card.querySelector('.model-delete-confirm')) return;
      const trigger=event.currentTarget;
      const confirmation=element('div','','model-delete-confirm');
      const cancel=button('取消',()=>{confirmation.remove();trigger.focus();});
      const confirm=button('确认删除',async()=>{
        confirm.disabled=true;
        if (await change(config=>{
          config.profiles=config.profiles.filter(item=>item.id!==profile.id);
          if (config.ocr===profile.id) config.ocr='auto';
        },'已删除 '+profile.name)) checks.delete(profile.id);
        else confirm.disabled=false;
      },'button small danger');
      confirmation.append(element('span','删除「'+profile.name+'」及其接入配置？'),cancel,confirm);
      card.append(confirmation);
      cancel.focus();
    });
    actions.append(enabled,test,edit,copy,remove);
    card.append(badge(profile),info,actions);
    return card;
  }

  async function change(edit,message) {
    const out=$('model-settings-status');
    if (saving) return false;
    saving=true;
    const next=structuredClone(settings.suppliers);
    edit(next);
    status(out,'正在保存…');
    try { await save(next); status(out,message,'ok'); return true; }
    catch (error) { render(settings); status(out,error.message,'error'); return false; }
    finally { saving=false; }
  }

  $('add-model-profile').addEventListener('click',event=>openEditor('add',undefined,event.currentTarget));
  ocrSelect.addEventListener('change',()=>void change(config=>{config.ocr=ocrSelect.value;},'已更新 OCR 策略'));
  fixed.addEventListener('change',()=>void change(config=>{config.fixed=fixed.checked;},'已更新审单模型策略'));

  function clearFetched() {
    fetched=[];
    $('supplier-model-list').replaceChildren();
    $('model-fetched').hidden=true;
    $('model-fetched').open=false;
    $('model-fetched-search').value='';
    status($('model-test-status'));
    status($('model-fetch-status'));
  }
  function openEditor(action,profile,focus) {
    mode=action;
    lastFocus=focus;
    editorEpoch++;
    const custom=directory()[0];
    draft=action==='add' ? {...defaults(custom),id:'custom-'+crypto.randomUUID()} : structuredClone(profile);
    if (action==='copy') {
      draft.id='custom-'+crypto.randomUUID();
      draft.name=draft.name.slice(0,75)+' · 副本';
      delete draft.headers;
      delete draft.key;
      draft.configured=false;
    }
    if (draft.kind==='dashscope' && !draft.ocrTask) draft.ocrTask=settings.values.AUDIT_OCR_TASK;
    $('model-editor-title').textContent=action==='edit' ? '编辑供应商 · '+profile.name : action==='copy' ? '复制供应商' : '添加新供应商';
    saveButton.textContent=action==='edit' ? '保存配置' : '添加供应商';
    $('model-presets').open=action==='add';
    $('model-advanced').open=false;
    search.value='';
    sort.setAttribute('aria-pressed','false');
    sort.textContent='按名称排序';
    for (const id of ['model-chip-id','model-chip-label']) $(id).value='';
    $('model-chip-role').value='rule';
    status(editStatus);
    status($('model-preset-status'));
    clearFetched();
    paintDraft();
    initial=JSON.stringify(collect(false));
    dialog.showModal();
    dialog.scrollTop=0;
    (action==='add'?search:field('name')).focus();
  }

  function writeMapping(source) {
    for (const name of mappingFields) field(name).value=source[name] ?? '';
    draft.models=structuredClone(source.models);
    paintChips();
  }
  function applyPreset(template) {
    const next=defaults(template);
    draft={...next,id:draft.id,configured:false};
    editorEpoch++;
    clearFetched();
    paintDraft();
    status($('model-preset-status'),'已套用 '+template.name+'，请填写 API Key 后保存。','ok');
  }
  function paintDraft() {
    for (const name of textFields) field(name).value=draft[name] ?? '';
    field('fullUrl').checked=Boolean(draft.fullUrl);
    for (const name of ['headers','extraBody']) {
      field(name).value=draft[name] ? JSON.stringify(draft[name],null,2) : '';
      field(name).setCustomValidity('');
    }
    field('key').type='password';
    $('model-reveal-key').textContent='显示';
    $('model-reveal-key').setAttribute('aria-pressed','false');
    $('model-native-field').hidden=$('model-task-field').hidden=draft.kind!=='dashscope';
    paintPresets();
    paintChips();
    paintHints();
  }
  function paintPresets() {
    const query=search.value.trim().toLowerCase();
    const [custom,...others]=directory();
    const sorted=sort.getAttribute('aria-pressed')==='true' ? others.toSorted((a,b)=>a.name.localeCompare(b.name,'zh-CN')) : others;
    const matching=[custom,...sorted].filter(item=>[item.name,item.kind,item.url,item.website,item.note,item.category].join(' ').toLowerCase().includes(query));
    grid.replaceChildren(...matching.map(item=>{
      const tile=button('',()=>applyPreset(item),'model-preset');
      tile.dataset.custom=String(item.id==='custom');
      tile.setAttribute('aria-pressed',String(draft.presetId===item.id));
      const copy=element('span','','model-preset-copy');
      copy.append(element('strong',item.name),element('small',item.id==='custom'?'自建中转站':item.category));
      tile.append(badge(item),copy);
      return tile;
    }));
    if (!matching.length) grid.append(element('p','没有匹配的预设。','muted'));
    $('model-refill').disabled=!templateFor(draft) || draft.presetId==='custom';
  }
  search.addEventListener('input',paintPresets);
  sort.addEventListener('click',()=>{
    const alphabetic=sort.getAttribute('aria-pressed')==='true';
    sort.setAttribute('aria-pressed',String(!alphabetic));
    sort.textContent=alphabetic?'按名称排序':'恢复默认顺序';
    paintPresets();
  });
  $('model-refill').addEventListener('click',()=>{
    const template=templateFor(draft);
    if (template) writeMapping(defaults(template));
  });
  function paintHints() {
    const addressChanged=mode==='edit' && (field('url').value.trim().replace(/\/+$/,'')!==draft.url.replace(/\/+$/,'') ||
      field('nativeUrl').value.trim().replace(/\/+$/,'')!==(draft.nativeUrl ?? '').replace(/\/+$/,'') ||
      field('fullUrl').checked!==Boolean(draft.fullUrl) || field('protocol').value!==(draft.protocol ?? 'openai_chat') ||
      field('authHeader').value!==(draft.authHeader ?? 'bearer'));
    $('model-key-status').textContent=addressChanged?'接入地址或认证方式已变更，请填写密钥。':
      draft.configured?'已保存密钥，留空保持不变。':'填写该供应商的 API Key。';
    $('model-endpoint-hint').textContent=field('fullUrl').checked?'直接请求这个完整地址。':'请求时追加 '+protocols[field('protocol').value][1]+'。';
    const value=field('website').value.trim();
    const url=URL.canParse(value)?new URL(value):null;
    const link=$('model-website-link');
    link.hidden=!url || !['https:','http:'].includes(url.protocol) || Boolean(url.username || url.password);
    if (!link.hidden) link.href=url.href;
    else link.removeAttribute('href');
  }
  $('model-reveal-key').addEventListener('click',event=>{
    const key=field('key');
    const visible=key.type==='password';
    key.type=visible?'text':'password';
    event.currentTarget.textContent=visible?'隐藏':'显示';
    event.currentTarget.setAttribute('aria-pressed',String(visible));
  });

  function jsonObject(name) {
    const input=field(name);
    let value;
    try { value=JSON.parse(input.value.trim() || '{}'); }
    catch { input.setCustomValidity('JSON 语法有误，请检查引号和逗号。');return undefined; }
    if (!value || typeof value!=='object' || Array.isArray(value)) {
      input.setCustomValidity('请输入一个 JSON 对象。');return undefined;
    }
    if (name==='headers' && Object.values(value).some(value=>typeof value!=='string' || (value!=='••••••••' && /[^\x20-\x7e]/.test(value)))) {
      input.setCustomValidity('请求头值必须为单行文本。');return undefined;
    }
    input.setCustomValidity('');
    return value;
  }
  function collect(validate=true) {
    const headers=jsonObject('headers');
    const extraBody=jsonObject('extraBody');
    const data={id:draft.id,presetId:draft.presetId,kind:draft.kind,
      ...Object.fromEntries(textFields.map(name=>[name,field(name).value.trim()])),fullUrl:field('fullUrl').checked,
      models:structuredClone(draft.models),headers,extraBody};
    if (validate && (!headers || !extraBody || !form.reportValidity())) {
      if (!headers || !extraBody) {
        $('model-advanced').open=true;
        field(!headers?'headers':'extraBody').reportValidity();
      }
      return;
    }
    if (!validate) return {...data,headers:field('headers').value.trim(),extraBody:field('extraBody').value.trim()};
    return data;
  }
  form.addEventListener('input',event=>{
    const name=event.target.name;
    if (name==='headers' || name==='extraBody') {
      const valid=jsonObject(name);
      status(editStatus,valid?'':event.target.validationMessage,valid?'':'error');
    }
    if (['url','fullUrl','key','protocol','authHeader','headers'].includes(name)) clearFetched();
    else if (['vision','rule','extraBody'].includes(name)) status($('model-test-status'));
    if (name) paintHints();
  });
  field('protocol').addEventListener('change',()=>{
    field('authHeader').value=field('protocol').value==='anthropic_messages'?'x-api-key':'bearer';
    paintHints();
  });

  function paintChips() {
    const target=$('model-chips');
    target.replaceChildren(...draft.models.map((item,index)=>{
      const tag=element('span','','model-chip');
      const name=element('span',item.label || item.id);
      name.title=item.id;
      const role=button(item.role==='vision'?'视觉':'文本',()=>{
        item.role=item.role==='vision'?'rule':'vision';
        paintChips();
        target.children[index]?.querySelector('button').focus();
      },'model-chip-role');
      role.setAttribute('aria-label','切换 '+item.id+' 的能力（当前'+role.textContent+'）');
      const remove=button('×',()=>{
        draft.models.splice(index,1);
        paintChips();
        (target.children[index]?.querySelector('button') ?? $('model-chip-id')).focus();
      },'model-chip-remove');
      remove.setAttribute('aria-label','移除模型 '+item.id);
      tag.append(name,role,remove);
      return tag;
    }));
    if (!target.childElementCount) target.append(element('span','默认视觉与规则模型会自动列入聊天框。','muted'));
    paintFetched();
  }
  function addChip(id,label,role) {
    const existing=draft.models.find(item=>item.id===id);
    if (existing) { existing.role=role; existing.label=label || undefined; }
    else if (draft.models.length<500) draft.models.push({id,role,...(label && {label})});
    else {status($('model-fetch-status'),'最多保存 500 个常用模型。','error');return;}
    paintChips();
  }
  $('model-add-chip').addEventListener('click',()=>{
    const input=$('model-chip-id');
    const id=input.value.trim();
    if (!id) {input.focus();return;}
    addChip(id,$('model-chip-label').value.trim(),$('model-chip-role').value);
    input.value='';
    $('model-chip-label').value='';
    input.focus();
  });
  function paintFetched() {
    const target=$('model-fetched-list');
    const query=$('model-fetched-search').value.trim().toLowerCase();
    target.replaceChildren(...fetched.filter(id=>id.toLowerCase().includes(query)).map(id=>{
      const label=element('label','','model-fetched-option');
      const tick=element('input');
      tick.type='checkbox';
      tick.checked=draft.models.some(item=>item.id===id);
      tick.addEventListener('change',()=>{
        if (tick.checked) addChip(id,'',$('model-chip-role').value);
        else {
          draft.models=draft.models.filter(item=>item.id!==id);
          paintChips();
        }
        [...target.querySelectorAll('label')].find(row=>row.textContent===id)?.querySelector('input').focus();
      });
      label.append(tick,element('span',id));
      return label;
    }));
    if (fetched.length && !target.childElementCount) target.append(element('p','没有匹配的模型。','muted'));
  }
  $('model-fetched-search').addEventListener('input',paintFetched);

  async function probeEditor(action,control) {
    const profile=collect();
    if (!profile) return;
    const epoch=editorEpoch;
    const out=$(action==='list'?'model-fetch-status':'model-test-status');
    const sent=JSON.stringify(profile);
    const request=Symbol();
    requestState.set(action,request);
    control.disabled=true;
    status(out,action==='list'?'正在拉取模型列表…':'正在发送测试消息…');
    const current=()=>editorEpoch===epoch && dialog.open && requestState.get(action)===request;
    try {
      const result=await api('/api/settings/test',{service:'model',action,profile});
      if (!current()) return;
      const live=collect();
      if (JSON.stringify(live)!==sent) return;
      if (action==='list' && result.ok) {
        fetched=result.models;
        $('supplier-model-list').replaceChildren(...fetched.map(id=>new Option(id,id)));
        $('model-fetched').hidden=false;
        $('model-fetched').open=true;
        paintFetched();
        status(out,'已拉取 '+fetched.length+' 个模型 · '+result.latency_ms+' ms','ok');
      } else status(out,result.message,result.ok?'ok':'error');
      if (action!=='list' && mode==='edit' && !profile.key && testKey(profile)===testKey(rowFor(profile.id))) {
        checks.set(profile.id,{value:result,key:testKey(profile)});
        if (settings.suppliers.active===profile.id) void updateHealth();
      }
    } catch (error) { if (current()) status(out,error.message,'error'); }
    finally { if (requestState.get(action)===request) control.disabled=false; }
  }
  $('model-test-profile').addEventListener('click',event=>void probeEditor('probe',event.currentTarget));
  $('fetch-model-list').addEventListener('click',event=>void probeEditor('list',event.currentTarget));

  form.addEventListener('submit',async event=>{
    event.preventDefault();
    if (saving) return;
    const candidate=collect();
    if (!candidate) return;
    if (!candidate.vision && !candidate.rule) {status(editStatus,'请至少填写一个视觉或规则模型 ID。','error');return;}
    const next=structuredClone(settings.suppliers);
    if (mode==='edit') {
      next.profiles=next.profiles.map(item=>item.id===candidate.id?candidate:item);
      if (next.ocr===candidate.id && !(candidate.kind==='dashscope'?candidate.ocr:candidate.ocr || candidate.vision)) next.ocr='auto';
    } else next.profiles.push(candidate);
    const priorCheck=checks.get(candidate.id);
    const prior=rowFor(candidate.id);
    if (prior && (candidate.key || testKey(candidate)!==testKey(prior))) checks.delete(candidate.id);
    const body=form.querySelector('.model-editor-body');
    saving=true;
    saveButton.disabled=true;
    body.inert=true;
    status(editStatus,'正在保存…');
    try {
      await save(next);
      initial=JSON.stringify(collect(false));
      status($('model-settings-status'),'已保存 '+candidate.name,'ok');
      dismissDialog(dialog,'drawer-out');
    } catch (error) {
      if (priorCheck) checks.set(candidate.id,priorCheck);
      status(editStatus,error.message,'error');
    } finally {
      saving=false;
      saveButton.disabled=false;
      body.inert=false;
    }
  });

  function closeEditor() {
    if (saving) return;
    if (initial!==JSON.stringify(collect(false))) {
      if (editStatus.querySelector('button')) return;
      status(editStatus,'有未保存的修改。');
      const discard=button('放弃修改',()=>dismissDialog(dialog,'drawer-out'));
      editStatus.append(' ',discard);
      discard.focus();
    } else dismissDialog(dialog,'drawer-out');
  }
  for (const control of form.querySelectorAll('[data-model-close]')) control.addEventListener('click',closeEditor);
  dialog.addEventListener('cancel',event=>{event.preventDefault();closeEditor();});
  dialog.addEventListener('close',()=>{
    editorEpoch++;
    form.reset();
    // Leave no credential value in the closed editor's fields.
    draft=undefined;
    if (lastFocus?.isConnected) lastFocus.focus();
    else $('add-model-profile').focus();
  });

  return {render};
}
