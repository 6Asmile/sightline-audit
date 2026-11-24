import type { ImageContent } from '@earendil-works/pi-ai';
import { textLines } from './annotation-box.ts';
import type { Task } from './protocol.ts';
import type { Verification } from './verification.ts';

type Line = { text: string; bbox: number[]; material_id: string; page_index: number };

export function sourceText(image: ImageContent, recognized: unknown[], task: Task, index: number): Line[] {
  const { material_id, page_index } = task.materials[index];
  return textLines(image, recognized).map((line) => ({ ...line, material_id, page_index }));
}

export function extractLiteralFields(check: Verification, task: Task, lines: Line[]) {
  const read = (field: string, value: string, line: Line) => ({ ...line, field, state: value ? 'readable' : 'unreadable', value });
  if (check.kind === 'primary_model') {
    const matches = lines.flatMap((line) => {
      const match = /^主型号\s*[:：]\s*(.*?)\s*$/.exec(line.text);
      return match ? [read('primary_model', match[1], line)] : [];
    });
    return matches.length === 1 ? { readings: matches } : undefined;
  }
  if (check.kind === 'language_phrase') {
    const mode = task.metadata.language_mode;
    if (!['中英文', '双语', '中文', '英文'].includes(String(mode))) return undefined;
    const englishLines = lines.filter((line) => /^keep dry$/i.test(line.text.normalize('NFKC').trim()));
    const chosenEnglish = englishLines.find((line) => line.text.normalize('NFKC').trim() === 'Keep dry') ?? englishLines[0];
    const chosenChinese = lines.find((line) => line.text.normalize('NFKC').trim() === '保持干燥');
    if ((mode !== '中文' && !chosenEnglish) || (mode !== '英文' && !chosenChinese)) return undefined;
    const location = chosenEnglish ?? chosenChinese;
    if (!location) return undefined;
    return { readings: [read('english_phrase', chosenEnglish?.text ?? '', chosenEnglish ?? location),
      read('chinese_phrase', chosenChinese?.text ?? '', chosenChinese ?? location)] };
  }
}

export function checkCarrierReadings(raw: object, lines: Line[]) {
  const readings = (raw as { readings?: unknown }).readings;
  if (!Array.isArray(readings)) return raw;
  return { readings: readings.map((row) => {
    if (row?.state !== 'readable') return row;
    const page = lines.filter((line) => line.material_id === row.material_id && line.page_index === row.page_index);
    // OCR can corroborate the text. It cannot determine which enclosure carries it.
    if (!page.length || page.some((line) => /^型号\s*[:：]/.test(line.text))) return row;
    return { ...row, state: 'unreadable', value: undefined };
  }) };
}
