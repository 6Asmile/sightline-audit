import type { Config, ModelConnection, OcrConnection } from './config.ts';
import { AuditError, defaultOcrRoute } from './config.ts';
import { modelUrl } from './models/transport.ts';
import { getProviderDialect, listProviderDialects, type OcrAdapterKind, type ProviderKind } from './models/dialect-registry.ts';
import { getProtocolAdapter, listProtocolAdapters, type AuthHeaderKind, type MaxTokensField, type ProtocolKind } from './models/protocol-registry.ts';
import { getOcrAdapter, listOcrAdapters } from './models/ocr-registry.ts';

export type { ProviderKind } from './models/dialect-registry.ts';
export type ModelRole = 'vision' | 'rule';
export type ModelEntry = { id: string; label?: string; role: ModelRole };
export type RequestOptions = {
  protocol?: ProtocolKind;
  authHeader?: AuthHeaderKind;
  maxTokensField?: MaxTokensField;
  ocrAdapter?: OcrAdapterKind;
  fullUrl?: boolean;
  headers?: Record<string,string>;
  extraBody?: Record<string,unknown>;
};
export type Profile = RequestOptions & {
  id: string; presetId?: string; name: string; note?: string; website?: string; kind: ProviderKind;
  url: string; nativeUrl?: string; key?: string; ocrTask?: string;
  vision: string; visionLabel?: string; rule: string; ruleLabel?: string; ocr: string; models: ModelEntry[];
};
export type Profiles = { active: string; ocr: string; fixed: boolean; profiles: Profile[] };
type Preset = Profile & { icon: string; category: '官方' | '聚合' | '自定义' };
type PresetFields = Pick<Preset,'id'|'name'|'icon'|'kind'|'url'|'website'|'vision'|'rule'>;
const preset = (fields:PresetFields, options:Partial<Preset> = {}):Preset =>
  ({category:'官方',ocr:'',models:[],...fields,...options});

