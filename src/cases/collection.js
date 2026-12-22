/**
 * Builds the single, data-driven Postman collection: one request per operation,
 * grouped by resource, with the shared scripts at collection level and only the
 * response contract on each request.
 */
import { randomUUID } from 'node:crypto';
import { js } from '../core/escape.js';
import { buildRequest } from '../core/request.js';
import { successExpectation, pathSegments } from '../core/endpoints.js';
import { runtimeScripts, START } from './runtime.js';

const COLLECTION_SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';
const CONTRACT_LINE = 'const CONTRACT = ';
const script = (listen, exec) => ({ listen, script: { type: 'text/javascript', exec } });

/** Name of the folder and worksheet an operation belongs to. */
export function groupNames(endpoints) {
  const allTagged = endpoints.every(e => e.tags.length > 0);
  const literals = endpoints.map(e => pathSegments(e.path).filter(s => !s.includes('{')));
  let shared = 0;
  while (literals.length > 1 && literals.every(l => l.length > shared + 1 && l[shared] === literals[0][shared])) shared++;
  return new Map(endpoints.map((e, i) => [e.key, (allTagged ? e.tags[0] : literals[i][shared]) || 'root']));
}

/** Contract checks of one request. The contract is plain data on a line of its own, so reports can read it back. */
function contractScript(contract) {
  if (Object.keys(contract).length === 0) return [];
  return [
    '// Response contract from the API spec: status code -> expected body',
    `${CONTRACT_LINE}${js(contract)};`,
    'const label = pm.variables.get("case_label") || "manual";',
    'const status = String(pm.response.code);',
    'const documented = CONTRACT[status] || CONTRACT[status.charAt(0) + "XX"];',
    'const failure = pm.variables.get("server_error");',
    'if (failure && pm.variables.get("contract_check") !== "N") {',
    '    pm.test("[CONTRACT] " + label + ": " + status + " response matches the contract", function () { pm.expect.fail(failure); });',
    '} else if (documented && pm.variables.get("contract_check") !== "N") {',
    '    if (documented.json) {',
    '        pm.test("[CONTRACT] " + label + ": " + status + " response is JSON", function () {',
    '            pm.expect(pm.response.headers.get("Content-Type") || "").to.include("json");',
    '        });',
    '    }',
    '    if (documented.schema) {',
    '        pm.test("[CONTRACT] " + label + ": " + status + " body matches the documented schema", function () {',
    '            pm.response.to.have.jsonSchema(documented.schema);',
    '        });',
    '    }',
    '}',
  ];
}

/** The contract embedded in a generated request, or {}. */
export function readContract(item) {
  for (const event of item?.event || []) {
    const exec = event.script?.exec;
    const line = (Array.isArray(exec) ? exec : String(exec || '').split('\n')).find(l => l.startsWith(CONTRACT_LINE));
    if (!line) continue;
    let text = line.slice(CONTRACT_LINE.length).replace(/;\s*$/, '');
    try {
      if (text.startsWith('JSON.parse(')) text = JSON.parse(text.slice('JSON.parse('.length, -1));
      return JSON.parse(text);
    } catch { return {}; }
  }
  return {};
}

/** Request items of a collection with their folder. */
export function collectionRequests(collection) {
  const found = [];
  const walk = (items, folder) => {
    for (const item of items || []) {
      if (item.item) walk(item.item, item.name || folder);
      else if (item.request) found.push({ item, folder });
    }
  };
  walk(collection?.item, '');
  return found;
}

export function readConfigs(collection) {
  const configs = new Map();
  for (const variable of collection?.variable || []) {
    if (!String(variable.key).startsWith('op:')) continue;
    try { configs.set(variable.key.slice(3), JSON.parse(variable.value)); } catch { /* edited by hand */ }
  }
  return configs;
}

