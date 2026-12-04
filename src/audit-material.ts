import { execFile } from 'node:child_process';
import type { ImageContent } from '@earendil-works/pi-ai';
import { AuditError } from './config.ts';
import { readContained, type Material } from './protocol.ts';
export async function readImage(root: string, material: Material): Promise<ImageContent> {
  const bytes = readContained(root, material.relative_path, 12 * 1024 * 1024);
  return renderMaterial(bytes, material.media_type, material.page_index);
}

export async function renderMaterial(bytes: Buffer, mediaType: string, pageIndex = 1): Promise<ImageContent> {
  if (mediaType === 'application/pdf') {
    if (!bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw new AuditError('material_signature_mismatch', '材料文件与申报 PDF 类型不一致');
    const page = String(pageIndex);
    const preview = await new Promise<Buffer>((resolve,reject)=>{
      const child = execFile('pdftoppm',['-f',page,'-l',page,'-singlefile','-scale-to','2500','-png'],
        {encoding:'buffer',maxBuffer:16*1024*1024,timeout:10000,windowsHide:true},(error,stdout)=>{
          if (error?.code==='ENOENT') reject(new AuditError('pdf_renderer_missing','当前无法打开 PDF，可先上传需要审核的页面照片。'));
          else if (error || !stdout.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))
            reject(new AuditError('pdf_page_render_failed','无法打开 PDF 的第 '+page+' 页，请检查文件或上传该页照片。'));
          else resolve(stdout);
        });
      child.stdin?.on('error',()=>{});
      child.stdin?.end(bytes);
    });
    return {type:'image',mimeType:'image/png',data:preview.toString('base64')};
  }
  if (mediaType !== 'image/png' && mediaType !== 'image/jpeg') {
    throw new AuditError('unsupported_media', '当前材料适配器支持 PNG、JPEG 和 PDF');
  }
  const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if ((mediaType === 'image/png' && !png) || (mediaType === 'image/jpeg' && !jpeg)) {
    throw new AuditError('material_signature_mismatch', '材料文件与申报图片类型不一致');
  }
  return { type: 'image', mimeType: mediaType, data: bytes.toString('base64') };
}

export async function mapConcurrent<T, R>(items: T[], concurrency: number, work: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await work(items[index]);
    }
  }));
  return results;
}
