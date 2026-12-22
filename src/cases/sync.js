/**
 * Brings the test data in line with the collection: every {{variable}} that was
 * added to a request becomes a column, filled with its current value. When it
 * stands where a generated column stood, it takes over that column's test values.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { loadTestData, toWorkbook, toJson, toCsv } from './data-file.js';
import { collectionRequests, readConfigs, readContract } from './collection.js';
import { checkTestData, placeholders } from './check.js';
import { START } from './runtime.js';
import { encodeCell } from './cells.js';
import { replaceCaseSection, singleFeature } from './documents.js';
import { planOf, renderPlan, planNotes } from './report.js';

const SECRET = /pass(word)?|secret|token|api_?key|credential|auth/i;
const isBlank = v => v === undefined || v === null || v === '';

export function dataFileSet(file) {
  const base = file.slice(0, -path.extname(file).length);
  return { xlsx: `${base}.xlsx`, json: `${base}.json`, csv: `${base}.csv`, backup: `${base}_backup.xlsx` };
}

/** What the workbook needs to know about the collection. */
export function workbookInfo(collection, extra = {}) {
  const requests = collectionRequests(collection).filter(({ item }) => item.name !== START);
  return {
    title: String(collection.info?.name || 'API').replace(/ - API tests$/, ''),
    groups: new Map(requests.map(({ item, folder }) => [item.name, folder || 'Requests'])),
    contracts: new Map(requests.map(({ item }) => [item.name, readContract(item)]).filter(([, c]) => Object.keys(c).length > 0)),
    ...extra,
  };
}

/** Columns a request uses that the generator did not create: Map operation → names. */
export function customColumns(collection) {
  const configs = readConfigs(collection);
  const start = configs.get(START) || {};
  const system = new Set(['baseUrl', 'responseTimeThresholdMs', 'allowMutationOfExistingData', ...(start.runtime || []), ...(start.environment || [])]);
  const found = new Map();
  for (const { item } of collectionRequests(collection)) {
    const config = configs.get(item.name);
    if (!config || item.name === START) continue;
    const own = new Set([
      ...config.path.map(p => p.variable), ...config.query.map(p => `query.${p.name}`), ...config.headers.map(p => `header.${p.name}`),
      ...(config.body ? ['body', ...Object.keys(config.body.defaults || {}), ...(config.body.fields || []).map(f => `body.${f.name}`)] : []),
    ]);
    const names = [...placeholders(item.request)].filter(name => !own.has(name) && !system.has(name));
    if (names.length > 0) found.set(item.name, names);
  }
  return found;
}

/**
 * Where a request now uses its own variable in place of a generated column:
 * [{ from: 'body.ref', to: 'customer_ref', standard: <default cell> }]
 */
function replacedColumns(item, config) {
  const found = [];
  const note = (from, value, standard) => {
    const to = /^\{\{([^{}]+)\}\}$/.exec(typeof value === 'string' ? value : '')?.[1];
    if (to && !to.startsWith('$') && to !== from) found.push({ from, to, standard });
  };
  const entries = list => (Array.isArray(list) ? list : []);
  const standard = (fields, name) => fields.find(f => f.name === name);
  const { request } = item;
  for (const [prefix, fields, list] of [
    ['query.', config.query, request.url?.query], ['header.', config.headers, request.header], ['body.', config.body?.fields || [], request.body?.[config.body?.mode]],
  ]) {
    for (const { key, value } of entries(list)) {
      const field = standard(fields, key);
      if (field) note(prefix + key, value, field.value);
    }
  }
  if (config.body?.mode === 'json') {
    const raw = request.body?.raw ?? '';
    let template = null;
    try { template = JSON.parse(raw); } catch {
      try { template = JSON.parse(raw.replace(/([:[,]\s*)(\{\{[^{}]+\}\})(?=\s*[,}\]])/g, '$1"$2"')); } catch { /* not JSON */ }
    }
    const walk = (node, path) => {
      if (typeof node === 'string') { if (Object.hasOwn(config.body.types, path)) note(path, node, config.body.defaults[path]); }
      else if (node !== null && typeof node === 'object') for (const [key, value] of Object.entries(node)) walk(value, `${path}.${key}`);
    };
    walk(template, 'body');
  }
  return found;
}

async function writeSafely(file, content) {
  const stat = await fs.lstat(file).catch(() => null);
  if (stat?.isSymbolicLink()) throw new Error(`Refusing to write through the symbolic link ${file}`);
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temporary, content, { flag: 'wx' });
  try {
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw new Error(`Cannot replace ${path.basename(file)}: close it in Excel and try again`);
    throw error;
  }
}

/**
 * @param {object} input
 * @param {string} input.dataFile the file people edit (.xlsx, .json or .csv); it is the source of truth
 * @param {object} input.collection
 * @param {object} [input.apiSpec]
 * @param {object} [input.environment]
 */
