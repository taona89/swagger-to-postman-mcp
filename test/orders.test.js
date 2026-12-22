/**
 * Limits, query parameters, forms, filters and large specs, checked end to end
 * against an independent stateful mock (fixtures/orders-mock.js).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { OpenAPIParser } from '../src/parsers/openapi-parser.js';
import { generateSuite } from '../src/core/suite.js';
import { NegativeTestGenerator } from '../src/generators/negative-generator.js';
import { repairExamples, bodyProblem } from '../src/core/body-validator.js';
import { startOrdersMock } from './fixtures/orders-mock.js';
import { PROJECT_DIR, tempDir, writeJson, requestItems, runNewman } from './helpers.js';

const SPEC = path.join(PROJECT_DIR, 'test', 'fixtures', 'orders.yaml');

async function suite(options = {}) {
  const outputDir = await tempDir('stp-orders-');
  const result = await generateSuite({ layout: 'split', specPath: SPEC, outputDir, variables: { token: 't' }, ...options });
  const read = async marker => JSON.parse(await fs.readFile(path.join(outputDir, result.files.find(f => f.includes(marker))), 'utf8'));
  return { result, positive: await read('_Positive.'), negative: await read('_Negative.'), environment: await read('_environment.') };
}

async function run(collection, environment, faults = []) {
  const mock = await startOrdersMock({ faults });
  try {
    return { ...(await runNewman(collection, environment, mock.url)), left: mock.orders.size };
  } finally {
    await mock.close();
  }
}

const jsonSpec = (schema, extra = {}) => ({
  openapi: '3.0.3', info: { title: 'T', version: '1' },
  paths: { '/things': { post: { requestBody: { content: { 'application/json': { schema, ...extra } } }, responses: { 201: { description: 'ok' }, 400: { description: 'bad' } } } } },
});

test('both suites pass against a correct API and clean up', async () => {
  const { positive, negative, environment } = await suite();
  for (const collection of [positive, negative]) {
    const outcome = await run(collection, environment);
    assert.deepEqual(outcome.failures, []);
    assert.deepEqual(outcome.skipped, []);
    assert.equal(outcome.left, 0, 'created orders are deleted');
  }
});

for (const [fault, expected] of [
  ['ignoresLimits', /longer than 12|above the maximum|not one of the allowed values|documented pattern/],
  ['ignoresMissingQuery', /missing required query parameter/],
  ['cancelsAnything', /cancel - non-existent "orderId"/],
]) {
  test(`the negative suite catches an API that ${fault}`, async () => {
    const { negative, environment } = await suite();
    const { failures } = await run(negative, environment, [fault]);
    assert.ok(failures.length > 0);
    assert.ok(failures.some(f => expected.test(f.item)), JSON.stringify(failures));
  });
}

test('faulty bodies that the schema accepts are not used as negative tests', async () => {
  const api = await new OpenAPIParser().parse(jsonSpec({
    type: 'object',
    properties: { a: { type: 'string' }, b: { type: 'string' }, either: { oneOf: [{ type: 'string' }, { type: 'integer' }] } },
    anyOf: [{ required: ['a'] }, { required: ['b'] }],
  }));
  const names = requestItems(new NegativeTestGenerator(api).generate()).map(i => i.name);
  assert.ok(!names.some(n => n.includes('missing required field "a"')), 'b alone satisfies the schema');
  const either = requestItems(new NegativeTestGenerator(api).generate()).find(i => i.name.includes('"either" has the wrong type'));
  assert.notEqual(typeof JSON.parse(either.request.body.raw).either, 'number', 'an integer is allowed here');
});

test('an example that breaks its own schema is replaced and reported', async () => {
  const api = await new OpenAPIParser().parse(jsonSpec(
    { type: 'object', required: ['size'], properties: { size: { type: 'integer' } } },
    { example: { size: 'large' } },
  ));
  const warnings = repairExamples(api);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /size must be integer/);
  assert.equal(bodyProblem(api.endpoints[0], api.endpoints[0].requestBody.example), null);
});

test('filters select operations and report unknown tags', async () => {
  const byTag = await suite({ filters: { tags: ['Orders'] } });
  assert.equal(byTag.result.stats.endpoints, 5);
  assert.equal((await suite({ filters: { paths: ['/orders/{orderId}'] } })).result.stats.endpoints, 3);
  assert.equal((await suite({ filters: { methods: ['get'] } })).result.stats.endpoints, 2);
  assert.equal((await suite({ filters: { skipDeprecated: true } })).result.stats.endpoints, 5);
  await assert.rejects(suite({ filters: { tags: ['nope'] } }), /Tags in this spec: orders, subscriptions/);
});

test('a filtered suite still runs on its own', async () => {
  const { positive, negative, environment } = await suite({ filters: { tags: ['orders'] } });
  for (const collection of [positive, negative]) assert.deepEqual((await run(collection, environment)).failures, []);
});

test('OpenAPI 3.2 documents are accepted and keep their version', async () => {
  const dir = await tempDir('stp-32-');
  const file = path.join(dir, 'spec.yaml');
  await fs.writeFile(file, (await fs.readFile(SPEC, 'utf8')).replace('3.0.3', '3.2.0'));
  const api = await new OpenAPIParser().parse(file);
  assert.equal(api.specVersion, 'openapi-3.2.0');
  assert.equal(api.endpoints.length, 6);
  const checked = await new OpenAPIParser().validate(file);
  assert.equal(checked.valid, true);
  assert.match(checked.note, /checked against the 3.1 rules/);
  const broken = await writeJson(path.join(dir, 'broken.json'), { openapi: '3.2.0', paths: {} });
  const invalid = await new OpenAPIParser().validate(broken);
  assert.equal(invalid.valid, false, 'info is required');
});

test('a spec without operations is an error, not an empty suite', async () => {
  const file = await writeJson(path.join(await tempDir(), 'hooks.json'), { openapi: '3.1.0', info: { title: 'H', version: '1' }, webhooks: {} });
  await assert.rejects(generateSuite({ layout: 'split', specPath: file, outputDir: await tempDir() }), /no HTTP operations/);
});

test('package.json and server.json agree', () => {
  const read = name => JSON.parse(readFileSync(path.join(PROJECT_DIR, name), 'utf8'));
  const pkg = read('package.json');
  const listing = read('server.json');
  assert.equal(listing.name, pkg.mcpName);
  assert.equal(listing.version, pkg.version);
  assert.equal(listing.packages[0].identifier, pkg.name);
  assert.equal(listing.packages[0].version, pkg.version);
});
