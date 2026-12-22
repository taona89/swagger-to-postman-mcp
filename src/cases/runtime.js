/* global pm */
/**
 * Scripts of the generated collection. They are ordinary functions, so they can
 * be linted and unit-tested here, and are copied into the collection as source
 * text by runtimeScripts(). They may only use each other, decodeCell, the checks in server-error.js and `pm`.
 *
 * One data row = one iteration: "Start" reads the row and jumps to the request
 * named in its `operation` column. After the last row the records that the run
 * created are deleted, newest first.
 */
import { decodeCell } from './cells.js';
import { serverErrorIn, databaseLeakIn } from '../core/server-error.js';

export const START = 'Start';
/** Ids invented by the suite start with this, so they can never be an existing record's. */
export const OWN_ID_PREFIX = 'stp_test_';

// ── Building requests from a row (no pm: also used by the data checks) ──────

export function toText(value) {
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** key/value pairs for a query or form value, following OpenAPI style and explode. */
export function toPairs(name, value, rules) {
  const pair = (key, v) => ({ key, value: toText(v) });
  if (value === null || typeof value !== 'object' || rules.json) return [pair(name, value)];
  if (Array.isArray(value)) {
    if (rules.explode && value.length > 0) return value.map(v => pair(name, v));
    const separator = { spaceDelimited: ' ', pipeDelimited: '|' }[rules.style] || ',';
    return [pair(name, value.map(toText).join(separator))];
  }
  const entries = Object.entries(value);
  if (rules.style === 'deepObject') return entries.map(([k, v]) => pair(`${name}[${k}]`, v));
  if (rules.explode && entries.length > 0) return entries.map(([k, v]) => pair(k, v));
  return [pair(name, entries.map(([k, v]) => `${k},${toText(v)}`).join(','))];
}

/** Replace {{column}} inside a text with the row's value; other variables are left to Postman. */
export function fillText(text, cells) {
  return String(text).replace(/\{\{([^{}]+)\}\}/g, (match, name) => {
    const cell = decodeCell(cells[name], 'string');
    return cell.state === 'value' ? toText(cell.value) : match;
  });
}

export function setPath(target, path, cell) {
  const keys = path.split('.');
  const last = keys.pop();
  let node = target;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(node, key) || node[key] === null || typeof node[key] !== 'object') {
      if (cell.state === 'missing') return;
      Object.defineProperty(node, key, { value: {}, enumerable: true, writable: true, configurable: true });
    }
    node = node[key];
  }
  if (cell.state === 'missing') {
    if (Array.isArray(node)) node.splice(Number(last), 1);
    else delete node[last];
  } else {
    Object.defineProperty(node, last, { value: cell.value, enumerable: true, writable: true, configurable: true });
  }
}

/** The JSON text to send: the request's body template filled from the row. */
export function buildJsonBody(raw, cells, body) {
  const whole = decodeCell(cells.body, 'string');
  if (whole.state === 'missing') return '';
  if (whole.state === 'value') return toText(whole.value);

  let template;
  try {
    template = JSON.parse(raw);
  } catch {
    // {"qty": {{qty}}} is fine in Postman but is not JSON until the placeholder is quoted
    try { template = JSON.parse(raw.replace(/([:[,]\s*)\{\{([^{}]+)\}\}(?=\s*[,}\]])/g, '$1"{{@raw:$2}}"')); } catch { return fillText(raw, cells); }
  }
  const used = {};
  const DROP = {};
  const fill = (node, path) => {
    if (typeof node === 'string') {
      const name = (/^\{\{(?:@raw:)?([^{}]+)\}\}$/.exec(node) || [])[1];
      if (!name || name.charAt(0) === '$') return fillText(node, cells);
      used[name] = true;
      // A renamed placeholder still has the type of the field it stands in
      const type = body.types[name] || body.types[path];
      let cell = decodeCell(cells[name], type);
      if (cell.state === 'default') cell = decodeCell(body.defaults[name], type);
      if (cell.state === 'missing') return DROP;
      return cell.state === 'value' ? cell.value : node;
    }
    if (Array.isArray(node)) return node.map((v, i) => fill(v, `${path}.${i}`)).filter(v => v !== DROP);
    if (node !== null && typeof node === 'object') {
      const out = {};
      for (const key of Object.keys(node)) {
        const value = fill(node[key], `${path}.${key}`);
        if (value !== DROP) Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    return node;
  };
  const value = fill(template, 'body');
  // Columns without a placeholder change or add a field, e.g. a whole nested object.
  if (value !== null && typeof value === 'object') {
    Object.keys(cells)
      .filter(name => name.slice(0, 5) === 'body.' && !used[name])
      .sort((a, b) => a.length - b.length)
      .forEach(name => {
        const cell = decodeCell(cells[name], body.types[name]);
        if (cell.state !== 'default') setPath(value, name.slice(5), cell);
      });
  }
  // {{qty}} without quotes stays without quotes when Postman has to fill it in
  return JSON.stringify(value === DROP ? null : value, null, 2).replace(/"\{\{@raw:([^{}"]+)\}\}"/g, '{{$1}}');
}