export const presets: Preset[] = [
  ...[['beijing','北京','dashscope.aliyuncs.com'],['singapore','新加坡','dashscope-intl.aliyuncs.com']].map(([region,city,host])=>
    preset({id:'dashscope-'+region,name:'阿里云百炼 · '+city,icon:'通',kind:'dashscope',url:'https://'+host+'/compatible-mode/v1',
      website:'https://bailian.console.aliyun.com/',vision:'qwen3-vl-plus',rule:'qwen-plus'},
    {nativeUrl:'https://'+host+'/api/v1',ocr:'qwen3.5-ocr',ocrTask:'advanced_recognition'})),
  preset({id:'openai',name:'OpenAI',icon:'O',kind:'openai',url:'https://api.openai.com/v1',website:'https://platform.openai.com/',vision:'gpt-4o',rule:'gpt-4.1'}),
  preset({id:'anthropic',name:'Anthropic Claude',icon:'C',kind:'anthropic',url:'https://api.anthropic.com/v1',website:'https://console.anthropic.com/',vision:'claude-sonnet-4-6',rule:'claude-haiku-4-5'},
    {protocol:'anthropic_messages',authHeader:'x-api-key'}),
  preset({id:'gemini',name:'Google Gemini',icon:'G',kind:'gemini',url:'https://generativelanguage.googleapis.com/v1beta/openai',website:'https://aistudio.google.com/',vision:'gemini-2.5-pro',rule:'gemini-2.5-flash'}),
  preset({id:'deepseek',name:'DeepSeek',icon:'D',kind:'deepseek',url:'https://api.deepseek.com/v1',website:'https://platform.deepseek.com/',vision:'deepseek-flash',rule:'deepseek-flash'},
    {ocr:'deepseek-ocr',models:[{id:'deepseek-v4-pro',role:'rule'},{id:'deepseek-chat',role:'rule'},{id:'deepseek-reasoner',role:'rule'}]}),
  preset({id:'glm',name:'智谱 GLM · 国内',icon:'智',kind:'glm',url:'https://open.bigmodel.cn/api/paas/v4',website:'https://open.bigmodel.cn/',vision:'glm-4.6v',rule:'glm-4.7'}),
  preset({id:'glm-global',name:'智谱 GLM · 国际',icon:'Z',kind:'glm',url:'https://api.z.ai/api/paas/v4',website:'https://z.ai/',vision:'glm-4.6v',rule:'glm-4.7'}),
  preset({id:'kimi',name:'月之暗面 Kimi',icon:'K',kind:'kimi',url:'https://api.moonshot.cn/v1',website:'https://platform.moonshot.cn/',vision:'kimi-k2.5',rule:'moonshot-v1-auto'}),
  preset({id:'doubao',name:'火山方舟 · 豆包',icon:'豆',kind:'doubao',url:'https://ark.cn-beijing.volces.com/api/v3',website:'https://console.volcengine.com/ark',vision:'doubao-seed-1-6-251015',rule:'doubao-seed-1-6-lite-251015'}),
  preset({id:'minimax',name:'MiniMax · 国内',icon:'M',kind:'minimax',url:'https://api.minimaxi.com/v1',website:'https://platform.minimaxi.com/',vision:'',rule:'MiniMax-M2.7'}),
  preset({id:'minimax-global',name:'MiniMax · 国际',icon:'M',kind:'minimax',url:'https://api.minimax.io/v1',website:'https://platform.minimax.io/',vision:'',rule:'MiniMax-M2.7'}),
  preset({id:'stepfun',name:'阶跃星辰 StepFun',icon:'阶',kind:'stepfun',url:'https://api.stepfun.com/v1',website:'https://platform.stepfun.com/',vision:'step-1v-8k',rule:'step-3.5-flash'}),
  preset({id:'hunyuan',name:'腾讯混元',icon:'混',kind:'compatible',url:'https://api.hunyuan.cloud.tencent.com/v1',website:'https://console.cloud.tencent.com/hunyuan',vision:'hunyuan-turbos-vision',rule:'hunyuan-turbos-latest'}),
  preset({id:'qianfan',name:'百度千帆',icon:'千',kind:'compatible',url:'https://qianfan.baidubce.com/v2',website:'https://console.bce.baidu.com/qianfan/',vision:'ernie-4.5-turbo-vl-32k',rule:'ernie-4.5-turbo-128k'}),
  preset({id:'modelscope',name:'ModelScope 魔搭',icon:'魔',kind:'compatible',url:'https://api-inference.modelscope.cn/v1',website:'https://modelscope.cn/',vision:'Qwen/Qwen3-VL-32B-Instruct',rule:'Qwen/Qwen3-32B'}, {category:'聚合'}),
  preset({id:'siliconflow',name:'硅基流动 · 国内',icon:'硅',kind:'siliconflow',url:'https://api.siliconflow.cn/v1',website:'https://cloud.siliconflow.cn/',vision:'Qwen/Qwen3-VL-32B-Instruct',rule:'Qwen/Qwen3-32B'}, {category:'聚合'}),
  preset({id:'siliconflow-global',name:'SiliconFlow · 国际',icon:'S',kind:'siliconflow',url:'https://api.siliconflow.com/v1',website:'https://cloud.siliconflow.com/',vision:'Qwen/Qwen3-VL-32B-Instruct',rule:'Qwen/Qwen3-32B'}, {category:'聚合'}),
  preset({id:'openrouter',name:'OpenRouter',icon:'R',kind:'openrouter',url:'https://openrouter.ai/api/v1',website:'https://openrouter.ai/',vision:'openai/gpt-4o',rule:'anthropic/claude-sonnet-4.6'}, {category:'聚合'}),
  preset({id:'xai',name:'xAI Grok',icon:'X',kind:'compatible',url:'https://api.x.ai/v1',website:'https://console.x.ai/',vision:'grok-4.3',rule:'grok-4.3'}),
  preset({id:'nvidia',name:'NVIDIA NIM',icon:'N',kind:'compatible',url:'https://integrate.api.nvidia.com/v1',website:'https://build.nvidia.com/',vision:'meta/llama-3.2-90b-vision-instruct',rule:'meta/llama-3.3-70b-instruct'}, {category:'聚合'}),
  preset({id:'groq',name:'Groq',icon:'G',kind:'compatible',url:'https://api.groq.com/openai/v1',website:'https://console.groq.com/',vision:'',rule:'openai/gpt-oss-120b'}, {category:'聚合'}),
];

