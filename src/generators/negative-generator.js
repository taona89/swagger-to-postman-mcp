import {
  categorizeEndpoints, negativeExpectation, NEGATIVE_SCENARIOS, BODY_METHODS, codesLabel, pathSegments,
  WRITE_METHODS, isPathParamSegment, documentedErrorCodes,
} from '../core/endpoints.js';
import { buildRequest, isFormBody } from '../core/request.js';
import {
  flattenSchema, schemaType, wrongTypeValue, forbidsEmptyString, limitViolations, setOwn, WRONG_TYPE_FALLBACKS,
} from '../core/schema.js';
import { bodyProblem } from '../core/body-validator.js';
import { SuiteBuilder, depth } from './suite-builder.js';
import { TestScriptGenerator } from './test-script-generator.js';

const MAX_FIELD_TESTS = 25;
const NON_EXISTENT_UUID = 'ffffffff-ffff-4fff-bfff-ffffffffffff';

/**
 * Negative Test Generator
 *
 * Each test changes exactly one thing in an otherwise valid request (valid
 * credentials, valid ids of resources created in setup, valid body), so a
 * rejection can only be caused by the fault under test.
 *
 * Status oracle: the codes that are correct for the scenario (e.g. 400/422 for
 * a missing field) intersected with the codes the spec documents. When the spec
 * documents none of them, the conventional codes are asserted and the operation
 * is reported as a spec gap.
 */
export class NegativeTestGenerator extends SuiteBuilder {
  constructor(apiSpec, options = {}) {
    super(apiSpec, options);
    /** [{ operation, scenario, assertedCodes }] — scenarios the spec does not document. */
    this.specGaps = [];
  }

  generate() {
    const crud = categorizeEndpoints(this.apiSpec.endpoints, this.auth.authEndpoint);
    const bindings = [...this.plan.bindings.values()].filter(b => b.runtime)
      .sort((a, b) => a.prefix.split('/').length - b.prefix.split('/').length);

    // Setup: credentials + one disposable resource per creatable collection
    const setup = this.auth.authEndpoint ? [this.authItem()] : [];
    for (const binding of bindings) {
      if (binding.createOp) {
        setup.push(this.positiveItem(binding.createOp, {
          name: `Create disposable resource: POST ${binding.createOp.path}`,
          capture: this.createCapture(binding.createOp),
        }));
      } else if (binding.listOp) {
        setup.push(this.positiveItem(binding.listOp, {
          name: `Find an existing id: GET ${binding.listOp.path}`,
          capture: this.listCapture(binding.listOp),
        }));
      }
    }

    const operations = [...crud.create, ...crud.update, ...crud.delete, ...crud.read, ...crud.list]
      .map(endpoint => ({ endpoint, tests: this.operationTests(endpoint) }))
      .filter(entry => entry.tests.length > 0);
    const folders = [{ name: '0. Setup', description: 'Authentication and disposable test data', item: setup }];
    operations.forEach(({ endpoint, tests }, index) => {
      folders.push({
        name: `${index + 1}. ${endpoint.method} ${endpoint.path}`,
        description: `Negative scenarios for ${endpoint.method} ${endpoint.path}`,
        item: tests,
      });
    });

    // Teardown: delete what setup created, children first
    const teardown = bindings
      .filter(b => b.createOp && b.deleteOp)
      .sort((a, b) => depth(b.deleteOp) - depth(a.deleteOp))
      .map(b => this.positiveItem(b.deleteOp, {
        name: `Delete disposable resource: DELETE ${b.deleteOp.path}`,
        release: { varName: b.varName },
      }));
    folders.push({ name: `${operations.length + 1}. Teardown`, description: 'Removes the disposable resources created in setup', item: teardown });

    return this.collection(
      `${this.apiSpec.info.title} - Negative Test Suite`,
      `Negative scenarios for ${this.apiSpec.info.title}: one fault per request, status codes checked against the spec.`,
      folders,
    );
  }

