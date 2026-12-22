/**
 * Test data files. The Excel workbook is for people, the JSON file is for the
 * runner, and CSV is there for tools that need it. All hold the same rows.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeXlsx, readXlsx, sheetNamer, STYLE } from '../core/xlsx.js';
import { decodeCell } from './cells.js';
import { contractFields } from './contracts.js';

export const FRONT = ['run', 'case_id', 'operation', 'type', 'scenario', 'fault'];
export const BACK = ['auth', 'expected_status', 'check_contract', 'expect_field', 'expect_value', 'expect_text', 'source'];
export const FIXED = new Set([...FRONT, ...BACK, 'order']);
const WIDTHS = { run: 6, order: 8, case_id: 20, operation: 30, type: 10, scenario: 46, fault: 20, auth: 8, expected_status: 16, check_contract: 15, expect_field: 18, expect_value: 18, expect_text: 18, source: 28 };
const GUIDE = 'Guide';
const CONTRACTS = 'Contracts';
const LISTS = 'Lists';
const MAX_CONTRACT_ROWS = 20_000;

const isBlank = v => v === undefined || v === null || v === '';
const rank = name => ['path.', 'query.', 'header.', 'body'].findIndex(p => name.startsWith(p));
const rankOf = name => (rank(name) === -1 ? 9 : rank(name));

/** Input columns used by a set of rows: path, query, header, body, then the user's own. */
export function inputColumns(rows, extra = []) {
  const names = new Set();
  for (const row of rows) for (const name of Object.keys(row)) if (!FIXED.has(name)) names.add(name);
  for (const name of extra) if (!FIXED.has(name)) names.add(name);
  return [...names].map((name, i) => ({ name, i })).sort((a, b) => rankOf(a.name) - rankOf(b.name) || a.i - b.i).map(c => c.name);
}

/** Drop blank cells and put the columns in a stable order. */
export function tidyRow(row) {
  const out = {};
  for (const name of [...FRONT, ...Object.keys(row).filter(k => !FIXED.has(k)), ...BACK]) {
    if (!isBlank(row[name])) Object.defineProperty(out, name, { value: row[name], enumerable: true, writable: true, configurable: true });
  }
  return out;
}

export const toJson = rows => `[\n${rows.map(r => `  ${JSON.stringify(tidyRow(r))}`).join(',\n')}\n]\n`;

/** Text is quoted (so Newman keeps "007" as text) and never starts with a formula character. */
export function toCsv(rows) {
  const headers = [...FRONT, ...inputColumns(rows), ...BACK];
  const quote = text => `"${text.replace(/"/g, '""')}"`;
  const safe = (text, name) => (!FIXED.has(name) && /^[=+\-@\t\r]/.test(text) ? `<text:${text}>` : text);
  const cell = (value, name) => (isBlank(value) ? '' : typeof value === 'string' ? quote(safe(value, name)) : String(value));
  return `${[headers.map(quote).join(','), ...rows.map(row => headers.map(h => cell(row[h], h)).join(','))].join('\r\n')}\r\n`;
}

export function parseCsv(text) {
  const records = [];
  let record = [];
  let value = '';
  let quoted = false;
  const source = text.replace(/^\ufeff/, '');
  // Excel writes ";" in countries that use a decimal comma
  const separator = (source.split(/\r?\n/, 1)[0].match(/;/g) || []).length > (source.split(/\r?\n/, 1)[0].match(/,/g) || []).length ? ';' : ',';
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (source[i + 1] === '"') { value += '"'; i++; } else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === separator) { record.push(value); value = ''; }
    else if (ch === '\n') { record.push(value.replace(/\r$/, '')); records.push(record); record = []; value = ''; }
    else value += ch;
  }
  if (value !== '' || record.length > 0) { record.push(value); records.push(record); }
  return records;
}

function rowsFromTable(table, where) {
  const headers = (table[0] || []).map(h => String(h ?? '').trim());
  const repeated = headers.find((h, i) => h !== '' && headers.indexOf(h) !== i);
  if (repeated) throw new Error(`${where} has two "${repeated}" columns`);
  const rows = [];
  table.slice(1).forEach((record, index) => {
    const row = {};
    headers.forEach((name, i) => {
      if (name !== '' && !isBlank(record[i])) Object.defineProperty(row, name, { value: record[i], enumerable: true, writable: true, configurable: true });
    });
    if (Object.keys(row).length > 0) rows.push({ row, line: index + 2 });
  });
  return { headers, rows };
}

/**
 * @returns {Promise<{ rows: object[], origins: string[], columns: Map<string, string[]>, otherSheets: Array }>}
 *   origins[i] says where row i is, e.g. "orders, row 5"
 */
