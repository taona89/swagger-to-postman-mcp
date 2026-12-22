/**
 * Suite generation service shared by the CLI (generate.js) and the MCP server (index.js).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { OpenAPIParser } from '../parsers/openapi-parser.js';
import { PositiveTestGenerator } from '../generators/positive-generator.js';
import { NegativeTestGenerator } from '../generators/negative-generator.js';
import { HTMLReportGenerator } from '../generators/html-report-generator.js';
import { TechSpecGenerator } from '../generators/tech-spec-generator.js';
import { DataFileGenerator } from '../generators/data-file-generator.js';
import { generateSuiteReadme, generateDataDrivenReadme } from '../generators/readme-generator.js';
import { VariableChecker } from '../validators/variable-checker.js';
import { CoverageChecker } from '../validators/coverage-checker.js';
import { ScriptChecker } from '../validators/script-checker.js';
import { buildEnvironment, readEnvironmentValues } from './environment.js';
import { sanitizeFilename } from './endpoints.js';
import { isOpaqueBody } from './request.js';
import { CaseGenerator } from '../cases/case-generator.js';
import { buildCollection } from '../cases/collection.js';
import { START } from '../cases/runtime.js';
import { loadTestData, mergeRows, toWorkbook, toJson, toCsv } from '../cases/data-file.js';
import { workbookInfo, customColumns } from '../cases/sync.js';
import { checkTestData } from '../cases/check.js';
import { singleFeature, featureFiles } from '../cases/documents.js';
import { planOf, renderPlan } from '../cases/report.js';
import { filterSpec } from './filter.js';
import { repairExamples } from './body-validator.js';

const LARGE_COLLECTION_BYTES = 20 * 1024 * 1024;

export class OverwriteError extends Error {}

/** lstat-based: also sees dangling symlinks, which fs.access would miss. */
async function lstatOrNull(file) {
  try { return await fs.lstat(file); } catch { return null; }
}

async function writeAll(outputDir, contents, overwrite) {
  const clashes = [];
  for (const name of contents.keys()) {
    const stat = await lstatOrNull(path.join(outputDir, name));
    if (stat?.isSymbolicLink()) throw new OverwriteError(`Refusing to write through the symbolic link ${path.join(outputDir, name)}`);
    if (stat) clashes.push(name);
  }
  if (!overwrite && clashes.length > 0) {
    throw new OverwriteError(`Refusing to overwrite existing files in ${outputDir}: ${clashes.join(', ')}. ` +
      'Pass overwrite: true (CLI: omit --no-overwrite) or choose another output directory.');
  }
  await fs.mkdir(outputDir, { recursive: true });
  for (const [name, content] of contents) {
    await fs.writeFile(path.join(outputDir, name), content, 'utf8');
  }
  return [...contents.keys()];
}

function suiteWarnings(apiSpec, positiveGenerator, dataFormat) {
  const warnings = [];
  if (!apiSpec.baseUrl) warnings.push('The spec has no server URL: set baseUrl in the environment file.');
  const { plan, auth } = positiveGenerator;
  for (const endpoint of apiSpec.endpoints) {
    if (auth.isAuthEndpoint(endpoint)) continue;
    const guard = positiveGenerator.mutationGuard(endpoint);
    if (guard.needsOptIn) {
      warnings.push(`${endpoint.key}: skipped unless allowMutationOfExistingData=true (${guard.reason}); it would modify data the run did not create.`);
    }
    if (isOpaqueBody(endpoint)) {
      warnings.push(`${endpoint.key}: ${endpoint.requestBody.contentType} body is sent as example text; no field-level negative tests.`);
    }
  }
  for (const binding of plan.bindings.values()) {
    if (!binding.runtime) {
      warnings.push(`Path variable ${binding.varName} (${binding.prefix}/{...}) has no create or list endpoint; set its value in the environment.`);
    }
    if (binding.createOp && !binding.deleteOp) {
      warnings.push(`Resources created via ${binding.createOp.key} are not cleaned up: the spec has no DELETE for ${binding.prefix}/{...}.`);
    }
  }
  if (apiSpec.authSchemes.length > 0 && !auth.authEndpoint) {
    warnings.push('No token endpoint detected: fill token/apiKey (or username/password) in the environment before running.');
  }
  if (dataFormat && positiveGenerator.dataFields.size === 0) {
    warnings.push('Data-driven mode requested, but no JSON request bodies were found to drive.');
  }
  return warnings;
}

