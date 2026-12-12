import { execFile } from 'node:child_process';
import type { IncomingMessage } from 'node:http';
import { extname, join } from 'node:path';
import { renderMaterial } from './audit.ts';
import { AuditError, projectDir } from './config.ts';

export type IntakeFile = { name: string; type: string; bytes: Buffer };
const mb = 1024 * 1024;
const formats: Record<string, string> = {
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
  '.json': 'application/json', '.jsonl': 'application/x-ndjson', '.xml': 'application/xml',
  '.yaml': 'text/yaml', '.yml': 'text/yaml',
};
export const textMedia = new Set(Object.values(formats).filter(type => !type.startsWith('image/') && type !== 'application/pdf'));
function decodeText(bytes:Buffer) {
  if (bytes[0]===0xff && bytes[1]===0xfe) return new TextDecoder('utf-16le',{fatal:true}).decode(bytes);
  if (bytes[0]===0xfe && bytes[1]===0xff) return new TextDecoder('utf-16be',{fatal:true}).decode(bytes);
  if (bytes.includes(0)) throw new Error('Unexpected binary data');
  try {return new TextDecoder('utf-8',{fatal:true}).decode(bytes);}
  catch {return new TextDecoder('gb18030',{fatal:true}).decode(bytes);}
}

function readableText(bytes:Buffer) {
  try {return Boolean(decodeText(bytes).length);}
  catch {return false;}
}

const archive = /\.(zip|7z|rar|tar|tgz|tbz2|txz|gz|bz2|xz)$/i;
let unpacking = 0;

function check(name: string, bytes: Buffer): IntakeFile {
  const extension = extname(name).toLowerCase();
  if (/^\.(exe|msi|bat|cmd|ps1|dll|com|scr)$/.test(extension))
    throw new AuditError('chat_file_type', '可执行文件无法作为审核材料，请改传截图、PDF 或原始文件。');
  const type = formats[extension];
  if (!type) throw new AuditError('chat_file_type', '可上传 PNG/JPEG/WebP/BMP、PDF、DOCX/XLSX、文本，或 ZIP、7Z、RAR、TAR、GZ、BZ2、XZ 材料包。');
  const correct = type === 'image/webp' ? bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP'
    : type === 'image/bmp' ? bytes.toString('ascii',0,2) === 'BM' : type.startsWith('application/vnd.openxmlformats') ? bytes.subarray(0, 4).equals(Buffer.from('504b0304','hex')) : type === 'application/pdf' ? bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))
    : type === 'image/png' ? bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    : type === 'image/jpeg' ? bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) : readableText(bytes);
  if (!bytes.length || !correct) throw new AuditError('chat_file_type', name + ' 为空或内容与扩展名不符。');
  return { name, bytes, type };
}

