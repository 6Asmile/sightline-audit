import { icon as uiIcon } from './icons.js';
import { api, element } from './states.js';
import { dissolveFor } from './dissolve.js';
import { animateDamped, dismissDialog, installBackdropDismiss } from './motion.js';

const $ = (id) => document.getElementById(id);
const icons = {
  edit: 'm4 16 12-12 4 4L8 20H4zm10-10 4 4',
  copy: 'M16 5a1 1 0 0 0-1-1H6a2 2 0 0 0-2 2v9a1 1 0 0 0 1 1 M10 8h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Z',
  speed: 'M4 17a9 9 0 1 1 16 0zM12 14l4-5',
  delete: 'M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5',
  sort: 'M4 6h9M4 12h7M4 18h4M17 5v14m-4-4 4 4 4-4',
  eye: 'M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12Z M14.5 12a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
  eyeOff: 'M3 3l18 18M6 7c2-1 4-2 6-2 6 0 10 7 10 7s-1 2-3 3m-3 2c-1 1-3 1-4 1-6 0-10-6-10-6s1-3 3-4',
};
function setIcon(button, icon) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace,'svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  const path = document.createElementNS(namespace,'path');
  path.setAttribute('d',icons[icon]);
  svg.append(path);
  button.replaceChildren(svg);
}
const textFields = ['name','note','website','key','url','nativeUrl','vision','visionLabel','rule','ruleLabel','ocr','ocrTask','protocol','authHeader','ocrAdapter','maxTokensField'];
const mappingFields = ['vision','visionLabel','rule','ruleLabel','ocr','ocrTask'];
const automaticFields = new Set(['ocrAdapter','maxTokensField']);
const missingKey = '请先填写该供应商的 API Key。';
const missingModel = '请先填写至少一个看图模型或对话模型。';
const defaults = template => ({
  presetId:template.id,kind:template.kind,name:template.name,note:template.category==='自定义' ? '' : template.note,
  website:template.website,url:template.url,nativeUrl:template.nativeUrl,fullUrl:template.fullUrl ?? false,
  protocol:template.protocol ?? 'openai_chat',authHeader:template.authHeader ?? 'bearer',
  ocrAdapter:template.ocrAdapter ?? 'auto',maxTokensField:template.maxTokensField ?? 'auto',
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
  setIcon(sort,'sort');
  const editStatus = $('model-editor-status');
  const keyError = $('model-key-error');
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
  let keyShake;
  const checks = new Map();
  const testing = new Set();
  const requestState = new Map();
  const directory = () => settings?.presets ?? [];
  const templateFor = (profile) => directory().find(item=>item.id===(profile.presetId ?? profile.id));
  const rowFor = id => settings?.suppliers.profiles.find(item=>item.id===id);
  const testKey = profile => JSON.stringify([profile.url,profile.nativeUrl || '',profile.protocol ?? 'openai_chat',profile.authHeader ?? 'bearer',Boolean(profile.fullUrl),
    profile.vision,profile.rule,profile.maxTokensField ?? 'auto',profile.headers ?? {},profile.extraBody ?? {}]);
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
  const iconButton = (icon,label,click) => {
    const control=button('',click,'model-icon-action');
    setIcon(control,icon);
    control.setAttribute('aria-label',label);
    control.title=label;
    return control;
  };
  function showProbe(out,result) {
    status(out,result.ok ? '已连通 · '+result.latency_ms+' ms' : result.message,result.ok?'ok':'error');
  }

  function badge(profile) {
    const icon=element('span',templateFor(profile)?.icon || profile.name.trim().slice(0,1) || 'AI','model-badge');
    icon.setAttribute('aria-hidden','true');
    return icon;
  }

  function render(payload) {
    settings=payload;
    const {profiles,active,ocr,fixed:useSnapshot}=payload.suppliers;
    ocrSelect.replaceChildren(new Option('自动','auto'),...profiles
      .filter(p=>p.configured && (p.ocr || p.vision)).map(p=>new Option(p.name,p.id)));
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
    if (profile.note) {
      const note=element('span',profile.note,'model-pill quiet');
      note.title=profile.note;
      title.append(note);
    }
    const url=element('p',profile.url,'model-address');
    url.title=profile.url;
    const result=checks.get(profile.id);
    const resultLine=element('output','','model-status');
    resultLine.setAttribute('role','status');
    if (testing.has(profile.id)) status(resultLine,'正在测试连接…','loading');
    else if (result?.key===testKey(profile)) showProbe(resultLine,result.value);
    else status(resultLine);
    info.append(title,url,resultLine);
    const actions=element('div','','model-card-actions');
    const enabled=button(active?'已启用':'启用',()=>void change(config=>{config.active=profile.id;},'已启用 '+profile.name),
      active?'button small model-enabled':'button small primary model-enable');
    enabled.disabled=active || !profile.configured;
    const test=iconButton('speed','测速 · '+profile.name,async(event)=>{
      const control=event.currentTarget;
      testing.add(profile.id);
      control.disabled=true;
      status(resultLine,'正在测试连接…','loading');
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
          showProbe(resultLine,current.value);
        } else render(settings);
      }
    });
    test.disabled=!profile.configured || testing.has(profile.id);
    const edit=iconButton('edit','编辑 · '+profile.name,event=>openEditor('edit',profile,event.currentTarget));
    const copy=iconButton('copy','复制 · '+profile.name,event=>openEditor('copy',profile,event.currentTarget));
    copy.disabled=settings.suppliers.profiles.length>=50;
    const remove=iconButton('delete','删除 · '+profile.name,event=>{
      if (card.querySelector('.model-delete-confirm')) return;
      const trigger=event.currentTarget;
      const confirmation=element('div','','model-delete-confirm');
      const cancel=button('取消',()=>{confirmation.remove();trigger.focus();});
      const confirm=button('确认删除',async()=>{
        confirm.disabled=true;
        if (await change(config=>{
          config.profiles=config.profiles.filter(item=>item.id!==profile.id);
          if (config.ocr===profile.id) config.ocr='auto';
        },'已删除 '+profile.name,()=>dissolveFor('provider',card))) checks.delete(profile.id);
        else confirm.disabled=false;
      },'button small danger');
      confirmation.append(element('span','删除「'+profile.name+'」及其接入配置？'),cancel,confirm);
      card.append(confirmation);
      cancel.focus();
    });
    remove.disabled=active;
    actions.append(enabled,edit,copy,test,remove);
    card.append(badge(profile),info,actions);
    return card;
  }

  async function change(edit,message,beforeRender) {
    const out=$('model-settings-status');
    if (saving) return false;
    saving=true;
    const next=structuredClone(settings.suppliers);
    edit(next);
    status(out,'正在保存…','loading');
    try { await save(next,beforeRender); status(out,message,'ok'); return true; }
    catch (error) { render(settings); status(out,error.message,'error'); return false; }
    finally { saving=false; }
  }

  $('add-model-profile').addEventListener('click',event=>openEditor('add',undefined,event.currentTarget));
  ocrSelect.addEventListener('change',()=>void change(config=>{config.ocr=ocrSelect.value;},'已更新 OCR 策略'));
  fixed.addEventListener('change',()=>void change(config=>{config.fixed=fixed.checked;},'已更新审单模型策略'));

  function cancelProbe(action) {
    requestState.delete(action);
    $(action==='list'?'fetch-model-list':'model-test-profile').disabled=false;
    status($(action==='list'?'model-fetch-status':'model-test-status'));
  }
  function clearFetched() {
    fetched=[];
    $('supplier-model-list').replaceChildren();
    $('model-fetched').hidden=true;
    $('model-fetched').open=false;
    $('model-fetched-search').value='';
    cancelProbe('probe');
    cancelProbe('list');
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
    if (draft.nativeUrl && !draft.ocrTask) draft.ocrTask=settings.values.AUDIT_OCR_TASK;
    $('model-editor-title').textContent=action==='edit' ? '编辑供应商 · '+profile.name : action==='copy' ? '复制供应商' : '添加新供应商';
    saveButton.textContent=action==='edit' ? '保存配置' : '添加供应商';
    $('model-presets').open=action==='add';
    $('model-advanced').open=false;
    search.value='';
    sort.setAttribute('aria-pressed','false');
    sort.title='按名称排序';
    sort.setAttribute('aria-label',sort.title);
    $('model-chip-id').value='';
    status(editStatus);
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
  }
  function paintDraft() {
    for (const name of textFields) field(name).value=draft[name] ?? (automaticFields.has(name) ? 'auto' : '');
    field('fullUrl').checked=Boolean(draft.fullUrl);
    for (const name of ['headers','extraBody']) {
      field(name).value=draft[name] ? JSON.stringify(draft[name],null,2) : '';
      field(name).setCustomValidity('');
    }
    field('key').type='password';
    setIcon($('model-reveal-key'),'eye');
    $('model-reveal-key').title='显示 API Key';
    $('model-reveal-key').setAttribute('aria-label','显示 API Key');
    $('model-reveal-key').setAttribute('aria-pressed','false');
    clearKeyError();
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
      copy.append(element('strong',item.name));
      tile.title=item.name;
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
    sort.title=alphabetic?'按名称排序':'恢复默认顺序';
    sort.setAttribute('aria-label',sort.title);
    paintPresets();
  });
  $('model-refill').addEventListener('click',()=>{
    const template=templateFor(draft);
    if (template) writeMapping(defaults(template));
  });
  function retainsSavedKey() {
    return mode==='edit' && draft.configured && field('url').value.trim().replace(/\/+$/,'')===draft.url.replace(/\/+$/,'') &&
      field('nativeUrl').value.trim().replace(/\/+$/,'')===(draft.nativeUrl ?? '').replace(/\/+$/,'') &&
      field('fullUrl').checked===Boolean(draft.fullUrl) && field('protocol').value===(draft.protocol ?? 'openai_chat') &&
      field('authHeader').value===(draft.authHeader ?? 'bearer');
  }
  function clearKeyError() {
    keyShake?.cancel();
    field('key').removeAttribute('aria-invalid');
    status(keyError);
  }
  function showKeyError() {
    const key = field('key');
    keyShake?.cancel();
    key.setAttribute('aria-invalid','true');
    status(keyError,missingKey,'error');
    key.focus();
    keyShake = animateDamped(key, [
      { translate:'0' },{ translate:'-6px' },{ translate:'6px' },{ translate:'-6px' },{ translate:'6px' },{ translate:'0' },
    ],350,'ease-out');
  }
  function paintHints() {
    const ocr = field('ocrAdapter');
    const hasNativeFields = ocr.selectedOptions[0]?.hasAttribute('data-native-fields') ||
      ocr.value==='auto' && Boolean(draft.nativeUrl || templateFor(draft)?.nativeUrl);
    $('model-native-field').hidden=$('model-task-field').hidden=!hasNativeFields;
    field('key').placeholder=retainsSavedKey() ? '已保存，留空不变' : 'API Key';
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
    setIcon(event.currentTarget,visible?'eyeOff':'eye');
    event.currentTarget.title=visible?'隐藏 API Key':'显示 API Key';
    event.currentTarget.setAttribute('aria-label',event.currentTarget.title);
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
    if (name==='key') clearKeyError();
    if (name) status(editStatus);
    if (name==='headers' || name==='extraBody') {
      const valid=jsonObject(name);
      status(editStatus,valid?'':event.target.validationMessage,valid?'':'error');
    }
    if (['url','nativeUrl','fullUrl','key','protocol','authHeader','headers'].includes(name)) clearFetched();
    else if (['vision','rule','extraBody','maxTokensField'].includes(name)) {
      cancelProbe('probe');
      if (name==='extraBody' || name==='maxTokensField') cancelProbe('list');
      if ((name==='vision' || name==='rule') && fetched.length) paintFetched();
    }
    if (name) paintHints();
  });
  field('protocol').addEventListener('change',()=>{
    field('authHeader').value=field('protocol').value==='anthropic_messages'?'x-api-key':'bearer';
    paintHints();
  });

  function removeChip(item, tag, focus) {
    const entries = draft.models;
    const index = entries.indexOf(item);
    if (index < 0) return;
    const returnFocus=focus && tag.contains(document.activeElement);
    entries.splice(index,1);
    const restore = () => {
      if (entries!==draft?.models || !tag.isConnected) return;
      const focusLost = document.activeElement===document.body || tag.contains(document.activeElement);
      paintChips();
      if (returnFocus && focusLost) ($('model-chips').children[index]?.querySelector('button') ?? $('model-chip-id')).focus();
    };
    tag.inert=true;
    const animation = animateDamped(tag,[{ opacity:1,scale:1 },{ opacity:0,scale:.9 }],160,'ease-out');
    if (animation) animation.finished.then(restore,restore);
    else restore();
  }

  function paintChips(fetchedFocus) {
    const target=$('model-chips');
    target.replaceChildren(...draft.models.map(item=>{
      const tag=element('span','','model-chip');
      const name=element('span',item.label || item.id);
      name.title=item.id;
      const role=button('',()=>{
        item.role=item.role==='vision'?'rule':'vision';
        paintRole();
      },'model-chip-role');
      const paintRole = () => {
        role.textContent=item.role==='vision'?'看图':'文本';
        role.dataset.role=item.role;
        role.title='点击切换为'+(item.role==='vision'?'文本':'看图');
        role.setAttribute('aria-label',item.id+' 当前'+role.textContent+'，'+role.title);
      };
      paintRole();
      const remove=button('',()=>removeChip(item,tag,true),'model-chip-remove');
      remove.append(uiIcon('close'));
      remove.setAttribute('aria-label','移除模型 '+item.id);
      tag.append(name,role,remove);
      return tag;
    }));
    const labels=$('model-custom-label-fields');
    $('model-custom-labels').hidden=!draft.models.length;
    labels.replaceChildren(...draft.models.map((item,index)=>{
      const label=element('label',item.id,'setting-field');
      const input=element('input');
      input.value=item.label || '';
      input.placeholder='可选';
      input.maxLength=170;
      input.addEventListener('input',()=>{
        item.label=input.value.trim() || undefined;
        target.children[index].firstElementChild.textContent=item.label || item.id;
      });
      label.append(input);
      return label;
    }));
    paintFetched(fetchedFocus);
  }
  function addChip(id, fetchedFocus) {
    if (draft.models.some(item=>item.id===id)) return;
    if (draft.models.length>=500) {
      status($('model-fetch-status'),'最多保存 500 个常用模型。','error');
      if (fetchedFocus) paintFetched(fetchedFocus);
      return;
    }
    draft.models.push({id,role:id===field('vision').value.trim()?'vision':'rule'});
    paintChips(fetchedFocus);
  }
  function appendChip() {
    const input=$('model-chip-id');
    const id=input.value.trim();
    if (id) addChip(id);
    input.value='';
    input.focus();
  }
  $('model-add-chip').addEventListener('click',appendChip);
  $('model-chip-id').addEventListener('keydown',event=>{
    if (event.key!=='Enter' || event.isComposing) return;
    event.preventDefault();
    appendChip();
  });
  function paintFetched(focus) {
    const target=$('model-fetched-list');
    const query=$('model-fetched-search').value.trim().toLowerCase();
    let focusTarget;
    target.replaceChildren(...fetched.filter(id=>id.toLowerCase().includes(query)).map(id=>{
      const row=element('div','','model-fetched-option');
      const label=element('label','','model-fetched-name');
      const tick=element('input');
      tick.type='checkbox';
      tick.checked=draft.models.some(item=>item.id===id);
      row.dataset.selected=String(tick.checked);
      tick.addEventListener('change',()=>{
        if (tick.checked) addChip(id,{id,action:'select'});
        else {
          draft.models=draft.models.filter(item=>item.id!==id);
          paintChips({id,action:'select'});
        }
      });
      label.append(tick,element('span',id));
      const shortcuts=element('div','','model-fetched-actions');
      if (focus?.id===id && focus.action==='select') focusTarget=tick;
      for (const [name, title] of [['vision','填为看图'],['rule','填为对话']]) {
        const shortcut=button(title,()=>{
          field(name).value=id;
          status(editStatus);
          cancelProbe('probe');
          paintFetched({id,action:name});
        },'model-fill');
        shortcut.setAttribute('aria-label',title+'：'+id);
        shortcut.setAttribute('aria-pressed',String(field(name).value.trim()===id));
        if (focus?.id===id && focus.action===name) focusTarget=shortcut;
        shortcuts.append(shortcut);
      }
      row.append(label,shortcuts);
      return row;
    }));
    if (fetched.length && !target.childElementCount) target.append(element('p','没有匹配的模型。','muted'));
    focusTarget?.focus({preventScroll:true});
  }
  $('model-fetched-search').addEventListener('input',paintFetched);

  async function probeEditor(action,control) {
    if (!field('key').value.trim() && !retainsSavedKey()) {
      showKeyError();
      return;
    }
    clearKeyError();
    const profile=collect();
    if (!profile) return;
    const epoch=editorEpoch;
    const out=$(action==='list'?'model-fetch-status':'model-test-status');
    if (action==='probe' && !profile.vision && !profile.rule) {
      status(out,missingModel,'error');
      field('vision').focus();
      return;
    }
    const request=Symbol();
    requestState.set(action,request);
    control.disabled=true;
    status(out,action==='list'?'正在拉取模型…':'正在测试连接…','loading');
    const current=()=>editorEpoch===epoch && dialog.open && requestState.get(action)===request;
    try {
      const result=await api('/api/settings/test',{service:'model',action,profile});
      if (!current()) return;
      if (action==='list' && result.ok) {
        fetched=result.models;
        $('supplier-model-list').replaceChildren(...fetched.map(id=>new Option(id,id)));
        $('model-fetched').hidden=false;
        $('model-fetched').open=true;
        paintFetched();
        status(out,'已拉取 '+fetched.length+' 个模型 · '+result.latency_ms+' ms','ok');
      } else if (action==='list') status(out,result.message,'error');
      else showProbe(out,result);
      if (action!=='list' && mode==='edit' && !profile.key && testKey(profile)===testKey(rowFor(profile.id))) {
        checks.set(profile.id,{value:result,key:testKey(profile)});
        if (settings.suppliers.active===profile.id) void updateHealth();
      }
    } catch (error) {
      if (current()) {
        if (action==='list') status(out,error.message,'error');
        else showProbe(out,{ok:false,message:error.message});
      }
    }
    finally { if (requestState.get(action)===request) control.disabled=false; }
  }
  $('model-test-profile').addEventListener('click',event=>void probeEditor('probe',event.currentTarget));
  $('fetch-model-list').addEventListener('click',event=>void probeEditor('list',event.currentTarget));

  form.addEventListener('submit',async event=>{
    event.preventDefault();
    if (saving) return;
    const candidate=collect();
    if (!candidate) return;
    if (!candidate.vision && !candidate.rule) {status(editStatus,missingModel,'error');field('vision').focus();return;}
    const next=structuredClone(settings.suppliers);
    if (mode==='edit') {
      next.profiles=next.profiles.map(item=>item.id===candidate.id?candidate:item);
      if (next.ocr===candidate.id && !(candidate.ocr || candidate.vision)) next.ocr='auto';
    } else next.profiles.push(candidate);
    const priorCheck=checks.get(candidate.id);
    const prior=rowFor(candidate.id);
    if (prior && (candidate.key || testKey(candidate)!==testKey(prior))) checks.delete(candidate.id);
    const body=form.querySelector('.model-editor-body');
    saving=true;
    saveButton.disabled=true;
    body.inert=true;
    status(editStatus,'正在保存…','loading');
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
  installBackdropDismiss(dialog,closeEditor);
  dialog.addEventListener('close',()=>{
    editorEpoch++;
    clearKeyError();
    form.reset();
    // Leave no credential value in the closed editor's fields.
    draft=undefined;
    if (lastFocus?.isConnected) lastFocus.focus();
    else $('add-model-profile').focus();
  });

  return {render};
}
