/**
 * Checks test data before it is run: is each row well-formed, is "positive" data
 * really valid, and does "negative" data really contain a fault?
 */
import AjvModule from 'ajv';
import addFormatsModule from 'ajv-formats';
import { bodyProblem } from '../core/body-validator.js';
import { documentedErrorCodes } from '../core/endpoints.js';
import { toJsonSchema } from '../core/schema.js';
import { decodeCell, isMarkerTypo } from './cells.js';
import { buildJsonBody, fillText, START } from './runtime.js';
import { collectionRequests, readConfigs } from './collection.js';
import { FIXED } from './data-file.js';

const Ajv = AjvModule.default || AjvModule;
const addFormats = addFormatsModule.default || addFormatsModule;
const STATUS = /^([1-5]\d\d|[1-5]xx)([/,| ]+([1-5]\d\d|[1-5]xx))*$/i;
const isBlank = v => v === undefined || v === null || v === '';
const resolved = text => text.replace(/\{\{\$[^}]+\}\}/g, '1700000000');

function valueProblem(schema, value) {
  try {
    const ajv = new Ajv({ strict: false, logger: false, unicodeRegExp: false, validateSchema: false, coerceTypes: 'array' });
    addFormats(ajv);
    const validate = ajv.compile(toJsonSchema(schema, { mode: 'request' }));
    const holder = JSON.parse(resolved(JSON.stringify({ value })));
    return validate(holder.value) ? null : validate.errors[0].message;
  } catch { return undefined; }
}

/** {{names}} used by a request, without Postman's dynamic variables. */
export function placeholders(request) {
  const names = new Set();
  for (const [, name] of JSON.stringify(request).matchAll(/\{\{([^{}]+)\}\}/g)) if (!name.startsWith('$')) names.add(name);
  return names;
}

/** The cell that decides a field: its own column, or the column or variable the request uses in its place. */
function effectiveCell(prefix, field, entries, row, variables) {
  const own = decodeCell(row[prefix + field.name], field.type);
  if (own.state !== 'default') return own;
  const entry = (Array.isArray(entries) ? entries : []).find(e => e.key === field.name && !e.disabled && !String(e.value ?? '').startsWith(`{{${prefix}`));
  if (entry) {
    const name = /^\{\{([^{}]+)\}\}$/.exec(entry.value ?? '')?.[1];
    if (!name) return decodeCell(fillText(entry.value ?? '', row), field.type);
    const cell = decodeCell(row[name], field.type);
    return cell.state === 'default' ? decodeCell(variables.get(name), field.type) : cell;
  }
  return field.required ? decodeCell(field.value, field.type) : own;
}

/** Faults the spec can prove in one row: [{ column, problem }]. `unknown` is set when the body cannot be judged. */
function faultsIn(row, item, config, endpoint, variables) {
  const faults = [];
  let unknown = false;
  if (String(row.auth || '').toLowerCase() === 'none') faults.push({ column: 'auth', problem: 'no credentials' });
  for (const p of config.path) {
    const cell = decodeCell(row[`path.${p.name}`], 'string');
    if (cell.state === 'value') faults.push({ column: `path.${p.name}`, problem: 'uses an id that this run did not create' });
  }
  for (const [prefix, fields, where, entries] of [['query.', config.query, 'query', item.request.url?.query], ['header.', config.headers, 'header', item.request.header]]) {
    for (const field of fields) {
      const cell = effectiveCell(prefix, field, entries, row, variables);
      if (cell.state === 'missing' && field.required) faults.push({ column: prefix + field.name, problem: 'is required' });
      if (cell.state !== 'value') continue;
      const param = endpoint.parameters.find(p => p.in === where && p.name === field.name);
      const problem = param ? valueProblem(param.schema, cell.value) : null;
      if (problem) faults.push({ column: prefix + field.name, problem });
    }
  }
  const { body } = config;
  if (body && endpoint.requestBody) {
    if (body.mode === 'json' || (body.mode === 'raw' && /json/i.test(endpoint.requestBody.contentType))) {
      const text = body.mode === 'json' ? buildJsonBody(item.request.body?.raw ?? '', row, body)
        : (cell => (cell.state === 'missing' ? '' : cell.state === 'value' ? String(cell.value) : body.defaults.body))(decodeCell(row.body, 'string'));
      let value;
      let malformed = false;
      const complete = text.replace(/\{\{([^{}$]+)\}\}/g, (match, name) => (variables.has(name) ? variables.get(name) : match));
      try { value = JSON.parse(resolved(fillText(complete, row))); } catch { malformed = true; }
      if (malformed) faults.push({ column: 'body', problem: 'is not valid JSON' });
      else {
        const problem = bodyProblem(endpoint, value);
        if (problem) faults.push({ column: 'body', problem });
        if (problem === undefined) unknown = true;
      }
    } else if (body.mode !== 'raw') {
      const value = {};
      for (const field of body.fields) {
        const cell = effectiveCell('body.', field, item.request.body?.[body.mode], row, variables);
        if (cell.state === 'value') value[field.name] = cell.value;
      }
      const problem = bodyProblem(endpoint, value);
      if (problem) faults.push({ column: 'body', problem });
      if (problem === undefined) unknown = true;
    }
  }
  return { faults, unknown };
}