  operationTests(endpoint) {
    const tests = [];
    const body = endpoint.requestBody;
    const jsonBody = body && /json/i.test(body.contentType);

    if (BODY_METHODS.includes(endpoint.method) && body) {
      if (jsonBody || isFormBody(body)) tests.push(...this.fieldTests(endpoint, jsonBody));
      if (jsonBody) tests.push(this.negativeItem(endpoint, 'malformedJson', 'malformed JSON body', { rawBody: '{ "malformed": ' }));
    }

    const requiredQuery = endpoint.parameters.filter(p => p.in === 'query' && p.required && p.schema?.default === undefined);
    for (const param of requiredQuery.slice(0, MAX_FIELD_TESTS)) {
      tests.push(this.negativeItem(endpoint, 'missingQuery', `missing required query parameter "${param.name}"`, { omitQuery: param.name }));
    }

    const target = this.targetParam(endpoint);
    if (target) {
      const { name: paramName, isItem } = target;
      const param = endpoint.parameters.find(p => p.in === 'path' && p.name === paramName);
      // The fake id replaces this parameter; the other resources in the path must still be owned.
      const invalid = isItem ? this.invalidIdValue(param) : null;
      if (invalid !== null) {
        tests.push(this.negativeItem(endpoint, 'invalidId', `invalid "${paramName}" format (${invalid})`, {
          pathOverrides: { [paramName]: invalid }, exclude: [paramName],
        }));
      }
      // A PUT that creates accepts any new id, so "non-existent" is not a fault there
      const missing = this.plan.bindingCreatedBy(endpoint)?.clientId ? null : this.nonExistentIdValue(param);
      if (missing !== null) {
        tests.push(this.negativeItem(endpoint, 'nonExistentId', `non-existent "${paramName}"`, {
          pathOverrides: { [paramName]: missing }, exclude: [paramName],
        }));
      }
    }

    // Without a declared scheme no request carries credentials, so there is nothing to leave out
    if (this.auth.requiresAuth(endpoint) && this.auth.sendsAuth(endpoint)) {
      tests.push(this.negativeItem(endpoint, 'noAuth', 'no credentials', { omitAuth: true }));
    }
    return tests;
  }

  /**
   * Path parameter to replace with a fake id: the item an operation acts on, or
   * the parent of an action such as POST /orders/{id}/cancel. An action only
   * qualifies when it documents 404, because otherwise the right answer is unclear.
   */
  targetParam(endpoint) {
    const segments = pathSegments(endpoint.path);
    if (this.plan.itemBinding(endpoint)) return { name: segments.at(-1).slice(1, -1), isItem: true };
    if (!WRITE_METHODS.includes(endpoint.method) || !documentedErrorCodes(endpoint).includes(404)) return null;
    const parent = segments.filter(isPathParamSegment).at(-1);
    return parent ? { name: parent.slice(1, -1), isItem: false } : null;
  }