/**
 * Generate the full suite.
 * The default layout is one data-driven collection plus test data files; "split"
 * gives separate positive and negative collections.
 * @param {object} options
 * @param {string} options.specPath
 * @param {string} options.outputDir absolute or relative to cwd
 * @param {'single'|'split'} [options.layout='single']
 * @param {'csv'|'json'|null} [options.dataFormat] single: also write CSV; split: make the positive suite data-driven
 * @param {number} [options.rowCount] valid data sets per create/update operation (single: 1, split: 3)
 * @param {object} [options.variables] values that override everything in the environment
 * @param {string} [options.envFile] existing environment to reuse values from (default: the previous output)
 * @param {boolean} [options.overwrite=true]
 * @param {boolean} [options.bdd=false] also write a single BDD feature file
 * @param {number} [options.responseTimeMs=5000]
 * @param {object} [options.filters] { tags, paths, methods, skipDeprecated }: generate for these operations only
 */
export async function generateSuite(options) {
  if (options.layout !== 'split') return generateDataDrivenSuite(options);
  const {
    specPath, dataFormat = null, rowCount = 3, variables = {}, envFile = null,
    overwrite = true, bdd = false, responseTimeMs = 5000, filters = {},
  } = options;
  const outputDir = path.resolve(options.outputDir || './generated');
  const apiSpec = filterSpec(await new OpenAPIParser().parse(specPath), filters);
  const exampleWarnings = repairExamples(apiSpec);
  const baseName = sanitizeFilename(apiSpec.info.title);
  const names = {
    positive: `${baseName}_Positive.postman_collection.json`,
    negative: `${baseName}_Negative.postman_collection.json`,
    environment: `${baseName}_environment.json`,
    techSpec: `${baseName}_TechSpec.md`,
    report: `${baseName}_Report.html`,
    readme: `${baseName}_README.md`,
  };

  const positiveGenerator = new PositiveTestGenerator(apiSpec, { dataDriven: !!dataFormat, responseTimeMs });
  const positive = positiveGenerator.generate();
  const negativeGenerator = new NegativeTestGenerator(apiSpec, { responseTimeMs });
  const negative = negativeGenerator.generate();

  const existing = await readEnvironmentValues(envFile ? path.resolve(envFile) : path.join(outputDir, names.environment));
  const environment = buildEnvironment({
    apiSpec,
    collections: [positive, negative],
    defaults: new Map([...negativeGenerator.envDefaults, ...positiveGenerator.envDefaults]),
    existing,
    custom: variables || {},
  });

  const verification = {
    variables: new VariableChecker().check(positive, negative, environment),
    coverage: new CoverageChecker().check(apiSpec, positive, negative),
    scripts: new ScriptChecker().check(positive, negative),
  };
  const specGaps = negativeGenerator.specGaps;

  const contents = new Map([
    [names.positive, JSON.stringify(positive, null, 2)],
    [names.negative, JSON.stringify(negative, null, 2)],
    [names.environment, JSON.stringify(environment, null, 2)],
    [names.techSpec, new TechSpecGenerator(apiSpec).generate()],
    [names.report, HTMLReportGenerator.generate(apiSpec, positive, negative, { coverage: verification.coverage, specGaps })],
  ]);

  const warnings = [...exampleWarnings, ...suiteWarnings(apiSpec, positiveGenerator, dataFormat)];
  for (const name of [names.positive, names.negative]) {
    const bytes = Buffer.byteLength(contents.get(name));
    if (bytes > LARGE_COLLECTION_BYTES) {
      warnings.unshift(`${name} is ${Math.round(bytes / 1024 / 1024)} MB, which Postman may struggle to open: generate a smaller suite by tag or path.`);
    }
  }

  let dataFile = null;
  let dataRows = 0;
  if (dataFormat) {
    const generator = new DataFileGenerator(apiSpec, {
      rowCount,
      fields: positiveGenerator.dataFields.size > 0 ? positiveGenerator.dataFields : undefined,
    });
    const rows = generator.generate();
    dataRows = rows.length;
    dataFile = `${baseName}_iteration_data.${dataFormat === 'csv' ? 'csv' : 'json'}`;
    contents.set(dataFile, dataFormat === 'csv' ? generator.toCSV(rows) : generator.toJSON(rows));
  }
  if (bdd) {
    const cases = documentCases(apiSpec);
    contents.set(`${baseName}_BDD.feature`, singleFeature(apiSpec.info.title, cases.rows, cases.groups));
  }
  contents.set(names.readme, generateSuiteReadme({ apiSpec, files: names, dataFile, specGaps, warnings }));

  const files = await writeAll(outputDir, contents, overwrite);
  const countRequests = collection => {
    let n = 0;
    const walk = items => items.forEach(item => (item.item ? walk(item.item) : n++));
    walk(collection.item);
    return n;
  };

  return {
    api: apiSpec.info.title,
    specVersion: apiSpec.specVersion,
    layout: 'split',
    outputDir,
    files,
    stats: {
      endpoints: apiSpec.endpoints.length,
      positiveRequests: countRequests(positive),
      negativeRequests: countRequests(negative),
      environmentVariables: environment.values.length,
      dataRows,
    },
    verification,
    specGaps,
    warnings,
  };
}