export const presetCatalog = [
  preset({id:'custom',name:'自定义配置',icon:'＋',kind:'compatible',url:'',vision:'',rule:''},
    {category:'自定义',note:'自建中转站 / New API / One API'}),
  ...presets,
];

export function defaultProfiles(cfg: Config): Profiles {
  const url = cfg.model.compatibleUrl.replace(/\/+$/, '');
  const match = presets.find(p => p.url === url || p.url === url + '/v1');
  const kind = match?.kind ?? cfg.model.provider ?? 'compatible';
  const dialect = getProviderDialect(kind);
  const legacy: Profile = { id: match?.id ?? 'custom-legacy', presetId:match?.id, website:match?.website,
    name:match?.name ?? '现有自定义接入', kind, url,
    nativeUrl:dialect.nativeOcrBaseUrl ? cfg.model.nativeUrl.replace(/\/+$/, '') : undefined,
    key:cfg.model.key, protocol:cfg.model.protocol ?? match?.protocol, authHeader:cfg.model.authHeader ?? match?.authHeader,
    maxTokensField:cfg.model.maxTokensField, ocrAdapter:cfg.model.ocrAdapter,
    vision:cfg.model.vision, rule:cfg.model.rule, ocr:cfg.model.ocr !== cfg.model.vision ? cfg.model.ocr : '',
    models:(['vision','rule'] as const).flatMap(role=>cfg.chatModels[role] && cfg.chatModels[role]!==cfg.model[role] ? [{id:cfg.chatModels[role],role}] : []) };
  return {active:legacy.id, ocr:'auto', fixed:false, profiles:[legacy]};
}

function object(x: unknown): Record<string, unknown> {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw new AuditError('bad_request','请输入 JSON 对象。');
  return x as Record<string, unknown>;
}
function line(x: unknown, max: number, name: string, optional = false) {
  if (optional && (x === undefined || x === '')) return '';
  if (typeof x !== 'string' || !x.trim() || x.length > max || /[\x00-\x1f\x7f]/.test(x))
    throw new AuditError('bad_request', name + '需要填写有效的单行内容。');
  return x.trim();
}
function choice<T extends string>(value:unknown, allowed:readonly T[], name:string, fallback:T) {
  if (value===undefined) return fallback;
  if (!allowed.includes(value as T)) throw new AuditError('bad_request',name+'无效。');
  return value as T;
}
const headerMask = '••••••••';
const blockedHeaders = /^(?:host|content-length|connection|transfer-encoding|upgrade|trailer|cookie|content-type|authorization|x-api-key|proxy-.*)$/i;
const bodyFields = new Set(['model','messages','input','instructions','stream','stream_options','tools','tool_choice','system','__proto__','constructor','prototype']);

