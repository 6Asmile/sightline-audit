import type { ModelUsage } from './models.ts';

type Rate = {input_per_million:number;output_per_million:number};
function readRates(value?:string) {
  if (!value) return;
  try {
    const parsed=JSON.parse(value) as {version?:unknown;models?:Record<string,Rate>};
    if (typeof parsed.version!=='string' || !parsed.version.trim() || !parsed.models) return;
    const models=new Map(Object.entries(parsed.models).filter(([,rate])=>
      rate && [rate.input_per_million,rate.output_per_million].every(number=>typeof number==='number' && Number.isFinite(number) && number>=0)));
    return {version:parsed.version.trim(),models};
  } catch {return;}
}

export function modelCost(id:string|undefined,usage:ModelUsage|undefined,rates=process.env.AUDIT_COST_RATES) {
  const card=readRates(rates);
  const rate=id ? card?.models.get(id) : undefined;
  if (!card || !rate || !usage || usage.input===null || usage.output===null) return;
  return {version:card.version,units:(usage.input*rate.input_per_million+usage.output*rate.output_per_million)/1_000_000};
}
