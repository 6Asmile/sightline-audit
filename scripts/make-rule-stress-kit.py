"""Generate two layout variants for each of 60 rules."""
import argparse
import json
import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


def p(text='', role='package_photos', kind='', face='front', source='photo'):
    return dict(text=text, role=role, kind=kind, face=face, source=source)


def cert(text, kind=''):
    return p(text, 'certificate_pages', kind, '', 'document')


def pack(text, kind='', face='front', source='photo'):
    return p(text, kind=kind, face=face, source=source)


def case(label, pages, **meta):
    return label, pages, meta


cases = {
  1:case('reject',[pack('型号　A-171','cropped')],scenario={'has_outer_package':True}),
  2:case('reject',[pack('第一检查面　A-171'),pack('背面设计稿　A-171',face='back',source='design')],required_faces=['front','back']),
  3:case('reject',[cert('第 1 页 / 共 3 页','pdf'),cert('第 3 页 / 共 3 页','pdf')],expected_page_count=3),
  4:case('reject',[p('型号　A-171','tag_photos','detached')],scenario={'uses_tag':True}),
  5:case('reject',[pack('型号　A-171\n材料编号　QLAB-312401','cover-model')],target_field='型号'),
  6:case('reject',[pack('批次号　381701\n序列号　ZZ0187',source='render')]),
  7:case('pass',[pack('型号：a 171\n兼容型号　B-178')],declared_model='A-171'),
  8:case('reject',[pack('组件型号\nB-178　C-760　C-760')],declared_component_models=['B-178','C-760','L-016']),
  9:case('reject',[p('序列号　A-16910','product_photos'),p('序列号　A-16910','product_photos')],declared_quantity=2,scenario={'independent_sale':True}),
  10:case('reject',[pack('主型号　F-620\n兼容型号　F-610')],declared_model='F-610'),
  11:case('pass',[pack('型号：OLD-X9'),cert('型号替代记录\n旧型号 OLD-X9 由新型号 NEW-H7 一对一替代')],old_model='OLD-X9',declared_model='NEW-H7'),
  12:case('reject',[pack('型号　YO-175I')],declared_model='Y0-1751'),
  13:case('pass',[pack('材料编号\nQLAB-004127','cells')]),
  14:case('reject',[pack('批次号　20270229-096')]),
  15:case('reject',[pack('件数　8.5 件')]),
  16:case('reject',[pack('支持地址  http://shop.example.org/manual')]),
  17:case('reject',[pack('启用日　2026-12-02\n截止日　2026-12-01')]),
  18:case('pass',[pack('产品名称　织物收纳盒\nProduct Name　Fabric Bin')],language_mode='双语'),
  19:case('reject',[pack('正面\n材料编号　QLAB-312401'),pack('主型号　N-482',face='back')],declared_model='N-482'),
  20:case('reject',[p('商品本体正面：无标记','product_photos','body'),pack('序列号　A-515810')]),
  21:case('reject',[pack('型号　W-620\n材料编号　QLAB-312401','two-labels')]),
  22:case('reject',[pack('外包装\n材料编号　QLAB-312401','attached')],package_longest_edge_mm=80),
  23:case('reject',[pack('型号　K-530\n材料编号　QLAB-312401','cut')]),
  24:case('reject',[pack('型号　F-610','lower-mark')]),
  25:case('reject',[pack('包装标志','filled-circle')],scenario={'declared_mark_type':'圆标'}),
  26:case('reject',[pack('包装标志','triangle')]),
  27:case('reject',[pack('包装标志','reversed-shapes')]),
  28:case('pass',[pack('包装标志','blue-dot')],scenario={'declared_color_version':'蓝版'},image_color_mode='color'),
  29:case('reject',[pack('包装正面','four-stars')]),
  30:case('reject',[pack('型号　F-610','tiny-mark')]),
  31:case('pass',[pack('仅供练\n习使用')]),
  32:case('reject',[pack('仅供室内使用\n适合室外长期放置')]),
  33:case('reject',[pack('1 连接底座\n3 检查连接\n2 固定主体')]),
  34:case('pass',[pack('使用时不可拆卸\n收纳时可拆卸')],scenario={'can_disassemble_in_storage':True}),
  35:case('reject',[pack('保持干燥\nKeep Dry')],language_mode='双语'),
  36:case('reject',[pack('请倒置')]),
  37:case('pass',[pack('容量　1.25 L')],declared_capacity_ml=1250),
  38:case('reject',[pack('净重　1010 g\n总重　1 kg')]),
  39:case('pass',[pack('可调高度最小值　550 mm\n可调高度最大值　820 mm')],declared_height_cm=82),
  40:case('pass',[pack('填充物 1　33.33%\n填充物 2　33.33%\n填充物 3　33.34%')]),
  41:case('pass',[pack('标称重量　1 kg'),pack('标称重量　990 g',face='back')]),
  42:case('pass',[pack('生产后 30 天内用于练习\n生产日期　2026-08-01')],production_date='2026-08-01'),
  43:case('reject',[cert('合规证明\n签发日　2026-02-14\n页脚 QLAB-312401')]),
  44:case('pass',[cert('有效起始日　2026-08-06\n有效截止日　2026-08-31')]),
  45:case('reject',[cert('覆盖型号　AX-*\n型号系列　AX')],declared_model='AX-160'),
  46:case('reject',[cert('材料编号　QLAB-312401\n有效起始日　2026-01-01\n有效截止日　2027-01-01\n作废')]),
  47:case('reject',[cert('版本　5.2\n材料编号　QLAB-312401')],required_document_version='5.1'),
  48:case('ambiguous',[cert('签发日　2026-08-05\n有效起始日　2026-08-05\n有效截止日　2027-01-01')],withdrawal_date='2026-08-04'),
  49:case('reject',[pack('材料编号　QLAB-312401'),cert('材料编号　QLAB-312402')],declared_material_number='QLAB-312401'),
  50:case('pass',[cert('组件比对矩阵','matrix')],declared_components=[
      {'component_id':'T'+str(idx+1),'model':model} for idx,model in enumerate(['P951','P117','P133','P687','P624','P209'])]),
  51:case('pass',[pack('数字批次号　000801'),cert('合法批次范围　801 至 936\n范围起点　801\n范围终点　936')]),
  52:case('reject',[pack('型号　X-470\n规格　22 mm'),cert('型号　X-470　规格　18 mm\n型号　X-471　规格　22 mm')],declared_model='X-470'),
  53:case('reject',[pack('主型号　X-470\n材料编号　QLAB-312401'),cert('附图\n型号　X-470\n材料编号　QLAB-312402')],declared_model='X-470'),
  54:case('ambiguous',[cert('材料编号　QLAB-312401\n联系方　布林运营部'),cert('材料编号　QLAB-312401\n联系方　南湾品控部')]),
  55:case('pass',[pack('灯具说明')],category='台扇',power_mode='可充电',_applies='not_applicable'),
  56:case('reject',[pack('型号　A-171\n防潮说明')],declared_quantity=2),
  57:case('pass',[pack('外包装\n材料编号　QLAB-312401','attached')]),
  58:case('reject',[pack('型号　OLD-L-510')],production_date='2026-01-01',declared_model='OLD-L-510'),
  59:case('ambiguous',[pack('蓝色练习盒','empty-circle')],scenario={'is_practice_box':True,'declared_color_version':'蓝版'}),
  60:case('ambiguous',[pack('外包装\n型号　A-171','attached')],scenario={'is_practice_box':True},package_longest_edge_mm=41,declared_model='A-171'),
}

