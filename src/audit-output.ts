import { nativeBox } from './annotation-box.ts';
import { AuditError, type Config } from './config.ts';
import { checkEvidence, checkPredictionText, checkSchema, type Prediction, type Task, type Verdict } from './protocol.ts';

export function parseJson(text: string, arraysAllowed: boolean) {
  try {
    const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text);
    const result: unknown = JSON.parse(fenced?.[1] ?? text);
    if (!result || (!arraysAllowed && Array.isArray(result)) || typeof result !== 'object') throw new Error('expected object');
    return result;
  } catch {
    throw new AuditError('model_json_invalid', '模型输出未能解析为 JSON 对象');
  }
}
export function parseModelJson(text: string) { return parseJson(text, false); }

export function parseAuditSubmission(text: string) {
  const fenced = [...text.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/gi)];
  return parseModelJson(fenced.length === 1 ? fenced[0][1] : text);
}

export function restoreEvidenceBoxes(verdict: Verdict) {
  if (!Array.isArray(verdict.evidence)) return verdict;
  return { ...verdict, evidence: verdict.evidence.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const { bbox_2d, ...fact } = item as typeof item & { bbox_2d?: unknown };
    const bbox = nativeBox(bbox_2d);
    return bbox ? { ...fact, bbox } : fact;
  }) };
}


export function checkCompletedPrediction(cfg:Config, task:Task, prediction:Prediction, visualRequired:boolean) {
  checkSchema(cfg,'output',prediction);
  checkPredictionText(prediction);
  checkEvidence(task,prediction.evidence);
  if (visualRequired && prediction.applicability==='applicable' && !prediction.evidence.length)
    throw new AuditError('required_visual_evidence_missing','该结论需要图像证据');
}
