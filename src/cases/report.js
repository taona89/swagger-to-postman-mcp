/**
 * Reports for people: the test plan before a run and the results after it, with
 * the contract checks field by field. All text from specs and responses is escaped.
 */
import { escapeHtml as esc } from '../core/escape.js';
import { collectionRequests, readContract } from './collection.js';
import { contractFields, contractViolations, presentFields, shown } from './contracts.js';
import { faultText } from './data-file.js';
import { START, statusMatches } from './runtime.js';
import { serverErrorIn, databaseLeakIn } from '../core/server-error.js';

function textOf(response) {
  const stream = response?.stream;
  return (Array.isArray(stream?.data) ? Buffer.from(stream.data) : Buffer.from(stream || '')).toString('utf8');
}

function bodyOf(response) {
  try { return { json: true, value: JSON.parse(textOf(response)) }; } catch { return { json: false }; }
}

/** Start of a response body for the report, without credentials. */
function excerpt(response) {
  const body = bodyOf(response);
  const text = body.json ? shown('', body.value, 300) : textOf(response).replace(/<style[\s\S]*?<\/style>|<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text || '(empty)';
}

/** Empty contract tally per operation and documented status. */
function contractTable(collection, operations) {
  const table = new Map();
  for (const { item } of collectionRequests(collection)) {
    if (item.name !== START && !operations.has(item.name)) continue;
    const contract = readContract(item);
    const statuses = Object.entries(contract).map(([status, { json, schema }]) => ({
      status, json, schema, fields: schema ? contractFields(schema) : [], responses: 0, matched: 0, seen: new Map(), broken: new Map(),
    }));
    if (statuses.length > 0) table.set(item.name === START ? 'Sign in' : item.name, statuses);
  }
  return table;
}

/** What will be tested, for the report written next to a generated suite. */
export function planOf(collection, rows) {
  return { title: String(collection.info.name), rows, contracts: contractTable(collection, new Set(rows.map(r => r.operation))) };
}

/**
 * Combine Newman's JSON export with the test data it ran.
 * @param {object} results Newman JSON reporter export
 * @param {object[]} rows the rows of the data file used for the run
 */
export function analyseRun(results, rows) {
  if (!results?.run?.executions || !results.collection) throw new Error('This is not a result file of Newman\'s json reporter');
  const { run, collection } = results;
  const total = run.stats?.iterations?.total;
  if (total !== undefined && total !== rows.length) {
    throw new Error(`The run had ${total} iterations but the test data has ${rows.length} rows: use the data file of that run`);
  }
  const contracts = contractTable(collection, new Set(rows.map(r => r.operation)));
  const violations = [];
  const serverErrors = [];
  const leaks = [];
  const cleanup = [];
  const problems = [];
  const skipped = new Map();
  const byIteration = new Map();
  let signIn = null;
  for (const execution of run.executions) {
    const assertions = execution.assertions || [];
    for (const a of assertions) {
      const note = /^\[SKIPPED\] (.+?): (.+)$/s.exec(a.assertion);
      if (note) skipped.set(note[1], note[2]);
      if (a.assertion.startsWith('[DATA] ')) problems.push(a.assertion.slice(7));
    }
    if (assertions.some(a => a.assertion.startsWith('[CLEANUP]'))) {
      cleanup.push({ operation: execution.item.name, ok: !assertions.some(a => a.assertion.startsWith('[CLEANUP]') && a.error), code: execution.response?.code });
    } else if (execution.item.name === START) signIn = execution;
    else byIteration.set(execution.cursor.iteration, execution);
  }

  const tally = (operation, caseId, execution) => {
    const checks = (execution.assertions || []).filter(a => a.assertion.startsWith('[CONTRACT]') && !a.skipped);
    if (checks.length === 0) return null;
    const failed = checks.filter(a => a.error);
    const code = execution.response?.code;
    // Nothing useful can be said about single fields when the server failed; the case itself reports it
    if (serverErrorIn(code, textOf(execution.response))) return false;
    const entry = contracts.get(operation)?.find(s => s.status === String(code)) || contracts.get(operation)?.find(s => s.status === `${String(code)[0]}XX`);
    if (!entry) return failed.length === 0;
    entry.responses++;
    if (failed.length === 0) entry.matched++;
    const body = bodyOf(execution.response);
    if (body.json) for (const field of presentFields(body.value)) entry.seen.set(field, (entry.seen.get(field) || 0) + 1);
    if (failed.length > 0) {
      const details = (body.json && entry.schema && contractViolations(entry.schema, body.value)) || [];
      const found = details.length > 0 ? details
        : [{ field: '(whole body)', location: '(whole body)', expected: body.json ? 'the documented schema' : 'JSON', actual: body.json ? failed[0].error.message : 'not JSON' }];
      // A value that exposes the database is reported as a leak, not repeated here
      if (databaseLeakIn(textOf(execution.response))) for (const v of found) v.actual = '(hidden: it exposes database details)';
      for (const v of found) entry.broken.set(v.field, (entry.broken.get(v.field) || 0) + 1);
      violations.push(...found.map(v => ({ case_id: caseId, operation, status: code, ...v })));
    }
    return failed.length === 0;
  };

  if (signIn) tally('Sign in', 'Sign in', signIn);
  const cases = rows.map((row, i) => {
    const base = { ...pick(row), fault: faultText(row) };
    if (String(row.run ?? 'Y').trim().toUpperCase() === 'N') return { ...base, result: 'left out' };
    const execution = byIteration.get(i);
    if (!execution) {
      return { ...base, result: 'skipped', problem: skipped.get(String(row.case_id)) 
        || (String(row.operation).includes('{') ? 'not sent: its record was missing or not safe to change; the runner log gives the reason' : 'not sent; the runner log gives the reason') };
    }
    const status = (execution.assertions || []).find(a => a.assertion.startsWith('[STATUS]'));
    if (status && !status.assertion.startsWith(`[STATUS] ${row.case_id}: `)) {
      throw new Error(`Row ${i + 1} is ${row.case_id}, but the run had "${status.assertion}": use the data file of that run`);
    }
    const failures = (execution.assertions || []).filter(a => a.error && !a.assertion.startsWith('[DATA]'));
    const scripts = run.failures?.filter(f => f.cursor?.iteration === i && f.source?.name === row.operation && !f.error?.test && f.error?.name !== 'AssertionError') || [];
    const code = execution.response?.code;
    const contract = tally(row.operation, row.case_id, execution);
    const serverError = execution.response ? serverErrorIn(code, textOf(execution.response)) : null;
    if (serverError) serverErrors.push({ case_id: String(row.case_id), operation: row.operation, scenario: row.scenario || '', fault: base.fault, status: code, body: databaseLeakIn(textOf(execution.response)) ? '(hidden: it exposes database details)' : excerpt(execution.response) });
    const leak = execution.response ? databaseLeakIn(textOf(execution.response)) : null;
    if (leak) leaks.push({ case_id: String(row.case_id), operation: row.operation, scenario: row.scenario || '', fault: base.fault, status: code, problem: leak });
    const reasons = serverError ? [serverError, ...(leak ? [leak] : [])] : code === undefined ? [] : failures.map(a => {
      if (a.assertion.startsWith('[STATUS]')) return `expected ${row.expected_status}, got ${code ?? 'no response'}`;
      if (a.assertion.startsWith('[CONTRACT]')) return 'the response breaks its contract';
      if (a.assertion.startsWith('[SECURITY]')) return a.error.message;
      return `${a.assertion.replace(/^\[\w+\] [^:]*: /, '')}: ${a.error.message}`;
    });
    // A results file from an older collection has no server error test, but the case still counts as failed
    if (code === undefined) reasons.push(`the API did not answer${execution.requestError?.message || scripts[0] ? ` (${execution.requestError?.message || scripts[0].error.message})` : ''}`);
    else if (scripts.length > 0) reasons.push(...scripts.map(f => f.error.message));
    return {
      ...base, code, time: execution.response?.responseTime, contract,
      statusOk: code !== undefined && statusMatches(row.expected_status, code),
      result: reasons.length === 0 ? 'passed' : 'failed', problem: [...new Set(reasons)].join('; '),
    };
  });

  const signInFailures = (signIn?.assertions || []).filter(a => a.error).map(a => `${a.assertion.replace(/^\[\w+\] /, '')}: ${a.error.message}`);
  const count = result => cases.filter(c => c.result === result).length;
  const statuses = [...contracts.values()].flat();
  return {
    title: String(collection.info?.name || 'API tests'),
    started: run.timings?.started ?? null,
    duration: run.timings?.completed && run.timings?.started ? run.timings.completed - run.timings.started : null,
    totals: { cases: cases.length, passed: count('passed'), failed: count('failed'), skipped: count('skipped'), leftOut: count('left out') },
    contract: {
      responses: statuses.reduce((n, s) => n + s.responses, 0),
      matched: statuses.reduce((n, s) => n + s.matched, 0),
      documented: statuses.length,
      exercised: statuses.filter(s => s.responses > 0).length,
    },
    serverErrors, leaks, cases, contracts, violations, cleanup, problems, signInFailures,
  };
}

const pick = row => ({
  case_id: String(row.case_id ?? ''), operation: row.operation, type: row.type, scenario: row.scenario || '', expected: String(row.expected_status ?? ''),
});

/** Short result for tool output. */
export function summarize(analysis) {
  const { totals, contract, violations, cases, contracts } = analysis;
  return {
    api: analysis.title,
    totals,
    contract: {
      ...contract, broken: contract.responses - contract.matched,
      notExercised: [...contracts].flatMap(([op, list]) => list.filter(s => s.responses === 0).map(s => `${op} ${s.status}`)),
      violations: violations.map(v => ({ case_id: v.case_id, operation: v.operation, status: v.status, field: v.location, expected: v.expected, actual: v.actual })),
    },
    serverErrors: analysis.serverErrors.map(({ case_id, operation, scenario, status, body }) => ({ case_id, operation, scenario, status, body })),
    securityFindings: analysis.leaks.map(({ case_id, operation, status, problem }) => ({ case_id, operation, status, problem })),
    failures: cases.filter(c => c.result === 'failed').map(({ case_id, operation, scenario, problem }) => ({ case_id, operation, scenario, problem })),
    skipped: cases.filter(c => c.result === 'skipped').map(({ case_id, operation, problem }) => ({ case_id, operation, problem })),
    cleanupFailures: analysis.cleanup.filter(c => !c.ok).length,
    problems: [...analysis.problems, ...analysis.signInFailures],
  };
}

// ── HTML ────────────────────────────────────────────────────────────────────

const CSS = `
:root{--ink:#1c2430;--soft:#5b6675;--line:#d9dee5;--ground:#fff;--band:#f4f6f8;--good:#0b6b4f;--bad:#b42318;--warn:#8a5a00;--badbg:#fdeceb;--warnbg:#fdf3dc}
@media(prefers-color-scheme:dark){:root{--ink:#e6eaf0;--soft:#a3adbb;--line:#36404e;--ground:#151a21;--band:#1e252e;--good:#5fd0a5;--bad:#ff9d94;--warn:#f0c060;--badbg:#3a1d1b;--warnbg:#362a10}}
*{box-sizing:border-box}body{margin:0;background:var(--ground);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1180px;margin:0 auto;padding:32px 20px 64px}h1{font-size:26px;line-height:1.25;margin:0 0 4px}h2{font-size:19px;margin:40px 0 8px}h3{font-size:15px;margin:0;font-weight:600}
p{margin:0 0 12px;max-width:75ch}.soft{color:var(--soft)}.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%;min-width:760px;font-variant-numeric:tabular-nums}th{text-align:left;font-weight:600;color:var(--soft);font-size:13px;white-space:nowrap}
th,td{padding:7px 14px 7px 0;border-bottom:1px solid var(--line);vertical-align:top}td{overflow-wrap:break-word}td code{overflow-wrap:anywhere}td.id,td.n{white-space:nowrap;overflow-wrap:normal}
code{font:13px/1.45 ui-monospace,SFMono-Regular,Consolas,monospace}
.sum{display:flex;flex-wrap:wrap;gap:8px 36px;margin:20px 0 0;padding:16px 0;border-block:1px solid var(--line)}.sum div{min-width:96px}.sum b{display:block;font-size:26px;line-height:1.2;font-variant-numeric:tabular-nums}
.good{color:var(--good)}.bad{color:var(--bad)}.warn{color:var(--warn)}
details{border-bottom:1px solid var(--line)}summary{cursor:pointer;padding:10px 0;display:flex;flex-wrap:wrap;gap:4px 16px;align-items:baseline}summary::before{content:"\\25B8";color:var(--soft)}details[open]>summary::before{content:"\\25BE"}
summary .end{margin-left:auto}details>.inner{padding:0 0 16px 22px}summary:focus-visible{outline:2px solid currentColor;outline-offset:2px}
.note{background:var(--warnbg);padding:10px 14px;margin:12px 0}.fail{background:var(--badbg);padding:10px 14px;margin:12px 0}
@media print{details>.inner{display:block}}`;

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;
const table = (headers, rows) => `<div class="scroll"><table><thead><tr>${headers.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
const tile = (value, label, tone = '') => `<div><b class="${tone}">${esc(value)}</b><span class="soft">${esc(label)}</span></div>`;
const page = (title, body) => `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${esc(title)}</title><style>${CSS}</style></head>
<body><main>${body}</main></body></html>
`;

function contractSection(contracts, violations, ran) {
  if (contracts.size === 0) return '<h2>Contract tests</h2><p class="soft">The spec documents no JSON responses, so there is no contract to check.</p>';
  const intro = ran
    ? 'Each response is compared with what the API spec promises for that status code. “Seen” counts the responses that contained the field.'
    : 'Each response is compared with these fields, taken from the API spec, when the suite runs.';
  const broken = violations.length === 0 ? '' : `<h3 class="bad">Contract violations</h3>${table(['Case', 'Operation', 'Status', 'Field', 'Spec says', 'API sent'],
    violations.slice(0, 300).map(v => `<tr><td class="id">${esc(v.case_id)}</td><td><code>${esc(v.operation)}</code></td><td class="n">${esc(v.status)}</td><td><code>${esc(v.location)}</code></td><td>${esc(v.expected)}</td><td><code>${esc(v.actual)}</code></td></tr>`))}
    ${violations.length > 300 ? `<p class="soft">${violations.length - 300} more are not shown.</p>` : ''}<br>`;
  const blocks = [...contracts].map(([operation, statuses]) => {
    const bad = statuses.reduce((n, s) => n + s.responses - s.matched, 0);
    const checked = statuses.reduce((n, s) => n + s.responses, 0);
    const state = !ran ? `<span class="soft">${plural(statuses.length, 'documented response')}</span>`
      : bad > 0 ? `<span class="bad">${bad} of ${plural(checked, 'response')} broke the contract</span>`
        : checked > 0 ? `<span class="good">${plural(checked, 'response')} matched</span>` : '<span class="warn">Not checked in this run</span>';
    const inner = statuses.map(s => {
      const line = !ran ? '' : s.responses === 0 ? ' <span class="warn">never returned in this run</span>'
        : s.matched === s.responses ? ` <span class="good">${s.matched} of ${s.responses} matched</span>` : ` <span class="bad">${s.matched} of ${s.responses} matched</span>`;
      const head = `<p><b>${esc(s.status)}</b>${line}</p>`;
      if (s.fields.length === 0) return `${head}<p class="soft">${s.json ? 'JSON, but the spec describes no fields.' : 'No JSON body documented.'}</p>`;
      const headers = ['Field', 'Type', 'Required', 'Rules', ...(ran ? ['Seen', 'Result'] : [])];
      return head + table(headers, s.fields.map(f => {
        const seen = s.seen.get(f.path) || 0;
        const wrong = s.broken.get(f.path) || 0;
        const result = s.responses === 0 ? '<span class="soft">-</span>' : wrong > 0 ? `<span class="bad">Broken ${wrong} times</span>`.replace('1 times', 'once') : seen > 0 ? '<span class="good">Matches</span>' : '<span class="warn">Never returned</span>';
        return `<tr><td><code>${esc(f.path)}</code></td><td>${esc(f.type || 'any')}</td><td>${f.required ? 'yes' : 'no'}</td><td>${esc(f.rules)}</td>${ran ? `<td class="n">${seen} of ${s.responses}</td><td class="n">${result}</td>` : ''}</tr>`;
      }));
    }).join('');
    return `<details${bad > 0 ? ' open' : ''}><summary><h3><code>${esc(operation)}</code></h3><span class="end">${state}</span></summary><div class="inner">${inner}</div></details>`;
  }).join('');
  return `<h2>Contract tests</h2><p>${intro}</p>${broken}${blocks}`;
}

function grouped(cases) {
  const groups = new Map();
  for (const c of cases) groups.set(c.operation, [...(groups.get(c.operation) || []), c]);
  return groups;
}

const NOTES_BEGIN = '<!-- notes: begin -->';
const NOTES_END = '<!-- notes: end -->';

/** The spec gaps and review notes of an existing plan, so that an update can keep them. */
export function planNotes(html) {
  const from = html.indexOf(NOTES_BEGIN);
  const to = html.indexOf(NOTES_END, from);
  return from === -1 || to === -1 ? '' : html.slice(from + NOTES_BEGIN.length, to);
}

/** Report written with a generated suite. */
export function renderPlan(plan, { check, specGaps = [], warnings = [], judged = true, notes = null } = {}) {
  const cases = plan.rows.map(row => ({ ...pick(row), fault: faultText(row) }));
  const s = check.summary;
  const groups = [...grouped(cases)].map(([operation, list]) => `<details><summary><h3><code>${esc(operation)}</code></h3><span class="end soft">${plural(list.length, 'case')}</span></summary><div class="inner">${
    table(['Case', 'Type', 'Scenario', 'Data under test', 'Expected'], list.map(c => `<tr><td class="id">${esc(c.case_id)}</td><td>${esc(c.type)}</td><td>${esc(c.scenario)}</td><td><code>${esc(c.fault)}</code></td><td class="n">${esc(c.expected)}</td></tr>`))}</div></details>`).join('');
  const list = items => `<ul>${items.slice(0, 200).map(i => `<li>${i}</li>`).join('')}</ul>${items.length > 200 ? `<p class="soft">${items.length - 200} more are in the README.</p>` : ''}`;
  return page(`${plan.title} - test plan`, `
<h1>${esc(plan.title)}: test plan</h1><p class="soft">What the suite will check. Run it, then create the results report.</p>
<div class="sum">${tile(cases.length, 'test cases')}${tile(s.positive, 'positive')}${tile(s.negative, 'negative')}${tile([...plan.contracts.values()].flat().length, 'documented responses')}</div>
<h2>Test data</h2>
<p>${!judged ? 'The data was not checked against the spec in this update. Give the spec to sync to check it.' : `${plural(s.provenValid, 'positive case')} checked as valid against the spec, and ${plural(s.provenFaulty, 'negative case')} confirmed to contain a fault.${s.notJudged ? ` ${plural(s.notJudged, 'case')} could not be judged from the spec.` : ''}`}</p>
${check.errors.length ? `<div class="fail"><b>${plural(check.errors.length, 'problem')} in the data</b>${list(check.errors.map(e => `${esc(e.case_id)} <code>${esc(e.column)}</code>: ${esc(e.problem)}`))}</div>` : ''}
${contractSection(plan.contracts, [], false)}
<h2>Test cases</h2>${groups}
${NOTES_BEGIN}${notes ?? `${specGaps.length ? `<h2>Gaps in the spec</h2><p>The spec documents no status code for these, so the usual ones are expected.</p>${list(specGaps.map(g => `<code>${esc(g.operation)}</code>: ${esc(g.scenario)} (${esc(g.assertedCodes.join('/'))})`))}` : ''}
${warnings.length ? `<h2>Review before running</h2>${list(warnings.map(esc))}` : ''}`}${NOTES_END}`);
}

/** Results report. */
export function renderResults(analysis) {
  const { totals: t, contract: c, cases, violations, cleanup } = analysis;
  const failed = cases.filter(x => x.result === 'failed');
  const skipped = cases.filter(x => x.result === 'skipped');
  const ranAll = t.failed === 0 && t.skipped === 0 && t.passed > 0;
  const headline = t.failed > 0 ? `${plural(t.failed, 'test case')} failed` : t.passed === 0 ? 'No test case ran' : ranAll ? 'All test cases passed' : `No failures, but ${plural(t.skipped, 'case')} did not run`;
  const tone = { passed: 'good', failed: 'bad', skipped: 'warn', 'left out': 'soft' };
  const leftovers = cleanup.filter(x => !x.ok);
  const unseen = [...analysis.contracts].flatMap(([op, list]) => list.filter(s => s.responses === 0).map(s => ({ op, status: s.status })));
  const when = analysis.started ? `${new Date(analysis.started).toISOString().replace('T', ' ').slice(0, 16)} UTC` : '';
  const groups = [...grouped(cases)].map(([operation, list]) => {
    const bad = list.filter(x => x.result === 'failed').length;
    const good = list.filter(x => x.result === 'passed').length;
    return `<details><summary><h3><code>${esc(operation)}</code></h3><span class="end ${bad ? 'bad' : good === list.length ? 'good' : 'soft'}">${good} of ${list.length} passed</span></summary><div class="inner">${
      table(['Case', 'Type', 'Scenario', 'Data under test', 'Expected', 'Got', 'Contract', 'Time', 'Result'], list.map(x => `<tr><td class="id">${esc(x.case_id)}</td><td>${esc(x.type)}</td><td>${esc(x.scenario)}</td><td><code>${esc(x.fault)}</code></td><td class="n">${esc(x.expected)}</td><td class="n">${esc(x.code ?? '-')}</td><td class="n">${x.contract === true ? '<span class="good">Matches</span>' : x.contract === false ? '<span class="bad">Broken</span>' : '<span class="soft">None</span>'}</td><td class="n">${x.time === undefined ? '-' : `${esc(x.time)} ms`}</td><td class="n ${tone[x.result]}">${esc(x.result)}</td></tr>`))}</div></details>`;
  }).join('');
  return page(`${analysis.title} - results`, `
<h1 class="${t.failed > 0 ? 'bad' : ''}">${esc(headline)}</h1><p class="soft">${esc(analysis.title)}${when ? `, ${when}` : ''}${analysis.duration ? `, ${(analysis.duration / 1000).toFixed(1)} s` : ''}</p>
<div class="sum">${tile(t.passed, 'passed', t.passed ? 'good' : '')}${tile(t.failed, 'failed', t.failed ? 'bad' : '')}${tile(t.skipped, 'skipped', t.skipped ? 'warn' : '')}${t.leftOut ? tile(t.leftOut, 'left out (run = N)') : ''}${analysis.serverErrors.length ? tile(analysis.serverErrors.length, analysis.serverErrors.length === 1 ? 'server error' : 'server errors', 'bad') : ''}${analysis.leaks.length ? tile(analysis.leaks.length, analysis.leaks.length === 1 ? 'database leak' : 'database leaks', 'bad') : ''}${tile(`${c.matched} of ${c.responses}`, 'responses match their contract', c.matched < c.responses ? 'bad' : c.responses ? 'good' : '')}${tile(`${c.exercised} of ${c.documented}`, 'documented responses checked')}</div>
${[...analysis.problems, ...analysis.signInFailures].map(p => `<div class="fail">${esc(p)}</div>`).join('')}
${leftovers.length ? `<div class="fail">${plural(leftovers.length, 'created record')} could not be deleted: ${esc(leftovers.map(x => x.operation).join(', '))}</div>` : ''}
${analysis.leaks.length ? `<h2>Security</h2><p>These responses expose database details, which helps an attacker. The leaked text is not repeated here.</p>${table(['Case', 'Operation', 'Scenario', 'Data under test', 'Status', 'Problem'], analysis.leaks.slice(0, 200).map(x => `<tr><td class="id">${esc(x.case_id)}</td><td><code>${esc(x.operation)}</code></td><td>${esc(x.scenario)}</td><td><code>${esc(x.fault)}</code></td><td class="n">${esc(x.status)}</td><td class="bad">${esc(x.problem)}</td></tr>`))}` : ''}
${analysis.serverErrors.length ? `<h2>Server errors</h2><p>The API itself failed on these requests, so every check of the case counts as failed. Their contracts could not be compared.</p>${table(['Case', 'Operation', 'Scenario', 'Data under test', 'Status', 'Response body'], analysis.serverErrors.slice(0, 200).map(x => `<tr><td class="id">${esc(x.case_id)}</td><td><code>${esc(x.operation)}</code></td><td>${esc(x.scenario)}</td><td><code>${esc(x.fault)}</code></td><td class="n bad">${esc(x.status)}</td><td><code>${esc(x.body)}</code></td></tr>`))}` : ''}
${failed.length ? `<h2>What failed</h2>${table(['Case', 'Operation', 'Scenario', 'Data under test', 'Problem'], failed.map(x => `<tr><td class="id">${esc(x.case_id)}</td><td><code>${esc(x.operation)}</code></td><td>${esc(x.scenario)}</td><td><code>${esc(x.fault)}</code></td><td>${esc(x.problem)}</td></tr>`))}` : ''}
${skipped.length ? `<h2>What did not run</h2>${table(['Case', 'Operation', 'Scenario', 'Why'], skipped.map(x => `<tr><td class="id">${esc(x.case_id)}</td><td><code>${esc(x.operation)}</code></td><td>${esc(x.scenario)}</td><td>${esc(x.problem)}</td></tr>`))}` : ''}
${contractSection(analysis.contracts, violations, true)}
${unseen.length ? `<div class="note">${plural(unseen.length, 'documented response')} never came back in this run, so nothing is known about ${unseen.length === 1 ? 'its' : 'their'} contract: ${unseen.slice(0, 20).map(u => `<code>${esc(u.op)}</code> ${esc(u.status)}`).join(', ')}${unseen.length > 20 ? ` and ${unseen.length - 20} more` : ''}.</div>` : ''}
<h2>All test cases</h2>${groups}
${cleanup.length ? `<p class="soft"><br>${plural(cleanup.length - leftovers.length, 'record')} left by the run ${cleanup.length - leftovers.length === 1 ? 'was' : 'were'} deleted at the end.</p>` : ''}`);
}