branch_cases = {
  7:case('reject',[pack('型号：A-172\n兼容型号　A-171')],declared_model='A-171'),
  10:case('pass',[pack('主型号　F-610\n兼容型号　F-620')],declared_model='F-610'),
  12:case('pass',[pack('型号　Y0-1751')],declared_model='Y0-1751'),
  14:case('pass',[pack('批次号　20280229-096')]),
  15:case('pass',[pack('件数　8 件')]),
  16:case('pass',[pack('支持地址  https://shop.example.org/manual')]),
  17:case('pass',[pack('启用日　2026-12-01\n截止日　2026-12-02')]),
  25:case('pass',[pack('包装标志','empty-circle')],scenario={'declared_mark_type':'圆标'}),
  31:case('reject',[pack('仅供演示使用')]),
  35:case('pass',[pack('保持干燥\nKeep dry')],language_mode='双语'),
  36:case('pass',[pack('请勿倒置')]),
  37:case('reject',[pack('容量　1.24 L')],declared_capacity_ml=1250),
  38:case('pass',[pack('净重　990 g\n总重　1 kg')]),
  39:case('reject',[pack('可调高度最小值　550 mm\n可调高度最大值　820 mm')],declared_height_cm=54),
  40:case('reject',[pack('填充物 1　33.30%\n填充物 2　33.30%\n填充物 3　33.30%')]),
  43:case('pass',[cert('合规证明\n材料编号　QLAB-312401\n签发日　2026-02-14')]),
  44:case('reject',[cert('有效起始日　2026-08-06\n有效截止日　2026-08-30')]),
  47:case('pass',[cert('版本　5.1\n材料编号　QLAB-312401')],required_document_version='5.1'),
  49:case('pass',[pack('材料编号　QLAB-312401'),cert('材料编号　QLAB-312401')],declared_material_number='QLAB-312401'),
  56:case('pass',[pack('型号　A-171\n内含物　收纳盒 2 件')],declared_quantity=2),
  57:case('reject',[pack('材料编号　QLAB-312401','detached')]),
}