export async function loadTestData(file) {
  const extension = path.extname(file).toLowerCase();
  if (extension === '.json') {
    let rows;
    try { rows = JSON.parse(await fs.readFile(file, 'utf8')); } catch (error) { throw new Error(`${path.basename(file)} is not valid JSON (${error.name})`); }
    if (!Array.isArray(rows) || rows.some(r => r === null || typeof r !== 'object' || Array.isArray(r))) throw new Error(`${path.basename(file)} must be a list of rows`);
    return { rows, origins: rows.map((_, i) => `row ${i + 1}`), columns: new Map(), otherSheets: [] };
  }
  if (extension === '.csv') {
    const { rows } = rowsFromTable(parseCsv(await fs.readFile(file, 'utf8')), path.basename(file));
    return { rows: rows.map(r => r.row), origins: rows.map(r => `line ${r.line}`), columns: new Map(), otherSheets: [] };
  }
  if (extension !== '.xlsx') throw new Error('Test data must be an .xlsx, .json or .csv file');

  const all = [];
  const otherSheets = [];
  const columns = new Map();
  for (const sheet of readXlsx(await fs.readFile(file))) {
    const header = (sheet.rows[0] || []).map(h => String(h ?? '').trim());
    if (!header.includes('case_id') || !header.includes('operation') || !header.includes('expected_status')) {
      if (![GUIDE, CONTRACTS, LISTS].includes(sheet.name)) otherSheets.push(sheet);
      continue;
    }
    columns.set(sheet.name, header.filter(h => h !== '' && !FIXED.has(h)));
    let last = 0;
    rowsFromTable(sheet.rows, `Sheet "${sheet.name}"`).rows.forEach(({ row, line }) => {
      const order = isBlank(row.order) ? NaN : Number(row.order);
      if (Number.isFinite(order)) last = order; // a new row without a number runs right after the one above it
      delete row.order;
      all.push({ row, order: last, origin: `sheet "${sheet.name}", row ${line}` });
    });
  }
  if (columns.size === 0) throw new Error('No test data sheet found: a sheet needs the columns case_id, operation and expected_status');
  all.sort((a, b) => a.order - b.order); // stable
  return { rows: all.map(r => r.row), origins: all.map(r => r.origin), columns, otherSheets };
}

function guideRows(info) {
  const line = (a, b) => [{ v: a, s: STYLE.text }, { v: b, s: STYLE.wrap }];
  return [
    [{ v: `${info.title} - test data`, s: STYLE.title }],
    [],
    line('Edit here', 'Each row is one test case. Each sheet holds one part of the API.'),
    line('Before running', 'Run sync_test_data (or "swagger-to-postman sync"). It updates the JSON file that Postman and Newman read, the test plan, the test cases in the tech spec and the BDD file, and checks this data.'),
    [],
    [{ v: 'Column', s: STYLE.header }, { v: 'Meaning', s: STYLE.header }],
    line('run', 'Y runs the case, N leaves it out.'),
    line('order', 'Running order across all sheets. Leave it blank in a new row to run it right after the row above.'),
    line('operation', 'The request in the collection. Choose it from the list.'),
    line('type', 'positive: valid data that must work. negative: a fault that must be refused.'),
    line('fault', 'For negative cases, the column that holds the fault. It is shaded in the row.'),
    line('path.* query.* header.* body.*', 'What is sent. Blank means the valid default (optional query and header values are then left out).'),
    line('auth', 'valid sends the credentials from the environment, none sends no credentials.'),
    line('expected_status', '201, or several: 400/422, or a range: 2xx. A server error (5xx, or one reported in the body) always fails the case.'),
    line('check_contract', 'Y also compares the response with the contract in the API spec (see the Contracts sheet).'),
    line('expect_field, expect_value', 'Optional. A field in the response, e.g. data.items[0].name, and its value.'),
    line('expect_text', 'Optional. Text the response must contain.'),
    line('source', 'Set by the generator to recognise its own cases. Leave it blank in your own rows.'),
    [],
    [{ v: 'Special value', s: STYLE.header }, { v: 'Meaning', s: STYLE.header }],
    line('<missing>', 'Leave this field out.'),
    line('<empty>', 'Send an empty text.'),
    line('<null>', 'Send null.'),
    line('<json:12345>', 'Send exactly this JSON value, e.g. a number in a text field.'),
    line('<text:12345>', 'Send exactly this text, e.g. text in a number field.'),
    line('{{$timestamp}}', 'Any Postman variable works inside a value.'),
  ];
}

/** Contract rows for the workbook: [operation, status, field, type, required, rules]. */
export function contractRows(contracts) {
  const rows = [];
  for (const [operation, contract] of contracts) {
    for (const [status, { json, schema }] of Object.entries(contract)) {
      if (!schema) { rows.push([operation, status, '(whole body)', json ? 'any JSON' : '', '', '']); continue; }
      for (const f of contractFields(schema)) rows.push([operation, status, f.path, f.type, f.required ? 'yes' : 'no', f.rules]);
      if (rows.length > MAX_CONTRACT_ROWS) return rows.slice(0, MAX_CONTRACT_ROWS);
    }
  }
  return rows;
}

/**
 * @param {object[]} rows in running order
 * @param {object} info { title, groups: Map operation→sheet, contracts: Map operation→contract, columns: Map operation→string[], otherSheets }
 */