async function pythonOutput(script: string, args: string[], bytes: Buffer, maxBuffer: number) {
  return new Promise<string>((resolve, reject) => {
    const worker = execFile(process.platform === 'win32' ? 'python' : 'python3',
      ['-I', '-B', '-X', 'utf8', join(projectDir, 'scripts', script), ...args],
      { timeout: 20000, maxBuffer, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => error ? reject(new AuditError('chat_file_type', '暂时无法打开这份材料，可以先上传需要审核的页面照片。')) : resolve(stdout));
    worker.stdin!.on('error', () => {});
    worker.stdin!.end(bytes);
  });
}

export async function renderChatPage(bytes: Buffer, type: string, page: number) {
  if (type !== 'image/webp' && type !== 'image/bmp') return renderMaterial(bytes, type, page);
  const photo = JSON.parse(await pythonOutput('chat_photo.py', [type === 'image/webp' ? 'WEBP' : 'BMP'], bytes, 26 * mb));
  if (photo.error) throw new AuditError('chat_file_type', photo.error);
  return { type: 'image' as const, mimeType: 'image/png', data: String(photo.data) };
}

export async function readDeclaration(name: string, bytes: Buffer, offset: number) {
  const extension = extname(name).toLowerCase();
  if (extension === '.docx' || extension === '.xlsx') {
    const result = JSON.parse(await pythonOutput('chat_office.py', [extension.slice(1), String(offset)], bytes, 100000));
    if (result.error) throw new AuditError('chat_file_type', result.error);
    return { name, ...result };
  }
  const text = decodeText(bytes);
  let end = Math.min(text.length, offset + 6000);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return { name, text: text.slice(offset, end), next_offset: end < text.length ? end : null };
}

export async function readCatalogTable(name: string, bytes: Buffer): Promise<Record<string,string>[]> {
  const extension = extname(name).toLowerCase();
  if (extension !== '.csv' && extension !== '.xlsx') throw new AuditError('bad_request', '请选择本会话中的 CSV 或 XLSX 清单。');
  const source = extension === '.csv' ? Buffer.from(decodeText(bytes)) : bytes;
  const result = JSON.parse(await pythonOutput('chat_office.py', [extension.slice(1), 'catalog'], source, 3 * mb));
  if (result.error) throw new AuditError('bad_request', result.error);
  return result.rows;
}

async function expand(name: string, bytes: Buffer) {
  if (unpacking >= 2) throw new AuditError('busy', '正在处理其他材料包，请稍后重试。');
  unpacking++;
  try {
    const output = await pythonOutput('chat_archive.py', [name.toLowerCase()], bytes, 46 * mb);
    const payload = JSON.parse(output);
    if (payload.error) throw new AuditError('chat_file_type', payload.error);
    const files = (payload.members as { name: string; data: string }[]).map(entry => check(name + ' / ' + entry.name, Buffer.from(entry.data, 'base64')));
    return { files, skipped: payload.skipped as string[] };
  } finally { unpacking--; }
}

export async function validationZip(encoded: string) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length > 60 * mb) {
    throw new AuditError('bad_request', '请选择 44 MiB 以内的 ZIP 材料包。');
  }
  const bytes=Buffer.from(encoded,'base64');
  if (bytes.length > 44 * mb) throw new AuditError('bad_request','ZIP 材料包最多 44 MiB。');
  const payload=JSON.parse(await pythonOutput('chat_archive.py',['materials.zip','--validation'],bytes,62 * mb));
  if (payload.error) throw new AuditError('bad_request',payload.error);
  return (payload.members as {name:string;data:string}[]).map(file=>({path:file.name,data:file.data}));
}

export async function receiveFiles(request: IncomingMessage, filename: string | null, allowArchive: boolean) {
  const cleaned = filename?.replace(/[\u0000-\u001f\u007f/\\]/g, ' ').trim();
  const suffix = extname(cleaned ?? '');
  const name = cleaned && cleaned.length > 160 && suffix.length < 160
    ? cleaned.slice(0, 160 - suffix.length) + suffix : cleaned;
  if (!name) throw new AuditError('bad_request', '文件名无效。');
  const packed = archive.test(name);
  if (packed && !allowArchive) throw new AuditError('chat_file_type', '此入口每次登记一份回件。可在 Agent 会话上传材料包并指定回件。');
  const limit = (packed ? 16 : 8) * mb;
  const sizeError = () => new AuditError('chat_file_size', '文件超过 ' + limit / mb + ' MB，请拆分后上传。');
  if (Number(request.headers['content-length']) > limit) throw sizeError();
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw sizeError();
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  return packed ? expand(name, bytes) : { files: [check(name, bytes)], skipped: [] as string[] };
}

export async function cropChatImage(data:string,bbox:number[]) {
  if (bbox.length!==4 || !bbox.every(n=>Number.isFinite(n) && n>=0 && n<=1) || bbox[0]>=bbox[2] || bbox[1]>=bbox[3])
    throw new AuditError('invalid_bbox','请检查放大区域的边界。');
  const cropped=await pythonOutput('react-crop.py',[],Buffer.from(JSON.stringify({image:data,bbox})),20*mb);
  return {type:'image' as const,mimeType:'image/png',data:JSON.parse(cropped) as string};
}