/**
 * Pairs for query parameters or form fields: documented ones plus extra columns.
 * `own` lists names the request sets itself (a literal or another variable);
 * they are only replaced when the row has a value for them.
 */
export function buildPairs(prefix, fields, cells, own = []) {
  const pairs = [];
  const known = {};
  for (const field of fields) {
    known[prefix + field.name] = true;
    let cell = decodeCell(cells[prefix + field.name], field.type);
    if (cell.state === 'default' && field.required && !own.includes(field.name)) cell = decodeCell(field.value, field.type);
    if (cell.state === 'value') toPairs(field.name, cell.value, field).forEach(p => pairs.push(p));
  }
  Object.keys(cells).filter(name => name.indexOf(prefix) === 0 && !known[name]).forEach(name => {
    const cell = decodeCell(cells[name], 'string');
    if (cell.state === 'value') pairs.push({ key: name.slice(prefix.length), value: toText(cell.value) });
  });
  return pairs;
}

/**
 * Documented fields plus the entries a request sets itself (a literal, another
 * variable, a file). An own entry gives way when the row has a value for its name.
 */
export function mergeEntries(prefix, fields, cells, entries) {
  const own = entries.filter(e => e.type === 'file'
    || (String(e.value || '').indexOf(`{{${prefix}`) !== 0 && decodeCell(cells[prefix + e.key], 'string').state === 'default'));
  const kept = own.filter(e => {
    const name = (/^\{\{([^{}]+)\}\}$/.exec(e.value || '') || [])[1];
    return !name || decodeCell(cells[name], 'string').state !== 'missing';
  }).map(e => {
    if (e.type === 'file') return { key: e.key, type: 'file', src: e.src };
    const hasText = e.value !== null && e.value !== undefined;
    return { key: e.key, value: hasText ? fillText(e.value, cells) : e.value, ...(e.disabled ? { disabled: true } : {}) };
  });
  return buildPairs(prefix, fields, cells, own.filter(e => !e.disabled).map(e => e.key)).concat(kept);
}

/** "201", "400/422", "2xx" */
export function statusMatches(expected, code) {
  return String(expected).split(/[^0-9a-zA-Z]+/).filter(Boolean).some(part =>
    (/^[1-5]xx$/i.test(part) ? part.charAt(0) === String(code).charAt(0) : Number(part) === Number(code)));
}

export function isMutation(config) {
  return ['PUT', 'PATCH', 'DELETE'].includes(config.method) || (config.method === 'POST' && config.path.length > 0);
}

export function pickId(value, keys, wrappers) {
  if (!value || typeof value !== 'object') return undefined;
  for (const key of keys) if (value[key] !== undefined && value[key] !== null && value[key] !== '') return value[key];
  for (const wrapper of wrappers) {
    const found = pickId(value[wrapper], keys, []);
    if (found !== undefined) return found;
  }
  return undefined;
}

// ── Run state ───────────────────────────────────────────────────────────────

export function readState() {
  try {
    const state = JSON.parse(pm.collectionVariables.get('run_state'));
    if (state && Array.isArray(state.created)) return state;
  } catch { /* first request of a run */ }
  return { created: [], notes: [], cleaning: null, signedIn: false };
}

export function saveState(state) {
  pm.collectionVariables.set('run_state', JSON.stringify(state));
}

export function currentRow() {
  return (pm.iterationData && pm.iterationData.toObject()) || {};
}

export function operationConfig(name) {
  const text = pm.collectionVariables.get(`op:${name}`);
  return text ? JSON.parse(text) : null;
}

