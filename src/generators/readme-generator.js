/**
 * README for a generated suite (same content for CLI and MCP).
 */
import { mdCode, oneLine } from '../core/escape.js';

const section = (title, intro, lines) => (lines.length > 0 ? `\n## ${title}\n\n${intro}${lines.map(l => `- ${l}`).join('\n')}\n` : '');

/** README for the single-collection layout. */
export function generateDataDrivenReadme({ apiSpec, files, stats, specGaps = [], warnings = [] }) {
  const run = `npx newman run "${files.collection}" -e "${files.environment}" \\\n  -d "${files.json}" -r cli,json --reporter-json-export results.json`;
  return `# ${oneLine(apiSpec.info.title)} - Test Suite

Generated from the OpenAPI specification (${apiSpec.specVersion}), version ${oneLine(apiSpec.info.version)}.
${stats.requests} requests, ${stats.cases} test cases (${stats.positiveCases} positive, ${stats.negativeCases} negative).

| File | Purpose |
|------|---------|
| \`${files.collection}\` | The collection: one request per operation |
| \`${files.xlsx}\` | Test data to edit. The Guide sheet explains every column |
| \`${files.json}\` | The same data for Postman and Newman |
${files.csv ? `| \`${files.csv}\` | The same data as CSV |\n` : ''}| \`${files.environment}\` | baseUrl, credentials and fixed path values |
| \`${files.plan}\` | Test plan: every case, and the contract fields that will be checked |
| \`${files.techSpec}\` | Technical specification, with the same test cases as the workbook |

## Run

1. Fill in \`baseUrl\` and the credentials in the environment. Keep secrets out of version control.
2. Run every case:

   \`\`\`bash
   ${run.replace(/\n/g, '\n   ')}
   \`\`\`

   In the Postman app: open the collection, choose **Run**, and select \`${files.json}\` as the data file.
3. Create the results report, with the contract checks field by field:

   \`\`\`bash
   node /path/to/swagger-to-postman-mcp/generate.js report results.json "${files.json}"
   \`\`\`

\`results.json\` holds full requests and responses, including credentials. Do not share it; share the report.

## Change the test data

Edit the workbook, or turn a value in the collection into a \`{{variable}}\` and export it. Then:

\`\`\`bash
node /path/to/swagger-to-postman-mcp/generate.js sync "${files.collection}" "${files.xlsx}" --env "${files.environment}"
\`\`\`

The workbook is the source of the test cases. The JSON file, the test plan, the test cases in the technical
specification and the BDD file (if there is one) are written from its rows, with the same case ids, so edit cases
only in the workbook.

This adds a column for each new variable, updates those files and checks the data. A variable that
replaces a generated column takes over its test values; no other cell is changed.

## How it behaves

- Update and delete requests only touch records that the same run created. Everything created is deleted at the end,
  if the API has a delete operation for it. Set \`allowMutationOfExistingData\` to \`true\` to change this.
- A server error (a 5xx status, or one reported in the body) fails every check of its case. Database details in a
  response fail it as a security fault.
- Cases that cannot run (for example because nothing could be created) are reported as skipped, not as passed.
- A single request can also be sent on its own in Postman. It then uses the valid example values. Send **Start** first to sign in.
${section('Spec gaps', 'The spec documents no status code for these scenarios, so the usual ones are expected:\n\n', specGaps.map(g => `${mdCode(g.operation)} - ${g.scenario} (${g.assertedCodes.join('/')})`))}${section('Review before running', '', warnings.map(oneLine))}${section('Operations', '', apiSpec.endpoints.map(e => `${mdCode(e.key)}${e.summary ? ` - ${oneLine(e.summary)}` : ''}`))}`;
}

export function generateSuiteReadme({ apiSpec, files, dataFile, specGaps = [], warnings = [] }) {
  const data = dataFile ? ` \\\n  --iteration-data "${dataFile}"` : '';
  return `# ${oneLine(apiSpec.info.title)} - Test Suite

Generated from the OpenAPI specification (${apiSpec.specVersion}).

- **Version:** ${oneLine(apiSpec.info.version)}
- **Base URL:** ${oneLine(apiSpec.baseUrl || '(not set in the spec - set baseUrl in the environment)')}
- **Operations:** ${apiSpec.endpoints.length}

## Files

| File | Purpose |
|------|---------|
| \`${files.positive}\` | Positive suite: documented success codes, schema contract checks, CRUD chaining |
| \`${files.negative}\` | Negative suite: one fault per request, status codes checked against the spec |
| \`${files.environment}\` | Environment (baseUrl, credentials, static path values) |
| \`${files.techSpec}\` | Technical specification, with the same test cases as the workbook |
| \`${files.report}\` | HTML summary |
${dataFile ? `| \`${dataFile}\` | Iteration data for the positive suite |\n` : ''}
## How the suites behave

- **Chaining:** create requests capture the new resource's id; read/update/delete
  requests use it. Update and delete requests only run against resources created
  by the same run (set the collection variable \`allowMutationOfExistingData\` to
  \`true\` to opt out).
- **Negative tests** use a disposable resource created in setup and remove it in
  teardown. Each request contains exactly one fault.
- **Response time** threshold: collection variable \`responseTimeThresholdMs\`.
- Requests whose prerequisites are missing are skipped with a \`[SKIPPED]\` log line.

## Run with Newman

\`\`\`bash
npx newman run "${files.positive}" -e "${files.environment}"${data}
npx newman run "${files.negative}" -e "${files.environment}"
\`\`\`

Fill in \`baseUrl\` and any credentials in the environment first. Values marked
as secrets should come from a secure store rather than being committed.
${specGaps.length > 0 ? `
## Spec gaps

These scenarios have no documented status code; the tests assert the
HTTP-conventional codes instead:

${specGaps.map(g => `- ${mdCode(g.operation)} - ${g.scenario} (asserting ${g.assertedCodes.join('/')})`).join('\n')}
` : ''}${warnings.length > 0 ? `
## Review before running

${warnings.map(w => `- ${oneLine(w)}`).join('\n')}
` : ''}
## Operations

${apiSpec.endpoints.map(e => `- ${mdCode(`${e.method} ${e.path}`)}${e.summary ? ` - ${oneLine(e.summary)}` : ''}`).join('\n')}
`;
}
