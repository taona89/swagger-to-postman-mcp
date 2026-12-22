/**
 * Turns a spec into test cases (rows) and the configuration each request needs.
 * The scenarios are the ones of the negative suite generator; only the output
 * differs: a row of cells instead of a copy of the request.
 */
import { NegativeTestGenerator } from '../generators/negative-generator.js';
import { DataFileGenerator } from '../generators/data-file-generator.js';
import { depth } from '../generators/suite-builder.js';
import {
  categorizeEndpoints, negativeExpectation, NEGATIVE_SCENARIOS, successExpectation, resourceName, pathSegments, isSystemAction,
} from '../core/endpoints.js';
import { rawParameterValue, isSkippedHeader, isFileField } from '../core/request.js';
import { nameKeys, flattenSchema, leafSchemas, leafTypes, schemaType, setOwn } from '../core/schema.js';
import { bodyProblem } from '../core/body-validator.js';
import { encodeCell } from './cells.js';
import { OWN_ID_PREFIX } from './runtime.js';

/** Bodies with more fields than this get one column per top-level field. */
const MAX_BODY_COLUMNS = 40;
const MAX_KNOWN_FIELDS = 200;
const MAX_CELL_LENGTH = 32_000; // Excel's limit is 32,767

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const variableIn = value => /\{\{([^{}]+)\}\}/.exec(value || '')?.[1];
const statusText = codes => (codes ? codes.join('/') : '2xx');
const inferType = value => {
  if (Array.isArray(value)) return 'array';
  if (value === null || value === undefined) return undefined;
  return { number: 'number', boolean: 'boolean', object: 'object' }[typeof value] || 'string';
};

/** Types of the top-level fields of every oneOf/anyOf/allOf branch, not only the one used in the example. */
function branchTypes(schema, stack = []) {
  if (!schema || typeof schema !== 'object' || stack.includes(schema)) return {};
  const types = {};
  for (const [name, prop] of Object.entries(schema.properties || {})) setOwn(types, name, schemaType(flattenSchema(prop)));
  for (const branch of [schema.allOf, schema.oneOf, schema.anyOf].flat()) {
    for (const [name, type] of Object.entries(branchTypes(branch, [...stack, schema]))) if (!Object.hasOwn(types, name)) setOwn(types, name, type);
  }
  return types;
}

/** Replace every leaf of an example with a {{body.path}} placeholder. */
function toTemplate(example, types, { nested }) {
  const leaves = new Map();
  const walk = (node, path) => {
    const splittable = isPlainObject(node) && Object.keys(node).length > 0
      && (path === '' || nested) && !Object.keys(node).some(key => key === '' || /[.{}]/.test(key));
    if (path !== '' && !splittable) {
      leaves.set(`body.${path}`, { value: node, type: types[path] || inferType(node) });
      return `{{body.${path}}}`;
    }
    const out = {};
    for (const [key, value] of Object.entries(node)) setOwn(out, key, walk(value, path ? `${path}.${key}` : key));
    return out;
  };
  return { template: walk(example, ''), leaves };
}

export class CaseGenerator extends NegativeTestGenerator {
  constructor(apiSpec, options = {}) {
    super(apiSpec, { ...options, clientIds: true });
    this.rowCount = options.rowCount ?? 1;
    this.warnings = [];
    this.requests = new Map(); // operation key → { config, template }
    this.ownIds = new Map(); // operation key → body field that holds the new record's id
    for (const endpoint of apiSpec.endpoints) this.useOwnId(endpoint);
    for (const endpoint of apiSpec.endpoints) this.requests.set(endpoint.key, this.describe(endpoint));
  }

  /**
   * When the response of a create operation documents no id but the client
   * chooses one in the body, use a value that is unique to the run, so it can
   * never be the name of an existing record.
   */
  useOwnId(endpoint) {
    const binding = this.plan.bindingCreatedBy(endpoint);
    const body = endpoint.requestBody;
    if (!binding || binding.clientId || !binding.param || !body || !/json/i.test(body.contentType) || !isPlainObject(body.example)) return;
    const properties = flattenSchema(body.schema).properties || {};
    const field = nameKeys(binding.param, resourceName(endpoint)).find(name => Object.hasOwn(body.example, name) && schemaType(flattenSchema(properties[name])) === 'string');
    if (!field) return;
    const value = `${OWN_ID_PREFIX}{{$timestamp}}_{{$randomInt}}`;
    const candidate = { ...body.example, [field]: value };
    if (bodyProblem(endpoint, candidate) !== null || flattenSchema(properties[field]).maxLength < 40) return;
    body.example = candidate;
    this.ownIds.set(endpoint.key, field);
  }

