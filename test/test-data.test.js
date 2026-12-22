/** Cells, workbook, CSV, merging, checks and sync. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { encodeCell, decodeCell, isMarkerTypo } from '../src/cases/cells.js';
import { buildJsonBody, mergeEntries, statusMatches } from '../src/cases/runtime.js';
import { loadTestData, toCsv, toJson, parseCsv, mergeRows, tidyRow } from '../src/cases/data-file.js';
import { readXlsx, writeXlsx, sheetNamer, columnName } from '../src/core/xlsx.js';
import { syncTestData } from '../src/cases/sync.js';
import { checkTestData } from '../src/cases/check.js';
import { contractFields, contractViolations } from '../src/cases/contracts.js';
import { generateSuite } from '../src/core/suite.js';
import { OpenAPIParser } from '../src/parsers/openapi-parser.js';
import { PROJECT_DIR, tempDir, writeJson, requestItems } from './helpers.js';

const SPEC = path.join(PROJECT_DIR, 'test', 'fixtures', 'orders.yaml');

test('every value survives encoding, whatever type the field has', () => {
  const values = ['a', '', ' ', ' x ', '5', '007', '1e3', 'true', 'FALSE', '[1]', '{"a":1}', '<missing>', '<text:x>', '<json:1>', '<b>', 'a\nb', '{{$timestamp}}', null, 0, -1.5, 12345, true, false, [], [1, 'a'], {}, { a: [null] }];
  for (const type of ['string', 'integer', 'number', 'boolean', 'array', 'object', undefined]) {
    for (const value of values) {
      const cell = encodeCell(value, type);
      assert.deepEqual(decodeCell(cell, type), { state: 'value', value }, `${JSON.stringify(value)} in a ${type} field, as ${JSON.stringify(cell)}`);
      assert.equal(isMarkerTypo(cell) && value !== '<b>', false);
    }
    assert.deepEqual(decodeCell(encodeCell(undefined, type), type), { state: 'missing' });
  }
  assert.equal(isMarkerTypo('<mising>'), true);
  assert.equal(isMarkerTypo('<json:{>'), true);
});

test('body, query and status rules used by the collection', () => {
  const body = { types: { 'body.a': 'integer', 'body.n.b': 'string', 'body.n': 'object' }, defaults: { 'body.a': 1, 'body.n.b': 'x' } };
  const raw = '{"a": "{{body.a}}", "n": {"b": "{{body.n.b}}"}, "fixed": "v-{{$guid}}"}';
  const build = cells => JSON.parse(buildJsonBody(raw, cells, body));
  assert.deepEqual(build({}), { a: 1, n: { b: 'x' }, fixed: 'v-{{$guid}}' });
  assert.deepEqual(build({ 'body.a': '<missing>', 'body.n.b': '5' }), { n: { b: '5' }, fixed: 'v-{{$guid}}' });
  assert.deepEqual(build({ 'body.n': 'text', 'body.extra.deep': 'y' }), { a: 1, n: 'text', fixed: 'v-{{$guid}}', extra: { deep: 'y' } });
  assert.equal(buildJsonBody(raw, { body: '{ "broken": ' }, body), '{ "broken": ');
  // A renamed, unquoted placeholder keeps the field's type, and stays unquoted when Postman must fill it in
  assert.equal(JSON.parse(buildJsonBody('{"a": {{qty}}}', { qty: '7' }, body)).a, 7);
  assert.match(buildJsonBody('{"a": {{qty}}}', {}, body), /"a": \{\{qty\}\}/);

  const fields = [{ name: 'r', type: 'string', required: true, value: 'za' }, { name: 'o', type: 'array', required: false, explode: true }];
  const merge = (cells, entries) => mergeEntries('query.', fields, cells, entries).map(e => `${e.key}=${e.value}`).join('&');
  const generated = [{ key: 'r', value: '{{query.r}}' }, { key: 'o', value: '{{query.o}}', disabled: true }];
  assert.equal(merge({}, generated), 'r=za');
  assert.equal(merge({ 'query.r': '<missing>', 'query.o': '["a","b"]' }, generated), 'o=a&o=b');
  assert.equal(merge({ region: '<missing>' }, [{ key: 'r', value: '{{region}}' }]), '');
  assert.equal(merge({ region: 'uk' }, [{ key: 'r', value: '{{region}}' }]), 'r=uk');
  assert.equal(merge({ 'query.r': 'x' }, [{ key: 'r', value: 'literal' }]), 'r=x');

  assert.ok(statusMatches('400/422', 422) && statusMatches('2xx', 204) && statusMatches(201, 201) && !statusMatches('400, 404', 401));
});

test('workbook round trip keeps text, numbers, control characters and odd sheet names', () => {
  const name = sheetNamer(['Guide']);
  const names = ['a/b:c*?[x]', 'A b c x', 'guide', "'quoted'", 'x'.repeat(40), 'x'.repeat(40), ''].map(name);
  assert.equal(new Set(names.map(n => n.toLowerCase())).size, names.length);
  for (const n of names) assert.ok(n.length > 0 && n.length <= 31 && !/[[\]:*?/\\]/.test(n), n);
  const row = ['007', '=1+1', ' pad ', 'a\r\nb\tc', '<&>"\'', '_x000D_', '\u0001', 'é😀', 5, -0.25, true, false];
  const [sheet] = readXlsx(writeXlsx([{ name: names[0], rows: [['h'], row] }]));
  assert.deepEqual(sheet.rows[1], row);
  assert.equal(sheet.name, names[0]);
  assert.deepEqual([0, 25, 26, 701, 702].map(columnName), ['A', 'Z', 'AA', 'ZZ', 'AAA']);
  assert.throws(() => readXlsx(Buffer.from('nope')), /Cannot read the workbook/);
});

test('reads shared strings, rich text, dates and namespaced files written by other programs', () => {
  const files = {
    'xl/workbook.xml': '<x:workbook xmlns:x="m" xmlns:q="r"><x:sheets><x:sheet name="S" sheetId="1" q:id="rA"/></x:sheets></x:workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rA" Target="/xl/worksheets/data.xml"/></Relationships>',
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="170" formatCode="yyyy\\-mm\\-dd hh:mm"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="170"/></cellXfs></styleSheet>',
    'xl/sharedStrings.xml': '<sst><si><t>one</t></si><si><r><t>t</t></r><r><t xml:space="preserve">wo </t></r><rPh><t>no</t></rPh></si></sst>',
    'xl/worksheets/data.xml': '<worksheet><sheetData><row r="2"><c r="A2" t="s"><v>0</v></c><c r="C2" t="s"><v>1</v></c><c r="D2" s="1"><v>45292</v></c><c r="E2" s="2"><v>45292.5</v></c><c r="F2" t="str"><f>A1</f><v>calc</v></c></row></sheetData></worksheet>',
  };
  const [{ rows }] = readXlsx(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));
  assert.deepEqual(rows[1], ['one', undefined, 'two ', '2024-01-01', '2024-01-01T12:00:00Z', 'calc']);
});

test('CSV: text stays text, formulas are defused, and semicolon files are read', async () => {
  const rows = [{ run: 'Y', case_id: 'A-1', operation: 'POST /x', type: 'positive', expected_status: '201', 'body.phone': '+2712', 'body.code': '007', 'body.n': 5, 'body.q': 'say "hi", ok\nbye' }];
  const csv = toCsv(rows);
  assert.match(csv, /"<text:\+2712>"/);
  assert.match(csv, /"007"/);
  const file = path.join(await tempDir(), 'd.csv');
  await fs.writeFile(file, csv);
  const [back] = (await loadTestData(file)).rows;
  assert.equal(decodeCell(back['body.phone'], 'string').value, '+2712');
  assert.equal(back['body.q'], rows[0]['body.q']);
  assert.deepEqual(parseCsv('\ufeffa;b\r\n"1;2";3\r\n'), [['a', 'b'], ['1;2', '3']]);
});

test('merging keeps edits, order and own rows, and adds only what is new', () => {
  const row = (id, source, extra = {}) => ({ case_id: id, operation: 'POST /x', source, ...extra });
  const existing = [row('X-002', 'b'), { case_id: 'MINE', operation: 'POST /x' }, row('X-001', 'a', { 'body.a': 'edited' }), row('X-003', 'gone')];
  const { rows, added, obsolete } = mergeRows(existing, [row('X-001', 'a', { 'body.a': 'default' }), row('X-002', 'new'), row('X-003', 'b')]);
  assert.deepEqual(rows.map(r => r.case_id), ['X-002', 'MINE', 'X-001', 'X-004', 'X-003']);
  assert.equal(rows[2]['body.a'], 'edited');
  assert.equal(added, 1);
  assert.deepEqual(obsolete, ['X-003']);
});

async function suite() {
  const dir = await tempDir('stp-data-');
  const result = await generateSuite({ specPath: SPEC, outputDir: dir, variables: { token: 't' } });
  const at = Object.fromEntries(Object.entries(result.names).map(([k, n]) => [k, path.join(dir, n)]));
  const json = async key => JSON.parse(await fs.readFile(at[key], 'utf8'));
  return { dir, at, result, json, apiSpec: await new OpenAPIParser().parse(SPEC) };
}

test('the workbook and the JSON file hold the same rows', async () => {
  const { at, json } = await suite();
  assert.deepEqual((await loadTestData(at.xlsx)).rows.map(tidyRow), await json('json'));
});

test('regenerating keeps edited test data', async () => {
  const { dir, at, json } = await suite();
  const rows = await json('json');
  rows.find(r => r.case_id === 'ORDERS-002')['body.sku'] = 'EDITED';
  await fs.rm(at.xlsx);
  await fs.writeFile(at.json, toJson(rows));
  const again = await generateSuite({ specPath: SPEC, outputDir: dir });
  assert.match(again.warnings[0], /Kept 46 existing test cases .* added 0/);
  assert.equal((await loadTestData(at.xlsx)).rows.find(r => r.case_id === 'ORDERS-002')['body.sku'], 'EDITED');
});

test('the checks find wrong data and accept right data', async () => {
  const { json, apiSpec } = await suite();
  const collection = await json('collection');
  const environment = await json('environment');
  const rows = await json('json');
  const check = list => checkTestData({ rows: list, collection, apiSpec, environment });
  const good = check(rows);
  assert.deepEqual([good.errors, good.warnings], [[], []]);
  assert.deepEqual([good.summary.provenValid, good.summary.provenFaulty, good.summary.notJudged], [6, 40, 0]);

  const valid = rows.find(r => r.case_id === 'ORDERS-002');
  const list = rows.find(r => r.operation === 'GET /orders' && r.type === 'positive');
  const problems = row => check([...rows, { ...valid, case_id: 'NEW', source: undefined, ...row }]);
  const error = row => problems(row).errors.map(e => `${e.column}: ${e.problem}`).join('\n');
  const warning = row => problems(row).warnings.map(e => `${e.column}: ${e.problem}`).join('\n');
  assert.match(error({ case_id: 'ORDERS-002' }), /also used in row 2/);
  assert.match(error({ 'body.quantity': 500 }), /not valid: \/quantity must be <= 99/);
  assert.match(error({ 'body.channel': '<missing>' }), /not valid: body must have required property 'channel'/);
  assert.match(error({ 'body.sku': '<mising>' }), /not a special value/);
  assert.match(error({ expected_status: 'OK' }), /not a status/);
  assert.match(error({ operation: 'POST /order' }), /not a request in the collection/);
  assert.match(error({ orders_id: '5' }), /variable the collection itself uses/);
  assert.match(error({ run: 'maybe' }), /must be Y or N/);
  assert.match(error({ ...list, case_id: 'NEW', 'query.region': 'fr' }), /query\.region: the data is not valid/);
  assert.match(warning({ type: 'negative', expected_status: '422' }), /the spec allows this data/);
  assert.match(warning({ type: 'negative', expected_status: '422', 'body.quantity': 0, auth: 'none' }), /several faults/);
  assert.match(warning({ 'body.colour': 'red' }), /not in the spec/);
  assert.match(warning({ 'body.sku': 1234 }), /leading zeros/);
  assert.match(check(rows.filter(r => r.operation !== 'POST /subscriptions')).warnings[0].problem, /POST \/subscriptions has no positive case/);
});

test('sync turns new variables into columns and moves test values with them', async () => {
  const { at, json, apiSpec } = await suite();
  const collection = await json('collection');
  const item = name => requestItems(collection).find(i => i.name === name);
  const post = item('POST /orders').request;
  post.body.raw = post.body.raw.replace('"{{body.quantity}}"', '{{order_qty}}');
  post.header.push({ key: 'X-Tenant', value: '{{tenant}}' }, { key: 'X-Key', value: '{{partner_secret}}' }, { key: 'X-New', value: '{{unknown}}' });
  item('GET /orders').request.url.query.find(q => q.key === 'region').value = '{{region}}';
  collection.variable.push({ key: 'order_qty', value: '12' }, { key: 'region', value: 'uk' });
  await writeJson(at.collection, collection);
  const environment = await json('environment');
  environment.values.push({ key: 'tenant', value: 'acme', enabled: true }, { key: 'partner_secret', value: 'hush', enabled: true });

  const before = await json('json');
  const result = await syncTestData({ dataFile: at.xlsx, collection, environment, apiSpec });
  assert.deepEqual(result.added.map(a => [a.column, a.value, a.replaces ?? null]).sort(), [
    ['order_qty', '12', 'body.quantity'], ['region', 'uk', 'query.region'], ['tenant', 'acme', null], ['unknown', null, null],
  ]);
  assert.match(result.notes.join('\n'), /partner_secret\}\} .* looks like a secret/);
  assert.deepEqual(result.check.errors, []);
  assert.deepEqual([result.check.summary.provenValid, result.check.summary.provenFaulty], [6, 40]);

  const rows = await json('json');
  const row = id => rows.find(r => r.case_id === id);
  assert.equal(row('ORDERS-002').order_qty, '12');
  const low = rows.find(r => r.scenario === '"quantity" is below the minimum');
  assert.deepEqual([low.order_qty, low.fault, low['body.quantity']], [0, 'order_qty', undefined]);
  assert.equal(rows.some(r => 'partner_secret' in r), false);
  assert.ok((await loadTestData(at.xlsx)).columns.get('orders').includes('unknown'), 'a variable without a value still gets its column');
  assert.deepEqual((await loadTestData(at.xlsx.replace('.xlsx', '_backup.xlsx'))).rows.map(tidyRow), before);

  const second = await syncTestData({ dataFile: at.xlsx, collection, environment, apiSpec });
  assert.deepEqual([second.added, second.written], [[], [path.basename(at.json)]], 'a second sync changes nothing');
  assert.deepEqual(await json('json'), rows);
});

test('sync never writes its backup through a symbolic link', async t => {
  const { at, json } = await suite();
  const victim = path.join(await tempDir(), 'victim.txt');
  await fs.writeFile(victim, 'original');
  try { await fs.symlink(victim, at.xlsx.replace('.xlsx', '_backup.xlsx'), 'file'); } catch { t.skip('file symlinks not permitted on this machine'); return; }
  const collection = await json('collection');
  requestItems(collection).find(i => i.name === 'POST /orders').request.header.push({ key: 'X', value: '{{tenant}}' });
  collection.variable.push({ key: 'tenant', value: 'acme' });
  await assert.rejects(syncTestData({ dataFile: at.xlsx, collection }), /symbolic link/);
  assert.equal(await fs.readFile(victim, 'utf8'), 'original');
});

test('a damaged workbook cannot exhaust memory', () => {
  const book = (row, cell) => zipSync(Object.fromEntries(Object.entries({
    'xl/workbook.xml': '<workbook><sheets><sheet name="S" r:id="a"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<R><Relationship Id="a" Target="s.xml"/></R>',
    'xl/s.xml': `<w><sheetData><row r="${row}"><c r="${cell}"><v>1</v></c></row></sheetData></w>`,
  }).map(([k, v]) => [k, strToU8(v)])));
  assert.throws(() => readXlsx(book(3e9, 'A1')), /row number is out of range/);
  assert.throws(() => readXlsx(book(1, 'ZZZZZZ1')), /column is out of range/);
});

test('contracts are listed and compared field by field', () => {
  const schema = {
    type: 'object', required: ['id', 'items'], definitions: { s0: { type: 'object', required: ['sku'], properties: { sku: { type: 'string', maxLength: 3 }, parent: { $ref: '#/definitions/s0' } } } },
    properties: { id: { type: 'integer' }, token: { type: 'string' }, items: { type: 'array', items: { $ref: '#/definitions/s0' } } },
  };
  const fields = contractFields(schema);
  assert.deepEqual(fields.map(f => f.path), ['(whole body)', 'id', 'token', 'items', 'items[]', 'items[].sku', 'items[].parent']);
  assert.deepEqual(fields.at(-2), { path: 'items[].sku', type: 'string', required: true, rules: 'max length 3' });
  assert.deepEqual(contractViolations(schema, { id: 1, items: [{ sku: 'abc' }] }), []);
  assert.deepEqual(contractViolations(schema, { token: 5, items: [{ sku: 'ok' }, { sku: 'long' }] }), [
    { field: 'id', location: 'id', expected: 'present', actual: '(absent)' },
    { field: 'token', location: 'token', expected: 'string', actual: '(hidden)' },
    { field: 'items[].sku', location: 'items[1].sku', expected: 'max length 3', actual: '"long"' },
  ]);
});
