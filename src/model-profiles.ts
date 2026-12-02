import type { Config, OcrConnection, OcrVision } from './config.ts';
import { AuditError } from './config.ts';
import { modelUrl } from './models.ts';

export type ProviderKind = 'dashscope' | 'openai' | 'deepseek' | 'glm' | 'compatible';
export type ModelRole = 'vision' | 'rule';
type Choice = { id: string; role: ModelRole };
export type Profile = {
  id: string; name: string; kind: ProviderKind; url: string; nativeUrl?: string; key?: string;
  vision: string; rule: string; ocr: string; models: Choice[];
};
export type Profiles = { active: string; ocr: string; fixed: boolean; profiles: Profile[] };

export const presets: Profile[] = [
  ...[['beijing', '北京', 'dashscope.aliyuncs.com'], ['singapore', '新加坡', 'dashscope-intl.aliyuncs.com']].map(([id, city, host]):Profile => ({
    id: 'dashscope-' + id, name: '阿里云百炼 · ' + city, kind: 'dashscope',
    url: 'https://' + host + '/compatible-mode/v1', nativeUrl: 'https://' + host + '/api/v1',
    vision: 'qwen3-vl-plus', rule: 'qwen-plus', ocr: 'qwen3.5-ocr', models: [],
  })),
  { id:'openai', name:'OpenAI', kind:'openai', url:'https://api.openai.com/v1', vision:'gpt-4o', rule:'gpt-4.1', ocr:'', models:[] },
  { id:'deepseek', name:'DeepSeek', kind:'deepseek', url:'https://api.deepseek.com', vision:'', rule:'deepseek-chat', ocr:'', models:[] },
  { id:'glm', name:'智谱 GLM', kind:'glm', url:'https://open.bigmodel.cn/api/paas/v4', vision:'glm-4.6v', rule:'glm-4.7', ocr:'', models:[] },
];

export function defaultProfiles(cfg: Config): Profiles {
  const match = presets.find(p => p.url === cfg.model.compatibleUrl.replace(/\/$/, ''));
  const legacy: Profile = { id: match?.id ?? 'custom-legacy', name:match?.name ?? '现有自定义接入', kind:match?.kind ?? cfg.model.provider ?? 'compatible',
    url:cfg.model.compatibleUrl.replace(/\/+$/, ''), nativeUrl:(match?.kind ?? cfg.model.provider) === 'dashscope' ? cfg.model.nativeUrl.replace(/\/+$/, '') : undefined, key:cfg.model.key,
    vision:cfg.model.vision, rule:cfg.model.rule, ocr:(match?.kind ?? cfg.model.provider) === 'dashscope' ? cfg.model.ocr : '',
    models:(['vision','rule'] as const).flatMap(role=>cfg.chatModels[role] && cfg.chatModels[role]!==cfg.model[role] ? [{id:cfg.chatModels[role],role}] : []) };
  return {active:legacy.id, ocr:'auto', fixed:false, profiles:[legacy,...presets.filter(p=>p.id!==legacy.id)]};
}

function object(x: unknown): Record<string, unknown> {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw new AuditError('bad_request','模型配置格式无效。');
  return x as Record<string, unknown>;
}

function line(x: unknown, max: number, name: string, optional = false) {
  if (optional && (x === undefined || x === '')) return '';
  if (typeof x !== 'string' || !x.trim() || x.length > max || /[\x00-\x1f\x7f]/.test(x))
    throw new AuditError('bad_request', name + '需要填写有效的单行内容。');
  return x.trim();
}

export function mergeProfiles(raw: unknown, saved: Profiles): Profiles {
  const data = object(raw);
  const active = line(data.active, 64, '生效供应商');
  const ocr = line(data.ocr, 64, 'OCR 供应商');
  if (!Array.isArray(data.profiles) || data.profiles.length < 1 || data.profiles.length > 20 || typeof data.fixed !== 'boolean')
    throw new AuditError('bad_request','请选择有效的生效配置，供应商最多 20 个。');
  const ids = new Set<string>();
  const profiles = data.profiles.map((item):Profile => {
    const row = object(item);
    const id = line(row.id, 64, '供应商编号');
    const preset = presets.find(p => p.id === id);
    if (ids.has(id) || (!preset && !/^custom-[a-z0-9-]+$/.test(id))) throw new AuditError('bad_request','供应商编号重复或无效。');
    ids.add(id);
    const prior = saved.profiles.find(p => p.id === id);
    const kind = preset?.kind ?? (id==='custom-legacy' && row.kind==='dashscope' ? 'dashscope' : 'compatible');
    const url = modelUrl(line(row.url, 2048, '聊天接口地址'));
    const nativeUrl = kind === 'dashscope' ? modelUrl(line(row.nativeUrl, 2048, '百炼原生接口地址')) : undefined;
    const key = line(row.key, 2048, 'API Key', true) ||
      (prior && url === prior.url && nativeUrl === prior.nativeUrl ? prior.key : undefined);
    const vision = line(row.vision, 170, '视觉模型', true);
    const rule = line(row.rule, 170, '文本模型', true);
    const ocr = line(row.ocr, 170, 'OCR 模型', true);
    if (!Array.isArray(row.models) || row.models.length > 500) throw new AuditError('bad_request','自定义模型最多 500 个。');
    const models: Choice[] = row.models.map(item => {
      const model = object(item);
      const id = line(model.id, 170, '模型 ID');
      if (model.role !== 'vision' && model.role !== 'rule') throw new AuditError('bad_request','模型能力应为视觉或文本。');
      return {id, role:model.role};
    });
    return { id, name:line(row.name,80,'供应商名称'), kind, url, nativeUrl, key, vision, rule, ocr, models };
  });
  const selected = profiles.find(p=>p.id===active);
  if (!selected || (selected.key && !selected.vision && !selected.rule)) throw new AuditError('bad_request','生效供应商至少需要一个模型。');
  if (ocr !== 'auto' && !profiles.some(p => p.id===ocr && p.key && (p.kind==='dashscope' ? p.ocr : (p.ocr || p.vision))))
    throw new AuditError('bad_request','独立 OCR 接入需要密钥和 OCR 或视觉模型。');
  return {active, ocr, fixed:data.fixed, profiles};
}

