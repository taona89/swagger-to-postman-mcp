/**
 * Response contracts as flat, readable field lists, and the comparison of real
 * responses with them.
 */
import AjvModule from 'ajv';
import addFormatsModule from 'ajv-formats';

const Ajv = AjvModule.default || AjvModule;
const addFormats = addFormatsModule.default || addFormatsModule;
const MAX_FIELDS = 400;
const MAX_DEPTH = 8;
const SENSITIVE = /pass(word)?|secret|token|api_?key|credential|authorization|cookie/i;

const RULES = [
  ['format', v => v], ['enum', v => `one of ${v.map(x => JSON.stringify(x)).join(', ')}`], ['const', v => `exactly ${JSON.stringify(v)}`],
  ['minimum', v => `at least ${v}`], ['maximum', v => `at most ${v}`], ['exclusiveMinimum', v => `more than ${v}`], ['exclusiveMaximum', v => `less than ${v}`],
  ['minLength', v => `min length ${v}`], ['maxLength', v => `max length ${v}`], ['pattern', v => `pattern ${v}`],
  ['minItems', v => `at least ${v} items`], ['maxItems', v => `at most ${v} items`],
];

/** Every field a JSON schema documents: [{ path, type, required, rules }]. "[]" stands for each array item. */
export function contractFields(schema) {
  const fields = new Map();
  const resolve = node => {
    const name = /^#\/definitions\/(.+)$/.exec(node?.$ref || '')?.[1];
    return name ? schema.definitions?.[name] || {} : node || {};
  };
  const visited = new Set();
  const ids = new Map();
  const walk = (raw, path, required, depth, stack, optional = false) => {
    const node = resolve(raw);
    if (depth > MAX_DEPTH || fields.size >= MAX_FIELDS) return;
    const next = [...stack, node];
    const type = [node.type].flat().filter(Boolean).join(' or ');
    const rules = RULES.filter(([key]) => node[key] !== undefined).map(([key, text]) => text(node[key])).join('; ');
    const key = path || '(whole body)';
    const known = fields.get(key);
    if (!known) fields.set(key, { path: key, type, required, rules });
    else {
      known.type ||= type;
      known.required ||= required;
      if (rules && !known.rules.includes(rules)) known.rules = [known.rules, rules].filter(Boolean).join('; ');
    }
    // A type that contains itself is listed once and not unfolded again
    if (stack.includes(node)) return;
    const place = `${ids.get(node) ?? (ids.set(node, ids.size), ids.size - 1)}|${path}|${optional}`;
    if (visited.has(place)) return;
    visited.add(place);
    for (const member of node.allOf || []) walk(member, path, required, depth, next, optional);
    // Alternatives: their fields are listed, but none of them is required on its own
    for (const member of node.anyOf || []) walk(member, path, required, depth, next, true);
    for (const [name, child] of Object.entries(node.properties || {})) {
      walk(child, path ? `${path}.${name}` : name, !optional && (node.required || []).includes(name), depth + 1, next);
    }
    if (node.items && !Array.isArray(node.items)) walk(node.items, `${path}[]`, true, depth + 1, next);
  };
  walk(schema, '', true, 0, []);
  return [...fields.values()];
}

/** Field paths present in a real body, in the notation of contractFields. */
export function presentFields(body) {
  const found = new Set(['(whole body)']);
  const walk = (node, path, depth) => {
    if (depth > MAX_DEPTH || node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      if (node.length > 0) found.add(`${path}[]`);
      node.slice(0, 200).forEach(item => walk(item, `${path}[]`, depth + 1));
      return;
    }
    for (const [name, value] of Object.entries(node)) {
      const child = path ? `${path}.${name}` : name;
      found.add(child);
      walk(value, child, depth + 1);
    }
  };
  walk(body, '', 0);
  return found;
}

const compiled = new WeakMap();
function validatorFor(schema) {
  if (!compiled.has(schema)) {
    let validate = null;
    try {
      const ajv = new Ajv({ strict: false, logger: false, unicodeRegExp: false, validateSchema: false, allErrors: true, verbose: true });
      addFormats(ajv);
      validate = ajv.compile(schema);
    } catch { /* reported by the runner instead */ }
    compiled.set(schema, validate);
  }
  return compiled.get(schema);
}

export function shown(path, value, limit = 80) {
  if (value === undefined) return '(absent)';
  if (SENSITIVE.test(path) && value !== null && typeof value !== 'object') return '(hidden)';
  const text = JSON.stringify(value, (key, inner) => (key && SENSITIVE.test(key) ? '(hidden)' : inner));
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

const EXPECTED = {
  required: () => 'present', type: e => [e.params.type].flat().join(' or '), enum: e => `one of ${JSON.stringify(e.params.allowedValues)}`,
  format: e => e.params.format, pattern: e => `pattern ${e.params.pattern}`, const: e => JSON.stringify(e.params.allowedValue),
  additionalProperties: () => 'no undocumented field', minLength: e => `min length ${e.params.limit}`, maxLength: e => `max length ${e.params.limit}`,
  minItems: e => `at least ${e.params.limit} items`, maxItems: e => `at most ${e.params.limit} items`,
};

/** @returns {Array<{ field, location, expected, actual }>|null} null when it cannot be checked */
export function contractViolations(schema, body) {
  const validate = validatorFor(schema);
  if (!validate) return null;
  if (validate(body)) return [];
  const seen = new Set();
  return validate.errors.filter(e => !['anyOf', 'allOf', 'if', '$ref'].includes(e.keyword) || validate.errors.length === 1).map(e => {
    const child = e.params.missingProperty ?? e.params.additionalProperty;
    const parts = e.instancePath.split('/').slice(1).map(p => p.replace(/~1/g, '/').replace(/~0/g, '~'));
    if (child !== undefined) parts.push(child);
    const join = asField => parts.reduce((path, part) => (/^\d+$/.test(part) ? `${path}[${asField ? '' : part}]` : path ? `${path}.${part}` : part), '') || '(whole body)';
    const value = e.keyword === 'required' ? undefined : e.keyword === 'additionalProperties' ? e.data?.[child] : e.data;
    return { field: join(true), location: join(false), expected: EXPECTED[e.keyword]?.(e) ?? e.message, actual: shown(join(true), value) };
  }).filter(v => {
    const key = `${v.location}|${v.expected}`;
    return !seen.has(key) && seen.add(key);
  });
}
