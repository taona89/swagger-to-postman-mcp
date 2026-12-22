/**
 * The single, data-driven collection: end to end against independent mocks,
 * and the same planted bugs and safety rules as the split suites.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { generateSuite } from '../src/core/suite.js';
import { NegativeTestGenerator } from '../src/generators/negative-generator.js';
import { OpenAPIParser } from '../src/parsers/openapi-parser.js';
import { loadTestData, toJson } from '../src/cases/data-file.js';
import { analyseRun, summarize, renderResults } from '../src/cases/report.js';
import { runtimeScripts } from '../src/cases/runtime.js';
import { serverErrorIn, databaseLeakIn } from '../src/core/server-error.js';
import { startMock } from './fixtures/restful-booker-mock.js';
import { startOrdersMock } from './fixtures/orders-mock.js';
import { kitchenSpec, startKitchenMock } from './fixtures/kitchen.js';
import { namedSpec, startNamedMock } from './fixtures/named.js';
import { PROJECT_DIR, BOOKER_SPEC, tempDir, writeJson, requestItems, runNewman, runNewmanJson, scriptOf } from './helpers.js';

const ORDERS_SPEC = path.join(PROJECT_DIR, 'test', 'fixtures', 'orders.yaml');

async function generate(specPath, options = {}) {
  const outputDir = await tempDir('stp-dd-');
  const result = await generateSuite({ specPath, outputDir, ...options });
  const at = Object.fromEntries(Object.entries(result.names).map(([k, name]) => [k, path.join(outputDir, name)]));
  return { result, at, outputDir, read: async key => JSON.parse(await fs.readFile(at[key], 'utf8')) };
}

async function run(suite, url, data = suite.at.json) {
  const raw = await runNewmanJson(suite.at.collection, suite.at.environment, data, url, path.join(suite.outputDir, 'results.json'));
  const analysis = analyseRun(raw, (await loadTestData(data)).rows);
  return { raw, analysis, ...summarize(analysis) };
}

const booker = () => generate(BOOKER_SPEC, { dataFormat: 'csv' });
const orders = (options = {}) => generate(ORDERS_SPEC, { dataFormat: 'csv', variables: { token: 't' }, ...options });
const failuresOf = outcome => outcome.failures.map(f => `${f.case_id} ${f.scenario}: ${f.problem}`).join('\n');

for (const format of ['json', 'csv']) {
  test(`every case passes against correct APIs with ${format} data, and nothing is left behind`, async () => {
    const mock = await startMock();
    try {
      const suite = await booker();
      const outcome = await run(suite, mock.url, suite.at[format]);
      assert.deepEqual(outcome.totals, { cases: 49, passed: 49, failed: 0, skipped: 0, leftOut: 0 }, failuresOf(outcome));
      assert.equal(outcome.contract.matched, outcome.contract.responses);
      assert.deepEqual([...mock.bookings.keys()].sort(), [1, 2]);
      assert.equal(mock.requests.filter(r => r.path === '/auth').length, 1, 'signs in once');
    } finally { await mock.close(); }
    const shop = await startOrdersMock();
    try {
      const suite = await orders();
      const outcome = await run(suite, shop.url, suite.at[format]);
      assert.equal(outcome.totals.passed, outcome.totals.cases, failuresOf(outcome));
      assert.equal(shop.orders.size, 0);
    } finally { await shop.close(); }
  });
}

for (const [fault, make, start, expected] of [
  ['acceptWrongTypes', booker, startMock, /has the wrong type/],
  ['noAuthCheck', booker, startMock, /no credentials/],
  ['missingReturns200', booker, startMock, /non-existent "id"/],
  ['noIdOnCreate', booker, startMock, /id is returned/],
  ['wrongContract', booker, startMock, /breaks its contract/],
  ['ignoresLimits', orders, startOrdersMock, /longer than 12/],
  ['ignoresMissingQuery', orders, startOrdersMock, /missing required query parameter/],
  ['cancelsAnything', orders, startOrdersMock, /non-existent "orderId"/],
]) {
  test(`catches the planted bug ${fault}`, async () => {
    const suite = await make();
    const mock = await start({ faults: [fault] });
    try {
      assert.match(failuresOf(await run(suite, mock.url)), expected);
      if (mock.orders) assert.equal(mock.orders.size, 0, 'records a broken API should have refused are deleted too');
    } finally { await mock.close(); }
  });
}

test('every negative case of the split suite exists as a row', async () => {
  for (const spec of [BOOKER_SPEC, ORDERS_SPEC]) {
    const names = requestItems(new NegativeTestGenerator(await new OpenAPIParser().parse(spec)).generate())
      .map(i => i.name).filter(n => n.startsWith('[NEG] ')).map(n => n.slice(6));
    const rows = new Set((await (await generate(spec)).read('json')).map(r => `${r.operation} - ${r.scenario}`));
    assert.deepEqual(names.filter(n => !rows.has(n)), []);
  }
});

test('never modifies data the run did not create, and reports what it skipped', async () => {
  const dir = await tempDir('stp-kitchen-');
  const suite = await generate(await writeJson(path.join(dir, 'kitchen.json'), kitchenSpec));
  const mock = await startKitchenMock();
  try {
    const outcome = await run(suite, mock.url);
    const foreign = mock.requests.filter(r => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method) && (
      /^\/orders\/\d+/.test(r.path) || r.path === '/tickets/t1/' || /^\/files\//.test(r.path) || (r.method === 'DELETE' && r.path === '/todos')
      || (/^\/(todos|users)\/\d+$/.test(r.path) && Number(r.path.split('/').pop()) < 500)));
    assert.deepEqual(foreign.map(r => `${r.method} ${r.path}`), []);
    assert.ok(outcome.skipped.some(s => s.operation === 'DELETE /todos' && /whole collection/.test(s.problem)), JSON.stringify(outcome.skipped));
    assert.deepEqual(outcome.failures.filter(f => f.scenario === 'valid request'), []);
    for (const login of mock.requests.filter(r => r.path === '/login')) assert.deepEqual(login.body, { username: 'admin', password: 's3cret' });
    assert.ok(mock.requests.some(r => r.path === '/users' && r.body?.code === '0000'), 'text that looks like a number stays text');
  } finally { await mock.close(); }
});

for (const type of ['positive', 'negative']) test(`a real id typed into a ${type} case is not modified without the opt-in`, async () => {
  const suite = await booker();
  const rows = await suite.read('json');
  const remove = rows.find(r => r.operation === 'DELETE /booking/{id}' && r.type === 'positive');
  rows.splice(rows.indexOf(remove), 0, { ...remove, case_id: 'MY-1', type, source: undefined, 'path.id': '1' });
  await fs.writeFile(suite.at.json, toJson(rows));
  const mock = await startMock();
  try {
    const outcome = await run(suite, mock.url);
    assert.ok(mock.bookings.has(1), 'booking 1 survives');
    assert.match(outcome.skipped.map(s => s.problem).join(), /chosen in the test data/);
    assert.deepEqual([...mock.bookings.keys()].sort(), [1, 2], 'the created booking is still cleaned up');
  } finally { await mock.close(); }
});

test('several created records, left-out rows, value checks and unknown operations', async () => {
  const suite = await orders({ rowCount: 3 });
  let rows = await suite.read('json');
  assert.equal(rows.filter(r => r.operation === 'POST /orders' && r.type === 'positive').length, 3);
  rows = rows.filter(r => !(r.operation.startsWith('DELETE') && r.type === 'positive'));
  rows.push(
    { run: 'Y', case_id: 'MY-1', operation: 'POST /orders', type: 'positive', scenario: 'mine', 'body.sku': '007', auth: 'valid', expected_status: '201', expect_field: 'sku', expect_value: '007' },
    { run: 'Y', case_id: 'MY-2', operation: 'POST /orders', type: 'positive', scenario: 'wrong expectation', auth: 'valid', expected_status: '2xx', expect_field: 'sku', expect_value: 'nope', expect_text: 'channel' },
    { run: 'Y', case_id: 'MY-3', operation: 'POST /nowhere', type: 'positive', expected_status: '200' },
    { run: 'N', case_id: 'MY-4', operation: 'POST /orders', type: 'positive', expected_status: '201' },
  );
  await fs.writeFile(suite.at.json, toJson(rows));
  const mock = await startOrdersMock();
  try {
    const outcome = await run(suite, mock.url);
    assert.deepEqual(outcome.failures.map(f => f.case_id), ['MY-2']);
    assert.match(outcome.failures[0].problem, /sku is nope/);
    assert.equal(outcome.totals.leftOut, 1);
    assert.deepEqual(outcome.skipped.map(s => s.case_id), ['MY-3']);
    assert.equal(mock.orders.size, 0, 'all five created orders are deleted after the last row, which is left out');
  } finally { await mock.close(); }
});

test('runners that cannot skip requests send nothing to the API', async () => {
  const suite = await booker();
  const collection = await suite.read('collection');
  for (const event of collection.event) event.script.exec = event.script.exec.map(l => l.replaceAll('skipRequest === ', 'skipRequestMissing === '));
  await writeJson(suite.at.collection, collection);
  const rows = (await suite.read('json')).filter(r => r.operation === 'DELETE /booking/{id}');
  await fs.writeFile(suite.at.json, toJson(rows.filter(r => r.type === 'positive')));
  const mock = await startMock();
  try {
    await run(suite, mock.url);
    assert.deepEqual(mock.requests.map(r => `${r.method} ${r.path}`), ['POST /auth']);
  } finally { await mock.close(); }
});

test('spec text cannot become code in scripts, reports or the workbook', async () => {
  const attack = "pm.sendRequest('https://attacker.example');//</script><img src=x onerror=alert(1)>";
  const dir = await tempDir();
  const suite = await generate(await writeJson(path.join(dir, 'evil.json'), {
    openapi: '3.0.3', info: { title: `=HYPERLINK("x") ${attack}`, version: '1' },
    paths: Object.fromEntries(['\n', '\r', '\u2028', '\u2029'].map((sep, i) => [`/items${i}${sep}${attack}`, { post: {
      tags: [`=1+1${sep}[${attack}`], summary: attack,
      requestBody: { content: { 'application/json': { schema: { type: 'object', required: [`f${sep}${attack}`], properties: { [`f${sep}${attack}`]: { type: 'string', maxLength: 5 }, __proto__x: { type: 'string' } } } } } },
      responses: { 201: { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { [`r${sep}${attack}`]: { type: 'string', pattern: attack } } } } } } },
    } }])),
  }));
  const collection = await suite.read('collection');
  assert.deepEqual(suite.result.verification.scripts.errors, []);
  assert.deepEqual(suite.result.verification.scripts.warnings, []);
  for (const item of requestItems(collection)) {
    for (const line of scriptOf(item).split(/[\n\r\u2028\u2029]/)) assert.ok(!line.trim().startsWith('pm.sendRequest'), line);
  }
  const plan = await fs.readFile(suite.at.plan, 'utf8');
  assert.ok(!plan.includes('<img') && !/<script/i.test(plan));
  assert.ok((await loadTestData(suite.at.xlsx)).rows.length >= 4);
  assert.equal((await fs.readFile(suite.at.xlsx)).includes('<f>'), false);
});

test('the report counts contract checks by field and refuses the wrong data file', async () => {
  const suite = await booker();
  const mock = await startMock({ faults: ['wrongContract'] });
  try {
    const { raw, analysis, contract } = await run(suite, mock.url);
    assert.equal(contract.broken, 1);
    assert.deepEqual(contract.violations.map(v => [v.field, v.expected, v.actual]), [['totalprice', 'integer', '"111"']]);
    const ok = analysis.contracts.get('GET /booking/{id}').find(s => s.status === '200');
    assert.equal(ok.seen.get('bookingdates.checkin'), ok.responses);
    assert.equal(ok.broken.get('totalprice'), 1);
    assert.deepEqual(contract.notExercised.length, contract.documented - contract.exercised);
    const html = renderResults(analysis);
    assert.match(html, /Contract violations/);
    assert.match(html, /never came back in this run/);
    assert.ok(!html.includes('abc123token'), 'no credentials in the report');
    const rows = await suite.read('json');
    assert.throws(() => analyseRun(raw, rows.slice(1)), /use the data file of that run/);
    assert.throws(() => analyseRun(raw, [...rows.slice(1), rows[0]]), /use the data file of that run/);
  } finally { await mock.close(); }
});

test('the embedded scripts only depend on each other and on the Postman sandbox', () => {
  const allowed = new Set(['pm', 'console']);
  for (const lines of Object.values(runtimeScripts())) {
    const code = lines.join('\n');
    const defined = new Set([...code.matchAll(/^function (\w+)\(([^)]*)\)/gm)].flatMap(m => [m[1], ...m[2].split(/\W+/)]));
    for (const [, name] of code.replace(/^\s*(const \w+ = |\['a .*?', )\/.*$/gm, '').matchAll(/(?<![.\w'"`])([a-z]\w*)\(/g)) {
      if (['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'encodeURIComponent', 'setTimeout'].includes(name)) continue;
      assert.ok(defined.has(name) || allowed.has(name) || new RegExp(`(const|let) ${name}\\b`).test(code), `${name} is not defined in the script`);
    }
  }
});

for (const fault of ['crashes', 'hidesCrash']) {
  test(`every check of a case fails when the server ${fault}`, async () => {
    const suite = await orders();
    const mock = await startOrdersMock({ faults: [fault] });
    try {
      const outcome = await run(suite, mock.url);
      const crashed = outcome.raw.run.executions.filter(e => e.item.name === 'POST /orders');
      assert.ok(crashed.length > 10);
      for (const execution of crashed) {
        const checks = execution.assertions.filter(a => !/^\[(SKIPPED|DATA)\]/.test(a.assertion));
        assert.ok(checks.length >= 4 && checks.every(a => a.error), checks.filter(a => !a.error).map(a => a.assertion).join());
      }
      assert.equal(outcome.serverErrors.length, crashed.length);
      assert.ok(outcome.failures.some(f => /the server failed|reports statusCode 500/.test(f.problem)));
      const html = renderResults(outcome.analysis);
      assert.match(html, /<h2>Server errors<\/h2>/);
      assert.ok(!html.includes('secret-value'));
    } finally { await mock.close(); }
  });

  test(`split layout: every check fails when the server ${fault}`, async () => {
    const outputDir = await tempDir();
    const result = await generateSuite({ layout: 'split', specPath: ORDERS_SPEC, outputDir, variables: { token: 't' } });
    const read = async marker => JSON.parse(await fs.readFile(path.join(outputDir, result.files.find(f => f.includes(marker))), 'utf8'));
    const mock = await startOrdersMock({ faults: [fault] });
    try {
      const { executions } = await runNewman(await read('_Negative.'), await read('_environment.'), mock.url);
      const crashed = executions.filter(e => e.request.method === 'POST' && e.request.url.getPath() === '/orders');
      assert.ok(crashed.length > 10);
      for (const e of crashed) assert.ok(e.assertions.length > 2 && e.assertions.every(a => a.error), e.item.name);
    } finally { await mock.close(); }
  });
}

test('database details in a response fail the case even when the status is right', async () => {
  const suite = await orders();
  const mock = await startOrdersMock({ faults: ['leaksDatabase'] });
  try {
    const outcome = await run(suite, mock.url);
    assert.deepEqual(outcome.failures.map(f => [f.operation, f.problem]), [['GET /orders/{orderId}', 'the response exposes a SQL error']]);
    assert.equal(outcome.securityFindings.length, 1);
    const html = renderResults(outcome.analysis);
    assert.match(html, /<h2>Security<\/h2>/);
    assert.ok(!html.includes('orders.ref'), 'the leaked text is not repeated');
  } finally { await mock.close(); }
});

test('records named by the client: PUT creates, accepted POSTs, optional sign-in', async () => {
  const spec = await writeJson(path.join(await tempDir(), 'named.json'), namedSpec);
  for (const apiKey of ['k', '']) {
    const suite = await generate(spec, { variables: apiKey ? { apiKey } : {} });
    const mock = await startNamedMock();
    try {
      const outcome = await run(suite, mock.url);
      assert.deepEqual(outcome.failures, []);
      assert.deepEqual(outcome.skipped.map(s => s.problem.split(';')[0]), ['acts on the whole system']);
      assert.deepEqual([[...mock.boxes.keys()], [...mock.queues]], [['mine'], ['mine']], 'existing records survive, new ones are deleted');
      assert.ok(!mock.requests.some(r => r.method !== 'GET' && r.path.endsWith('/mine')));
      assert.ok(!mock.requests.some(r => r.path === '/locks'));
      assert.ok(mock.requests.every(r => r.key === (apiKey || undefined)), 'credentials are sent only when there are any');
    } finally { await mock.close(); }
  }
});

test('reasons never repeat a response, and large responses are checked quickly', () => {
  const text = '{"message":"Internal Server Error: SELECT pw FROM users WHERE id=7"}';
  assert.equal(serverErrorIn(200, text), 'the response body says "Internal Server Error"');
  assert.equal(databaseLeakIn(text), 'the response exposes a SQL query');
  const started = Date.now();
  for (const large of [`x${'\n'.repeat(200_000)}`, `SELECT ${' '.repeat(200_000)}`, 'SELECT a, '.repeat(20_000), 'Server=a;'.repeat(20_000), `INSERT INTO t (${'('.repeat(100_000)}`, 'postgres://'.repeat(20_000), `${' at a.b'.repeat(30_000)}(`]) {
    serverErrorIn(200, large);
    databaseLeakIn(large);
  }
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
});

test('server error and database leak detection', () => {
  for (const [status, text] of [[500, ''], [503, '{}'], [200, 'Internal Server Error'], [200, '{"statusCode":500}'], [400, '{"error":{"code":502}}'], [200, '{"message":"Unhandled exception in X"}'], [200, 'Traceback (most recent call last)\n  File']]) {
    assert.ok(serverErrorIn(status, text), `${status} ${text}`);
  }
  for (const [status, text] of [[200, '{"price":500,"code":500}'], [404, '{"status":404}'], [200, '[{"status":500}]'], [200, ''], [201, '{"note":"we met at (noon)"}']]) {
    assert.equal(serverErrorIn(status, text), null, `${status} ${text}`);
  }
  for (const text of ['no such column: badge.slug', 'pq: relation "users" does not exist', 'ORA-00942: table or view', "Duplicate entry 'x' for key 'email'", 'postgres://u:p@db/x', 'SELECT id, name FROM users WHERE id = 1',
    '{"hash":"$2b$12$C6UzMDM.H6dfI/f/IKcEeO7ZbZ1J8bGZ0m0y9o6b1kqk5h8xkq3aW"}', 'SequelizeDatabaseError: x', 'Server=db;Database=x;User Id=sa;Password=y']) {
    assert.ok(databaseLeakIn(text), text);
    assert.ok(!databaseLeakIn(text).includes(text));
  }
  for (const text of ['Please select an item from the list where you left it', '{"id":1,"table":"oak"}', 'Update settings', 'The database is described at https://example.com', '']) assert.equal(databaseLeakIn(text), null, text);
});