function mergeProfile(raw: unknown, prior?: Profile): Profile {
  const row = object(raw);
  const id = line(row.id,64,'供应商编号');
  const oldPreset = presets.find(item=>item.id===id);
  if (!oldPreset && !/^custom-[a-z0-9-]+$/.test(id)) throw new AuditError('bad_request','供应商编号无效。');
  const template = presetCatalog.find(item=>item.id===row.presetId) ?? oldPreset;
  if (row.presetId !== undefined && template?.id !== row.presetId) throw new AuditError('bad_request','供应商预设无效。');
  const kind = choice(row.kind,listProviderDialects().map(dialect => dialect.kind),'供应商类型',template?.kind ?? prior?.kind ?? 'compatible');
  const dialect = getProviderDialect(kind);
  const protocol = choice(row.protocol,listProtocolAdapters().map(adapter => adapter.protocol),'请求协议',template?.protocol ?? prior?.protocol ?? dialect.defaultProtocol ?? 'openai_chat');
  const authHeader = choice(row.authHeader,['bearer','x-api-key'] as const,'认证格式',getProtocolAdapter(protocol).defaultAuthHeader);
  const ocrAdapter = choice(row.ocrAdapter ?? prior?.ocrAdapter, ['auto', ...listOcrAdapters().map(adapter => adapter.kind)], 'OCR 模式', 'auto');
  const maxTokensField = choice(row.maxTokensField ?? prior?.maxTokensField, ['auto','max_tokens','max_completion_tokens'] as const, '输出 Token 参数', 'auto');
  if (row.fullUrl !== undefined && typeof row.fullUrl !== 'boolean') throw new AuditError('bad_request','请选择有效的完整 URL 模式。');
  const fullUrl = row.fullUrl===true;
  const url = modelUrl(line(row.url,2048,'请求地址'),fullUrl);
  const nativeBase = line(row.nativeUrl,2048,'原生 OCR 接口地址',true);
  const nativeUrl = nativeBase ? modelUrl(nativeBase) : undefined;
  const sameTarget = prior?.url===url && prior.nativeUrl===nativeUrl && (prior.fullUrl===true)===fullUrl &&
    (prior.protocol ?? 'openai_chat')===protocol && (prior.authHeader ?? 'bearer')===authHeader;
  const key = line(row.key,2048,'API Key',true) || (sameTarget ? prior?.key : undefined);
  const website = line(row.website,2048,'官网链接',true);
  if (website) {
    const parsed = URL.canParse(website) ? new URL(website) : null;
    if (!parsed || !['https:','http:'].includes(parsed.protocol) || parsed.username || parsed.password)
      throw new AuditError('bad_request','官网链接须为 HTTP 或 HTTPS 地址。');
  }
  const headers: Record<string,string> = Object.create(null);
  const proposed = row.headers === undefined ? undefined : Object.entries(object(row.headers));
  if ((proposed?.length ?? 0)>24) throw new AuditError('bad_request','自定义请求头最多 24 个。');
  for (const [name,value] of proposed ?? Object.entries(sameTarget ? prior?.headers ?? {} : {})) {
    const field=name.toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]{1,80}$/i.test(name) || blockedHeaders.test(name) || Object.hasOwn(headers,field))
      throw new AuditError('bad_request','请求头名称无效、重复或由系统管理。');
    if (value===headerMask) {
      if (sameTarget && prior?.headers?.[field] !== undefined) headers[field] = prior.headers[field];
      continue;
    }
    if (typeof value!=='string' || value.length>2048 || /[^\x20-\x7e]/.test(value))
      throw new AuditError('bad_request','自定义请求头值必须为单行文本。');
    headers[field]=value;
  }
  const extraBody = row.extraBody===undefined ? undefined : object(row.extraBody);
  if (extraBody && (JSON.stringify(extraBody).length>12000 || Object.keys(extraBody).some(name=>bodyFields.has(name))))
    throw new AuditError('bad_request','附加请求体过大，或包含系统管理的模型、会话、工具或流式字段。');
  if (!Array.isArray(row.models) || row.models.length>500) throw new AuditError('bad_request','自定义模型最多 500 个。');
  const models = row.models.map((entry):ModelEntry=>{
    const model=object(entry);
    if (model.role!=='vision' && model.role!=='rule') throw new AuditError('bad_request','模型能力应为视觉或文本。');
    const label=line(model.label,170,'模型显示名称',true);
    return {id:line(model.id,170,'模型 ID'),role:model.role,...(label && {label})};
  });
  const optional = (field:string,max:number,name:string) => line(row[field],max,name,true) || undefined;
  return {id,presetId:template?.id,name:line(row.name,80,'供应商名称'),note:optional('note',240,'备注'),website:website || undefined,
    kind,url,protocol,authHeader,fullUrl,nativeUrl,key,ocrTask:optional('ocrTask',40,'OCR 任务'),
    ocrAdapter:ocrAdapter === 'auto' ? undefined : ocrAdapter, maxTokensField:maxTokensField === 'auto' ? undefined : maxTokensField,
    vision:line(row.vision,170,'视觉模型',true),visionLabel:optional('visionLabel',170,'视觉模型显示名称'),
    rule:line(row.rule,170,'文本模型',true),ruleLabel:optional('ruleLabel',170,'文本模型显示名称'),ocr:line(row.ocr,170,'OCR 模型',true),models,
    ...(Object.keys(headers).length && {headers}),...(extraBody && Object.keys(extraBody).length && {extraBody})};
}

