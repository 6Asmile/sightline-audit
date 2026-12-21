import type { ChatMode } from './chat-store.ts';

type Effect = 'read'|'attachment'|'audit'|'write'|'review';
type Portal = 'employee'|'operator';
export type Target='task'|'attachment'|'draft'|'product'|'batch'|'run'|'supplier_case'|'rule'|'feedback'|'release'|'workspace';
type Requirements={
  target:Target;existing:boolean;persists:boolean;preview:boolean;
  reference_types:readonly string[];modes:readonly ChatMode[];changes_existing:boolean;
};
export type Capability = Requirements & {
  effect:Effect; roles:readonly Portal[]; files:boolean; confirmation:boolean; external:boolean; draftOnly?:boolean;
};
export const capabilities = new Map<string,Capability>();
const employee:Portal[]=['employee'], operator:Portal[]=['operator'], both:Portal[]=['employee','operator'];
function group(roles:Portal[], effect:Effect, names:string[], options:Partial<Pick<Capability,'files'|'confirmation'|'external'|'draftOnly'>>={}) {
  for (const name of names) {
    if (capabilities.has(name)) throw new Error('Duplicate capability: '+name);
    capabilities.set(name,{roles,effect,files:false,confirmation:false,external:false,...options,
      target:'task',existing:false,reference_types:[],modes:['full','llm','manual'],changes_existing:false,persists:['audit','write','review'].includes(effect),preview:!!options.draftOnly||['read','attachment'].includes(effect)});
  }
}
group(both,'read',['find_audit_rules','read_supplier_case','read_context_page']);
group(both,'attachment',['read_chat_attachment'],{files:true,external:true});
group(employee,'read',['find_audit_units','list_my_rule_feedback','get_my_workbench_summary','list_supplier_cases',
  'read_audit_batch','read_audit_records','read_audit_rule']);
group(employee,'read',['update_audit_task','inspect_audit_draft','discover_tools']);
group(employee,'write',['commit_audit']);
group(employee,'audit',['recheck_supplier_receipt'],{external:true});
group(employee,'audit',['run_product_audit'],{external:true,draftOnly:true});
group(employee,'audit',['audit_uploaded_product'],{files:true,external:true,draftOnly:true});
group(employee,'write',['save_catalog_product','import_catalog_products'],{files:true,confirmation:true});
group(employee,'write',['register_supplier_receipt'],{files:true});
group(employee,'write',['open_supplier_case'],{external:true});
group(employee,'write',['mark_supplier_case_sent','cancel_supplier_case','submit_rule_feedback','cancel_audit_run'],{confirmation:true});
group(employee,'audit',['retry_audit_run','create_audit_batch','manage_audit_batch'],{external:true,confirmation:true});
group(employee,'review',['review_supplier_receipt'],{confirmation:true});
group(operator,'read',['list_all_supplier_cases','search_audit_runs','read_audit_run','list_rule_feedback','list_releases']);
group(operator,'read',['analyze_rule_text'],{external:true});
group(operator,'audit',['operator_recheck_supplier_case'],{external:true,confirmation:true});
group(operator,'review',['operator_review_supplier_case'],{confirmation:true});
group(operator,'write',['operator_remind_supplier_case','operator_submit_manual_review','operator_handle_rule_feedback'],{confirmation:true});
group(operator,'write',['operator_propose_rule_correction'],{confirmation:true,external:true});

// The object is a prerequisite of an action, never inferred from a user's verb.
const targets=new Map<Target,string[]>([
  ['task',['update_audit_task','discover_tools','read_context_page']],
  ['workspace',['get_my_workbench_summary','list_releases','list_supplier_cases','list_all_supplier_cases','list_my_rule_feedback','list_rule_feedback']],
  ['product',['run_product_audit','find_audit_units','create_audit_batch','open_supplier_case','read_audit_rule']],
  ['draft',['inspect_audit_draft','commit_audit']],
  ['attachment',['read_chat_attachment','audit_uploaded_product','save_catalog_product','import_catalog_products']],
  ['supplier_case',['read_supplier_case','register_supplier_receipt','recheck_supplier_receipt','review_supplier_receipt',
    'mark_supplier_case_sent','cancel_supplier_case','operator_recheck_supplier_case','operator_review_supplier_case','operator_remind_supplier_case']],
  ['run',['read_audit_records','retry_audit_run','cancel_audit_run','read_audit_run','search_audit_runs','operator_submit_manual_review','operator_propose_rule_correction']],
  ['rule',['find_audit_rules','analyze_rule_text','submit_rule_feedback']],
  ['feedback',['operator_handle_rule_feedback']],
  ['batch',['read_audit_batch','manage_audit_batch']]
]);
// The owning service validates the actual references and their relationships.
const references=new Map<Target,string[]>([
  ['task',['issue']],['workspace',['session']],['product',['unit']],['attachment',['file']],
  ['draft',['draft_id']],['supplier_case',['case_id']],['run',['run_id']],['batch',['batch_id']],
  ['rule',['rule','version']],['feedback',['feedback_id']],['release',['release_id']],
]);
const overrides=new Map<string,string[]>([
  ['create_audit_batch',['unit_ids']],['open_supplier_case',['unit','artifact_version','material','page']],
  ['register_supplier_receipt',['case_id','file']],['audit_uploaded_product',['file','rule_ref']],
  ['inspect_audit_draft',['issue','revision']],['find_audit_rules',['query','ref']],['find_audit_units',['query']],
  ['operator_propose_rule_correction',['run_id','unit']],['analyze_rule_text',['text']],
  ['operator_handle_rule_feedback',['id']],['operator_submit_manual_review',['run_id']],
]);
const mutations=new Set(['commit_audit','manage_audit_batch','cancel_audit_run','register_supplier_receipt',
  'mark_supplier_case_sent','cancel_supplier_case','review_supplier_receipt','recheck_supplier_receipt',
  'operator_recheck_supplier_case','operator_review_supplier_case','operator_remind_supplier_case',
  'operator_submit_manual_review','operator_handle_rule_feedback']);