W, H = 1200, 900


def draw_page(i, page, font_path, variant=0):
    ink, muted, blue = '#172e3b', '#53676f', '#1769a9'
    background = ['#faf5ed','#edf4f4','#faf8f5'][i % 3]
    im = Image.new('RGB',(W,H),background)
    d=ImageDraw.Draw(im)
    font=ImageFont.truetype(font_path,37)
    small=ImageFont.truetype(font_path,24)
    d.rectangle((0,0,W,97),fill=['#dbe9ef','#e4ece5','#e9e1d7'][i % 3])
    d.text((65,29),'证明材料' if page['role']=='certificate_pages' else '包装与商品材料',fill=ink,font=font)
    d.text((893,39),f'档案  W-{7240+i:04d}',fill=muted,font=small)
    d.text((74,847),'物流记录 K240      处理站点 M07',fill=muted,font=small)
    kind=page['kind']
    if kind=='matrix':
        x0,y0,dx,dy=251,250,121,63
        models=['P951','P117','P133','P687','P624','P209']
        for col,model in enumerate(models):
            d.text((x0+col*dx+28,208),model,fill=ink,font=small)
        for row in range(6):
            d.text((151,y0+row*dy+16),'T'+str(row+1),fill=ink,font=small)
            for col in range(6):
                x,y=x0+col*dx,y0+row*dy
                d.rectangle((x,y,x+dx,y+dy),outline=ink,width=2)
                if row==col:
                    d.ellipse((x+50,y+22,x+72,y+44),fill=ink)
        d.text((152,660),'● 表示有记录，空白表示无记录',fill=ink,font=small)
        return im
    if kind=='cropped':
        d.rectangle((-35,162,874,742),outline=ink,width=7,fill='#fffdf8')
    elif kind=='attached':
        d.rectangle((77,179,555,765),fill='#f4e8d8',outline=ink,width=5)
        d.text((115,222),'外包装',fill=ink,font=font)
        d.line((553,395,692,454),fill=ink,width=7)
        d.rectangle((690,399,1112,515),fill='white',outline=ink,width=4)
        d.text((715,432),page['text'].splitlines()[-1],fill=ink,font=font)
        return im
    elif kind=='two-labels':
        for idx,line in enumerate(page['text'].splitlines()):
            y=195+idx*210
            d.rectangle((113,y,903,y+117),fill='white',outline=ink,width=4)
            d.text((150,y+36),line,fill=ink,font=font)
        return im
    else:
        d.rounded_rectangle((73,150,1115,790),19,fill='#fffdf8',outline=ink,width=4)
    for k,line in enumerate(page['text'].splitlines()):
        x,y=(129 if i % 3!=1 else 183),232+k*81
        if kind=='cells':
            d.rectangle((118,y-12,901,y+53),outline=muted,width=2)
        if i % 3==2:
            d.line((109,y+54,950,y+54),fill='#cbd6d7',width=2)
        d.text((x,y+5),line,fill=ink,font=font)
    if kind=='cover-model':
        d.rectangle((240,228,480,289),fill='#7c8885')
    if kind=='detached':
        d.rounded_rectangle((120,191,789,448),20,outline=ink,width=5)
        d.ellipse((716,355,744,383),outline=ink,width=5)
    if kind=='body':
        d.ellipse((443,388,839,675),fill='#e1e8e4',outline=ink,width=5)
    if kind=='cut':
        d.line((148,264,943,264),fill='#be491f',width=4)
    if kind in {'lower-mark','tiny-mark','empty-circle','filled-circle','blue-dot'}:
        box={'lower-mark':(480,605,570,695),'tiny-mark':(650,247,669,266),'empty-circle':(444,354,605,515),
             'filled-circle':(444,354,605,515),'blue-dot':(444,354,580,490)}[kind]
        d.ellipse(box,outline=ink,width=5,fill={'blue-dot':blue,'filled-circle':ink}.get(kind))
    if kind=='reversed-shapes':
        d.rectangle((300,380,444,524),outline=ink,width=6)
        d.ellipse((642,380,785,524),outline=ink,width=6)
    if kind=='triangle':
        d.line([(492,333),(360,598),(626,598),(492,333)],fill=ink,width=7)
        d.ellipse((683,486,710,513),fill=ink)
    if kind=='four-stars':
        for x in [300,483,666,849]:
            coords=[(x+(55 if k%2==0 else 22)*math.cos(k*math.pi/5-math.pi/2),
                     467+(55 if k%2==0 else 22)*math.sin(k*math.pi/5-math.pi/2)) for k in range(10)]
            d.polygon(coords,fill=ink)
    if variant and kind not in {'cropped', 'cut', 'matrix'}:
        scaled = im.resize((1140, 855), Image.Resampling.LANCZOS)
        im = Image.new('RGB', (W, H), '#e7e8e3')
        im.paste(scaled, (25, 19))
    return im


