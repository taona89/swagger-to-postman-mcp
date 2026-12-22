/** The Excel workbook, JSON file, test plan, technical specification and BDD file must list the same cases. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { generateSuite, generateBdd } from '../src/core/suite.js';
import { loadTestData, faultText } from '../src/cases/data-file.js';
import { writeXlsx, readXlsx } from '../src/core/xlsx.js';
import { syncTestData } from '../src/cases/sync.js';
import { PROJECT_DIR, BOOKER_SPEC, tempDir } from './helpers.js';

const ORDERS_SPEC = path.join(PROJECT_DIR, 'test', 'fixtures', 'orders.yaml');

async function suite(specPath) {
  const dir = await tempDir('stp-docs-');
  const result = await generateSuite({ specPath, outputDir: dir, bdd: true });
  const at = { ...result.names, bdd: result.files.find(f => f.endsWith('_BDD.feature')) };
  for (const key of Object.keys(at)) at[key] = path.join(dir, at[key]);
  return at;
}

const plain = text => text.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&');

/** Every document as a list of [case, type, scenario, data under test, expected status]. */
async function casesIn(at) {
  const { rows } = await loadTestData(at.xlsx);
  const json = (await loadTestData(at.json)).rows;
  const facts = list => list.map(r => [r.case_id, r.type, r.scenario, faultText(r), String(r.expected_status)]).map(String).sort();
  const markdown = await fs.readFile(at.techSpec, 'utf8');
  const section = markdown.slice(markdown.indexOf('## Test Cases'));
  const spec = [...section.matchAll(/^\| (\S+-\S+)(?: \(does not run\))? \| (positive|negative) \| (.*?) \| (.*?) \| (.*?) \| (?:yes|no) \| .* \|$/gm)]
    .map(([, id, type, scenario, fault, status]) => [id, type, plain(scenario), fault === '-' ? '' : fault.replace(/^`|`$/g, ''), status]).map(String).sort();
  const html = await fs.readFile(at.plan, 'utf8');
  const plan = [...html.matchAll(/<tr><td class="id">(.*?)<\/td><td>(positive|negative)<\/td><td>(.*?)<\/td><td>(.*?)<\/td><td class="n">(.*?)<\/td><\/tr>/g)]
    .map(m => m.slice(1).map(plain)).map(String).sort();
  const feature = await fs.readFile(at.bdd, 'utf8');
  const bdd = [...feature.matchAll(/^ {2}Scenario: (\S+) (\S+ \S+) - (.*)$(?:\n {4}.*)*?\n {4}Then the response status code should be (?:one of )?(.*)$/gm)].map(m => m.slice(1).join()).sort();
  return { excel: facts(rows), json: facts(json), spec, plan, bdd, bddFromExcel: rows.map(r => [r.case_id, r.operation, r.scenario, r.expected_status].join()).sort() };
}

async function assertSame(at) {
  const found = await casesIn(at);
  assert.ok(found.excel.length > 0);
  for (const document of ['json', 'spec', 'plan']) assert.deepEqual(found[document], found.excel, document);
  assert.deepEqual(found.bdd, found.bddFromExcel, 'bdd');
  return found.excel.length;
}

test('all documents list exactly the cases in the Excel workbook', async () => {
  assert.equal(await assertSame(await suite(BOOKER_SPEC)), 49);
  assert.equal(await assertSame(await suite(ORDERS_SPEC)), 46);
});

test('after the Excel workbook is edited, sync updates every document', async () => {
  const at = await suite(ORDERS_SPEC);
  const notes = /Review before running<\/h2>.*?<\/ul>/s.exec(await fs.readFile(at.plan, 'utf8'))[0];
  const sheets = readXlsx(await fs.readFile(at.xlsx));
  const sheet = sheets.find(s => s.name === 'orders');
  const column = name => sheet.rows[0].indexOf(name);
  sheet.rows[2][column('run')] = 'N';
  sheet.rows[3][column('scenario')] = 'renamed | with a pipe';
  sheet.rows[4][column('expected_status')] = '418';
  const own = [];
  for (const [name, value] of Object.entries({ run: 'Y', case_id: 'MY-1', operation: 'POST /orders', type: 'negative', scenario: 'my own case', fault: 'body.sku', 'body.sku': '<missing>', expected_status: '422', expect_text: 'sku' })) own[column(name)] = value;
  sheet.rows.splice(4, 0, Array.from(own));
  await fs.writeFile(at.xlsx, writeXlsx(sheets));

  const collection = JSON.parse(await fs.readFile(at.collection, 'utf8'));
  const result = await syncTestData({ dataFile: at.xlsx, collection });
  for (const suffix of ['_TechSpec.md', '_BDD.feature', '_TestPlan.html']) assert.ok(result.written.some(f => f.endsWith(suffix)), suffix);
  const found = await casesIn(at);
  assert.equal(found.excel.length, 47);
  assert.deepEqual(found.plan, found.excel);
  assert.deepEqual(found.bdd, found.bddFromExcel);
  const markdown = await fs.readFile(at.techSpec, 'utf8');
  assert.match(markdown, /47 test cases: .* 1 do not run/);
  assert.match(markdown, /\| MY-1 \| negative \| my own case \| `body\.sku = <missing>` \| 422 \| yes \| `contains "sku"` \|/);
  assert.match(markdown, /renamed \\\| with a pipe/);
  assert.match(markdown, /\| 418 \|/);
  assert.match(markdown, /## Data Models/, 'the rest of the specification is kept');
  assert.ok((await fs.readFile(at.plan, 'utf8')).includes(notes), 'review notes are kept');
  assert.deepEqual((await syncTestData({ dataFile: at.xlsx, collection })).written, [path.basename(at.json)], 'a second sync changes no document');
});

test('generate_bdd writes the same scenarios as the suite', async () => {
  const dir = await tempDir();
  const result = await generateBdd({ specPath: BOOKER_SPEC, outputDir: dir, singleFile: false });
  const text = (await Promise.all(result.files.map(f => fs.readFile(path.join(dir, f), 'utf8')))).join('\n');
  const ids = [...text.matchAll(/^ {2}Scenario: (\S+)/gm)].map(m => m[1]).sort();
  assert.deepEqual(ids, (await loadTestData((await suite(BOOKER_SPEC)).xlsx)).rows.map(r => r.case_id).sort());
  assert.equal(result.scenarios, 49);
});

test('the specification only claims what the API spec says about authentication', async () => {
  const markdown = await fs.readFile((await suite(BOOKER_SPEC)).techSpec, 'utf8');
  assert.match(markdown, /declares no security scheme, but `POST \/auth` issues credentials/);
  assert.doesNotMatch(markdown, /does not require authentication|Versioning Strategy/);
});
