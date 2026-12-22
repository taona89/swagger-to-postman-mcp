# Changelog

## 3.1.0

### Added
- The technical specification lists every test case, with the case ids of the Excel workbook.
- `sync` also updates the test plan, technical specification and BDD file.

### Changed
- BDD scenarios are written from the test data, one per case with the same id. They used to be written
  separately and covered fewer cases.

### Fixed
- The technical specification said an API without a declared security scheme needs no authentication, even
  when it has a sign-in operation or documents 401/403 responses.
- Text about versioning, support and rate limiting that did not come from the API spec is gone.

## 3.0.1

### Fixed
- A large response containing "SELECT" and many spaces could hang the database leak check for minutes.
- The reason for a server error, and contract violations, could repeat leaked database text in the report.
- A real id typed into a *negative* case could be changed or deleted without the opt-in.
- `sync` could write its backup through a symbolic link.
- Updated `hono` for a low-severity advisory in code this tool does not use.
- A damaged workbook with an extreme row or column number could exhaust memory.
- A record id from an earlier row could be reused after a PUT with an id from the test data.
- The documentation used `npx` commands that only work once the package is on npm, and listed the allowed
  folders in the wrong order.

## 3.0.0

### Changed **(breaking)**
- The default output is one data-driven collection with Excel and JSON test data. `--layout split`
  (MCP: `layout: "split"`) keeps the separate positive and negative collections.
- `row_count` means valid data sets per create/update operation in the new layout, and its default is 1.

### Added
- `sync_test_data` / `swagger-to-postman sync`: new `{{variables}}` become test data columns.
- Data checks that prove positive data valid and negative data faulty, in `verify_collection`,
  `sync_test_data` and `swagger-to-postman check`.
- `report_results` / `swagger-to-postman report`: HTML results with the contract tests field by field.
- `swagger-to-postman` command in the npm package.
- Server errors (a 5xx status, or an error reported in the body) fail every check of a case.
- Database details in a response fail the case as a security fault.
- PUT operations that create, ids the client chooses, and optional sign-in are supported in the new layout.
- Records an API should have refused to create are deleted at the end of the run.

### Fixed (both layouts)
- System-wide actions such as `POST /locks` no longer run by default.
- Paths like `/orgs/{org}` are filled from the record's name instead of its numeric id.
- Form fields without an example were left out of their own negative tests, so valid data was sent.
- No "no credentials" tests for operations that never send credentials.
- Invalid example values in form bodies are replaced and reported.

## 2.1.0

### Added
- Generate for part of a spec: `tags`, `paths`, `methods` and `skip_deprecated` in the MCP tools,
  `--tag`, `--path`, `--method` and `--skip-deprecated` in the CLI.
- Negative tests for documented limits (allowed values, range, length, pattern), missing required
  query parameters, form fields, and actions on a missing parent (`POST /orders/{id}/cancel`).
- OpenAPI 3.2 documents are read using the 3.1 rules.

### Changed
- `analyze_openapi` returns 75 operations at a time with `nextOffset`, and lists the tags. Long lists
  in other results are cut to 40 entries; the generated README has all of them.
- With no workspace shared by the client, relative paths resolve against `SWAGGER_MCP_ALLOWED_DIRS`
  before the server's own folder. An `npx` install no longer writes into the npm cache by default.
- A spec without operations is now an error instead of an empty suite.

### Fixed
- Negative tests no longer send bodies the schema accepts, such as a field that is only required in
  one `anyOf` branch.
- Example bodies that break their own schema are replaced with a valid body and reported.
- Requests ask for JSON with an `Accept` header, so APIs that also offer XML pass the contract checks.
- Array and object query parameters follow `style`, `explode` and `collectionFormat`; parameters
  described with `content` are supported; form fields follow `encoding`.
- DELETE requests send the body the spec documents.
- `4XX` and `2XX` response ranges are used for contract checks and no longer reported as spec gaps.

### Maintenance

