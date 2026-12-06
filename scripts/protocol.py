"""Adapter for the published O2 validation and scoring functions."""
import json
import re
import sys

sys.path.insert(0, sys.argv[1])
from contracts import bbox_ok, iou, nonempty, prediction_errors, read_rows, regular_bytes, strict_loads, visual_evidence_required
from quality import gate, index_inputs, metric, score_annotations
from artifact_hash import path_digest


def rule_group(row):
    import re
    key = row['rule_id']
    if key == 'B001':
        return key + '@' + row['rule_version']
    match = re.fullmatch(r'R(0[0-5][0-9]|060)', key)
    number = int(match[1]) if match else 0
    if number:
        bounds = (6, 12, 18, 24, 30, 36, 42, 48, 54, 60)
        return f'F{next(i for i, bound in enumerate(bounds, 1) if number <= bound):02}'
    return key + '@' + row['rule_version']


def by_group(inputs, references, outputs, versions=None):
    groups = {}
    for ref in references:
        groups.setdefault(rule_group(ref), []).append(ref)
    return [
        {'group': group, **{name: metric(gold, [r for r in rows if isinstance(r, dict) and r.get('audit_unit_id') in ids],
                                        inputs, (versions or {}).get(name))
                            for name, rows in outputs.items()}}
        for group, gold in sorted(groups.items())
        for ids in [{ref['audit_unit_id'] for ref in gold}]
    ]


def compare(inputs, baseline, candidate, references, plan=None):
    tasks = index_inputs(inputs)
    versions = (plan or {}).get('versions', {})
    selected = set(plan['repair_ids'] + plan['protected_ids']) if plan else None
    if selected is not None:
        references = [r for r in references if r['audit_unit_id'] in selected]
        if {r['audit_unit_id'] for r in references} != selected:
            raise ValueError('Public reference coverage differs from comparison plan')
    old = metric(references, baseline, tasks, versions.get('baseline'))
    new = metric(references, candidate, tasks, versions.get('candidate'))
    old_ok, new_ok = set(old['correct_ids']), set(new['correct_ids'])
    result = {
        'baseline': old, 'candidate': new,
        'fixed_ids': sorted(new_ok - old_ok), 'new_error_ids': sorted(old_ok - new_ok),
        'unchanged_ids': sorted(set(old['outcomes']) - (old_ok ^ new_ok)),
        'families': by_group(tasks, references, {'baseline': baseline, 'candidate': candidate}, versions),
    }
    if plan:
        repair = set(plan['repair_ids'])
        protected = set(plan['protected_ids'])
        if not repair or repair & protected:
            raise ValueError('Regression must select a disjoint, nonempty changed cohort')
        groups = {name: [r for r in references if r['audit_unit_id'] in ids]
                  for name, ids in [('repair', repair), ('protected', protected)]}
        outputs = {f'{version}_{name}': [row for row in predictions if row['audit_unit_id'] in ids]
                   for version, predictions in [('baseline', baseline), ('candidate', candidate)]
                   for name, ids in [('repair', repair), ('protected', protected)]}
        new_rules = [r for r in groups['repair']
                     if r['rule_id']+'@'+r['rule_version'] not in versions['baseline']] if 'baseline' in versions else []
        if protected and not new_rules:
            formal = gate(groups['repair'], tasks, groups['protected'], tasks, outputs, versions)
            result.update(gate=formal, formal_eligible=formal['promotion_eligible'])
        else:
            result['formal_eligible'] = False
            if not plan.get('workbench') or (new_rules and not plan.get('allow_new')):
                result['gate'] = {'comparison_inputs_valid': False, 'promotion_eligible': False,
                                  'new_execution_failure_ids': [], 'sets': {}}
            else:
                comparable = [r for r in groups['repair'] if r not in new_rules]
                old_repair = metric(comparable, outputs['baseline_repair'], tasks, versions.get('baseline'))
                new_repair = metric(comparable, outputs['candidate_repair'], tasks, versions.get('candidate'))
                new_rule_metric = metric(new_rules, outputs['candidate_repair'], tasks, versions.get('candidate'))
                initial = metric(groups['protected'], outputs['baseline_protected'], tasks, versions.get('baseline'))
                current = metric(groups['protected'], outputs['candidate_protected'], tasks, versions.get('candidate'))
                dropped = sorted(set(initial['correct_ids']) - set(current['correct_ids']))
                failures = [uid for uid, outcome in new['outcomes'].items() if outcome in ('invalid','missing','error')
                            and old['outcomes'].get(uid) not in ('invalid','missing','error')]
                valid = not (new['invalid'] or new['missing'] or old['invalid'] or old_repair['missing'] or initial['missing'] or
                             any(row[key] for row in (old, new) for key in ('extraneous', 'unidentified_invalid_records')))
                if comparable and protected:
                    comparable_ids = {row['audit_unit_id'] for row in comparable}
                    comparable_outputs = dict(outputs)
                    for name in ('baseline_repair', 'candidate_repair'):
                        comparable_outputs[name] = [row for row in outputs[name] if row['audit_unit_id'] in comparable_ids]
                    existing_eligible = gate(comparable, tasks, groups['protected'], tasks, comparable_outputs, versions)['promotion_eligible']
                else:
                    existing_eligible = (not comparable or new_repair['accuracy'] >= old_repair['accuracy'] - 1e-12) and not dropped
                result['gate'] = {'comparison_inputs_valid': valid,
                                  'promotion_eligible': valid and existing_eligible and not failures
                                  and new_rule_metric['correct'] == len(new_rules),
                                  'new_execution_failure_ids': failures,
                                  'sets': {'repair': {'baseline': old_repair, 'candidate': new_repair},
                                           'protected': {'baseline': initial, 'candidate': current, 'new_error_ids': dropped}}}
    return result


