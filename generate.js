#!/usr/bin/env node

/**
 * CLI: generate a Postman suite from an OpenAPI / Swagger spec, keep its test
 * data in step with the collection, check the data, and report results.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { generateSuite } from './src/core/suite.js';
import { OpenAPIParser } from './src/parsers/openapi-parser.js';
import { loadTestData } from './src/cases/data-file.js';
import { checkTestData } from './src/cases/check.js';
import { syncTestData } from './src/cases/sync.js';
import { analyseRun, renderResults, summarize } from './src/cases/report.js';

const HELP = `
Swagger to Postman

Usage:
  swagger-to-postman <spec-path> [output-dir] [options]        Generate a suite
  swagger-to-postman sync <collection> <test-data> [options]   Add columns for new {{variables}}, update the JSON file, check the data
  swagger-to-postman check <collection> <test-data> [options]  Check the data without changing anything
  swagger-to-postman report <results.json> <test-data>         Turn Newman's JSON results into an HTML report
  (from a clone of the repo: node generate.js ...)

Generate:
  spec-path               OpenAPI 3.x / Swagger 2.0 spec (.json, .yaml, .yml, or partial .txt)
  output-dir              Output directory (default: ./generated)
  --layout <single|split> single: one collection driven by test data (default)
                          split: separate positive and negative collections
  --row-count <n>         Valid data sets per create/update operation (default: 1; split: 3)
  --data-file <csv|json>  single: also write the test data as CSV; split: make the positive suite data-driven
  --env-file <path>       Reuse values from an existing Postman environment file
  --variables <json|path> Values that override the environment (inline JSON or a .json file)
  --response-time <ms>    Response time threshold (default: 5000)
  --tag <a,b>             Only operations with one of these tags
  --path </a,/b>          Only operations at or below these paths
  --method <get,post>     Only these HTTP methods
  --skip-deprecated       Leave out deprecated operations
  --bdd                   Also generate a Gherkin .feature file
  --no-overwrite          Fail instead of overwriting existing output files

Sync and check:
  --env <path>            Postman environment: source of current values
  --spec <path>           API spec: also proves that positive data is valid and negative data is faulty

Report:
  --out <path>            HTML file to write (default: next to the results)

  -h, --help              Show this help

Examples:
  swagger-to-postman ./specs/api.yaml ./out --row-count 3
  swagger-to-postman sync out/API.postman_collection.json out/API_test_data.xlsx --env out/API_environment.json --spec ./specs/api.yaml
  swagger-to-postman report results.json out/API_test_data.json
`;

const VALUE_FLAGS = new Set(['--env-file', '--data-file', '--row-count', '--variables', '--response-time', '--tag', '--path', '--method',
  '--layout', '--env', '--spec', '--out']);
const BOOLEAN_FLAGS = new Set(['--bdd', '--no-overwrite', '--skip-deprecated', '--help', '-h']);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        if (arg === '--data-file') { flags[arg] = 'json'; continue; }
        throw new Error(`${arg} requires a value`);
      }
      flags[arg] = value;
      i++;
    } else if (BOOLEAN_FLAGS.has(arg)) {
      flags[arg] = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

async function parseVariables(value) {
  if (!value) return {};
  const text = value.trim().startsWith('{') ? value : await fs.readFile(value, 'utf8');
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('--variables must be a JSON object');
  return parsed;
}

function positiveInt(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
  return n;
}

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch (error) {
    throw new Error(error.code === 'ENOENT' ? `File not found: ${file}` : `${file} is not valid JSON (${error.name})`);
  }
}

function printCheck({ errors, warnings, summary }) {
  const show = ({ where, case_id: id, column, problem }) => `${id || where}${column ? ` [${column}]` : ''}: ${problem}${id ? ` (${where})` : ''}`;
  console.log(`Data: ${summary.rows} cases; ${summary.provenValid} proven valid, ${summary.provenFaulty} proven faulty, ${summary.notJudged} not judged`);
  for (const e of errors) console.log(`  ERROR ${show(e)}`);
  for (const w of warnings) console.log(`  Warning ${show(w)}`);
  return errors.length > 0 ? 2 : 0;
}

async function dataCommand(command, [collectionFile, dataFile], flags) {
  if (!collectionFile || !dataFile) throw new Error(`Usage: swagger-to-postman ${command} <collection> <test-data> [--env <path>] [--spec <path>]`);
  const input = {
    collection: await readJson(collectionFile),
    environment: flags['--env'] ? await readJson(flags['--env']) : null,
    apiSpec: flags['--spec'] ? await new OpenAPIParser().parse(flags['--spec']) : null,
  };
  if (command === 'check') return printCheck(checkTestData({ ...input, ...(await loadTestData(dataFile)) }));
  const result = await syncTestData({ ...input, dataFile });
  for (const { operation, column, value, replaces } of result.added) {
    console.log(`Added column ${column} for ${operation}${value === null ? '' : ` = ${value}`}${replaces ? ` (replaces ${replaces})` : ''}`);
  }
  for (const note of result.notes) console.log(`Note: ${note}`);
  console.log(result.written.length > 0 ? `Updated: ${result.written.join(', ')}` : 'Nothing to update');
  return printCheck(result.check);
}

function printSplitRun(result) {
  const env = path.join(result.outputDir, result.files.find(f => f.endsWith('_environment.json')));
  const pos = path.join(result.outputDir, result.files.find(f => f.includes('_Positive.')));
  const neg = path.join(result.outputDir, result.files.find(f => f.includes('_Negative.')));
  const data = result.files.find(f => f.includes('_iteration_data.'));
  console.log('\nRun:');
  console.log(`  npx newman run "${pos}" -e "${env}"${data ? ` --iteration-data "${path.join(result.outputDir, data)}"` : ''}`);
  console.log(`  npx newman run "${neg}" -e "${env}"`);
}

async function reportCommand([resultsFile, dataFile], flags) {
  if (!resultsFile || !dataFile) throw new Error('Usage: swagger-to-postman report <results.json> <test-data> [--out <path>]');
  const analysis = analyseRun(await readJson(resultsFile), (await loadTestData(dataFile)).rows);
  const out = flags['--out'] || `${resultsFile.replace(/\.json$/i, '')}.html`;
  await fs.writeFile(out, renderResults(analysis));
  const { totals, contract } = summarize(analysis);
  console.log(`${totals.passed} passed, ${totals.failed} failed, ${totals.skipped} skipped`);
  if (analysis.serverErrors.length > 0) console.log(`Server errors: ${analysis.serverErrors.length} (every check of these cases failed)`);
  if (analysis.leaks.length > 0) console.log(`Security: ${analysis.leaks.length} responses expose database details`);
  console.log(`Contract: ${contract.matched} of ${contract.responses} responses match; ${contract.exercised} of ${contract.documented} documented responses checked`);
  console.log(`Report: ${out}`);
  return 0;
}

async function main(argv) {
  if (['sync', 'check', 'report'].includes(argv[0])) {
    const { flags, positional } = parseArgs(argv.slice(1));
    return argv[0] === 'report' ? reportCommand(positional, flags) : dataCommand(argv[0], positional, flags);
  }
  const { flags, positional } = parseArgs(argv);
  if (flags['--help'] || flags['-h'] || positional.length === 0) {
    console.log(HELP);
    return positional.length === 0 && !flags['--help'] && !flags['-h'] ? 1 : 0;
  }

  const dataFormat = flags['--data-file'] || null;
  if (dataFormat && !['csv', 'json'].includes(dataFormat)) throw new Error(`Invalid --data-file format: ${dataFormat} (use csv or json)`);

  const layout = flags['--layout'] || 'single';
  if (!['single', 'split'].includes(layout)) throw new Error(`Invalid --layout: ${layout} (use single or split)`);

  const result = await generateSuite({
    layout,
    specPath: positional[0],
    outputDir: positional[1] || './generated',
    dataFormat,
    rowCount: flags['--row-count'] ? positiveInt(flags['--row-count'], '--row-count') : undefined,
    variables: await parseVariables(flags['--variables']),
    envFile: flags['--env-file'] || null,
    overwrite: !flags['--no-overwrite'],
    bdd: !!flags['--bdd'],
    filters: {
      tags: flags['--tag']?.split(','),
      paths: flags['--path']?.split(','),
      methods: flags['--method']?.split(','),
      skipDeprecated: !!flags['--skip-deprecated'],
    },
    responseTimeMs: flags['--response-time'] ? positiveInt(flags['--response-time'], '--response-time') : 5000,
  });

  const { verification: v } = result;
  console.log(`\n${result.api} (${result.specVersion}) - ${result.stats.endpoints} operations`);
  console.log(`Output: ${result.outputDir}`);
  for (const file of result.files) console.log(`  ${file}`);
  if (layout === 'single') console.log(`\nRequests: ${result.stats.requests}   Test cases: ${result.stats.positiveCases} positive, ${result.stats.negativeCases} negative`);
  else console.log(`\nPositive requests: ${result.stats.positiveRequests}   Negative requests: ${result.stats.negativeRequests}`);
  console.log(`Coverage: ${v.coverage.positiveCovered}/${v.coverage.total} operations (positive), ` +
    `${v.coverage.negativeCovered}/${v.coverage.writableTotal} writable operations (negative)`);
  for (const op of [...v.coverage.uncoveredPositive, ...v.coverage.uncoveredNegative]) console.log(`  not covered: ${op}`);
  console.log(`Variables: ${v.variables.resolved}/${v.variables.total} resolved` +
    (v.variables.empty.length ? `; fill in: ${v.variables.empty.join(', ')}` : '') +
    (v.variables.missing.length ? `; missing: ${v.variables.missing.join(', ')}` : ''));
  console.log(`Scripts: ${v.scripts.valid}/${v.scripts.total} compile` + (v.scripts.errors.length ? ` (${v.scripts.errors.length} errors)` : ''));
  for (const e of v.scripts.errors) console.log(`  script error: ${e.folder} > ${e.request}: ${e.error}`);
  for (const w of v.scripts.warnings) console.log(`  SCRIPT WARNING: ${w.folder} > ${w.request}: ${w.warning}`);
  for (const gap of result.specGaps) console.log(`Spec gap: ${gap.operation} - ${gap.scenario} (asserting ${gap.assertedCodes.join('/')})`);
  for (const warning of result.warnings) console.log(`Warning: ${warning}`);

  let status = 0;
  if (layout === 'single') {
    status = printCheck({ ...v.data, summary: v.data });
    const at = name => path.join(result.outputDir, name);
    console.log('\nRun:');
    console.log(`  npx newman run "${at(result.names.collection)}" -e "${at(result.names.environment)}" -d "${at(result.names.json)}" -r cli,json --reporter-json-export results.json`);
    console.log(`  npx -p swagger-to-postman-mcp swagger-to-postman report results.json "${at(result.names.json)}"`);
  } else printSplitRun(result);
  // Non-zero when a generated script fails to compile or uses risky APIs: never run such a suite unreviewed.
  if (v.scripts.errors.length > 0 || v.scripts.warnings.length > 0) {
    console.error('Generated scripts need review (see script errors/warnings above).');
    return 2;
  }
  return status;
}

main(process.argv.slice(2))
  .then(code => { process.exitCode = code; })
  .catch(error => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
