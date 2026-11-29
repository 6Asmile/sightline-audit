import type { ImageContent } from '@earendil-works/pi-ai';
import { bboxOk } from './protocol.ts';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { projectDir } from './config.ts';

export function nativeBox(value: unknown) {
  if (!Array.isArray(value) || value.length !== 4 || !value.every((coordinate) => Number.isInteger(coordinate) && coordinate >= 0 && coordinate <= 1000)) return undefined;
  const box = value.map((coordinate) => coordinate / 1000);
  return bboxOk(box) ? box : undefined;
}

function imageSize(image: ImageContent) {
  const data = Buffer.from(image.data, 'base64');
  if (image.mimeType === 'image/png' && data.length >= 24 && data.toString('ascii', 12, 16) === 'IHDR') {
    return [data.readUInt32BE(16), data.readUInt32BE(20)];
  }
  if (image.mimeType !== 'image/jpeg' || data[0] !== 0xff || data[1] !== 0xd8) return;
  let index = 2;
  while (index + 8 < data.length && data[index] === 0xff) {
    const marker = data[index + 1];
    if (marker === 0xda || marker === 0xd9) return;
    if (marker === 0xff) { index++; continue; }
    const length = data.readUInt16BE(index + 2);
    if (length < 2 || index + length + 2 > data.length) return;
    if ((marker >= 0xc0 && marker <= 0xcf) && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
      return [data.readUInt16BE(index + 7), data.readUInt16BE(index + 5)];
    }
    index += length + 2;
  }
}

export function textLines(image: ImageContent, ocr: unknown[]) {
  const dimensions = imageSize(image);
  if (!dimensions?.[0] || !dimensions[1]) return [];
  const [width, height] = dimensions;
  const lines: { text: string; bbox: number[] }[] = [];
  for (const item of ocr) {
    const words = (item as { ocr_result?: { words_info?: unknown } } | null)?.ocr_result?.words_info;
    if (!Array.isArray(words)) continue;
    for (const row of words) {
      if (typeof row?.text !== 'string') continue;
      const coordinates = row.location;
      if (!Array.isArray(coordinates) || coordinates.length !== 8 || coordinates.some((point) => typeof point !== 'number' || !Number.isFinite(point))) continue;
      const xs = coordinates.filter((_, index) => index % 2 === 0);
      const ys = coordinates.filter((_, index) => index % 2 === 1);
      const box = [Math.min(...xs) / width, Math.min(...ys) / height, Math.max(...xs) / width, Math.max(...ys) / height];
      if (bboxOk(box)) lines.push({ text: row.text, bbox: box });
    }
  }
  return lines;
}

export function matrixCellBox(image:ImageContent, ocr:unknown[], target:string) {
  const keys=[...new Set(target.match(/[A-Za-z][A-Za-z0-9_-]*\d+[A-Za-z0-9_-]*/g) ?? [])];
  if (keys.length!==2) return;
  const readings=textLines(image,ocr);
  const bounds=keys.map(key=>readings.filter(line=>line.text.normalize('NFKC').trim().toUpperCase()===key.toUpperCase()));
  if (bounds.some(rows=>rows.length!==1)) return;
  const [row,column]=bounds.map(([line])=>line.bbox);
  const x=(column[0]+column[2])/2, y=(row[1]+row[3])/2;
  if (x<=row[2] || y<=column[3]) return;
  const result=spawnSync(process.platform==='win32'?'python':'python3',['-I','-B',join(projectDir,'scripts','matrix-cell.py')],{
    input:JSON.stringify({image:image.data,x,y}),encoding:'utf8',timeout:2500,maxBuffer:2048,windowsHide:true,
  });
  if (result.status!==0) return;
  const found=JSON.parse(result.stdout) as unknown;
  if (bboxOk(found)) return found;
}

export function textLineBox(image: ImageContent, ocr: unknown[], value: string) {
  const comparable = (raw: string) => raw.normalize('NFKC').replace(/\s/g, '');
  const matches = textLines(image, ocr).filter((line) => comparable(line.text) === comparable(value)).map((line) => line.bbox);
  return matches.length === 1 ? matches[0] : undefined;
}