def main(command, *paths):
    if command == 'rows':
        return read_rows(paths[0], missing_ok=False)
    if command == 'build_rule_rows':
        rows = []
        for number, line in enumerate(regular_bytes(paths[0]).splitlines(), 1):
            if not line.strip():
                continue
            try:
                rows.append({'line': number, 'rule': strict_loads(line.decode('utf-8-sig' if number == 1 else 'utf-8'))})
            except (ValueError, RecursionError):
                identifier = re.search(rb'"rule_id"\s*:\s*"([A-Z][A-Z0-9-]{0,31})"', line)
                rows.append({'line': number, 'rule_id': identifier[1].decode('ascii') if identifier else None, 'code': 'invalid_json'})
        return rows
    if command == 'json':
        return strict_loads(regular_bytes(paths[0]).decode('utf-8'))
    if command == 'tasks':
        tasks = index_inputs(read_rows(paths[0], missing_ok=False))
        return [[task, visual_evidence_required(task, 'applicable')] for task in tasks.values()]
    if command == 'hash':
        return path_digest(paths[0])
    if command in ('quality', 'quality_subset'):
        inputs, outputs, references = [read_rows(path, missing_ok=False) for path in paths]
        if command == 'quality_subset':
            selected = {task['audit_unit_id'] for task in inputs}
            references = [r for r in references if r['audit_unit_id'] in selected]
            if {r['audit_unit_id'] for r in references} != selected:
                raise ValueError('Public reference coverage differs from plugin inputs')
        return metric(references, outputs, inputs)
    if command == 'quality_families':
        inputs, outputs, references = [read_rows(path, missing_ok=False) for path in paths]
        return by_group(index_inputs(inputs), references, {'candidate': outputs})
    if command == 'compare':
        datasets = [read_rows(path, missing_ok=False) for path in paths[:4]]
        plan = strict_loads(regular_bytes(paths[4]).decode('utf-8')) if len(paths) == 5 else None
        return compare(*datasets, plan)
    if command == 'annotation_score':
        inputs, outputs, references = [read_rows(path, missing_ok=False) for path in paths]
        _, details = score_annotations(references, outputs, inputs)
        expected = {row['annotation_id']: row['expected_bbox'] for row in references}
        for detail in details:
            boxes = [row.get('bbox') for row in outputs if row.get('annotation_id') == detail['annotation_id']]
            detail['iou'] = iou(expected[detail['annotation_id']], boxes[0]) if len(boxes) == 1 and bbox_ok(boxes[0]) else None
        return {'total': len(details), 'correct': sum(detail['correct'] for detail in details), 'details': details}
    if command == 'evidence':
        inputs, outputs = [read_rows(path, missing_ok=False) for path in paths]
        tasks = index_inputs(inputs)
        return [
            [row, prediction_errors(row, tasks[row['audit_unit_id']])]
            if isinstance(row, dict) and nonempty(row.get('audit_unit_id')) and row['audit_unit_id'] in tasks
            else [row, ['unknown_audit_unit']]
            for row in outputs
        ]
    raise ValueError('Unknown protocol command')


try:
    print(json.dumps(main(*sys.argv[2:]), ensure_ascii=True, allow_nan=False))
except (ValueError, OSError) as error:
    sys.exit(str(error))
