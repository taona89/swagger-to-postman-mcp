# How to Run

## Prerequisites

- Node.js 22 or newer
- `npm ci` in the project directory

## MCP server

The server speaks MCP over stdio; it waits silently for a client.

```bash
npm start                                          # node index.js
npx @modelcontextprotocol/inspector node index.js  # browser UI for manual tool calls
```

### Claude Code

```bash
claude mcp add swagger-to-postman -- node /full/path/to/swagger-to-postman-mcp/index.js
```

or in a project's `.mcp.json`:

```json
{
  "mcpServers": {
    "swagger-to-postman": {
      "command": "node",
      "args": ["/full/path/to/swagger-to-postman-mcp/index.js"]
    }
  }
}
```

### Claude Desktop

`%APPDATA%\Claude\claude_desktop_config.json` (Windows) or
`~/Library/Application Support/Claude/claude_desktop_config.json` (macOS):

```json
{
  "mcpServers": {
    "swagger-to-postman": {
      "command": "node",
      "args": ["C:\\full\\path\\to\\swagger-to-postman-mcp\\index.js"],
      "env": { "SWAGGER_MCP_ALLOWED_DIRS": "C:\\specs;C:\\work\\api-tests" }
    }
  }
}
```

### Which files can the server touch?

Only files inside the allowed roots:

1. the roots your MCP client exposes (usually the open workspace),
2. directories listed in `SWAGGER_MCP_ALLOWED_DIRS`,
3. this project directory (bundled `swagger/` specs).

Relative paths, and the default `generated/` output folder, use the first root in that list.
`generate_tests`, `generate_bdd` and `report_results` refuse to overwrite existing files unless
called with `overwrite: true`. `sync_test_data` updates the test data in place and backs up the workbook.

### Example prompts

> "Generate tests from ./specs/orders.yaml into ./api-tests"
> "I added {{customer_ref}} to the collection. Sync ./api-tests/Orders_API_test_data.xlsx"
> "Check the test data in ./api-tests against ./specs/orders.yaml"
> "Report on ./results.json"

## Command line

```bash
node generate.js <spec> [output-dir] [options]              # generate
node generate.js sync <collection> <test-data> [--env] [--spec]
node generate.js check <collection> <test-data> [--env] [--spec]
node generate.js report <results.json> <test-data> [--out]
node generate.js --help                                     # every option
```

## Running a suite

```bash
npx newman run generated/<API>.postman_collection.json -e generated/<API>_environment.json \
  -d generated/<API>_test_data.json -r cli,json --reporter-json-export results.json
node generate.js report results.json generated/<API>_test_data.json
```

In the Postman app, open the collection, choose **Run**, and select `<API>_test_data.json` as the data file.
To send one request by hand, send **Start** first if the API needs a sign-in.

Set `baseUrl` and credentials in the environment file first. Use Newman 6.1+
(or a current Postman app): the data-safety guard relies on
`pm.execution.skipRequest()` and fails closed on older runners. Collection
variables you can override from the environment:

| Variable | Default | Meaning |
|----------|---------|---------|
| `responseTimeThresholdMs` | `5000` | Performance assertion threshold |
| `allowMutationOfExistingData` | `false` | Let requests modify records the run did not create (incl. collection-level deletes) |

## After changing the test data

Run `sync` with `--spec`. It updates the JSON file, and the test plan, technical specification and BDD file if they
are in the same folder, so that they list the same cases as the workbook. Edits made by hand in those documents'
test case sections are replaced; the rest of the specification is kept.

## Reading the report

- **Server errors:** the API itself failed. Every check of the case counts as failed.
- **Security:** a response showed database details. Treat it as a fault to fix, whatever the status.
- **What failed:** expected against actual, with the data that was sent.
- **What did not run:** the reason. "No value for ..." usually means an earlier create failed; fix its row first.
- **Contract tests:** each documented field, how often it came back, and every mismatch.

## Troubleshooting

- **`Access denied: ... outside the allowed directories`**: add the directory to
  `SWAGGER_MCP_ALLOWED_DIRS` or open it as a workspace root in your client.
- **`select the test data file before running the collection`**: the runner had no data file.
- **`close it in Excel and try again`**: Excel locks an open workbook on Windows.
- **`Refusing to overwrite existing files`**: pass `overwrite: true` or pick another output directory.
- **`[SKIPPED]` lines in Newman output**: a request's prerequisite (a captured id,
  or a resource created by this run) was missing; the line says which.
- **`Unable to resolve $ref pointer`**: external `$ref`s must be files inside the
  spec's folder; `http(s)` refs are not fetched.
