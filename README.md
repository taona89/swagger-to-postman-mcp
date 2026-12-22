# swagger-to-postman-mcp

![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)
![License](https://img.shields.io/badge/license-MIT-blue)
![MCP](https://img.shields.io/badge/MCP-Model%20Context%20Protocol-blueviolet)
![OpenAPI](https://img.shields.io/badge/OpenAPI-3.0%20%7C%203.1%20%7C%203.2%20%7C%20Swagger%202.0-85EA2D?logo=swagger&logoColor=white)

> An MCP server and CLI that turn an OpenAPI / Swagger spec into a data-driven Postman
> suite: **one collection** with one request per operation, **test data in Excel** where
> every row is a test case with its expected result, and an **HTML report** that shows the
> contract tests field by field.

The generated suites are verified in this repo's own test suite: they are run with Newman
against spec-compliant mock APIs and must pass with zero failures, must leave the API's
existing data untouched, and must **fail** when a mock is switched into one of several
deliberately broken modes (wrong types accepted, response contract broken, auth not
enforced, limits ignored, ...).

---

## How it works

1. **Generate** a suite from the spec.
2. **Edit** the Excel test data, or turn a value in the collection into a `{{variable}}`.
3. **Sync**: new variables become columns, the JSON file for the runner is updated, and the data is checked.
4. **Run** it with Newman or the Postman app.
5. **Report**: turn Newman's JSON results into HTML.

| File | Contents |
|------|----------|
| `*.postman_collection.json` | One request per operation, grouped by resource. The shared logic sits once at collection level; each request holds only its response contract. |
| `*_test_data.xlsx` | Test data to edit: one sheet per part of the API, a guide, dropdowns, and a Contracts sheet with every documented response field. |
| `*_test_data.json` | The same rows for Postman and Newman. `--data-file csv` also writes CSV. |
| `*_environment.json` | `baseUrl`, credentials (marked `secret`) and fixed path values. |
| `*_TestPlan.html` | Every case and every contract field that will be checked, before you run anything. |
| `*_TechSpec.md` | Technical specification, with every test case and its case id. |
| `*_BDD.feature` (optional) | One Gherkin scenario per test case, with the same case id. |
| `*_README.md` | Run instructions. |

### The Excel file is the source of the test cases

```
API spec ──generate──> Excel workbook ──sync──> JSON file for the runner
   │                   (edit cases here)   ├──> Test plan
   │                                       ├──> Test Cases section of the tech spec
   │                                       └──> BDD scenarios
   └──generate──> the rest of the tech spec (endpoints, data models, errors)
```

1. **Generate** writes the first set of cases from the API spec into the workbook, and every document from those rows.
2. **From then on the workbook decides.** Add, change or switch off a case there, then run `sync`.
3. **Sync** rewrites the JSON file, test plan, test cases in the technical specification, and BDD file from the rows.

One row becomes one case everywhere, with the same case id:

| Excel column | Tech spec | BDD scenario | Test plan |
|---|---|---|---|
| `case_id` | Case | Tag and scenario name | Case |
| `operation` | Heading of the table | Scenario name and `When` step | Group |
| `type`, `scenario` | Type, Scenario | Tag, scenario name | Type, Scenario |
| `fault` and its cell | Data under test | Row in the `When` table | Data under test |
| `expected_status` | Expected status | `Then` step | Expected |
| `check_contract` | Contract | `And` step | - |
| `expect_field`, `expect_value`, `expect_text` | Other checks | `And` steps | - |
| `run` = N | "(does not run)" | `@not-run` tag | - |

- Sync updates only documents in the same folder as the workbook that kept their generated names. It never creates them.
- Edit cases in the workbook, not in the documents: sync replaces the test cases there. It keeps the rest of the
  technical specification, which describes the API and changes only when you generate again.
- When the API spec changes, generate again with overwrite. Rows people edited stay, and new cases are added.
- A test in this repo compares every document with the workbook, case by case, before and after an edit.
- With `--layout split` there is no workbook, and the technical specification has no test cases.

### Test data

| run | case_id | operation | type | scenario | body.sku | body.quantity | expected_status |
|---|---|---|---|---|---|---|---|
| Y | ORDERS-002 | POST /orders | positive | valid request | TEST | 1 | 201 |
| Y | ORDERS-004 | POST /orders | negative | missing required field "sku" | `<missing>` | 1 | 400/422 |
| Y | ORDERS-017 | POST /orders | negative | "sku" is longer than 12 characters | xxxxxxxxxxxxx | 1 | 400/422 |

- A blank cell uses the valid default. `<missing>`, `<empty>`, `<null>`, `<json:...>` and `<text:...>` send exactly that.
- Generated negative cases cover missing fields, wrong types, empty values, documented limits, malformed
  JSON, missing query parameters, invalid and non-existent ids, and missing credentials.
- `expect_field`, `expect_value` and `expect_text` check the content of a response.
- Regenerating with overwrite keeps every row people edited and adds only new cases.

### Data checks

`sync_test_data`, `verify_collection` and `swagger-to-postman check` prove, against the spec, that every
positive case is valid and every negative case really contains a fault. They also find duplicate ids, unknown
operations, misspelled special values, lost leading zeros and columns nothing uses.

### Contract tests

Every response is compared with the schema the spec documents for its status code. The report shows, per
operation and status, each field with its type and rules, how many responses contained it, and every violation
with what the spec says and what the API sent. Documented responses that never came back are listed too,
because nothing is known about them.

### Server errors and database leaks

- **Server errors fail every check of the case**, whatever status was expected. A server error is a 5xx status,
  or a body that reports one (`{"statusCode": 500}`, "Internal Server Error", a stack trace) behind another status.
- **Database details in a response are a security fault** and fail the case even when the status is right: SQL and
  driver errors, queries, connection strings and password hashes. The report says what kind of detail leaked, and
  never repeats the leaked text.

Both have their own section in the report, and both also apply to the split layout.

### Split layout

`--layout split` (MCP: `layout: "split"`) gives the separate positive and negative collections of version 2.

### How the tests decide pass/fail

- **Positive status:** any status code the spec documents as 2xx for that operation.
- **Negative status:** the codes that are correct for the scenario, intersected with
  the codes the spec documents:

  | Scenario | Acceptable codes |
  |----------|-----------------|
  | missing field or query parameter / wrong type / empty value / outside limits | 400, 422 |
  | malformed JSON | 400 |
  | invalid id format | 400, 404, 422 |
  | non-existent id | 404, 410 |
  | no credentials | 401, 403 |

  If the spec documents none of them, the conventional codes are asserted and the
  operation is listed as a **spec gap** (tool result, README, HTML report).
- **Faults are checked:** a faulty body that the documented schema would accept is
  dropped, because a correct API would accept it too.
- **Contract:** the documented schema of whichever status code came back, converted
  to a JSON Schema the Postman sandbox (Ajv 6) accepts (`nullable`, boolean
  `exclusiveMinimum`, OpenAPI-only formats and keywords handled).

### Data safety

- Actions on the whole system, recognised by their name (`POST /locks`, `/admin/reset`, `/backup/restore`...), do
  not run unless `allowMutationOfExistingData=true`.
- Where the client names a record (`PUT /collections/{name}`, or an id in a POST body), the suite uses a new name
  starting with `stp_test_`. It never uses or deletes a record by a name it did not invent.
- The single collection deletes everything it created after the last row, newest first.
- Every request that can modify existing data (PUT, PATCH, DELETE, and POST to a
  path with a parameter such as `/orders/{id}/cancel`) only runs when **every
  resource in its path was created by the same run**, and the id actually used is
  the captured one (an environment value of the same name does not count).
  Collection-level updates/deletes (`DELETE /todos`) and paths whose values come
  from the environment never qualify. An id typed into the test data does not qualify
  either, unless it is one of the generator's impossible ids in a negative case. Guarded requests are skipped with a
  `[SKIPPED]` log line and listed as warnings at generation time. Set the
  collection variable `allowMutationOfExistingData=true` to opt out.
- The guard uses `pm.execution.skipRequest()` (Newman 6.1+, current Postman app).
  On older runners it fails closed: headers, auth and body are stripped and the
  request is sent to the loopback discard port instead of the API.
- The first request of each run clears captured ids, so stale ids from an earlier
  run are never reused.
- Optional query parameters are included but disabled, so they never filter results
  by accident.

---

## Install

Requires Node.js 22 or newer. The package is **not on npm yet**, so clone the repo:

```bash
git clone https://github.com/taona89/swagger-to-postman-mcp.git
cd swagger-to-postman-mcp
npm ci
```

## Use as an MCP server

Claude Code:

```bash
claude mcp add swagger-to-postman -- node /absolute/path/to/swagger-to-postman-mcp/index.js
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "swagger-to-postman": {
      "command": "node",
      "args": ["/absolute/path/to/swagger-to-postman-mcp/index.js"],
      "env": { "SWAGGER_MCP_ALLOWED_DIRS": "/absolute/path/to/your/specs" }
    }
  }
}
```

Try it without a client: `npx @modelcontextprotocol/inspector node index.js`

Once the package is on npm, `npx -y swagger-to-postman-mcp` replaces `node .../index.js`.

### Tools

| Tool | Writes files | Description |
|------|:---:|-------------|
| `list_swagger_files` | no | Specs in this repo's `swagger/` directory |
| `analyze_openapi` | no | Operations, parameters, auth schemes |
| `validate_spec` | no | Schema validation (OpenAPI 3.0/3.1, Swagger 2.0; 3.2 against the 3.1 rules) |
| `generate_tests` | yes | Full suite; see parameters below |
| `verify_collection` | no | Script syntax, risky script APIs (`pm.sendRequest`, `eval`...), variable resolution, coverage, and test data checks |
| `sync_test_data` | yes | Columns for new variables, JSON file for the runner, data checks |
| `report_results` | yes | HTML report and summary from Newman's JSON results |
| `generate_bdd` | yes | Gherkin feature file(s) |

All tools declare MCP annotations (`readOnlyHint`, `destructiveHint`) and an
`outputSchema`; results are returned as `structuredContent`.

`analyze_openapi`, `generate_tests` and `generate_bdd` accept `tags`, `paths`, `methods`
and `skip_deprecated`. Use them for large APIs: analyze first, then generate one tag or
path at a time. `analyze_openapi` lists 75 operations per call (`limit`, `offset`).

`generate_tests` parameters: `spec_path` (required), `output_dir`, `layout`
(`single`|`split`), `row_count`, `data_format` (`csv`|`json`), `variables`
(object of environment overrides), `env_file`, `overwrite` (default **false**),
`response_time_ms`.

### Security model

Tool arguments are chosen by a language model, which can be influenced by text
inside the specs it reads. The server therefore:

- only reads and writes inside **allowed roots**: the client's MCP roots, the
  directories in `SWAGGER_MCP_ALLOWED_DIRS` (separated by `;` on Windows, `:`
  elsewhere), and this project directory. Paths are checked lexically
  first (so UNC paths never trigger network lookups), then again after
  resolving symlinks and junctions. Relative paths resolve against the first
  root (the client's workspace when it provides roots).
- never writes from read-only tools (partial `.txt` specs are wrapped in memory);
- refuses to overwrite existing files unless `overwrite: true`, and never writes
  through a symbolic link. `sync_test_data` is the exception: its purpose is to update
  the test data in place, after making a backup of the workbook;
- never fetches `http(s)` `$ref`s and follows file `$ref`s only inside the spec's
  folder (also after resolving symlinks);
- embeds spec text in generated scripts only as JSON literals (never in comments),
  HTML-escapes it in reports and keeps Markdown output to one line per field, so a
  hostile spec cannot inject code; the CLI exits with code 2 if a generated script
  fails to compile or uses `pm.sendRequest`, `eval` or similar;
- marks text copied from the spec as untrusted in tool results.

Pass credentials through `env_file` rather than `variables`, so they do not
appear in the conversation.

## Use as a CLI

From the cloned folder. Once the package is on npm, `npx -p swagger-to-postman-mcp swagger-to-postman`
replaces `node generate.js`.

```bash
node generate.js swagger/restful_booker.json ./generated
npx newman run generated/Restful_Booker.postman_collection.json -e generated/Restful_Booker_environment.json \
  -d generated/Restful_Booker_test_data.json -r cli,json --reporter-json-export results.json
node generate.js report results.json generated/Restful_Booker_test_data.json

# after editing the workbook or adding a {{variable}}
node generate.js sync generated/Restful_Booker.postman_collection.json generated/Restful_Booker_test_data.xlsx \
  --env generated/Restful_Booker_environment.json --spec swagger/restful_booker.json
```

`results.json` holds full requests and responses, including credentials. Share the report, not that file.

---

## Project structure

```
index.js                     MCP server (tools, path policy, structured results)
generate.js                  CLI
src/core/                    shared logic
  suite.js                   generateSuite()/generateBdd(): used by CLI and MCP
  schema.js                  example generation, OpenAPI → Ajv 6 JSON Schema, cycle-safe
  endpoints.js               CRUD classification and status-code oracles
  auth.js                    auth endpoint detection, per-operation security
  plan.js                    request chaining (which variable feeds which path parameter)
  request.js                 Postman request/URL/body builders
  environment.js             environment builder, variable scanning
  paths.js                   allowed-roots file access policy
  filter.js                  selection by tag, path and method
  body-validator.js          checks valid and faulty bodies against the schema
  server-error.js            recognises server errors and database leaks
  escape.js                  JS / HTML / Markdown / Gherkin escaping
src/cases/                   the single, data-driven collection
  case-generator.js          scenarios -> rows, and the configuration of each request
  runtime.js                 the collection's scripts, as testable functions
  cells.js                   how a value is written in a cell
  collection.js              builds the collection
  data-file.js               Excel, JSON and CSV files; merging
  check.js, sync.js          data checks and new variables
  documents.js               test cases in the specification and as Gherkin
  contracts.js, report.js    contract comparison and HTML reports
src/core/xlsx.js             small Excel reader and writer
src/parsers/openapi-parser.js  @apidevtools/swagger-parser + Swagger 2.0 normalization
src/generators/              positive, negative, data file, tech spec, HTML, README
src/validators/              variable, coverage and script checkers
test/                        unit, CLI, MCP-protocol and Newman integration tests
test/allure-reporter.js      writes Allure results from node:test
test/fixtures/*-mock.js  spec-compliant mocks with switchable defects
```

## Development

```bash
npm test        # node:test: unit, CLI, MCP protocol and Newman end-to-end tests
npm run lint    # ESLint
npm run test:allure  # the same tests, also writing Allure results to allure-results/
```

CI runs lint and tests on Ubuntu, Windows and macOS with Node 22 and 24, on every
push and pull request that changes more than documents. After a run on the default
branch, it publishes Allure results to the `ci-results` branch.

`test/allure-reporter.js` is a small reporter that writes those results from
`node:test`, with no extra dependency.

## Tried against real servers

Besides the mocks in this repo, version 3 was run against the real server software of four open-source APIs,
each started locally:

| API | Requests | Cases | Ran | Passed | Server errors found |
|---|---|---|---|---|---|
| Restful Booker | 7 | 49 | 49 | 7 | 10 |
| Qdrant 1.12.5 | 71 | 272 | 251 | 209 | 2 |
| Meilisearch 1.15.2 | 111 | 436 | 417 | 332 | 0 |
| Gitea 1.22.6 | 404 | 1,819 | 1,391 | 924 | 14 |

Every check on every server error failed, as it should. Failed cases are differences between a spec and its server;
many need better test data than a spec can give, which is what the workbook is for. Two runs were prepared by hand:
Qdrant got a simpler "create collection" body, because it crashed on the generated one, and Gitea got a demo
repository and `allowMutationOfExistingData=true`.

## Known limitations

- Postman cannot change files on disk: run sync after adding a variable or editing the workbook.
- Sync rewrites the workbook when it adds columns. Values and extra sheets are kept; your own colours,
  formulas and charts are not (a `_backup.xlsx` copy is made first).
- BDD output has no step definitions.
- If a broken API wrongly accepts an invalid POST from the negative suite, the
  record it creates is not cleaned up (the test still fails).
- Resources created by the suites are only deleted when the spec has a DELETE for
  them (generation warns otherwise).
- Non-JSON, non-form request bodies (XML, plain text) are sent as the spec's
  example text, without field-level negative tests.
- System-wide actions are recognised by name only. An action with an unusual name
  (e.g. `POST /maintenance`) looks like a create and is not guarded. Review such
  operations before running a suite against shared data.
- Database leaks are recognised by known wording, so an unusual message can be missed.
- Path parameters whose collection has no create or list endpoint are read from
  the environment; update/delete on those resources are skipped unless
  `allowMutationOfExistingData=true`.
- Examples use the first `oneOf`/`anyOf` branch; field-level negative tests cover
  top-level fields of JSON objects and form bodies (nested fields are not covered).
- OpenAPI 3.2 features that 3.1 lacks, such as the `QUERY` method, are ignored.
- Formats the Postman sandbox does not know (e.g. `int32`, `byte`) are not
  enforced by the contract checks.

## License

MIT
