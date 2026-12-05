import { AuditError } from './config.ts';
import { capabilityDefinition, dependencyOrder, engine, type Capability } from './rule-plan.ts';
import { sha256 } from './protocol.ts';

export const capabilityParameters = {
  applicability: { comparison: 'typed', combine: 'all', missing: 'unknown' },
  text_exact: { unicode: 'NFKC', trim: true, case_sensitive: true },
  model_norm: { unicode: 'NFKC', ignore_ascii_space_and_hyphen: true, fold_latin_case: true, preserve: ['O/0', 'I/1'] },
  date_calendar: { calendar: 'gregorian', interval: 'closed', date_source: 'review_date', milliseconds_per_day: 86400000 },
  identifier_format: { digits: '^[0-9]+$', case_sensitive: true },
  unit_math: { representation: 'rational', hundred: 100 },
  visual_matrix: { coordinate_space: 'normalized', min: 0, max: 1, boundary_epsilon: 1e-9 },
  carrier_threshold: { measurement_source: 'metadata', permitted_below: true, outer_carrier: 'outer', undefined_threshold: 'ambiguous' },
} as const satisfies Record<Capability, Record<string, unknown>>;

export type ArtifactRef = { path: string; sha256: string };
export type CapabilityRef = ArtifactRef & { capability: Capability };
export type FrozenCapability<K extends Capability = Capability> = { capability: K; version: string;
  parameters: (typeof capabilityParameters)[K]; requires: CapabilityRef[] };
export type LoadedCapability = FrozenCapability & ArtifactRef;
export const capabilityIds = Object.keys(engine) as Capability[];
const versions = /^\d+\.\d+\.\d+$/u;

export const capabilityPath = (capability: Capability) => `engine/${capability}.json`;
export function capabilityAssets(overrides: unknown) {
  if (overrides !== undefined && (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) ||
      Object.entries(overrides).some(([key, value]) => !Object.hasOwn(engine, key) || typeof value !== 'string' || !versions.test(value))))
    throw new AuditError('invalid_engine_version', '共享能力版本须使用已知能力名及主版.次版.修订号。');
  const selected = overrides as Partial<Record<Capability, string>> | undefined;
  const assets = new Map<Capability, { reference: CapabilityRef; body: string }>();
  for (const capability of dependencyOrder(capabilityIds)) {
    const definition = capabilityDefinition(capability);
    const record: FrozenCapability = { capability, version: selected?.[capability] ?? definition.version,
      parameters: capabilityParameters[capability], requires: definition.requires.map(parent => assets.get(parent)!.reference) };
    const body = JSON.stringify(record, null, 2) + '\n';
    assets.set(capability, { reference: { capability, path: capabilityPath(capability), sha256: sha256(body) }, body });
  }
  return assets;
}

export function verifyCapability(ref: CapabilityRef, asset: FrozenCapability, parents: Map<Capability, CapabilityRef>): LoadedCapability {
  const definition = capabilityDefinition(ref.capability);
  if (!definition || !asset || ref.path !== capabilityPath(ref.capability) || asset.capability !== ref.capability ||
      !versions.test(asset.version) || JSON.stringify(asset.parameters) !== JSON.stringify(capabilityParameters[ref.capability]) ||
      JSON.stringify(asset.requires) !== JSON.stringify(definition.requires.map(parent => parents.get(parent))))
    throw new AuditError('artifact_dependency_mismatch', '共享能力参数或依赖摘要与运行契约不一致。');
  return { ...asset, path: ref.path, sha256: ref.sha256 };
}
