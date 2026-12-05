import { readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readImage } from './audit.ts';
import { AuditError, type Config } from './config.ts';
import { annotate } from './operations.ts';
import { atomicWrite, checkSchema, officialAsync, packagePath, readContained, type Prediction, type Task } from './protocol.ts';
import type { Telemetry } from './telemetry.ts';
import { randomUUID } from 'node:crypto';
import { runPlugin } from './plugins.ts';

type Metric = { all: number; correct: number; accuracy: number | null; correct_decisive_coverage: number | null;
  quality: number | null; machine_review_rate: number | null };
type Annotation = { annotation_id: string; audit_unit_id: string; material_id: string; page_index: number;
  bbox: number[] | null; value: string | null; status: string; label: string };
type EvidenceReport = { metrics?: object; errors: { code: string }[] };
type CustomAnnotation = { input: string; count: number; at: string; file:string };
type AnnotationFailure = Pick<Annotation,'annotation_id'> & {code:string;message?:string};
type Ledger = { rule_id: string; rule_version: string; artifact_sha256: string; build_seconds: string;
  accuracy: string; machine_review_rate: string; shared_capabilities: string };

const runName = /^public-benchmark-[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
const sizeLimit = 16 * 1024 * 1024;
const readJSON = <T>(root: string, file: string) => JSON.parse(readContained(root, file, sizeLimit).toString('utf8')) as T;
const readRows = <T>(root: string, file: string) => readContained(root, file, sizeLimit).toString('utf8')
  .split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line) as T);

export class Benchmarks {
  private readonly annotations = new Map<string, Promise<unknown>>();
  private readonly stop = new AbortController();
  private readonly families = new Map<string, { stamp: string; rows: { group: string; candidate: Metric }[] }>();

  private readonly config: () => Config;
  private readonly telemetry: Telemetry;

  constructor(config: () => Config, telemetry: Telemetry) {
    this.config=config;
    this.telemetry=telemetry;
  }