export function mergeProfiles(raw: unknown, saved: Profiles, migrate = false): Profiles {
  const data=object(raw);
  const active=line(data.active,64,'生效供应商');
  const ocr=line(data.ocr,64,'OCR 供应商');
  if (!Array.isArray(data.profiles) || data.profiles.length<1 || data.profiles.length>50 || typeof data.fixed!=='boolean')
    throw new AuditError('bad_request','请选择有效的生效配置，供应商最多 50 个。');
  const ids=new Set<string>();
  const profiles=data.profiles.flatMap(item=>{
    const row=object(item);
    const prior=saved.profiles.find(p=>p.id===row.id);
    const profile=mergeProfile(row,prior);
    if (ids.has(profile.id)) throw new AuditError('bad_request','供应商编号重复。');
    ids.add(profile.id);
    const standard=presets.find(p=>p.id===profile.id);
    // Before templates were separate, GET seeded these unused records in every configuration.
    if (migrate && row.protocol===undefined && standard && profile.id!==active && profile.id!==ocr &&
        !profile.key && !profile.note && !profile.website && !profile.models.length && (profile.name===standard.name || profile.id==='glm' && profile.name==='智谱 GLM') &&
        (profile.url===standard.url || profile.url + '/v1'===standard.url) &&
        profile.nativeUrl===standard.nativeUrl && profile.vision===standard.vision && profile.rule===standard.rule && profile.ocr===standard.ocr)
      return [];
    return [profile];
  });
  const selected=profiles.find(p=>p.id===active);
  if (!selected || selected.key && !selected.vision && !selected.rule) throw new AuditError('bad_request','生效供应商至少需要一个模型。');
  if (ocr!=='auto' && !profiles.some(p=>p.id===ocr && p.key && (p.ocr || p.vision)))
    throw new AuditError('bad_request','独立 OCR 接入需要密钥和 OCR 或视觉模型。');
  return {active,ocr,fixed:data.fixed,profiles};
}

export function publicProfiles(settings:Profiles) {
  return {...settings,profiles:settings.profiles.map(({key,headers,...profile})=>({...profile,configured:Boolean(key),
    ...(headers && {headers:Object.fromEntries(Object.keys(headers).map(name=>[name,headerMask]))})}))};
}

export function profileConnection(cfg:Config, profile:Profile):ModelConnection {
  const {protocol,authHeader,fullUrl,headers,extraBody,ocrAdapter,maxTokensField}=profile;
  return {...cfg.model,provider:profile.kind,providerId:profile.id,key:profile.key,compatibleUrl:profile.url,
    nativeUrl:profile.nativeUrl ?? profile.url,vision:profile.vision,rule:profile.rule,
    ocr:profile.ocr, ocrTask:profile.ocrTask || cfg.model.ocrTask,protocol,authHeader,fullUrl,headers,extraBody,ocrAdapter,maxTokensField};
}

export function modelCandidate(cfg:Config, raw:unknown) {
  const row=object(raw);
  return profileConnection(cfg,mergeProfile(row,cfg.modelProfiles?.profiles.find(p=>p.id===row.id)));
}

