import { AuditError } from './config.ts';
import type { ModelUsage } from './models.ts';

type Rate = {input_per_million:number;output_per_million:number};
function readRates(value?:string) {
  if (!value) return;
  try {
    const parsed=JSON.parse(value) as {version?:unknown;currency?:unknown;models?:Record<string,Rate>};
    if (typeof parsed.version!=='string' || !/^[A-Za-z0-9._-]{1,80}$/.test(parsed.version) ||
        !parsed.models || typeof parsed.models!=='object' || Array.isArray(parsed.models)) return;
    const models=new Map(Object.entries(parsed.models).filter(([,rate])=>
      rate && [rate.input_per_million,rate.output_per_million].every(number=>typeof number==='number' && Number.isFinite(number) && number>=0)));
    if (!models.size || models.size!==Object.keys(parsed.models).length) return;
    if (parsed.currency!==undefined && (typeof parsed.currency!=='string' || !/^[A-Z]{3}$/.test(parsed.currency))) return;
    return {version:parsed.version,models,...(parsed.currency && {currency:parsed.currency as string})};
  } catch {return;}
}

export function validateCostRates(raw:unknown) {
  if (typeof raw!=='string' || raw.length>12000) throw new AuditError('bad_request','请填写有效的模型费率表。');
  if (!raw.trim()) return '';
  const rates=readRates(raw);
  if(!rates) throw new AuditError('bad_request','填写费率版本和至少一个模型的非负输入、输出单价。');
  return JSON.stringify({version:rates.version,...(rates.currency && {currency:rates.currency}),models:Object.fromEntries(rates.models)});
}

export function modelCost(id:string|undefined,usage:ModelUsage|undefined,rates=process.env.AUDIT_COST_RATES) {
  const card=readRates(rates);
  const rate=id ? card?.models.get(id) : undefined;
  if (!card || !rate || !usage || usage.input===null || usage.output===null) return;
  return {version:card.version,...(card.currency && {currency:card.currency}),units:(usage.input*rate.input_per_million+usage.output*rate.output_per_million)/1_000_000};
}