const lookups=new Set(['find_audit_rules','find_audit_units','search_audit_runs','read_audit_records','analyze_rule_text','operator_propose_rule_correction']);
for(const [target,names] of targets) for(const name of names) {
  const cap=capabilities.get(name);
  if(!cap) throw new Error('Unknown capability: '+name);
  cap.target=target;
  cap.reference_types=overrides.get(name)??references.get(target)!;
  cap.changes_existing=mutations.has(name);
  cap.existing=!lookups.has(name)&&!['task','workspace'].includes(target);
}

// Negative constraints can only reduce existing access. They never select a tool,
// grant permission, decide applicability, or supply arguments to the model.
function limitedPage(value?:string) {
  if(!value) return;
  const digit=(v:string)=>'零一二三四五六七八九'.indexOf(v);
  if(/^\d+$/.test(value)) return Number(value);
  const [tens,units]=value.split('十');
  return units===undefined?digit(tens):(tens?digit(tens):1)*10+(units?digit(units):0);
}
export function userLimits(text:string) {
  const request = text.normalize('NFKC').trim()
    .replace(/(?:原文|示例|引文|条款|原话)\s*[:为是]?\s*(?:“[^”]*”|「[^」]*」|"[^"]*")/gu,'');
  const clauses = request.split(/[，,。；;！!？?\n]+/);
  const prohibitions = clauses.flatMap(c=>[...c.matchAll(/(?:不要|(?<![识分区特类])别|无需|不必|暂不|暂缓|先不|禁止|不用|不准|不允许|不可以|请勿|取消授权)([^，。；！？]*)/gu)].map(m=>m[1]));
  const page = /(?:只|仅)(?:看|核对|检查|读|读取|审核|审)?第?\s*([一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九]|\d+)\s*页/u.exec(request);
  // Restrict writes independently from the model's choice to prepare a draft.
  const previewOnly=prohibitions.some(c=>/^(?:正式)?(?:登记|提交|入库|入账|留档)/u.test(c))||/(?:只|仅|先)(?:想|是|能|要|需|需要|做|看|给我)?(?:预览|草拟|试审|草稿)|(?:不要|先不|禁止|暂不|无需|别)(?:正式)?提交/.test(request);
  // Explicit revocation can only narrow permissions, never choose an action.
  const revoked=/(?:撤回|撤销|取消)(?:本次|刚才的|之前的)?(?:提交|登记|写入)?授权|(?:^|[，,。；;！!？?\n])\s*(?:请)?(?:先|立即|现在)?暂停(?:一下|办理|操作|审核|提交|登记)?(?:$|[，,。；;！!？?\n])/u.test(request);
  // Only explicit restrictions narrow access. A page qualifier alone does
  // not forbid a permitted audit of that page.
  const readOnly=clauses.some(c=>/(?:^|\s|请|本次|这次)(?:只读(?!取)|仅限查阅|仅供查阅|(?:只|仅)(?:要|需|需要)?(?:摘录|转录|抄录|看原文))/u.test(c));
  const noTrial=revoked||readOnly||prohibitions.some(c=>/审核|试审|预览|审了|审单|复核|核验|操作|识别|调用|分析|草拟|草稿/.test(c))
    ||/(?:只|仅)(?:想|是|能)?(?:咨询|了解|查看|解释|问问|讨论)/.test(request);
  const each=/(?<!前)(?:每(?:一)?[项次步个]|逐[项次步])(?:操作|调用|执行)?(?:前)?(?:都)?(?:需(?:要)?|要|等|经|由|先|请|征求)?(?:我|本人|用户)?(?:的)?(?:确认|批准|同意|授权)/.test(request);
  const confirmWrite=clauses.some(c=>/(?:登记|提交|写入|入账|入库)(?:之)?前.{0,12}(?:确认|批准|同意|授权)/u.test(c));
  return {
    ...(confirmWrite&&{confirmWrite}),...(each&&{each}),
    previewOnly,noTrial,
    noFiles:prohibitions.some(c=>/读|打开|识别|分析|看|访问|附件|图片|文件/.test(c)) || /不读取附件|不看附件/.test(request),
    noChanges:previewOnly||noTrial||prohibitions.some(c=>/审核|审了|审单|复核|核验|交卷|提交|登记|发出|发送|已发|标记|入库|保存|导入|取消|操作|修改|变更|重试|督办|终审|写入|留档|建单|下单|补证|补拍/.test(c))
      || /(?:只|仅)(?:想|是|能)?(?:咨询|了解|查看|解释|问问|讨论|预览|草拟)/.test(request),
    noClose:prohibitions.some(c=>/结单/.test(c)),
    confirm:each||/请确认|先确认|先问我|先征求/.test(request),
    page:limitedPage(page?.[1])
  };
}

export function permitted(cap:Capability|undefined, role:Portal, mode:ChatMode, limits:ReturnType<typeof userLimits>, accept?:boolean) {
  if (!cap || !cap.roles.includes(role) || !cap.modes.includes(mode)) return false;
  if (cap.effect==='audit' && (limits.noFiles || limits.page && !cap.files)) return false;
  if (cap.files && (limits.noFiles || limits.page && !['audit','attachment'].includes(cap.effect))) return false;
  if (cap.effect==='read' || cap.effect==='attachment') return true;
  if (limits.noChanges&&!(cap.draftOnly&&limits.previewOnly&&!limits.noTrial)) return false;
  if (limits.noClose && !(cap.effect==='review' && accept===false)) return false;
  return true;
}

// An utterance never grants consent. A confirmation comes from the approval endpoint.
export function accessDecision(cap:Capability|undefined, role:Portal, mode:ChatMode, limits:ReturnType<typeof userLimits>,
    phase:'propose'|'execute', approved?:boolean, accept?:boolean) {
  if (!cap || !permitted(cap,role,mode,limits,accept)) return 'denied';
  if (cap.confirmation || limits.confirm || limits.confirmWrite&&cap.effect==='write') {
    if (phase==='propose') return 'confirm';
    if (approved!==true) return 'denied';
  }
  return cap.effect;
}

// Only the model chooses a group. This projection never changes permission checks.
const shelves=new Map([
  ['records','审核记录和重审'],['batch','商品导入和批量审核'],
  ['supplier','供应商补拍和回件'],['workspace','工作概况和规则反馈'],
]);
export const toolGroups=new Map([...shelves.keys()].map(k=>[k,[] as string[]]));
const sectionByTarget=new Map<Target,string>([['run','records'],['supplier_case','supplier'],['batch','batch'],['workspace','workspace']]);
const sectionOverride=new Map([['list_supplier_cases','supplier'],['open_supplier_case','supplier'],
  ['save_catalog_product','batch'],['import_catalog_products','batch'],['create_audit_batch','batch'],['submit_rule_feedback','workspace']]);
for(const [name,cap] of capabilities){
  const section=sectionOverride.get(name)??sectionByTarget.get(cap.target);
  if(section&&cap.roles.includes('employee')) toolGroups.get(section)!.push(name);
}
export const directory=[...shelves].map(([key,label])=>key+' '+label).join('，');
// Availability describes prerequisites, not the model's choice or permission.
export function toolRequirements(names:readonly string[],objects:Partial<Record<Target,'unknown'|'available'|'empty'>>={},
    access?:(name:string)=>string) {
  return names.map(name=>{
    const cap=capabilities.get(name)!;
    return {name,target:cap.target,needs_existing:cap.existing,refs:cap.reference_types,
      ...(cap.existing&&{objects:objects[cap.target]??'unknown'}),permission:access?.(name),
      effect:cap.effect,changes_existing:cap.changes_existing};
  });
}
export function toolShelf(allowed:(name:string)=>boolean=()=>true){
  const hidden=new Set([...toolGroups.values()].flat());
  return {
    visible:(name:string)=>!hidden.has(name),
    catalog:()=>[...shelves].flatMap(([group,label])=>{
      const count=toolGroups.get(group)!.filter(allowed).length;
      return count?[{group,label,count}]:[];
    }),
    reveal(group:string){
      const names=(toolGroups.get(group)??[]).filter(allowed);
      for(const name of names) hidden.delete(name);
      return names;
    },
  };
}