/** The next record to delete once the last row has run, or null. */
export function nextCleanup(state) {
  state.cleaning = null;
  if (pm.info.iteration < pm.info.iterationCount - 1) return null;
  while (state.created.length > 0) {
    const entry = state.created.pop();
    if (!entry.deleteWith) continue;
    state.cleaning = entry;
    Object.keys(entry.vars).forEach(name => pm.collectionVariables.set(name, entry.vars[name]));
    return entry.deleteWith;
  }
  return null;
}

/** Skip a request. Fails closed on runners that cannot skip: nothing leaves the machine. */
export function skipRequest() {
  try {
    if (pm.execution && typeof pm.execution.skipRequest === 'function') { pm.execution.skipRequest(); return; }
  } catch { /* older runner */ }
  try { pm.request.headers.clear(); } catch { /* older sandbox */ }
  try { pm.request.authorizeUsing('noauth'); } catch { /* older sandbox */ }
  try { pm.request.body.update({ mode: 'raw', raw: '' }); } catch { /* no body */ }
  pm.request.url.update('http://127.0.0.1:9/request-skipped');
}

// ── Before each request ─────────────────────────────────────────────────────

export function prepareStart() {
  const row = currentRow();
  const config = operationConfig('Start');
  let state = readState();
  if (pm.info.iteration === 0) {
    // Ids and tokens from an earlier run must not leak into this one
    config.runtime.forEach(name => pm.collectionVariables.unset(name));
    pm.collectionVariables.unset('run_state');
    state = readState();
  }
  let next = null;
  if (!row.operation) {
    state.notes.push({ failed: true, text: 'This iteration has no "operation": select the test data file before running the collection' });
  } else if (String(row.run || 'Y').trim().toUpperCase() !== 'N') {
    if (operationConfig(row.operation)) next = row.operation;
    else state.notes.push({ failed: true, text: `${row.case_id}: unknown operation "${row.operation}"` });
  }
  if (next === null && row.operation) next = nextCleanup(state);
  pm.execution.setNextRequest(next);
  if (config.signIn && !state.signedIn) state.signedIn = true;
  else skipRequest();
  saveState(state);
}

/** A new id for a record the client names itself. */
export function freshId(kind) {
  const random = Math.floor(Math.random() * 1e9);
  if (kind === 'integer') return 1e9 + random;
  if (kind === 'uuid') return 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16));
  return `stp_test_${Date.now()}_${random}`;
}

/** Ids the generator uses because no real record can have them. */
export function isImpossibleId(value) {
  return /^(2147483647|not-a-number|not-a-uuid|!invalid!|ffffffff-ffff-4fff-bfff-ffffffffffff|does-not-exist-.*)$/.test(String(value));
}

/** Why this request must not be sent, or null. */
export function blockedBecause(config, cells, state, type) {
  const overridden = config.path.filter(p => decodeCell(cells[`path.${p.name}`], 'string').state === 'value');
  // A record that this request creates under a new id cannot be anyone else's
  const isNew = p => !!(config.creates && config.creates.clientId) && p.variable === config.creates.variable;
  const chained = config.path.filter(p => !overridden.includes(p) && !isNew(p));
  const missing = chained.filter(p => [undefined, null, ''].includes(pm.variables.get(p.variable)));
  if (missing.length > 0) return `no value for ${missing.map(p => p.name).join(', ')}: nothing was created or listed that provides it`;
  const optIn = 'set allowMutationOfExistingData=true to run it';
  if (String(pm.variables.get('allowMutationOfExistingData')) === 'true') return null;
  if (config.systemWide) return `acts on the whole system; ${optIn}`;
  if (!isMutation(config)) return null;

  if (config.path.length === 0) return `changes a whole collection; ${optIn}`;
  const chosen = overridden.filter(p => type !== 'negative' || !isImpossibleId(decodeCell(cells[`path.${p.name}`], 'string').value));
  if (chosen.length > 0) return `changes a record chosen in the test data; ${optIn}`;
  const foreign = chained.filter(p => !state.created.some(entry =>
    entry.variable === p.variable && String(entry.id) === String(pm.variables.get(p.variable))));
  if (foreign.length > 0) return `changes a record this run did not create (${foreign.map(p => p.name).join(', ')}); ${optIn}`;
  return null;
}