export function toWorkbook(rows, info) {
  const name = sheetNamer([GUIDE, CONTRACTS, LISTS]);
  const bySheet = new Map();
  for (const group of new Set(info.groups.values())) bySheet.set(group, []);
  rows.forEach((row, i) => {
    const group = info.groups.get(row.operation) ?? 'Other';
    if (!bySheet.has(group)) bySheet.set(group, []);
    bySheet.get(group).push({ row, order: (i + 1) * 10 });
  });

  const lists = [];
  const sheets = [{ name: GUIDE, rows: guideRows(info), widths: [32, 100] }];
  for (const [group, entries] of bySheet) {
    if (entries.length === 0) continue;
    const operations = [...info.groups].filter(([, g]) => g === group).map(([op]) => op);
    const extra = operations.flatMap(op => info.columns?.get(op) || []);
    const inputs = inputColumns(entries.map(e => e.row), extra);
    const headers = [FRONT[0], 'order', ...FRONT.slice(1), ...inputs, ...BACK];
    const at = column => headers.indexOf(column);
    const listColumn = lists.length;
    if (operations.length > 0) lists.push(operations);
    const letter = String.fromCharCode(65 + (listColumn % 26));
    const reference = listColumn < 26 ? `${LISTS}!$${letter}$1:$${letter}$${operations.length}` : null;
    const style = column => (inputs.includes(column) ? STYLE.inputHeader : BACK.includes(column) && column !== 'source' && column !== 'auth' ? STYLE.expectHeader : STYLE.header);
    sheets.push({
      name: name(group),
      rows: [
        headers.map(h => ({ v: h, s: style(h) })),
        ...entries.map(({ row, order }) => headers.map(h => {
          const v = h === 'order' ? order : row[h];
          return h === row.fault && row.type === 'negative' ? { v, s: STYLE.fault } : { v };
        })),
      ],
      widths: headers.map(h => WIDTHS[h] ?? Math.min(Math.max(h.length + 4, 14), 32)),
      columnStyles: headers.map(h => (h === 'order' ? STYLE.normal : h === 'source' ? STYLE.muted : STYLE.text)),
      frozen: { rows: 1, columns: 3 },
      filter: true,
      lists: [
        { column: at('run'), formula: '"Y,N"' },
        { column: at('type'), formula: '"positive,negative"' },
        { column: at('auth'), formula: '"valid,none"' },
        { column: at('check_contract'), formula: '"Y,N"' },
        ...(reference && operations.length > 0 ? [{ column: at('operation'), formula: reference }] : []),
      ],
    });
  }
  const contracts = contractRows(info.contracts || new Map());
  if (contracts.length > 0) {
    sheets.push({
      name: CONTRACTS,
      rows: [['operation', 'status', 'field', 'type', 'required', 'rules'].map(v => ({ v, s: STYLE.header })), ...contracts],
      widths: [34, 10, 40, 18, 10, 60], columnStyles: Array(6).fill(STYLE.text), frozen: { rows: 1 }, filter: true,
    });
  }
  for (const sheet of info.otherSheets || []) if (sheet.rows.length > 0) sheets.push({ name: name(sheet.name), rows: sheet.rows, hidden: sheet.hidden });
  if (lists.length > 0) {
    const height = Math.max(...lists.map(l => l.length));
    sheets.push({ name: LISTS, hidden: true, rows: Array.from({ length: height }, (_, r) => lists.map(l => l[r])) });
  }
  return writeXlsx(sheets);
}

/**
 * Keep every existing row and cell, and add generated cases that are new.
 * Existing order wins; a new case goes right after the case that precedes it
 * in the generated order.
 */
export function mergeRows(existing, generated) {
  const key = row => (isBlank(row.source) ? null : `${row.operation}|${row.source}`);
  const rows = existing.map(row => ({ ...row }));
  const known = new Set(rows.map(key).filter(Boolean));
  const wanted = new Set(generated.map(key));
  const ids = new Set(rows.map(r => String(r.case_id)));
  let after = null;
  let added = 0;
  for (const row of generated) {
    if (known.has(key(row))) { after = key(row); continue; }
    const copy = { ...row };
    const [, prefix, digits] = /^(.*-)(\d+)$/.exec(copy.case_id);
    for (let n = Number(digits); ids.has(copy.case_id); n++) copy.case_id = `${prefix}${String(n).padStart(3, '0')}`;
    ids.add(copy.case_id);
    const index = after === null ? 0 : rows.findIndex(r => key(r) === after) + 1;
    rows.splice(index, 0, copy);
    after = key(row);
    added++;
  }
  return {
    rows, added, kept: existing.length,
    obsolete: rows.filter(r => key(r) && !wanted.has(key(r))).map(r => r.case_id),
  };
}

/** Text of the cell a negative case puts its fault in, for reports. */
export function faultText(row) {
  if (!row.fault) return '';
  if (row.fault === 'auth') return 'no credentials';
  const cell = row[row.fault];
  const text = isBlank(cell) ? '' : decodeCell(cell, 'string').state === 'missing' ? '<missing>' : String(cell);
  return `${row.fault} = ${text.length > 60 ? `${text.slice(0, 60)}… (${text.length} characters)` : text}`;
}
