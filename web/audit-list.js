const columns = {
  audit_unit_id: ['audit_unit_id', 'unit', '商品编号', '编号'],
  sku: ['sku', '商品sku'],
  product_name: ['product_name', 'name', '商品名称', '产品名称'],
  rule_id: ['rule_id', 'rule', '规则编号', '匹配规则', '规则'],
};
const key = value => String(value ?? '').trim().toLowerCase();
const importFields = Object.keys(columns);

function rowFrom(value) {
  const cells = new Map(Object.entries(value).map(([name, cell]) => [key(name), cell]));
  return Object.fromEntries(importFields.map(name => {
    const cell = columns[name].map(alias => cells.get(alias)).find(item => typeof item === 'string' || typeof item === 'number');
    return [name, String(cell ?? '').trim().slice(0, 240)];
  }));
}

function delimit(text, delimiter) {
  const rows = [];
  let row = [];
  let value = '';
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"' && (quoted || !value)) {
      if (quoted && text[index + 1] === '"') { value += '"'; index++; }
      else quoted = !quoted;
    } else if (!quoted && (char === delimiter || char === '\r' || char === '\n')) {
      row.push(value);
      value = '';
      if (char !== delimiter) {
        rows.push(row);
        row = [];
        if (char === '\r' && text[index + 1] === '\n') index++;
      }
    } else value += char;
  }
  if (quoted) throw new Error('清单中有未闭合的引号。');
  rows.push([...row, value]);
  return rows.filter(cells => cells.some(cell => cell.trim()));
}

export function parseAuditList(text, name) {
  const input = text.replace(/^\uFEFF/, '');
  const ext = name.split('.').at(-1).toLowerCase();
  let rows;
  if (ext === 'jsonl') {
    rows = input.split(/\r?\n/).flatMap((line, index) => {
      if (!line.trim()) return [];
      try {
        const value = JSON.parse(line);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
        return [rowFrom(value)];
      } catch { throw new Error('第 ' + (index + 1) + ' 行需要包含一条商品记录。'); }
    });
  } else if (ext === 'csv' || ext === 'txt') {
    const first = input.split(/\r?\n/).find(line => line.trim()) || '';
    const delimiter = ext === 'csv' ? ',' : ['\t', ',', '|'].find(char => first.includes(char));
    const cells = delimiter ? delimit(input, delimiter) : input.split(/\r?\n/).filter(line => line.trim()).map(line => [line]);
    const hasHeader = cells[0]?.some(heading => Object.values(columns).some(aliases => aliases.includes(key(heading))));
    const headings = hasHeader ? cells.shift() : ['sku', 'product_name', 'rule_id'];
    rows = cells.map(values => rowFrom(Object.fromEntries(headings.map((heading, index) => [heading, values[index]]))));
  } else throw new Error('请选择 CSV、JSONL 或 TXT 清单。');

  if (!rows.length) throw new Error('清单里还没有商品。');
  if (rows.length > 500) throw new Error('每次最多导入 500 件商品，请拆分清单。');
  const missing = rows.findIndex(row => !(row.audit_unit_id || row.sku));
  if (missing >= 0) throw new Error('第 ' + (missing + 1) + ' 条商品缺少 SKU 或商品编号。');
  return rows;
}

export function matchAuditItem(row, tasks) {
  const identifier = key(row.audit_unit_id || row.sku);
  const matches = tasks.filter(task => (key(task.audit_unit_id) === identifier || !row.audit_unit_id && key(task.sku) === identifier)
    && (!row.rule_id || [key(task.rule_id), key(task.rule_id + '@' + task.rule_version)].includes(key(row.rule_id))));
  return matches.length === 1 ? matches[0] : undefined;
}

export function auditImportKey(row) {
  return [key(row.audit_unit_id || row.sku), key(row.rule_id)].join(':');
}