export async function syncTestData({ dataFile, collection, apiSpec = null, environment = null }) {
  if (!readConfigs(collection).has(START)) throw new Error('This is not a single data-driven collection made by this tool');
  const data = await loadTestData(dataFile);
  const files = dataFileSet(dataFile);
  const variables = new Map();
  for (const v of environment?.values || []) if (v.enabled !== false && !isBlank(v.value)) variables.set(v.key, { value: v.value, secret: v.type === 'secret' });
  for (const v of collection.variable || []) if (!isBlank(v.value)) variables.set(v.key, { value: v.value, secret: v.type === 'secret' });

  const added = [];
  const notes = [];
  const custom = customColumns(collection);
  const existing = new Set([...data.columns.values()].flat());
  for (const row of data.rows) for (const name of Object.keys(row)) existing.add(name);
  const configs = readConfigs(collection);
  const items = new Map(collectionRequests(collection).map(({ item }) => [item.name, item]));
  let moved = false;
  for (const [operation, names] of custom) {
    const rows = data.rows.filter(row => row.operation === operation);
    // The new variable takes over the old column: ordinary values become its current value, test values move along
    const replaces = new Map();
    for (const { from, to, standard } of replacedColumns(items.get(operation), configs.get(operation))) {
      const current = variables.get(to);
      const secret = current?.secret || SECRET.test(to);
      if (!replaces.has(to)) replaces.set(to, from);
      for (const row of rows) {
        if (isBlank(row[from])) continue;
        const ordinary = row[from] === standard;
        if (ordinary && (secret || (current !== undefined && isBlank(row[to])))) { if (!secret) row[to] = encodeCell(String(current.value), 'string'); }
        else if (isBlank(row[to])) { row[to] = row[from]; if (row.fault === from) row.fault = to; }
        else if (!ordinary) continue; // both hold a value: keep the test value where it is
        delete row[from];
        moved = true;
      }
    }
    for (const name of names) {
      const replaced = replaces.get(name);
      if (replaced && !existing.has(name)) {
        added.push({ operation, column: name, value: variables.has(name) && !variables.get(name).secret ? String(variables.get(name).value) : null, replaces: replaced, rows: rows.filter(row => !isBlank(row[name])).length });
        continue;
      }
      if (rows.some(row => !isBlank(row[name]))) continue; // the tester already fills this column
      const current = variables.get(name);
      if (current?.secret || SECRET.test(name)) {
        notes.push(`{{${name}}} in ${operation} looks like a secret, so it stays in the environment and gets no column.`);
        custom.set(operation, custom.get(operation).filter(n => n !== name));
        continue;
      }
      const fresh = !existing.has(name) || current !== undefined;
      if (current !== undefined) for (const row of rows) row[name] = encodeCell(String(current.value), 'string');
      if (fresh) added.push({ operation, column: name, value: current === undefined ? null : String(current.value), rows: current === undefined ? 0 : rows.length });
      if (current === undefined && !existing.has(name)) notes.push(`{{${name}}} in ${operation} has no current value: fill in the new column.`);
    }
  }

  const written = [];
  const write = async (file, content) => { await writeSafely(file, content); written.push(path.basename(file)); };
  const source = path.extname(dataFile).toLowerCase();
  const hasWorkbook = source === '.xlsx' || !!(await fs.lstat(files.xlsx).catch(() => null));
  const changed = added.length > 0 || moved;
  if (source === '.xlsx' ? changed : hasWorkbook) {
    await write(files.backup, await fs.readFile(files.xlsx));
    await write(files.xlsx, toWorkbook(data.rows, workbookInfo(collection, { columns: custom, otherSheets: data.otherSheets })));
  }
  if (source !== '.json' || changed) await write(files.json, toJson(data.rows));
  if (source === '.csv' ? changed : !!(await fs.lstat(files.csv).catch(() => null))) await write(files.csv, toCsv(data.rows));

  const check = checkTestData({ rows: data.rows, origins: data.origins, collection, apiSpec, environment });

  // Documents that were generated next to the data list the same cases
  const documents = dataFile.replace(/_test_data\.\w+$/i, '');
  if (documents !== dataFile) {
    const exists = async file => !!(await fs.lstat(file).catch(() => null));
    const info = workbookInfo(collection);
    const spec = `${documents}_TechSpec.md`;
    if (await exists(spec)) {
      const current = await fs.readFile(spec, 'utf8');
      const updated = replaceCaseSection(current, data.rows);
      if (updated !== null && updated !== current) await write(spec, updated);
    }
    const rendered = [
      [`${documents}_BDD.feature`, () => singleFeature(info.title, data.rows, info.groups)],
      [`${documents}_TestPlan.html`, current => renderPlan(planOf(collection, data.rows), { check, judged: !!apiSpec, notes: planNotes(current) })],
    ];
    for (const [file, render] of rendered) {
      if (!(await exists(file))) continue;
      const current = await fs.readFile(file, 'utf8');
      const text = render(current);
      if (text !== current) await write(file, text);
    }
  }
  return { rows: data.rows.length, added, notes, written, runWith: path.basename(files.json), check };
}