function chooseOcr(cfg:Config, profiles:Profiles, active:Profile, vision=active.vision):OcrConnection {
  const explicit=profiles.profiles.find(row=>row.id===profiles.ocr);
  const nativeKind = (profile: Profile) => {
    const dialect = getProviderDialect(profile.kind);
    const kind = profile.ocrAdapter ?? dialect.defaultOcrAdapter;
    return kind && kind !== 'vision' && profile.ocr && (!getOcrAdapter(kind).separateBaseUrl || profile.nativeUrl) ? kind : undefined;
  };
  const automatic = [active, ...profiles.profiles].find(profile => profile.key && nativeKind(profile));
  const selected = explicit ?? (active.ocrAdapter ? active : automatic) ?? active;
  const kind = nativeKind(selected) ?? 'vision';
  const selectedVision = selected.id === active.id ? vision : selected.vision;
  const route = defaultOcrRoute({ ...profileConnection(cfg,selected), vision:selectedVision, ocrAdapter:kind });
  if (getOcrAdapter(kind).separateBaseUrl && selected.nativeUrl) route.url=selected.nativeUrl;
  if (profiles.ocr === 'auto' && kind !== 'vision' && active.key && vision)
    route.fallback = defaultOcrRoute({ ...profileConnection(cfg,active), ocr:'', vision, ocrAdapter:'vision' });
  return route;
}

export function applyProfiles(cfg:Config, profiles:Profiles):Config {
  const active=profiles.profiles.find(p=>p.id===profiles.active)!;
  const ocrConnection=chooseOcr(cfg,profiles,active);
  const previous=cfg.modelProfiles?.active ?? defaultProfiles(cfg).active;
  const chatModels=active.id===previous ? cfg.chatModels : {vision:undefined,rule:undefined};
  return {...cfg,chatModels,modelProfiles:profiles,model:{...profileConnection(cfg,active),ocr:ocrConnection.id,fixed:profiles.fixed,ocrConnection}};
}

export function modelOptions(cfg:Config) {
  type ModelChoice={id:string; modelId:string; label:string; role:ModelRole; provider:string; profile?:Profile};
  const list=new Map<string,ModelChoice>();
  for (const profile of cfg.modelProfiles?.profiles.filter(p=>p.key) ?? []) {
    const entries:ModelEntry[]=[{id:profile.vision,label:profile.visionLabel,role:'vision'},
      {id:profile.rule,label:profile.ruleLabel,role:'rule'},...profile.models];
    for (const {id,label,role} of entries) {
      if (!id) continue;
      const selection=profile.id+':'+role+':'+id;
      if (!list.has(selection) || label) list.set(selection,{id:selection,modelId:id,label:label || id,role,provider:profile.name,profile});
    }
  }
  const active=cfg.modelProfiles?.profiles.find(p=>p.id===cfg.modelProfiles?.active);
  const defaults=(['vision','rule'] as const).flatMap(role=>{
    const modelId=cfg.chatModels[role] || cfg.model[role];
    const label=active && modelId===active[role] ? active[role==='vision'?'visionLabel':'ruleLabel'] : undefined;
    return modelId ? [{id:role,modelId,label:label || modelId,role,provider:active?.name ?? '当前接入',profile:active}] : [];
  });
  return {defaults,choices:[...list.values()]};
}

export function resolveChatModel(cfg:Config, selection:string) {
  const profiles=cfg.modelProfiles;
  if (selection==='vision' || selection==='rule') {
    const id=cfg.chatModels[selection] || cfg.model[selection];
    if (id) {
      const active=profiles?.profiles.find(profile=>profile.id===profiles.active);
      if (selection==='vision' && profiles?.ocr==='auto' && active && id!==active.vision) {
        const ocrConnection=chooseOcr(cfg,profiles,active,id);
        return {cfg:{...cfg,model:{...cfg.model,ocr:ocrConnection.id,ocrConnection}},role:selection,id} as const;
      }
      return {cfg,role:selection,id} as const;
    }
  }
  const choice=modelOptions(cfg).choices.find(m=>m.id===selection);
  const profile=choice?.profile;
  if (!choice || !profile?.key) throw new AuditError('model_selection_unavailable','该会话选择的模型已不可用，请重新选择模型。');
  const model=profileConnection(cfg,profile);
  if (profiles?.ocr==='auto') {
    model.ocrConnection=chooseOcr(cfg,profiles,profile,choice.role==='vision' ? choice.modelId : profile.vision);
    model.ocr=model.ocrConnection.id;
  }
  return {cfg:{...cfg,model},role:choice.role,id:choice.modelId};
}