  async list() {
    const roots = await readdir(this.config().data, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const entries = await Promise.all(roots.filter(dir => dir.isDirectory() && runName.test(dir.name)).map(async ({name}) => {
      const directory = join(this.config().data, name);
      try {
        const quality=readJSON<Metric>(directory,'quality.json');
        if (!quality.all) return;
        const evidence=this.evidence(directory);
        for (const file of ['build_ledger.csv','predictions.jsonl','annotation-score.json']) readContained(directory,file,sizeLimit);
        const complete=this.optional(()=>readJSON<{at:string}>(directory,'completed.json'));
        const annotationErrors=this.optional(()=>readRows<AnnotationFailure>(directory,'annotations.jsonl.errors.jsonl')) ?? [];
        const round=/^public-benchmark-(\d{4})(\d{2})(\d{2})-r(\d+)$/.exec(name);
        const day=round ? round[1]+'-'+round[2]+'-'+round[3] : undefined;
        return {id:name,at:complete?.at ?? (await stat(join(directory,'quality.json'))).mtime.toISOString(),
          day,round:round?Number(round[4]):0,annotationErrors:annotationErrors.length,
           evidenceStatus:evidence ? (evidence.errors.length ? 'error' : 'ready') : 'missing', evidenceErrors:evidence?.errors.length ?? 0};
      } catch { return undefined; }
    }));
    return entries.filter(row=>row!==undefined).sort((a,b)=>
      (b.day??b.at.slice(0,10)).localeCompare(a.day??a.at.slice(0,10)) || b.round-a.round || b.at.localeCompare(a.at));
  }

  private root(id: string) {
    if (!runName.test(id)) throw new AuditError('bad_request', '评估编号无效。');
    return join(this.config().data, id);
  }

  private input(annotation = false) {
    return annotation ? packagePath(this.config(), '03_公开开发集','标注样例','inputs','tasks.jsonl')
      : packagePath(this.config(), '03_公开开发集','inputs','audit_inputs.jsonl');
  }

  private optional<T>(read: () => T) {
    try { return read(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  ledger(id: string): Ledger[] {
    const [header, ...lines] = readContained(this.root(id), 'build_ledger.csv', sizeLimit).toString('utf8').trimEnd().split(/\r?\n/);
    const keys = header.split(',');
    return lines.filter(Boolean).map(line => Object.fromEntries(line.split(',').map((value,index) => [keys[index],value])) as Ledger);
  }

  async recentLedger() {
    const id = (await this.list())[0]?.id;
    return id ? this.ledger(id) : [];
  }

  private evidence(root: string): EvidenceReport | undefined {
    try {
      const report = this.optional(() => readJSON<EvidenceReport>(root,'evidence-retry.json')) ??
        this.optional(() => readJSON<EvidenceReport>(root,'evidence.json'));
      if (report && !Array.isArray(report.errors)) return { errors: [{ code: 'plugin_invalid_output' }] };
      return report;
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof AuditError) return { errors: [{ code: 'plugin_invalid_output' }] };
      if (error instanceof Error && 'code' in error) return { errors: [{ code: 'plugin_report_unreadable' }] };
      throw error;
    }
  }

  private custom(root:string) { return this.optional(()=>readJSON<CustomAnnotation>(root,'annotation-custom.json')); }

  async summary(id: string) {
    const root = this.root(id);
    const quality = readJSON<Metric>(root, 'quality.json');
    const predictions = readRows<Prediction>(root, 'predictions.jsonl');
    const evidence = this.evidence(root);
    const score=(file:string)=>this.optional(()=>readJSON<{score7:number;correct:number;total:number}>(root,file));
    const annotations = this.optional(() => readRows<Annotation>(root, 'annotations.jsonl')) ?? [];
    const annotationRerun = this.optional(() => readRows<Annotation>(root, 'annotations-rerun.jsonl'));
    const stamp = (await stat(join(root,'predictions.jsonl'))).mtime.toISOString();
    let family = this.families.get(id);
    if (family?.stamp !== stamp) {
      family = {stamp, rows:await officialAsync(this.config(), 'quality_families', [this.input(), join(root,'predictions.jsonl'),
        packagePath(this.config(),'03_公开开发集','references','audit_gold.jsonl')])};
      this.families.set(id,family);
    }
    const custom=this.custom(root);
    return { quality, evidence: evidence?.metrics, evidenceStatus: evidence ? (evidence.errors.length ? 'error' : 'ready') : 'missing',
      evidenceErrors: evidence?.errors.length ?? 0, annotation: annotationRerun ? score('annotation-rerun-score.json') : score('annotation-score.json'),
      customAnnotation:custom ? {at:custom.at,count:custom.count,
        rows:readRows<Annotation>(root,custom.file),
        errors:readRows<AnnotationFailure>(root,custom.file+'.errors.jsonl')} : undefined,
      annotations: annotationRerun ?? annotations,
      predictions: predictions.map(({ audit_unit_id, rule_id, rule_version, label, execution_status }) =>
        ({ audit_unit_id, rule_id, rule_version, label, execution_status })),
      annotationRunning: this.annotations.has(id), annotationRerun: Boolean(annotationRerun), families: family.rows };
  }

  plugin(id: string) {
    const root = this.root(id);
    return { plugins: [
      { id: 'quality', enabled: true, report: { metrics: readJSON(root, 'quality.json') } },
      { id: 'evidence', enabled: true, report: this.evidence(root) ?? { errors: [{code:'plugin_report_missing'}] } },
    ], products: {} };
  }

  async retryPlugin(id: string, plugin: unknown) {
    if (plugin !== 'evidence') throw new AuditError('bad_request','请选择证据评估。');
    const root = this.root(id);
    const output = join(root,'predictions.jsonl');
    readContained(root,'predictions.jsonl',sizeLimit);
    const cfg = this.config();
    const report = await runPlugin(cfg,plugin,this.input(),output,packagePath(cfg,'03_公开开发集','references','audit_gold.jsonl'),this.stop.signal);
    await atomicWrite(join(root,'evidence-retry.json'),JSON.stringify(report));
    return report;
  }

  prediction(id: string, unit: string) {
    return readRows<Prediction>(this.root(id), 'predictions.jsonl').find(row => row.audit_unit_id === unit);
  }

  async material(id: string, unit: string, material: string, page: string, annotation: string | null) {
    const root = this.root(id);
    const custom = annotation==='custom' ? this.custom(root) : undefined;
    if (annotation==='custom' && !custom) throw new AuditError('material_missing','自定义标注尚无结果。');
    const input = custom?.input ?? this.input(annotation==='1');
    const files = custom ? [custom.file] : ['annotations-rerun.jsonl','annotations.jsonl'];
    const referenced = annotation ? files.some(file =>
      this.optional(() => readRows<Annotation>(root,file))?.some(row => row.audit_unit_id === unit &&
        row.material_id === material && String(row.page_index) === page)) : Boolean(this.prediction(id,unit));
    if (!referenced) throw new AuditError('material_missing', '这份材料不在本次评估中。');
    const task = (await officialAsync<[Task,boolean][]>(this.config(),'tasks',[input])).find(([row]) => row.audit_unit_id === unit)?.[0];
    const source = task?.materials.find(row => row.material_id === material && String(row.page_index) === page);
    if (!source) throw new AuditError('material_missing', '找不到评估原页。');
    return readImage(dirname(input), source);
  }

  async startAnnotation(id: string, custom?: {input:string;targets:unknown}) {
    if (this.stop.signal.aborted) throw new AuditError('cancelled','标注服务正在关闭。');
    const root = this.root(id);
    readContained(root,'quality.json',sizeLimit);
    if (this.annotations.has(id)) throw new AuditError('busy','标注提取正在运行。');
    const cfg = this.config();
    const input=custom?.input ?? this.input(true);
    const idFile=randomUUID();
    const file=custom ? 'annotations-'+idFile+'.jsonl' : 'annotations-rerun.jsonl';
    const output=join(root,file);
    const targets=custom ? join(root,'annotation-targets-'+idFile+'.jsonl') : packagePath(cfg,'03_公开开发集','标注样例','inputs','targets.jsonl');
    let count=0;
    if (custom) {
      if (typeof custom.targets!=='string' || !custom.targets.trim()) throw new AuditError('bad_request','请选择标注目标 JSONL。');
      let rows:Annotation[];
      try { rows=custom.targets.trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line)); }
      catch { throw new AuditError('bad_request','标注目标需要每行一个 JSON 对象。'); }
      if (!rows.length || rows.length>200) throw new AuditError('bad_request','一次可提取 1 至 200 项标注。');
      const tasks=new Map((await officialAsync<[Task,boolean][]>(cfg,'tasks',[input])).map(([task])=>[task.audit_unit_id,task]));
      for (const row of rows) {
        checkSchema(cfg,'annotation_task',row);
        if (!tasks.get(row.audit_unit_id)?.materials.some(item=>item.material_id===row.material_id && item.page_index===row.page_index))
          throw new AuditError('bad_request','标注目标找不到当前验证材料中的原页。');
      }
      if (new Set(rows.map(row=>row.annotation_id)).size!==rows.length) throw new AuditError('bad_request','标注目标编号有重复。');
      await atomicWrite(targets,custom.targets);
      count=rows.length;
      if (this.annotations.has(id)) throw new AuditError('busy','标注提取正在运行。');
    }
    const trace_id = randomUUID();
    const started = performance.now();
    this.telemetry.record({level:'info',action:'annotation.start',message:'提取标注',trace_id});
    const worker = annotate(cfg,input,targets,join(root,'artifacts'),output,this.stop.signal)
      .then(async result => {
        if (custom) await atomicWrite(join(root,'annotation-custom.json'),JSON.stringify({input,count,file,at:new Date().toISOString()}));
        else {
          const scored=await officialAsync<{correct:number;total:number}>(cfg,'annotation_score',[input,output,
            packagePath(cfg,'03_公开开发集','标注样例','references','annotation_gold.jsonl')]);
          await atomicWrite(join(root,'annotation-rerun-score.json'),JSON.stringify({...scored,score7:scored.total?7*scored.correct/scored.total:0},null,2));
        }
        this.telemetry.record({level:result.errors?'error':'info',action:'annotation.finish',
          message:'标注提取完成', state:result.errors?'error':'completed',trace_id,duration_ms:performance.now()-started});
      })
      .catch(() => this.telemetry.record({level:'error',action:'annotation.finish',message:'标注提取未完成',
        state:'error',trace_id,duration_ms:performance.now()-started}))
      .finally(() => this.annotations.delete(id));
    this.annotations.set(id,worker);
    return { trace_id };
  }

  async close() {
    this.stop.abort();
    await Promise.allSettled(this.annotations.values());
  }
}