  /**
   * One test per faulty body field. A body that turns out to satisfy the schema
   * anyway (e.g. a field that is only required in one anyOf branch) is dropped:
   * a correct API would accept it.
   */
  fieldTests(endpoint, jsonBody) {
    const tests = [];
    const { schema: bodySchema, example } = endpoint.requestBody;
    const schema = flattenSchema(bodySchema);
    if (schemaType(schema) !== 'object' || !example || typeof example !== 'object' || Array.isArray(example)) return tests;
    const fields = Object.entries(schema.properties || {}).filter(([, prop]) => !prop?.readOnly).slice(0, MAX_FIELD_TESTS);
    const withField = (field, value) => setOwn(structuredClone(example), field, value);

    for (const field of schema.required || []) {
      // A readOnly field is never sent by clients, so omitting it is not a fault.
      if (schema.properties?.[field]?.readOnly) continue;
      const value = structuredClone(example);
      delete value[field];
      if (bodyProblem(endpoint, value) === null) continue;
      tests.push(this.negativeItem(endpoint, 'missingField', `missing required field "${field}"`, { body: value }));
    }
    for (const [field, prop] of fields) {
      const type = schemaType(prop);
      // Form fields are always text, so only non-text fields can have the wrong type.
      if (!jsonBody && !['integer', 'number', 'boolean'].includes(type)) continue;
      const first = wrongTypeValue(prop);
      if (first === undefined) continue;
      const wrong = [first, ...(jsonBody ? WRONG_TYPE_FALLBACKS : [])].find(v => bodyProblem(endpoint, withField(field, v)) !== null);
      if (wrong === undefined) continue;
      tests.push(this.negativeItem(endpoint, 'wrongType', `"${field}" has the wrong type (${type} expected)`, { body: withField(field, wrong) }));
    }
    for (const [field, prop] of fields) {
      if (!forbidsEmptyString(prop) || bodyProblem(endpoint, withField(field, '')) === null) continue;
      tests.push(this.negativeItem(endpoint, 'emptyValue', `"${field}" is an empty string`, { body: withField(field, '') }));
    }
    fields
      .flatMap(([field, prop]) => limitViolations(prop).map(v => ({ field, ...v })))
      .filter(({ field, value }) => bodyProblem(endpoint, withField(field, value)))
      .slice(0, MAX_FIELD_TESTS)
      .forEach(({ field, value, rule }) => {
        tests.push(this.negativeItem(endpoint, 'outsideLimits', `"${field}" ${rule}`, { body: withField(field, value) }));
      });
    return tests;
  }

  /**
   * @param {object} endpoint
   * @param {string} scenario key of NEGATIVE_SCENARIOS
   * @param {string} detail human description of the single fault
   * @param {object} options body | rawBody | pathOverrides | omitQuery | omitAuth | exclude (params replaced by fake values)
   */
  negativeItem(endpoint, scenario, detail, options = {}) {
    const expectation = negativeExpectation(endpoint, scenario);
    const label = NEGATIVE_SCENARIOS[scenario].label;
    if (expectation.specGap && !this.specGaps.some(g => g.operation === endpoint.key && g.scenario === label)) {
      this.specGaps.push({ operation: endpoint.key, scenario: label, assertedCodes: expectation.codes });
    }
    const name = `[NEG] ${endpoint.method} ${endpoint.path} - ${detail}`;
    return this.makeItem({
      name,
      description: `Expects ${codesLabel(expectation.codes)}${expectation.specGap ? ' (not documented in the spec)' : ''}.`,
      request: buildRequest(endpoint, this.ctx, options),
      prerequest: this.guard(endpoint, name, { exclude: options.exclude || [] }),
      test: TestScriptGenerator.negativeScript(endpoint, {
        title: name,
        expectation,
        contract: this.contractFor(endpoint, code => code >= 400 && code < 500),
      }),
      disableCookies: !!options.omitAuth,
    });
  }

  invalidIdValue(param) {
    const schema = flattenSchema(param?.schema || {});
    const type = schemaType(schema);
    if (type === 'integer' || type === 'number') return 'not-a-number';
    if (schema.format === 'uuid') return 'not-a-uuid';
    if (schema.pattern) {
      try { if (!new RegExp(schema.pattern).test('!invalid!')) return '!invalid!'; } catch { return null; }
    }
    return null; // any string is a syntactically valid id
  }

  /**
   * An id that is valid in format but cannot be a real record. Returns null
   * when no such value is guaranteed (a bounded range or a pattern), because an
   * in-range guess could hit an existing record.
   */
  nonExistentIdValue(param) {
    const schema = flattenSchema(param?.schema || {});
    const type = schemaType(schema);
    if (type === 'integer' || type === 'number') {
      return typeof schema.maximum === 'number' || typeof schema.exclusiveMaximum === 'number' ? null : 2147483647;
    }
    if (schema.format === 'uuid') return NON_EXISTENT_UUID;
    if (schema.pattern || schema.enum || schema.format) return null;
    const value = 'does-not-exist-{{$timestamp}}';
    if (typeof schema.maxLength === 'number' && schema.maxLength < 25) return null;
    return value;
  }
}