def write(path, rows):
    path.write_text(''.join(json.dumps(row,ensure_ascii=False)+'\n' for row in rows),encoding='utf-8')


def build(out, font_path):
    assert set(cases)==set(range(1,61))
    (out/'assets').mkdir(parents=True,exist_ok=True)
    tasks,gold=[],[]
    variants = [(i, variant, branch_cases.get(i, definition) if variant else definition)
                for variant in range(2) for i, definition in cases.items()]
    for i,variant,(label,pages,conditions) in variants:
        key=f'stress-r{i:03}' + ('-b' if variant else '')
        row=dict(audit_unit_id=key,sample_id=key,rule_id=f'R{i:03}',rule_version='3.0')
        meta={k:v for (k,v) in conditions.items() if not k.startswith('_')}
        material_context, materials={},[]
        images=[draw_page(i + variant * 61,page,font_path,variant) for page in pages]
        if i==3:
            images[0].save(out/f'assets/{key}.pdf',save_all=True,append_images=images[1:])
        for j,(page,image) in enumerate(zip(pages,images),1):
            material=f'm-{key}-{j}'
            relative=f'assets/{key}.pdf' if i==3 else f'assets/{key}-{j}.png'
            if i!=3:
                image.save(out/relative)
            materials.append(dict(material_id=material,role=page['role'],relative_path=relative,
                                  media_type='application/pdf' if i==3 else 'image/png',page_index=j if i==3 else 1))
            material_context[material]={'source_type':page['source'],'document_id':key if i==3 else material}
            if page['face']:
                material_context[material].update(face_id=page['face'],is_standard_front_view=page['face']=='front')
        if i==23:
            meta['opening_cut_lines']=[dict(material_id=materials[0]['material_id'],p1=[148/W,264/H],p2=[943/W,264/H])]
        tasks.append(dict(row,review_date='2026-08-31',metadata=dict(meta,material_context=material_context),materials=materials))
        gold.append(dict(row,label=label,applicability=conditions.get('_applies','applicable'),case_group='layout-stress'))
    write(out/'inputs.jsonl',tasks)
    write(out/'labels.jsonl',gold)
    matrix=tasks[49]['materials'][0]
    ref={key:matrix[key] for key in ('material_id','page_index')}
    targets=[dict(annotation_id='stress-matrix-cell',audit_unit_id=tasks[49]['audit_unit_id'],**ref,target='组件表矩阵交叉格 T3 与 P133。按图例读取。')]
    short=tasks[12]['materials'][0]
    targets.append(dict(annotation_id='stress-wrapped-id',audit_unit_id=tasks[12]['audit_unit_id'],
      material_id=short['material_id'],page_index=1,target='读取跨行材料编号，定位实际编号值。'))
    occluded=tasks[4]['materials'][0]
    targets.append(dict(annotation_id='stress-occluded-model',audit_unit_id=tasks[4]['audit_unit_id'],
      material_id=occluded['material_id'],page_index=1,target='包装型号值。若不可读，只圈出遮挡区域。'))
    invalid=tasks[14]['materials'][0]
    targets.append(dict(annotation_id='stress-invalid-count',audit_unit_id=tasks[14]['audit_unit_id'],
      material_id=invalid['material_id'],page_index=1,target='件数原文及单位。按件数规则区分有效和非法格式。'))
    for target in targets:
        target.update(value_type='string_or_null',normalization='unicode_nfkc_strip',bbox_format='normalized_xyxy')
    write(out/'targets.jsonl',targets)


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('output',type=Path)
    parser.add_argument('--font',required=True)
    args=parser.parse_args()
    build(args.output,args.font)