function requestItem(generator, endpoint) {
  const { config, template } = generator.requests.get(endpoint.key);
  const request = buildRequest(endpoint, generator.ctx);
  // Show where each value comes from: {{query.x}}, {{header.x}}, {{body.x}}
  const queryNames = new Set(config.auth.filter(a => a.in === 'query').map(a => a.name));
  const credentials = (request.url.query || []).filter(q => queryNames.has(q.key));
  const query = [
    ...config.query.map(p => ({ key: p.name, value: `{{query.${p.name}}}`, ...(p.required ? {} : { disabled: true }) })),
    ...credentials,
  ];
  if (query.length > 0) request.url.query = query;
  const active = query.filter(q => !q.disabled);
  request.url.raw = request.url.raw.split('?')[0] + (active.length ? `?${active.map(q => `${q.key}=${q.value}`).join('&')}` : '');
  const headerNames = new Map(config.headers.map(h => [h.name, h]));
  request.header = request.header.map(h => (headerNames.has(h.key) && !config.auth.some(a => a.in === 'header' && a.name === h.key)
    ? { ...h, value: `{{header.${h.key}}}` } : h));

  const { body } = config;
  if (body?.mode === 'json') request.body.raw = JSON.stringify(template, null, 2);
  else if (body?.mode === 'raw') request.body.raw = '{{body}}';
  else if (body) {
    const files = request.body[body.mode].filter(p => p.type === 'file');
    request.body[body.mode] = [...body.fields.map(f => ({ key: f.name, value: `{{body.${f.name}}}`, type: 'text' })), ...files];
  }

  const contract = contractScript(generator.contractFor(endpoint, () => true));
  return {
    name: endpoint.key,
    ...(endpoint.description || endpoint.summary ? { description: endpoint.description || endpoint.summary } : {}),
    // Cookies are sent explicitly, so a "no credentials" case cannot inherit a session
    protocolProfileBehavior: { disableCookies: true },
    event: contract.length > 0 ? [script('test', contract)] : [],
    request,
  };
}

function startItem(generator) {
  const { authEndpoint } = generator.auth;
  const description = 'Reads the operation column of the current data row and jumps to that request. '
    + (authEndpoint ? 'Signs in once per run; credentials come from the environment.' : 'It is never sent itself.');
  if (!authEndpoint) {
    return { name: START, description, event: [], request: { method: 'GET', header: [], url: { raw: '{{baseUrl}}', host: ['{{baseUrl}}'] } } };
  }
  const { request } = generator.authItem();
  const contract = contractScript(generator.contractFor(authEndpoint, code => code >= 200 && code < 300));
  return { name: START, description, protocolProfileBehavior: { disableCookies: true }, event: contract.length ? [script('test', contract)] : [], request };
}

export function buildCollection(generator) {
  const { apiSpec, auth } = generator;
  const endpoints = apiSpec.endpoints.filter(e => !auth.isAuthEndpoint(e));
  const groups = groupNames(endpoints);
  const folders = new Map();
  for (const endpoint of endpoints) {
    const name = groups.get(endpoint.key);
    if (!folders.has(name)) folders.set(name, []);
    folders.get(name).push(requestItem(generator, endpoint));
  }

  const runtime = [...generator.plan.runtimeVariables().filter(n => !n.endsWith('__created')), ...(auth.authEndpoint ? ['token', 'apiKey'] : []), 'session_cookie'];
  const start = { runtime, signIn: !!auth.authEndpoint, tokenVariables: ['token', 'apiKey'] };
  if (auth.authEndpoint) {
    const { codes } = successExpectation(auth.authEndpoint);
    start.expected = codes ? codes.join('/') : '2xx';
  }
  const { prerequest, test } = runtimeScripts();
  const variable = (key, value) => ({ key, value, type: 'string' });
  const collection = {
    info: {
      _postman_id: randomUUID(),
      name: `${apiSpec.info.title} - API tests`,
      description: 'Data-driven suite. Select the test data JSON file in the runner: every row is one test case. '
        + 'A single request can also be sent on its own; it then uses the valid example values.',
      schema: COLLECTION_SCHEMA,
    },
    event: [script('prerequest', prerequest), script('test', test)],
    variable: [
      variable('baseUrl', apiSpec.baseUrl || ''),
      variable('responseTimeThresholdMs', String(generator.responseTimeMs)),
      variable('allowMutationOfExistingData', 'false'),
      ...runtime.map(name => variable(name, '')),
      variable(`op:${START}`, JSON.stringify(start)),
      ...endpoints.map(e => variable(`op:${e.key}`, JSON.stringify(generator.requests.get(e.key).config))),
    ],
    item: [startItem(generator), ...[...folders].map(([name, item]) => ({ name, item }))],
  };
  return { collection, groups, runtime };
}
