import { AuditError } from './config.ts';
import {measurement,integerWithUnit} from './agent/quantity.ts';
import { decimal, compareRational, isoDate } from './verification.ts';
import { capabilityParameters } from './react-capabilities.ts';
import type { ToolArgs, ToolResult } from './react-tool-registry.ts';

const invalid = (message: string): never => { throw new AuditError('operator_arguments', message); };
const finish = (passed: boolean | null, detail: Record<string, unknown> = {}): ToolResult => ({ ok: true, passed, ...detail });
export function textOperator(operation: string, values: string[], expected: unknown, args: ToolArgs,
  { text, model, identifier } = { text: capabilityParameters.text_exact, model: capabilityParameters.model_norm,
    identifier: capabilityParameters.identifier_format }): ToolResult {
  const useNfkc = args.nfkc !== false;
  const caseSensitive = args.case_sensitive ?? (operation === 'identifier_prefix_digits' ? identifier.case_sensitive : text.case_sensitive);
  const normalizeModel = (value: string) => {
    const normalized = value.normalize(model.unicode).trim();
    const compact = model.ignore_ascii_space_and_hyphen ? normalized.replace(/[ -]/gu, '') : normalized;
    return model.fold_latin_case ? compact.replace(/[A-Z]/gu, letter => letter.toLowerCase()) : compact;
  };
  const normalize = (value: string) => {
    const input = useNfkc ? value.normalize(text.unicode) : value;
    const normalized = text.trim ? input.trim() : input;
    return caseSensitive ? normalized : normalized.toLocaleLowerCase('en-US');
  };
  const actual = values.map(normalize);
  const target = typeof expected === 'string' || typeof expected === 'number' ? normalize(String(expected)) : undefined;
  const reference = target === undefined ? actual.slice(1) : [target];
  switch (operation) {
    case 'exact_equals': return finish(reference.length ? reference.every(text => actual[0] === text) : null, { values: actual, expected });
    case 'contains': return finish(target === undefined ? null : actual.every(text => text.includes(target)), { values: actual, expected });
    case 'model_norm_equals': return finish(reference.length ? reference.every(text => normalizeModel(text) === normalizeModel(actual[0])) : null);
    case 'model_set_contains': {
      const members = new Set(actual.flatMap(text => text.split(/[,;、；，|\s]+/u)).filter(Boolean).map(normalizeModel));
      return finish(target === undefined ? null : members.has(normalizeModel(target)), { members: [...members] });
    }
    case 'model_prefix': return finish(target === undefined ? null : actual.every(text => normalizeModel(text).startsWith(normalizeModel(target))));
    case 'identifier_prefix_digits': {
      if (!target || !Number.isSafeInteger(args.digits) || Number(args.digits) < 1) invalid('Provide a rule-quoted prefix and positive digits.');
      const digits = new RegExp(identifier.digits, 'u');
      return finish(actual.every(text => text.startsWith(target!) && digits.test(text.slice(target!.length)) && text.slice(target!.length).length === args.digits));
    }
    case 'positive_integer_unit': return finish(actual.every(text=>integerWithUnit(text,target)));
    case 'https_url': return finish(actual.every(text => { try { const url = new URL(text); return url.protocol === 'https:' && Boolean(url.hostname) && !/\s/u.test(text); } catch { return false; } }));
    case 'unique_values': return finish(new Set(actual).size === actual.length, { duplicates: actual.filter((text, i) => actual.indexOf(text) !== i) });
    case 'covered_set': {
      const wanted = Array.isArray(expected) ? expected.map(String).map(normalize) : reference;
      return finish(wanted.length ? wanted.every(text => actual.includes(text)) : null, { missing: wanted.filter(text => !actual.includes(text)) });
    }
    case 'ordered_sequence': {
      const wanted = Array.isArray(expected) ? expected.map(String).map(normalize) : [];
      return finish(wanted.length ? JSON.stringify(actual) === JSON.stringify(wanted) : null);
    }
    case 'mapping_pairs_match': {
      if (!Array.isArray(expected)) invalid('metadata_field must point to an array of component/model objects.');
      const rows = expected as Record<string, unknown>[];
      const keys = typeof args.key_field === 'string' ? args.key_field : 'component_id';
      const models = typeof args.value_field === 'string' ? args.value_field : 'model';
      const pairs = rows.map(row => [normalize(String(row[keys])), normalizeModel(String(row[models]))]);
      return finish(pairs.every(([key, model]) => actual.some(text => {
        const tokens = text.split(/[\s:：,，;；|]+/u);
        return tokens.includes(key) && tokens.some(value => normalizeModel(value) === model);
      })), { pairs });
    }
  }
  return invalid('Unknown text operation: ' + operation);
}
export function dateOperator(operation: string, values: string[], reviewDate: string, args: ToolArgs, settings = capabilityParameters.date_calendar): ToolResult {
  const dates = values.map(isoDate);
  const clock = isoDate(reviewDate);
  if(['date_order','in_closed_interval','elapsed_days','cutoff_date_compare'].includes(operation)&&
      (!dates.length||dates.some(d=>!d)))
    return finish(null,{reason:'invalid_date'});
  switch (operation) {
    case 'valid_gregorian': return finish(dates.every(Boolean));
    case 'batch_code_date': return finish(values.every(value => {
      const match = /^(\d{4})(\d{2})(\d{2})(?:-\d+)?$/u.exec(value);
      return Boolean(match && isoDate(match.slice(1, 4).join('-')));
    }));
    case 'date_order': return finish(dates.length < 2 ? null : dates.slice(1).every((value, i) => dates[i]! <= value!));
    case 'in_closed_interval': return finish(dates.length < 2 || !clock ? null : Boolean(dates[0] && dates[1] && dates[0] <= clock && clock <= dates[1]), { review_date: reviewDate });
    case 'elapsed_days': {
      if (!dates[0] || !clock) return finish(null, { reason: 'invalid_date' });
      const days = (Date.parse(clock) - Date.parse(dates[0])) / settings.milliseconds_per_day;
      const threshold = Number(args.threshold);
      if (!Number.isFinite(threshold)) invalid('Provide rule-quoted threshold days.');
      return finish(days >= 0 && days <= threshold, { days, threshold });
    }
    case 'cutoff_date_compare': {
      const cutoff = isoDate(args.cutoff);
      if (!cutoff) invalid('Provide a valid rule-quoted cutoff date.');
      return finish(dates.every(date => Boolean(date && (args.inclusive === false ? date < cutoff! : date <= cutoff!))), { cutoff });
    }
  }
  return invalid('Unknown date operation: ' + operation);
}
type Rational = { n: bigint; d: bigint };
const number = (text: string) => decimal(text.trim().replace(/\s*%$/u, ''));
const quantity=(text:string)=>measurement(text)?.rational;
/** Compare already dimension-checked quantities in their original units. */
export function compareMeasurements(left:string,right:string) {
  const a=quantity(left),b=quantity(right);
  if(!a||!b) throw new AuditError('invalid_quantity','Use complete comparable measurements.');
  const d=compareRational(a,b);
  return d<0n?-1:d>0n?1:0;
}
// Comparison targets belong to binary operations only. They are never
// measurements of an additional item in a sum or a range check.
const scalarChecks=new Map<string,(n:Rational)=>boolean>([
  ['positive',x=>x.n>0n],['nonnegative',x=>x.n>=0n],['negative',x=>x.n<0n],
  ['integer',x=>x.n%x.d===0n],['positive_integer',x=>x.n>0n&&x.n%x.d===0n],
  ['decimal',x=>x.n%x.d!==0n],
]);
const compare=new Map<string,(difference:bigint)=>boolean>([
  ['equal',d=>d===0n],['not_equal',d=>d!==0n],['greater_than',d=>d>0n],['at_least',d=>d>=0n],
  ['less_than',d=>d<0n],['at_most',d=>d<=0n],
]);
const operands = new Map<string,'pair'|'range'|'sum'|'predicate'|'bound'|'total'>([
  ['relative_tolerance','pair'],['absolute_tolerance','pair'],['capacity_equal','pair'],['net_le_gross','pair'],
  ['value_in_range','range'],['percent_sum_100','sum'],['sum_equals','total'],['ratio_percent','total'],
]);
for(const key of scalarChecks.keys()) operands.set(key,'predicate');
for(const key of compare.keys()) operands.set(key,key==='equal'||key==='not_equal'?'pair':'bound');
export const unitOperations=[...operands.keys()];
export function unitOperator(operation: string, inputs: string[], args: ToolArgs, settings = capabilityParameters.unit_math, target?:unknown): ToolResult {
  const mode=operands.get(operation);
  const values=inputs.slice();
  if(!values.length) invalid('Provide at least one measured value.');
  if(target!==undefined) {
    if(typeof target!=='string'&&typeof target!=='number') invalid('Provide one scalar comparison target.');
    if(mode==='pair') values.push(String(target));
    if(mode==='range'||mode==='bound'||mode==='predicate') invalid('Use minimum and maximum for a range, without an expected operand.');
    if(mode==='sum') {
      const goal=number(String(target).normalize('NFKC'));
      if(!goal||goal.n!==BigInt(settings.hundred)*goal.d) invalid('The expected total conflicts with the percentage operation.');
    }
  }
  if(mode==='pair'&&values.length>2) invalid('Use two measurements or one measurement and one comparison target.');
  const hundred = BigInt(settings.hundred);
  const physical=operation==='capacity_equal'?'capacity':operation==='relative_tolerance'||operation==='net_le_gross'?'mass':undefined;
  const parts=values.map(text=>{
    const m=measurement(text);
    if(m?.unit&&physical&&m.unit.dimension!==physical) return;
    return operation==='percent_sum_100'?number(text):m?.rational;
  });
  if (parts.some(part => !part)) return finish(false, { reason: 'invalid_quantity', values });
  const ns = parts as Rational[];
  const [a, b] = ns;
  const encoded = ns.map(({ n, d }) => ({ numerator: String(n), denominator: String(d) }));
  const done = (passed: boolean | null) => finish(passed, { rational_values: encoded });
  const predicate=scalarChecks.get(operation);
  if(predicate) return done(values.every(v=>predicate(measurement(v)!.raw)));
  const comparator=compare.get(operation);
  if(comparator){
    const limit=mode==='pair'?b:quantity(String(args.minimum??args.maximum));
    if(!limit) invalid('Supply a comparison target.');
    return done((mode==='pair'?[a]:ns).every(x=>comparator(compareRational(x,limit!))));
  }
  switch (operation) {
    case 'ratio_percent': {
      const goal=number(String(target));
      if(!goal||ns.length!==2||b.n===0n) invalid('Supply numerator, nonzero denominator and a percentage target.');
      const ratio={n:a.n*b.d*hundred,d:a.d*b.n};
      return {...done(compareRational(ratio,goal!)===0n),percentage:{numerator:String(ratio.n),denominator:String(ratio.d)}};
    }
    case 'sum_equals': {
      const goal=quantity(String(target));
      if(!goal) invalid('Supply a target for the total.');
      const sum=ns.reduce((s,x)=>({n:s.n*x.d+x.n*s.d,d:s.d*x.d}),{n:0n,d:1n});
      return done(compareRational(sum,goal!)===0n);
    }
    case 'absolute_tolerance': {
      const limit=quantity(String(args.threshold));
      if(!a||!b||!limit||limit.n<0n) invalid('Two measurements and a nonnegative absolute tolerance are required.');
      const difference=compareRational(a,b);
      return done(compareRational({n:difference<0n?-difference:difference,d:a.d*b.d},limit!)<=0n);
    }
    case 'relative_tolerance': {
      const tolerance = number(String(args.threshold));
      if (!a || !b || !tolerance || tolerance.n < 0n) invalid('Two quantities and a rule-quoted percentage are required.');
      const diff = compareRational(a, b);
      const distance = { n: diff < 0n ? -diff : diff, d: a.d * b.d };
      const reference = compareRational(a, b) >= 0n ? a : b;
      return done(a.n > 0n && b.n > 0n && compareRational(distance, { n: reference.n * tolerance!.n, d: reference.d * tolerance!.d * hundred }) <= 0n);
    }
    case 'capacity_equal': return done(ns.length < 2 ? null : compareRational(a, b) === 0n);
    case 'net_le_gross': return done(ns.length < 2 ? null : a.n > 0n && compareRational(a, b) <= 0n);
    case 'value_in_range': {
      const min = quantity(String(args.minimum)), max = quantity(String(args.maximum));
      if (!min || !max) invalid('Provide rule-quoted range boundaries.');
      if (compareRational(min!,max!)>0n) throw new AuditError('range_reversed','The lower bound exceeds the upper bound. Check the cited positions and units.');
      return {...done(ns.every(value => compareRational(min!,value)<(args.include_minimum===false?0n:1n)&&
        compareRational(value,max!)<(args.include_maximum===false?0n:1n))),
        rational_bounds:[min!,max!].map(({n,d})=>({numerator:String(n),denominator:String(d)}))};
    }
    case 'percent_sum_100': {
      const denominator = ns.reduce((d, value) => d * value.d, 1n);
      return done(ns.length > 0 && ns.every(value => value.n >= 0n && value.n <= hundred * value.d) &&
        ns.reduce((sum, value) => sum + value.n * (denominator / value.d), 0n) === hundred * denominator);
    }
  }
  return invalid('Unknown arithmetic operation: ' + operation);
}
export function insidePolygon(point: number[], vertices: number[][], boundaryEpsilon = capabilityParameters.visual_matrix.boundary_epsilon) {
  let inside = false;
  for (let i = 0, j = vertices.length - 1; i < vertices.length; j = i++) {
    const [x, y] = point, [a, b] = vertices[i], [c, d] = vertices[j];
    const cross = (x - a) * (d - b) - (y - b) * (c - a);
    if (Math.abs(cross) < boundaryEpsilon && x >= Math.min(a, c) && x <= Math.max(a, c) && y >= Math.min(b, d) && y <= Math.max(b, d)) return 'boundary';
    if ((b > y) !== (d > y) && x < (c - a) * (y - b) / (d - b) + a) inside = !inside;
  }
  return inside ? 'inside' : 'outside';
}
