import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PROJECT_DIR, BOOKER_SPEC, tempDir } from './helpers.js';

const cli = (args, cwd = PROJECT_DIR) => spawnSync(process.execPath, [path.join(PROJECT_DIR, 'generate.js'), ...args], { cwd, encoding: 'utf8' });

test('CLI generates one collection with Excel and JSON test data', async () => {
  const out = await tempDir('stp-cli-');
  const run = cli([BOOKER_SPEC, out, '--bdd']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual((await fs.readdir(out)).sort(), [
    'Restful_Booker.postman_collection.json',
    'Restful_Booker_BDD.feature',
    'Restful_Booker_README.md',
    'Restful_Booker_TechSpec.md',
    'Restful_Booker_TestPlan.html',
    'Restful_Booker_environment.json',
    'Restful_Booker_test_data.json',
    'Restful_Booker_test_data.xlsx',
  ]);
  assert.match(run.stdout, /7 positive, 42 negative/);
  assert.match(run.stdout, /7 proven valid, 42 proven faulty, 0 not judged/);
});

test('CLI generates the split suite when invoked by absolute path (any OS)', async () => {
  const out = await tempDir('stp-cli-');
  const run = cli([BOOKER_SPEC, out, '--layout', 'split', '--data-file', 'csv', '--bdd']);
  assert.equal(run.status, 0, run.stderr);
  const files = (await fs.readdir(out)).sort();
  assert.deepEqual(files, [
    'Restful_Booker_BDD.feature',
    'Restful_Booker_Negative.postman_collection.json',
    'Restful_Booker_Positive.postman_collection.json',
    'Restful_Booker_README.md',
    'Restful_Booker_Report.html',
    'Restful_Booker_TechSpec.md',
    'Restful_Booker_environment.json',
    'Restful_Booker_iteration_data.csv',
  ]);
  assert.match(run.stdout, /Coverage: 8\/8 operations/);
});

test('CLI accepts flags before positional arguments and keeps existing environment values', async () => {
  const out = await tempDir('stp-cli-');
  assert.equal(cli(['--variables', '{"baseUrl":"https://staging.example.com"}', BOOKER_SPEC, out]).status, 0);
  // regenerate without --variables: the previous environment value is preserved
  assert.equal(cli([BOOKER_SPEC, out]).status, 0);
  const env = JSON.parse(await fs.readFile(path.join(out, 'Restful_Booker_environment.json'), 'utf8'));
  assert.equal(env.values.find(v => v.key === 'baseUrl').value, 'https://staging.example.com');
  assert.equal(env.values.find(v => v.key === 'password').type, 'secret');
});

test('CLI refuses to write through a symlinked output file', async t => {
  const out = await tempDir('stp-cli-');
  const elsewhere = await tempDir('stp-elsewhere-');
  const target = path.join(elsewhere, 'victim.txt');
  await fs.writeFile(target, 'original');
  try {
    await fs.symlink(target, path.join(out, 'Restful_Booker_README.md'), 'file');
  } catch {
    t.skip('file symlinks not permitted on this machine');
    return;
  }
  const run = cli([BOOKER_SPEC, out]);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /symbolic link/);
  assert.equal(await fs.readFile(target, 'utf8'), 'original');
});

test('CLI --no-overwrite refuses to replace files', async () => {
  const out = await tempDir('stp-cli-');
  assert.equal(cli([BOOKER_SPEC, out]).status, 0);
  const second = cli([BOOKER_SPEC, out, '--no-overwrite']);
  assert.equal(second.status, 1);
  assert.match(second.stderr, /Refusing to overwrite/);
});

test('CLI rejects unknown options and bad values', () => {
  assert.equal(cli([BOOKER_SPEC, '--bogus']).status, 1);
  assert.match(cli([BOOKER_SPEC, '--row-count', 'zero']).stderr, /positive integer/);
  assert.match(cli([BOOKER_SPEC, '--data-file', 'xml']).stderr, /Invalid --data-file/);
  assert.equal(cli(['--help']).status, 0);
});

test('CLI filters by path and method', async () => {
  const out = await tempDir('stp-cli-');
  const run = cli([BOOKER_SPEC, out, '--path', '/booking', '--method', 'get']);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, / - 3 operations/); // two GETs plus the endpoint that issues the token
});