  // ── Request configuration ────────────────────────────────────────────────

  describe(endpoint) {
    const binding = this.plan.bindingCreatedBy(endpoint);
    const listed = this.plan.bindingListedBy(endpoint);
    const item = this.plan.itemBinding(endpoint);
    const { body, template } = this.describeBody(endpoint);
    const parameter = p => {
      const type = schemaType(flattenSchema(p.schema)) || 'string';
      const { style = 'form', explode = true, json = false } = p.serialization || {};
      return { name: p.name, type, required: p.required, style, explode, json, ...(p.required ? { value: this.cell(rawParameterValue(p), type) } : {}) };
    };
    const names = [...String(endpoint.path).matchAll(/\{([^}]+)\}/g)].map(m => m[1]);
    const config = {
      method: endpoint.method,
      path: [...new Set(names)].map(name => ({ name, variable: this.plan.varForParam(endpoint, name) })),
      query: endpoint.parameters.filter(p => p.in === 'query').map(parameter),
      headers: endpoint.parameters.filter(p => p.in === 'header' && !isSkippedHeader(p.name)).map(p => ({ ...parameter(p), explode: false })),
      auth: this.credentials(endpoint),
      ...(isSystemAction(endpoint) ? { systemWide: true } : {}),
      ...(this.auth.sendsAuth(endpoint) && endpoint.security !== null && !endpoint.requiresAuth ? { authOptional: true } : {}),
      body,
      expected: statusText(successExpectation(endpoint).codes),
    };
    if (binding) config.creates = { variable: binding.varName, keys: this.createCapture(endpoint).keys, deleteWith: binding.deleteOp?.key ?? null,
      ...(binding.clientId ? { clientId: binding.clientId } : {}), ...(this.ownIds.has(endpoint.key) ? { fromBody: this.ownIds.get(endpoint.key) } : {}) };
    if (listed) config.lists = { variable: listed.varName, keys: this.listCapture(endpoint).keys };
    if (endpoint.method === 'DELETE' && item) config.releases = item.varName;
    return { config, template };
  }

  /** Where a request carries credentials, so that a "no credentials" case can remove them. */
  credentials(endpoint) {
    if (!this.auth.sendsAuth(endpoint)) return [];
    const probe = { header: [], url: { raw: '', query: [] } };
    this.auth.apply(probe, endpoint);
    return [
      ...probe.header.map(h => ({ in: 'header', name: h.key, variable: variableIn(h.value) })),
      ...(probe.url.query || []).map(q => ({ in: 'query', name: q.key, variable: variableIn(q.value) })),
      ...(probe.auth ? [{ in: 'basic', name: 'Authorization', variable: 'username' }] : []),
    ];
  }

  describeBody(endpoint) {
    const source = endpoint.requestBody;
    if (!source || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(endpoint.method)) return { body: null, template: null };
    const { contentType, example } = source;
    const json = /json/i.test(contentType);
    const form = { 'application/x-www-form-urlencoded': 'urlencoded', 'multipart/form-data': 'formdata' }[contentType];
    const types = leafTypes(source.schema);

    if (form) {
      const schema = flattenSchema(source.schema);
      const sample = isPlainObject(example) ? example : {};
      const optional = Object.keys(schema.properties || {}).filter(name => !Object.hasOwn(sample, name) && !isFileField(schema.properties[name]) && !schema.properties[name]?.readOnly);
      const fields = [...Object.keys(sample), ...optional].map(name => {
        const value = sample[name];
        const type = schemaType(flattenSchema(schema.properties?.[name])) || inferType(value);
        const encoding = source.encoding?.[name] || {};
        const field = { name, type, style: encoding.style, explode: encoding.explode ?? true, json: type === 'object' && !encoding.style };
        // Fields of the valid example are sent by default; a blank cell of any other field means "not sent"
        return Object.hasOwn(sample, name) ? { ...field, required: true, value: this.cell(value, type) } : { ...field, required: false };
      });
      return { body: { mode: form, fields }, template: null };
    }
    if (json && isPlainObject(example)) {
      let { template, leaves } = toTemplate(example, types, { nested: true });
      if (leaves.size > MAX_BODY_COLUMNS) ({ template, leaves } = toTemplate(example, types, { nested: false }));
      const body = { mode: 'json', types: {}, defaults: {} };
      for (const [name, { value, type }] of leaves) {
        setOwn(body.types, name, type);
        setOwn(body.defaults, name, encodeCell(value, type)); // full length: this is not a spreadsheet cell
      }
      // Optional fields the example leaves out can still be filled in
      const known = { ...types, ...branchTypes(source.schema) };
      for (const [path, type] of Object.entries(known).slice(0, MAX_KNOWN_FIELDS)) if (!Object.hasOwn(body.types, `body.${path}`)) setOwn(body.types, `body.${path}`, type);
      // Parent objects can be replaced as a whole
      for (const name of leaves.keys()) {
        const parts = name.split('.');
        while (parts.length > 2) { parts.pop(); setOwn(body.types, parts.join('.'), 'object'); }
      }
      return { body, template };
    }
    const text = json ? JSON.stringify(example ?? null, null, 2) : typeof example === 'string' ? example : example === null || example === undefined ? '' : JSON.stringify(example);
    return { body: { mode: 'raw', defaults: { body: text } }, template: null };
  }

  cell(value, type) {
    return encodeCell(value === null ? '' : value, type);
  }

  // ── Rows ─────────────────────────────────────────────────────────────────

  /** All cases in running order: lists, creates, reads, faults, updates, deletes. */
  cases() {
    const crud = categorizeEndpoints(this.apiSpec.endpoints, this.auth.authEndpoint);
    const creates = e => !!this.plan.bindingCreatedBy(e)?.clientId;
    crud.create.push(...crud.update.filter(creates));
    crud.update = crud.update.filter(e => !creates(e));
    const up = (a, b) => depth(a) - depth(b);
    const nested = e => pathSegments(e.path).some(s => s.includes('{'));
    const everything = [...crud.create, ...crud.update, ...crud.delete, ...crud.read, ...crud.list];
    const rows = [
      ...crud.list.filter(e => !nested(e)).sort(up).map(e => this.validRow(e)),
      ...[...crud.create].sort(up).flatMap(e => this.validRows(e)),
      ...[...crud.list.filter(nested), ...crud.read].sort(up).map(e => this.validRow(e)),
      ...everything.flatMap(e => this.operationTests(e)),
      ...[...crud.update].sort(up).flatMap(e => this.validRows(e)),
      ...[...crud.delete].sort((a, b) => up(b, a)).map(e => this.validRow(e)),
    ];
    return this.numbered(rows);
  }

  numbered(rows) {
    const counters = new Map();
    const operations = new Map(this.apiSpec.endpoints.map(e => [e.key, e]));
    for (const row of rows) {
      const prefix = casePrefix(operations.get(row.operation));
      counters.set(prefix, (counters.get(prefix) || 0) + 1);
      row.case_id = `${prefix}-${String(counters.get(prefix)).padStart(3, '0')}`;
    }
    return rows;
  }

  baseRow(endpoint, fields) {
    const auth = this.requests.get(endpoint.key).config.auth.length > 0 ? 'valid' : undefined;
    return { run: 'Y', case_id: '', operation: endpoint.key, ...fields, ...(auth && !fields.auth ? { auth } : {}), check_contract: 'Y' };
  }

  validRow(endpoint, { scenario = 'valid request', source = 'valid', body } = {}) {
    return this.baseRow(endpoint, {
      type: 'positive', scenario, expected_status: statusText(successExpectation(endpoint).codes), source,
      ...this.parameterCells(endpoint), ...this.bodyCells(endpoint, body),
    });
  }

  /** The valid example plus up to rowCount-1 other valid data sets. */
  validRows(endpoint) {
    const rows = [this.validRow(endpoint)];
    const { config } = this.requests.get(endpoint.key);
    if (this.rowCount < 2 || config.body?.mode !== 'json') return rows;
    const fields = new Map(Object.entries(leafSchemas(endpoint.requestBody.schema)));
    const generator = new DataFileGenerator(this.apiSpec, { rowCount: this.rowCount, fields });
    for (let index = 1; index < this.rowCount; index++) {
      const body = structuredClone(endpoint.requestBody.example);
      for (const [path, schema] of fields) {
        const keys = path.split('.');
        const last = keys.pop();
        const parent = keys.reduce((node, key) => node?.[key], body);
        if (isPlainObject(parent) && parent[last] !== undefined) setOwn(parent, last, generator.valueFor(path, schema, index));
      }
      if (bodyProblem(endpoint, body) === null) {
        rows.push(this.validRow(endpoint, { scenario: `valid request, data set ${index + 1}`, source: `valid:${index + 1}`, body }));
      }
    }
    return rows;
  }

  parameterCells(endpoint) {
    const cells = {};
    const { config } = this.requests.get(endpoint.key);
    for (const p of config.query) if (p.required) setOwn(cells, `query.${p.name}`, p.value);
    for (const p of config.headers) if (p.required) setOwn(cells, `header.${p.name}`, p.value);
    return cells;
  }

  /** Cells for a body, compared with the request's template. */
  bodyCells(endpoint, body = endpoint.requestBody?.example) {
    const cells = {};
    const { config, template } = this.requests.get(endpoint.key);
    if (!config.body) return cells;
    if (config.body.mode === 'raw') return cells; // sent as it is; the default is in the collection
    if (config.body.mode !== 'json') {
      for (const field of config.body.fields) {
        if (field.required || body[field.name] !== undefined) setOwn(cells, `body.${field.name}`, encodeCell(body[field.name], field.type));
      }
    } else {
      const walk = (node, value, path) => {
        for (const key of Object.keys(node)) {
          const name = `${path}.${key}`;
          const actual = Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;
          if (isPlainObject(node[key]) && isPlainObject(actual)) walk(node[key], actual, name);
          else setOwn(cells, name, encodeCell(actual, config.body.types[name]));
        }
        for (const key of Object.keys(value)) {
          if (!Object.prototype.hasOwnProperty.call(node, key)) setOwn(cells, `${path}.${key}`, encodeCell(value[key], config.body.types[`${path}.${key}`] || inferType(value[key])));
        }
      };
      walk(template, body, 'body');
    }
    for (const [name, cell] of Object.entries(cells)) {
      if (typeof cell === 'string' && cell.length > MAX_CELL_LENGTH) delete cells[name]; // blank = the default in the collection
    }
    return cells;
  }

  /** Overrides the Postman item builder: the same scenarios, written as rows. */
  negativeItem(endpoint, scenario, detail, options = {}) {
    const expectation = negativeExpectation(endpoint, scenario);
    const label = NEGATIVE_SCENARIOS[scenario].label;
    if (expectation.specGap && !this.specGaps.some(g => g.operation === endpoint.key && g.scenario === label)) {
      this.specGaps.push({ operation: endpoint.key, scenario: label, assertedCodes: expectation.codes });
    }
    const cells = this.parameterCells(endpoint);
    let fault = '';
    if (options.body !== undefined) {
      const good = this.bodyCells(endpoint);
      const bad = this.bodyCells(endpoint, options.body);
      Object.assign(cells, bad);
      fault = Object.keys(bad).find(name => bad[name] !== good[name]) || Object.keys(good).find(name => !(name in bad)) || '';
    }
    if (options.rawBody !== undefined) { cells.body = encodeCell(options.rawBody, 'string'); fault = 'body'; }
    if (options.omitQuery) { fault = `query.${options.omitQuery}`; setOwn(cells, fault, '<missing>'); }
    for (const [name, value] of Object.entries(options.pathOverrides || {})) {
      fault = `path.${name}`;
      setOwn(cells, fault, encodeCell(String(value), 'string'));
    }
    if (options.omitAuth) { cells.auth = 'none'; fault = 'auth'; }
    return this.baseRow(endpoint, {
      type: 'negative', scenario: detail, fault, expected_status: statusText(expectation.codes), source: `${scenario}:${detail}`, ...cells,
    });
  }
}

export function casePrefix(endpoint) {
  const literal = endpoint ? resourceName(endpoint) : '';
  return literal.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 20).replace(/^_+|_+$/g, '') || 'API';
}
