import { randomInt } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

const glyphs = [
  [14, 17, 19, 21, 25, 17, 14], [4, 12, 4, 4, 4, 4, 14],
  [14, 17, 1, 2, 4, 8, 31], [30, 1, 1, 14, 1, 1, 30],
  [2, 6, 10, 18, 31, 2, 2], [31, 16, 16, 30, 1, 1, 30],
  [6, 8, 16, 30, 17, 17, 14], [31, 1, 2, 4, 8, 8, 8],
  [14, 17, 17, 14, 17, 17, 14], [14, 17, 17, 15, 1, 2, 12],
];

function chunk(kind: string, data: Buffer) {
  const type = Buffer.from(kind);
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length, 0);
  type.copy(result, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, data.length + 8)), data.length + 8);
  return result;
}

export function captchaImage(code: string) {
  const width = 158;
  const height = 48;
  const pixels = Buffer.alloc((width + 1) * height, 246);
  for (let y = 0; y < height; y++) pixels[y * (width + 1)] = 0;
  const dot = (x: number, y: number, shade: number) => {
    if (x >= 0 && x < width && y >= 0 && y < height) pixels[y * (width + 1) + x + 1] = shade;
  };
  for (let i = 0; i < 230; i++) dot(randomInt(width), randomInt(height), randomInt(175, 231));
  for (let line = 0; line < 4; line++) {
    const start = randomInt(7, 39);
    const slope = randomInt(-13, 14) / width;
    for (let x = 0; x < width; x++) dot(x, Math.round(start + x * slope), randomInt(155, 215));
  }
  for (const [index, value] of Array.from(code).entries()) {
    const left = 9 + index * 29 + randomInt(-2, 3);
    const top = 8 + randomInt(-4, 5);
    const lean = randomInt(-2, 3);
    const shade = randomInt(22, 78);
    for (const [row, mask] of glyphs[Number(value)].entries()) {
      for (let column = 0; column < 5; column++) {
        if (!(mask & (1 << (4 - column)))) continue;
        for (let y = 0; y < 4; y++) {
          for (let x = 0; x < 4; x++) dot(left + column * 4 + x + Math.round(row * lean / 3), top + row * 4 + y, shade);
        }
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}