export function publicProfiles(settings: Profiles) {
  return { ...settings, profiles:settings.profiles.map(({key,...p})=>({...p, configured:Boolean(key)})) };
}

function chooseOcr(profiles: Profiles, active: Profile, vision = active.vision): OcrConnection {
  const explicit = profiles.profiles.find(row=>row.id===profiles.ocr);
  const native = (active.kind==='dashscope' && active.key && active.ocr ? active : undefined)
    ?? profiles.profiles.find(row=>row.kind==='dashscope' && row.key && row.ocr);
  const ocr = explicit ?? native ?? active;
  const visionRoute = (profile:Profile,id:string):OcrVision =>
    ({kind:'vision',url:profile.url,id,key:profile.key,provider:profile.kind,providerId:profile.id});
  if (ocr.kind==='dashscope' && ocr.nativeUrl && ocr.ocr) {
    return {kind:'native',url:ocr.nativeUrl,id:ocr.ocr,key:ocr.key,provider:ocr.kind,providerId:ocr.id,
      ...(profiles.ocr==='auto' && active.id!==ocr.id && active.key && vision && {fallback:visionRoute(active,vision)})};
  }
  return visionRoute(ocr,ocr.ocr || (ocr.id===active.id ? vision : ocr.vision));
}

export function applyProfiles(cfg: Config, profiles: Profiles): Config {
  const active = profiles.profiles.find(p=>p.id===profiles.active)!;
  const ocrConnection = chooseOcr(profiles,active);
  const previous = cfg.modelProfiles?.active ?? defaultProfiles(cfg).active;
  const chatModels = active.id === previous ? cfg.chatModels : {vision:undefined,rule:undefined};
  return { ...cfg, chatModels, modelProfiles:profiles, model:{...cfg.model, provider:active.kind, providerId:active.id,
    key:active.key, compatibleUrl:active.url, nativeUrl:active.nativeUrl ?? active.url, vision:active.vision, rule:active.rule,
    ocr:ocrConnection.id, fixed:profiles.fixed, ocrConnection,
  }};
}

export function modelOptions(cfg: Config) {
  const list = new Map<string, {id:string; label:string; role:ModelRole; provider:string; profile?:Profile}>();
  for (const p of cfg.modelProfiles?.profiles.filter(x=>x.key) ?? []) {
    for (const [id,role] of [[p.vision,'vision'],[p.rule,'rule'],...p.models.map(m=>[m.id,m.role])] as [string,ModelRole][]) {
      if (!id) continue;
      const selection = p.id + ':' + role + ':' + id;
      list.set(selection,{id:selection,label:id,role,provider:p.name,profile:p});
    }
  }
  const active = cfg.modelProfiles?.profiles.find(p=>p.id===cfg.modelProfiles?.active);
  const defaults = (['vision','rule'] as const).flatMap(role => {
    const label = cfg.chatModels[role] || cfg.model[role];
    return label ? [{id:role,label,role,provider:active?.name ?? '当前接入',profile:active}] : [];
  });
  return { defaults, choices:[...list.values()] };
}

export function resolveChatModel(cfg: Config, selection: string) {
  if (selection==='vision' || selection==='rule') {
    const id = cfg.chatModels[selection] || cfg.model[selection];
    if (id) {
      const profiles=cfg.modelProfiles;
      const active=profiles?.profiles.find(profile=>profile.id===profiles.active);
      if (selection==='vision' && profiles?.ocr==='auto' && active && id!==active.vision) {
        const ocrConnection=chooseOcr(profiles,active,id);
        return {cfg:{...cfg,model:{...cfg.model,ocr:ocrConnection.id,ocrConnection}},role:selection,id} as const;
      }
      return {cfg, role:selection, id} as const;
    }
  }
  const choice = modelOptions(cfg).choices.find(m=>m.id===selection);
  const p = choice?.profile;
  if (!choice || !p?.key) throw new AuditError('model_selection_unavailable','该会话选择的模型已不可用，请重新选择模型。');
  const model = {...cfg.model, provider:p.kind, providerId:p.id, key:p.key, compatibleUrl:p.url,
    vision:p.vision, rule:p.rule, nativeUrl:p.nativeUrl ?? p.url};
  if (cfg.modelProfiles?.ocr === 'auto') {
    model.ocrConnection = chooseOcr(cfg.modelProfiles,p,choice.role==='vision' ? choice.label : p.vision);
    model.ocr = model.ocrConnection.id;
  }
  return {cfg:{...cfg,model},role:choice.role,id:choice.label};
}