/**
 * @param {object} input
 * @param {object[]} input.rows
 * @param {string[]} [input.origins] where each row is, for messages
 * @param {object} input.collection generated collection
 * @param {object} [input.apiSpec] parsed spec: needed to judge the data itself
 * @param {object} [input.environment] Postman environment
 * @returns {{ errors: object[], warnings: object[], summary: object }}
 */
export function checkTestData({ rows, origins = [], collection, apiSpec = null, environment = null }) {
  const errors = [];
  const warnings = [];
  const configs = readConfigs(collection);
  const items = new Map(collectionRequests(collection).map(({ item }) => [item.name, item]));
  const endpoints = new Map((apiSpec?.endpoints || []).map(e => [e.key, e]));
  const start = configs.get(START) || {};
  const reserved = new Set(['baseUrl', 'responseTimeThresholdMs', 'allowMutationOfExistingData', 'run_state', 'case_label', 'contract_check',
    ...(start.runtime || []), ...(start.environment || [])]);
  const variables = new Map([...(collection.variable || []), ...(environment?.values || []).filter(v => v.enabled !== false)].filter(v => !isBlank(v.value)).map(v => [v.key, String(v.value)]));
  const known = new Map();
  const seen = new Map();
  const summary = { rows: rows.length, selected: 0, positive: 0, negative: 0, provenValid: 0, provenFaulty: 0, notJudged: 0 };
  const covered = new Set();

  if (rows.length === 0) errors.push({ where: 'file', case_id: '', column: '', problem: 'there are no test cases' });
  rows.forEach((row, index) => {
    const add = (target, column, problem) => target.push({ where: origins[index] || `row ${index + 1}`, case_id: String(row.case_id ?? ''), column, problem });
    const run = String(row.run ?? 'Y').trim().toUpperCase();
    if (!['Y', 'N'].includes(run)) add(errors, 'run', `must be Y or N, not "${row.run}"`);

    if (isBlank(row.case_id)) add(errors, 'case_id', 'is blank');
    else if (seen.has(String(row.case_id))) add(errors, 'case_id', `is also used in ${seen.get(String(row.case_id))}`);
    else seen.set(String(row.case_id), origins[index] || `row ${index + 1}`);

    const config = configs.get(row.operation);
    const item = items.get(row.operation);
    if (isBlank(row.operation)) { add(errors, 'operation', 'is blank'); return; }
    if (!config || !item || row.operation === START) { add(errors, 'operation', `"${row.operation}" is not a request in the collection`); return; }

    if (!['positive', 'negative'].includes(row.type)) add(errors, 'type', `must be positive or negative, not "${row.type ?? ''}"`);
    if (isBlank(row.expected_status)) add(errors, 'expected_status', 'is blank');
    else if (!STATUS.test(String(row.expected_status).trim())) add(errors, 'expected_status', `"${row.expected_status}" is not a status such as 201, 400/422 or 2xx`);
    else {
      const codes = String(row.expected_status).split(/[^0-9a-z]+/i).filter(Boolean);
      const success = codes.filter(c => c.startsWith('2'));
      if (codes.some(c => c.startsWith('5'))) add(errors, 'expected_status', `${row.expected_status}: a server error always fails a case, so it cannot be expected`);
      if (row.type === 'positive' && success.length === 0) add(warnings, 'expected_status', `a positive case expects ${row.expected_status}`);
      if (row.type === 'negative' && success.length > 0) add(warnings, 'expected_status', `a negative case accepts ${success.join('/')}`);
    }
    for (const [column, allowed] of [['auth', ['valid', 'none']], ['check_contract', ['y', 'n']]]) {
      if (!isBlank(row[column]) && !allowed.includes(String(row[column]).trim().toLowerCase())) add(errors, column, `must be ${allowed.join(' or ')}, not "${row[column]}"`);
    }
    if (String(row.auth || '').toLowerCase() === 'none' && config.auth.length === 0) add(warnings, 'auth', 'this request never sends credentials, so "none" changes nothing');
    if (!isBlank(row.expect_value) && isBlank(row.expect_field)) add(errors, 'expect_field', 'is blank, but expect_value is set');

    if (!known.has(row.operation)) {
      known.set(row.operation, new Set([
        ...config.path.map(p => `path.${p.name}`), ...config.query.map(p => `query.${p.name}`), ...config.headers.map(p => `header.${p.name}`),
        ...(config.body ? ['body', ...Object.keys(config.body.types || {}), ...(config.body.fields || []).map(f => `body.${f.name}`)] : []),
        ...placeholders(item.request),
      ]));
    }
    for (const [column, cell] of Object.entries(row)) {
      if (FIXED.has(column) || isBlank(cell)) continue;
      if (reserved.has(column)) { add(errors, column, 'has the name of a variable the collection itself uses; rename the column'); continue; }
      if (!known.get(row.operation).has(column)) {
        if (/^body\./.test(column) && config.body) add(warnings, column, 'is not in the spec; it is sent as an extra field');
        else if (/^(query|header)\./.test(column)) add(warnings, column, 'is not in the spec; it is sent as an extra parameter');
        else add(warnings, column, 'is not used by this request');
      }
      if (isMarkerTypo(cell)) add(errors, column, `"${cell}" is not a special value; use <missing>, <empty>, <null>, <json:...> or <text:...>`);
      const type = config.body?.types?.[column] ?? [...config.query.map(q => [`query.${q.name}`, q.type]), ...(config.body?.fields || []).map(f => [`body.${f.name}`, f.type])].find(([n]) => n === column)?.[1];
      if (type === 'string' && typeof cell === 'number') add(warnings, column, `is stored as the number ${cell} in a text field; if it had leading zeros they are lost`);
      if (/^path\./.test(column) && decodeCell(cell, 'string').state === 'missing') add(errors, column, 'a path value cannot be <missing>');
    }

    if (run !== 'Y') return;
    summary.selected++;
    if (row.type === 'positive') { summary.positive++; covered.add(row.operation); } else summary.negative++;
    const endpoint = endpoints.get(row.operation);
    if (!endpoint || !['positive', 'negative'].includes(row.type)) { summary.notJudged++; return; }
    const { faults, unknown } = faultsIn(row, item, config, endpoint, variables);
    if (row.type === 'positive') {
      const real = faults.filter(f => !f.column.startsWith('path.'));
      real.forEach(f => add(errors, f.column, `the data is not valid: ${f.problem}`));
      if (real.length === 0) summary[unknown ? 'notJudged' : 'provenValid']++;
    } else if (faults.length === 0) {
      summary.notJudged++;
      if (!unknown) add(warnings, row.fault || '', 'the spec allows this data, so a correct API may accept it; fine for a business rule the spec does not describe');
    } else {
      summary.provenFaulty++;
      if (faults.length > 1) add(warnings, faults.map(f => f.column).join(', '), 'has several faults, so a refusal does not show which one was noticed');
      const documented = documentedErrorCodes(endpoint);
      const codes = String(row.expected_status ?? '').match(/\d{3}/g) || [];
      if (documented.length > 0 && codes.length > 0 && !codes.some(c => documented.includes(Number(c)))) summary.undocumentedStatus = (summary.undocumentedStatus || 0) + 1;
    }
  });

  for (const name of configs.keys()) {
    if (name !== START && !covered.has(name)) warnings.push({ where: 'file', case_id: '', column: 'operation', problem: `${name} has no positive case that runs` });
  }
  if (environment) {
    const values = new Map((environment.values || []).filter(v => v.enabled !== false).map(v => [v.key, v.value]));
    for (const name of start.environment || []) {
      if (isBlank(values.get(name))) warnings.push({ where: 'environment', case_id: '', column: name, problem: 'has no value in the environment' });
    }
  }
  return { errors, warnings, summary };
}