export function applyRow(config, cells) {
  const request = pm.request;
  const path = request.url.path;
  for (let i = 0; i < (path || []).length; i++) {
    let segment = String(path[i]);
    config.path.forEach(p => {
      const cell = decodeCell(cells[`path.${p.name}`], 'string');
      if (cell.state === 'value') segment = segment.split(`{{${p.variable}}}`).join(toText(cell.value).replace(/[/?#]/g, encodeURIComponent));
    });
    if (config.newId !== undefined) segment = segment.split(`{{${config.creates.variable}}}`).join(config.newId);
    path[i] = fillText(segment, cells);
  }

  const blank = a => a.variable && [undefined, null, ''].includes(pm.variables.get(a.variable));
  const noAuth = String(cells.auth || '').toLowerCase() === 'none' || (!!config.authOptional && config.auth.some(blank));
  const secret = where => (noAuth ? config.auth.filter(a => a.in === where).map(a => a.name.toLowerCase()) : []);
  const query = request.url.query.all().filter(q => !secret('query').includes(String(q.key).toLowerCase()));
  request.url.query.clear();
  mergeEntries('query.', config.query, cells, query).forEach(q => request.url.query.add(q));

  const headers = request.headers.all().filter(h => !secret('header').includes(String(h.key).toLowerCase()));
  request.headers.clear();
  mergeEntries('header.', config.headers, cells, headers).forEach(h => request.headers.upsert(h));
  if (noAuth) {
    try { request.authorizeUsing('noauth'); } catch { /* older sandbox */ }
  } else if (config.auth.length > 0 && pm.collectionVariables.get('session_cookie')) {
    // The cookie jar is off, so that "no credentials" cases really send none
    const cookie = request.headers.get('Cookie');
    request.headers.upsert({ key: 'Cookie', value: (cookie ? `${cookie}; ` : '') + pm.collectionVariables.get('session_cookie') });
  }

  const body = config.body;
  if (!body) return;
  if (body.mode === 'json') {
    request.body.update({ mode: 'raw', raw: buildJsonBody(request.body.raw, cells, body) });
  } else if (body.mode === 'raw') {
    const cell = decodeCell(cells.body, 'string');
    request.body.update({ mode: 'raw', raw: cell.state === 'missing' ? '' : toText(cell.state === 'value' ? cell.value : body.defaults.body) });
  } else {
    const entries = request.body[body.mode].all();
    request.body.update({ mode: body.mode, [body.mode]: mergeEntries('body.', body.fields, cells, entries) });
  }
}

export function prepareRequest() {
  const config = operationConfig(pm.info.requestName);
  if (!config) return; // a request that was added by hand
  const row = currentRow();
  const state = readState();
  const cells = !state.cleaning && row.operation === pm.info.requestName ? row : {};
  if (!state.cleaning) {
    const reason = blockedBecause(config, cells, state, cells.type);
    if (reason) {
      console.warn(`[SKIPPED] ${row.case_id || pm.info.requestName}: ${reason}`);
      state.notes.push({ text: `${row.case_id || pm.info.requestName}: ${reason}` });
      if (row.operation) pm.execution.setNextRequest(nextCleanup(state));
      saveState(state);
      skipRequest();
      return;
    }
  }
  if (row.operation) pm.execution.setNextRequest(null);
  if (state.newId !== undefined) { delete state.newId; saveState(state); }
  const own = config.creates && config.path.find(p => p.variable === config.creates.variable);
  if (own && config.creates.clientId && !state.cleaning && decodeCell(cells[`path.${own.name}`], 'string').state === 'default') {
    config.newId = freshId(config.creates.clientId);
    state.newId = config.newId;
    saveState(state);
  }
  applyRow(config, cells);
}

// ── After each response ─────────────────────────────────────────────────────

export function responseJson() {
  try { return pm.response.json(); } catch { return undefined; }
}

/** A test that also fails, with the same reason, when the server failed. */
export function check(name, verify) {
  const failure = pm.variables.get('server_error');
  pm.test(name, () => {
    if (failure) pm.expect.fail(failure);
    verify();
  });
}

/** Must run before any test of a response: every later test of the request then fails on a server error. */
export function noteServerError() {
  const answered = !!(pm.response && pm.response.code);
  pm.variables.set('server_error', answered ? serverErrorIn(pm.response.code, pm.response.text()) || '' : 'the API did not answer');
}

/** Skips and data problems belong to requests that were never sent, so the next response reports them. */
export function reportNotes(state) {
  state.notes.forEach(note => {
    if (note.failed) pm.test(`[DATA] ${note.text}`, () => { pm.expect.fail(note.text); });
    else pm.test.skip(`[SKIPPED] ${note.text}`);
  });
  state.notes = [];
}

export function verifyStart() {
  const config = operationConfig('Start');
  const state = readState();
  noteServerError();
  reportNotes(state);
  saveState(state);
  pm.variables.set('case_label', 'Sign in');
  pm.variables.set('contract_check', 'Y');
  if (!config.signIn) return;
  const leak = databaseLeakIn(pm.response.text());
  check('[SECURITY] Sign in shows no database details', () => { if (leak) pm.expect.fail(leak); });
  check(`[AUTH] Sign in returns ${config.expected}`, () => {
    pm.expect(statusMatches(config.expected, pm.response.code), `returned ${pm.response.code}`).to.be.true;
  });
  const keys = ['token', 'access_token', 'accessToken', 'id_token', 'idToken', 'jwt', 'auth_token', 'authToken', 'apiKey', 'api_key'];
  const token = pickId(responseJson(), keys, ['data', 'result']);
  const cookies = pm.response.headers.all().filter(h => String(h.key).toLowerCase() === 'set-cookie').map(h => String(h.value).split(';')[0]);
  check('[AUTH] Sign in returns a token or a session cookie', () => {
    pm.expect(typeof token === 'string' || cookies.length > 0, 'no token field and no Set-Cookie header').to.be.true;
  });
  if (typeof token === 'string') {
    config.tokenVariables.forEach(name => pm.collectionVariables.set(name, token));
  }
  if (cookies.length > 0) pm.collectionVariables.set('session_cookie', cookies.join('; '));
}

/** Point a chain variable at the newest record this run still owns. */
export function rebind(state, variable) {
  const owned = state.created.filter(entry => entry.variable === variable).pop();
  if (owned) pm.collectionVariables.set(variable, owned.id);
  else pm.collectionVariables.unset(variable);
}

export function verifyRequest() {
  const name = pm.info.requestName;
  const config = operationConfig(name);
  if (!config) return;
  const row = currentRow();
  const state = readState();
  noteServerError();
  reportNotes(state);

  if (state.cleaning) {
    const entry = state.cleaning;
    pm.variables.set('contract_check', 'N');
    check(`[CLEANUP] ${name} removes ${entry.id}`, () => {
      pm.expect(statusMatches('2xx/404/410', pm.response.code), `returned ${pm.response.code}`).to.be.true;
    });
    rebind(state, entry.variable);
    pm.execution.setNextRequest(nextCleanup(state));
    saveState(state);
    return;
  }

  const cells = row.operation === name ? row : {};
  const id = cells.case_id || 'manual';
  const negative = cells.type === 'negative';
  const ok = pm.response.code >= 200 && pm.response.code < 300;
  const expected = cells.expected_status || config.expected;
  const body = responseJson();
  pm.variables.set('case_label', id);
  pm.variables.set('contract_check', String(cells.check_contract || 'Y').trim().toUpperCase());

  check(`[SERVER] ${id}: no server error in the status or the body`, () => {});
  const leak = databaseLeakIn(pm.response.text());
  check(`[SECURITY] ${id}: no database details in the response`, () => { if (leak) pm.expect.fail(leak); });
  check(`[STATUS] ${id}: ${name} - ${cells.scenario || 'valid request'} returns ${expected}`, () => {
    pm.expect(statusMatches(expected, pm.response.code), `returned ${pm.response.code}`).to.be.true;
  });
  if (!negative) {
    check(`[TIME] ${id}: response time is below the threshold`, () => {
      pm.expect(pm.response.responseTime).to.be.below(Number(pm.variables.get('responseTimeThresholdMs')) || 5000);
    });
  }
  if (pm.response.code === 204) {
    check(`[BODY] ${id}: a 204 response has no body`, () => { pm.expect(pm.response.text()).to.be.empty; });
  }
  if (cells.expect_field) {
    const wanted = decodeCell(cells.expect_value, 'string');
    const actual = String(cells.expect_field).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)
      .reduce((node, key) => (node === null || node === undefined ? undefined : node[key]), body);
    check(`[VALUE] ${id}: ${cells.expect_field} is ${wanted.state === 'value' ? toText(wanted.value) : wanted.state === 'missing' ? 'absent' : 'present'}`, () => {
      if (wanted.state === 'value') pm.expect(toText(actual)).to.eql(toText(wanted.value));
      else if (wanted.state === 'missing') pm.expect(actual === undefined, 'the field is present').to.be.true;
      else pm.expect(actual !== undefined, 'the field is absent').to.be.true;
    });
  }
  if (cells.expect_text) {
    const text = decodeCell(cells.expect_text, 'string').value;
    check(`[VALUE] ${id}: the response contains "${text}"`, () => { pm.expect(pm.response.text()).to.include(text); });
  }

  if (!ok && !negative && config.creates && pm.variables.get('server_error')) check(`[CHAIN] ${id}: the created record's id is returned`, () => {});
  if (ok && config.creates) {
    let created = config.creates.clientId ? state.newId : pickId(body, config.creates.keys, ['data', 'item', 'result']);
    if (created === undefined && pm.response.headers.has('Location')) {
      created = String(pm.response.headers.get('Location')).split('?')[0].replace(/\/+$/, '').split('/').pop() || undefined;
    }
    if (created === undefined && config.creates.fromBody) {
      // The client named the record itself. Only a name invented for this run is safe to use and delete.
      let sent;
      try { sent = JSON.parse(pm.request.body.raw)[config.creates.fromBody]; } catch { sent = undefined; }
      if (String(sent).indexOf('stp_test_') === 0) created = sent;
    }
    if (!negative) {
      check(`[CHAIN] ${id}: the created record's id is returned`, () => {
        pm.expect(created, 'no id field in the body and no Location header').to.exist;
      });
    }
    if (created !== undefined) {
      const vars = {};
      config.path.forEach(p => { vars[p.variable] = pm.variables.get(p.variable); });
      vars[config.creates.variable] = created;
      const entry = { variable: config.creates.variable, id: created, vars, deleteWith: config.creates.deleteWith };
      // A record that should have been refused is only cleaned up, never used by other cases
      if (negative) state.created.unshift(entry);
      else state.created.push(entry);
      if (!negative) pm.collectionVariables.set(entry.variable, created);
      // 202: the record is still being made; give the API a moment before the next case uses it
      if (pm.response.code === 202) setTimeout(() => {}, 1000);
    }
  }
  if (ok && config.lists && !pm.collectionVariables.get(config.lists.variable)) {
    const list = Array.isArray(body) ? body
      : body && ['data', 'items', 'results', 'content', 'records', 'value'].map(key => body[key]).find(Array.isArray);
    const listed = list && list.length > 0 ? pickId(list[0], config.lists.keys, ['data', 'item', 'result']) : undefined;
    if (listed !== undefined) pm.collectionVariables.set(config.lists.variable, listed);
  }
  if (ok && config.releases) {
    const target = config.path[config.path.length - 1];
    const override = decodeCell(cells[`path.${target.name}`], 'string');
    const gone = String(override.state === 'value' ? override.value : pm.variables.get(config.releases));
    state.created = state.created.filter(entry => !(entry.variable === config.releases && String(entry.id) === gone));
    if (String(pm.collectionVariables.get(config.releases)) === gone) rebind(state, config.releases);
  }
  if (row.operation) pm.execution.setNextRequest(nextCleanup(state));
  saveState(state);
}

// ── Embedding ───────────────────────────────────────────────────────────────

const PURE = [decodeCell, toText, toPairs, fillText, setPath, buildJsonBody, buildPairs, mergeEntries, statusMatches, isMutation, pickId];
const STATE = [readState, saveState, currentRow, operationConfig, nextCleanup, skipRequest];
const lines = (functions, main) => [...functions.map(f => f.toString()).join('\n\n').split('\n'), '', main];

/** Collection-level scripts, as arrays of lines. */
export function runtimeScripts() {
  const intro = '// Shared by every request. The test data row decides which request runs, what it sends and what it expects.';
  return {
    prerequest: [intro, ...lines([...PURE, ...STATE, prepareStart, freshId, isImpossibleId, blockedBecause, applyRow, prepareRequest],
      `if (pm.info.requestName === "${START}") prepareStart(); else prepareRequest();`)],
    test: [intro, ...lines([decodeCell, toText, statusMatches, pickId, ...STATE, serverErrorIn, databaseLeakIn, noteServerError, check, responseJson, reportNotes, verifyStart, rebind, verifyRequest],
      `if (pm.info.requestName === "${START}") verifyStart(); else verifyRequest();`)],
  };
}
