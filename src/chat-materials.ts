import { execFile } from 'node:child_process';
import { AuditError } from './config.ts';
import type { ChatFile } from './chat-store.ts';
import {sha256,type Material} from './protocol.ts';

// Associate the bytes checked for this selection without adding fields to the protocol.
const revisions=new WeakMap<Material,string>();
export const materialRevision=(page:Material)=>revisions.get(page);

export type Selection = { id: string; role: string; page?: number };
export const materialRoles = ['package_photos', 'certificate_pages', 'product_photos', 'label_photos', 'tag_photos'];
export const fieldNames: Record<string,string> = {
  package_photos:'包装照片',certificate_pages:'证明文件',label_photos:'标签照片',tag_photos:'附签照片',product_photos:'商品实拍',
  market:'销售市场',category:'商品类别',power_mode:'供电方式',declared_model:'申报型号',review_date:'审核日期',
  package_longest_edge_mm:'包装最长边（毫米）',declared_material_number:'申报材料编号',
  declared_capacity_ml:'申报容量（毫升）',declared_height_cm:'申报高度（厘米）',declared_quantity:'申报件数',
  declared_component_models:'申报组件型号',expected_page_count:'证明应有页数',image_color_mode:'图片色彩',
  language_mode:'标注语言',old_model:'原型号',production_date:'生产日期',required_document_version:'要求的证明版本',
  required_faces:'应拍摄的包装面',withdrawal_date:'撤回日期',opening_cut_lines:'开封切线位置',
  'material_context.face_id':'所拍摄的包装面','material_context.source_type':'图片来源',
  'material_context.is_standard_front_view':'是否为标准正视图',
  'scenario.can_disassemble_in_storage':'能否拆开存放','scenario.declared_color_version':'申报颜色',
  'scenario.declared_mark_type':'申报标志类型','scenario.has_outer_package':'是否有外包装',
  'scenario.independent_sale':'是否独立销售','scenario.is_practice_box':'是否为本条所指包装盒','scenario.uses_tag':'是否使用附签',
};
export async function pdfPageCount(bytes:Buffer) {
  const info = await new Promise<string>((resolve,reject)=>{
    const child = execFile('pdfinfo',['-'],{timeout:8000,windowsHide:true,encoding:'utf8'},
      (error,output)=>error ? reject(new AuditError('pdf_page_render_failed','无法读取这份 PDF，请重新导出或上传对应页的照片。')) : resolve(output));
    child.stdin?.on('error',()=>{});
    child.stdin?.end(bytes);
  });
  const pages = Number(/^Pages:\s*(\d+)/m.exec(info)?.[1]);
  if (!Number.isSafeInteger(pages) || pages<1) throw new AuditError('bad_request','无法识别 PDF 页数。');
  return pages;
}

export function catalogRequirement(key:string) {
  const label = fieldNames[key] ?? key.split('.').at(-1)!.replaceAll('_',' ');
  if (key==='opening_cut_lines') return {key,label,scope:'material',type:'line'};
  if (key.startsWith('material_context.')) {
    switch(key) {
      case 'material_context.face_id': return {key,label,scope:'material',type:'choice',
        choices:[['front','正面'],['back','背面'],['left','左侧'],['right','右侧'],['top','顶部'],['bottom','底部']]};
      case 'material_context.source_type': return {key,label,scope:'material',type:'choice',choices:[['photo','实拍'],['design','设计图']]};
      case 'material_context.is_standard_front_view': return {key,label,scope:'material',type:'boolean'};
    }
  }
  return {key,label,scope:'product',type: /_mm$|_cm$|_ml$|_count$|_grams$|_g$|_quantity$/.test(key) ? 'number' :
    /_date$/.test(key) ? 'date' : ['declared_component_models','required_faces'].includes(key) ? 'list' :
    /(?:^|\.)(?:uses_|has_|is_|can_|independent_sale)/.test(key) ? 'boolean' : 'text'};
}

export function validateMaterialDeclarations(metadata:Record<string,unknown>, materials:Material[]) {
  const ids = new Set(materials.map(item=>item.material_id));
  const context = metadata.material_context;
  if (context!==undefined) {
    if (!context || typeof context!=='object' || Array.isArray(context) ||
        !Object.entries(context).every(([id,item])=>ids.has(id) && item && typeof item==='object' && !Array.isArray(item) &&
          (item.is_standard_front_view===undefined || typeof item.is_standard_front_view==='boolean') &&
          (item.source_type===undefined || typeof item.source_type==='string') &&
          (item.face_id===undefined || typeof item.face_id==='string')))
      throw new AuditError('bad_request','请在对应照片旁选择包装面、图片来源或正视图。');
  }
  const lines = metadata.opening_cut_lines;
  const point = (value:unknown) => Array.isArray(value) && value.length===2 && value.every(n=>typeof n==='number' && n>=0 && n<=1);
  if (lines!==undefined && (!Array.isArray(lines) || !lines.every(line=>line && typeof line==='object' &&
    materials.some(item=>item.material_id===line.material_id && item.role==='package_photos' &&
      (line.page_index===undefined || item.page_index===line.page_index)) &&
    point(line.p1) && point(line.p2) && (line.p1[0]!==line.p2[0] || line.p1[1]!==line.p2[1]))))
    throw new AuditError('bad_request','请在对应的包装照片上标出开封线两端。');
}

export async function chatMaterials(selections: Selection[], file: (id: string) => Promise<ChatFile & { bytes: Buffer }>) {
  const materials: Material[] = [];
  const seen = new Set<string>();
  if (!selections.length || selections.length > 12) throw new AuditError('bad_request', '一次正式审核需要 1 至 12 份图片或 PDF 源页。');
  for (const item of selections) {
    if (!materialRoles.includes(item.role)) throw new AuditError('bad_request', '请选择材料的用途。');
    const data = await file(item.id);
    const pdf = data.media_type === 'application/pdf';
    if (!pdf && !['image/jpeg', 'image/png', 'image/webp', 'image/bmp'].includes(data.media_type))
      throw new AuditError('bad_request', '文字已可用于填写申报信息。要核对原页，请上传照片或 PDF。');
    const count = pdf ? await pdfPageCount(data.bytes) : 1;
    const first = item.page ?? 1;
    const last = item.page ?? count;
    if (!Number.isInteger(first) || first < 1 || first > count) throw new AuditError('bad_request', '所选页码超出附件范围，共 '+count+' 页。');
    if (materials.length + last - first + 1 > 12) throw new AuditError('bad_request', '当前规则一次最多审核 12 页，请与员工确认审核范围后指定页码。');
    const digest=sha256(data.bytes);
    for (let page = first; page <= last; page++) {
      const key = item.id + ':' + page;
      if (seen.has(key)) throw new AuditError('bad_request', '同一材料页重复。');
      seen.add(key);
      const material={material_id:item.id,role:item.role,media_type:data.media_type,page_index:page,relative_path:'chat:'+item.id};
      revisions.set(material,digest);
      materials.push(material);
    }
  }
  return materials;
}