/** One collection with a request per operation, driven by a test data file. */
async function generateDataDrivenSuite(options) {
  const { specPath, dataFormat = null, rowCount = 1, variables = {}, envFile = null, overwrite = true, bdd = false, responseTimeMs = 5000, filters = {} } = options;
  const outputDir = path.resolve(options.outputDir || './generated');
  const apiSpec = filterSpec(await new OpenAPIParser().parse(specPath), filters);
  const exampleWarnings = repairExamples(apiSpec);
  const baseName = sanitizeFilename(apiSpec.info.title);
  const files = {
    collection: `${baseName}.postman_collection.json`,
    xlsx: `${baseName}_test_data.xlsx`,
    json: `${baseName}_test_data.json`,
    ...(dataFormat === 'csv' ? { csv: `${baseName}_test_data.csv` } : {}),
    environment: `${baseName}_environment.json`,
    plan: `${baseName}_TestPlan.html`,
    techSpec: `${baseName}_TechSpec.md`,
    readme: `${baseName}_README.md`,
  };

  const generator = new CaseGenerator(apiSpec, { responseTimeMs, rowCount });
  const generated = generator.cases();
  const { collection, groups, runtime } = buildCollection(generator);

  // Regenerating keeps the test data people have edited
  let rows = generated;
  let merge = null;
  let otherSheets = [];
  let previousFile = null;
  if (overwrite) {
    for (const name of [files.xlsx, files.json]) {
      if (await lstatOrNull(path.join(outputDir, name))) { previousFile = name; break; }
    }
    if (previousFile) {
      const previous = await loadTestData(path.join(outputDir, previousFile));
      merge = mergeRows(previous.rows, generated);
      ({ rows } = merge);
      ({ otherSheets } = previous);
    }
  }

  const environment = buildEnvironment({
    apiSpec, collections: [collection], defaults: generator.envDefaults, custom: variables || {}, runtimeNames: runtime,
    existing: await readEnvironmentValues(envFile ? path.resolve(envFile) : path.join(outputDir, files.environment)),
  });
  // The checks and sync must tell the generator's own variables from the user's
  const start = collection.variable.find(v => v.key === `op:${START}`);
  start.value = JSON.stringify({ ...JSON.parse(start.value), environment: environment.values.map(v => v.key) });

  const check = checkTestData({ rows, collection, apiSpec, environment });
  const verification = {
    variables: new VariableChecker().check(collection, null, environment, runtime),
    coverage: new CoverageChecker().checkRows(apiSpec, rows),
    scripts: new ScriptChecker().check(collection, null),
    data: { ...check.summary, errors: check.errors, warnings: check.warnings },
  };
  const { specGaps } = generator;
  const text = JSON.stringify(collection, null, 2);
  const warnings = [...exampleWarnings, ...suiteWarnings(apiSpec, generator, null)];
  if (Buffer.byteLength(text) > LARGE_COLLECTION_BYTES) {
    warnings.unshift(`${files.collection} is ${Math.round(Buffer.byteLength(text) / 1024 / 1024)} MB, which Postman may struggle to open: generate a smaller suite by tag or path.`);
  }
  if (merge) {
    if (merge.obsolete.length > 0) warnings.unshift(`Kept, but no longer produced from the spec: ${merge.obsolete.slice(0, 20).join(', ')}${merge.obsolete.length > 20 ? ` and ${merge.obsolete.length - 20} more` : ''}. Delete these cases if they no longer apply.`);
    warnings.unshift(`Kept ${merge.kept} existing test cases from ${previousFile} and added ${merge.added} new ones.`);
  }
  const stats = {
    endpoints: apiSpec.endpoints.length,
    requests: generator.requests.size - (generator.auth.authEndpoint ? 1 : 0),
    cases: rows.length,
    positiveCases: rows.filter(r => r.type === 'positive').length,
    negativeCases: rows.filter(r => r.type === 'negative').length,
    environmentVariables: environment.values.length,
  };

  const contents = new Map([
    [files.collection, text],
    [files.xlsx, toWorkbook(rows, workbookInfo(collection, { columns: customColumns(collection), otherSheets }))],
    [files.json, toJson(rows)],
    ...(files.csv ? [[files.csv, toCsv(rows)]] : []),
    [files.environment, JSON.stringify(environment, null, 2)],
    [files.plan, renderPlan(planOf(collection, rows), { check, specGaps, warnings })],
    [files.techSpec, new TechSpecGenerator(apiSpec, rows).generate()],
  ]);
  if (bdd) contents.set(`${baseName}_BDD.feature`, singleFeature(apiSpec.info.title, rows, groups));
  contents.set(files.readme, generateDataDrivenReadme({ apiSpec, files, stats, specGaps, warnings }));

  return {
    api: apiSpec.info.title, specVersion: apiSpec.specVersion, layout: 'single', outputDir,
    files: await writeAll(outputDir, contents, overwrite), names: files, stats, verification, specGaps, warnings,
  };
}

/** The cases of a spec, for documents that are written without a data-driven suite. */
function documentCases(apiSpec) {
  const generator = new CaseGenerator(apiSpec);
  return { rows: generator.cases(), groups: buildCollection(generator).groups };
}

/** Generate BDD feature file(s). */
export async function generateBdd({ specPath, outputDir, singleFile = true, overwrite = true, filters = {} }) {
  const apiSpec = filterSpec(await new OpenAPIParser().parse(specPath), filters);
  repairExamples(apiSpec);
  const { rows, groups } = documentCases(apiSpec);
  const contents = singleFile
    ? new Map([[`${sanitizeFilename(apiSpec.info.title)}_BDD.feature`, singleFeature(apiSpec.info.title, rows, groups)]])
    : featureFiles(rows, groups);
  const resolved = path.resolve(outputDir || './generated');
  const files = await writeAll(resolved, contents, overwrite);
  return { api: apiSpec.info.title, outputDir: resolved, files, endpoints: apiSpec.endpoints.length, scenarios: rows.length };
}