- Updated `cross-spawn` to 7.1.2, which fixes a critical command injection flaw on Windows.
- Prepared for npm and the MCP Registry: added `server.json` and `mcpName`; the README now runs the server with `npx`.
- CI publishes Allure results to the `ci-results` branch (`npm run test:allure`).

## 2.0.0

Breaking changes are marked **(breaking)**.

### Test correctness
- `$ref`s are now dereferenced (`@apidevtools/swagger-parser`); contract checks and
  field-level negative tests work for specs that use components.
- Swagger 2.0 body/formData parameters, response schemas, `definitions` and
  `securityDefinitions` are normalized; OpenAPI 3.1 is supported.
- Contract checks validate the full documented schema with
  `pm.response.to.have.jsonSchema()` instead of property-presence checks.
- Positive status assertions accept every documented 2xx code.
- CRUD chaining: created ids are captured from the response schema's id field (or
  `Location`); read/update/delete use them. Update/delete never touch records the
  run did not create (opt-out: `allowMutationOfExistingData`). **(breaking: path
  variables are now named after their collection, e.g. `booking_id`)**
- Negative tests change exactly one thing per request and use a disposable resource
  created in setup and deleted in teardown. Status oracles combine HTTP semantics
  with documented codes; gaps are reported as spec gaps.
- "No credentials" tests respect per-operation security (`security: []`), and
  disable the cookie jar.
- API-key auth uses the scheme's real header/query/cookie name; HTTP basic,
  bearer, OAuth2 and API keys in query or cookie are supported.
- Data-driven bodies restore JSON types and nested objects; CSV files no longer
  start with a comment line; iteration data never overrides chained ids.
- Optional query parameters are disabled by default.
- BDD scenarios use the same oracles as the Postman suites.

### Security
- Script injection from spec content is no longer possible (JSON-literal embedding,
  U+2028/U+2029 escaped, no spec text in comments; `__proto__` keys preserved).
- Data-safety guard covers every request that can modify existing data, checks
  that the captured id is the one in use, and fails closed on old runners.
- Path policy rejects paths lexically before any filesystem access (no UNC/SMB
  lookups); output is never written through symlinks; `$ref` resolution re-checks
  real paths.
- Markdown outputs keep spec fields on one line; the curl example is shell-quoted.
- HTML report escapes all spec content and sets a restrictive CSP.
- MCP file access is limited to allowed roots (MCP roots, project dir,
  `SWAGGER_MCP_ALLOWED_DIRS`). **(breaking)**
- Read-only tools never write; `.txt` partial specs are wrapped in memory.
- Generation refuses to overwrite unless `overwrite: true`. **(breaking for MCP)**
- External `$ref`s: no HTTP fetching; file refs only inside the spec's folder.
- `verify_collection` warns about `pm.sendRequest`, `eval` and similar APIs.
- Credentials are marked as `secret` in environments; tokens are no longer logged.

### MCP server
- `registerTool` with titles, annotations, output schemas and `structuredContent`.
- Result shapes changed **(breaking)**: `analyze_openapi` returns `requestBody`
  (content type or null) instead of `hasRequestBody` and no longer returns the
  spec description; `validate_spec` returns `errors: string[]` instead of `error`
  and no longer returns `info.endpoints`; `generate_tests` returns
  `stats.positiveRequests/negativeRequests`, `specGaps` and `warnings`.
- Iteration-data columns are named `body.<field>` **(breaking)**.
- `variables` accepts an object (a JSON string still works).
- `validate_spec` performs real schema validation.
- Default output directory no longer depends on the server's working directory.
- Version read from `package.json`.

### Engineering
- Shared `generateSuite()` service used by CLI and MCP (removed duplicated, drifting logic).
- CLI works on Linux/macOS (entry-point check removed); flags may precede arguments.
- Test suite (`node:test`): unit, CLI, MCP protocol, and Newman runs against a
  spec-compliant mock with fault injection. ESLint. CI on Ubuntu/Windows/macOS × Node 22/24.
- Removed product-specific leftovers and dead code; replaced deprecated
  `swagger-parser` and `uuid`; declared `zod` explicitly; Node ≥ 22.
