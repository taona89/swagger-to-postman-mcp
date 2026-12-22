/**
 * Checks request bodies against the schema the spec documents, so that a
 * "valid" body really is valid and a "faulty" one really is faulty.
 */
import AjvModule from 'ajv';
import addFormatsModule from 'ajv-formats';
import { toJsonSchema, generateExample } from './schema.js';
import { isFormBody } from './request.js';

const Ajv = AjvModule.default || AjvModule;
const addFormats = addFormatsModule.default || addFormatsModule;
const validators = new WeakMap();

function validatorFor(endpoint) {
  if (!validators.has(endpoint)) {
    let validate = null;
    try {
      // Form fields arrive as text, so "true" is a fine value for a boolean form field.
      const coerceTypes = /json/i.test(endpoint.requestBody.contentType) ? false : 'array';
      const ajv = new Ajv({ strict: false, logger: false, unicodeRegExp: false, validateSchema: false, coerceTypes });
      addFormats(ajv);
      validate = ajv.compile(toJsonSchema(endpoint.requestBody.schema, { mode: 'request' }));
    } catch { /* schema Ajv cannot compile: validity stays unknown */ }
    validators.set(endpoint, validate);
  }
  return validators.get(endpoint);
}

const resolveDynamic = value => JSON.parse(JSON.stringify(value).replace(/\{\{\$[^}]+\}\}/g, '1700000000'));

/**
 * @returns {string|null|undefined} the first problem, null when the body is
 *   valid, undefined when that cannot be determined
 */
export function bodyProblem(endpoint, value) {
  const validate = validatorFor(endpoint);
  if (!validate || value === undefined) return undefined;
  if (validate(resolveDynamic(value))) return null;
  const [error] = validate.errors;
  return `${error.instancePath || 'body'} ${error.message}`;
}

/**
 * Replace example bodies that break their own schema with a generated body that
 * satisfies it. Returns one warning per operation whose example is wrong.
 */
export function repairExamples(apiSpec) {
  const warnings = [];
  for (const endpoint of apiSpec.endpoints) {
    const body = endpoint.requestBody;
    if (!body || !(/json/i.test(body.contentType) || isFormBody(body))) continue;
    const problem = bodyProblem(endpoint, body.example);
    if (!problem) continue;
    const replacement = [{}, { ignoreExamples: true }]
      .map(options => generateExample(body.schema, { mode: 'request', ...options }))
      .find(candidate => candidate !== null && bodyProblem(endpoint, candidate) === null);
    if (replacement !== undefined) {
      body.example = replacement;
      body.exampleFromSpec = false;
    }
    warnings.push(`${endpoint.key}: the example body does not match its own schema (${problem}); ` +
      (replacement !== undefined ? 'a generated body is used instead.' : 'review the request before running it.'));
  }
  return warnings;
}
